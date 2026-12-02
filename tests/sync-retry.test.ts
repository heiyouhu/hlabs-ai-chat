import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const syncUrl = new URL('../public/js/sync.js', import.meta.url);
const syncSource = await readFile(syncUrl, 'utf8');

/** Promise continuations inside the vm context are microtasks of this realm. */
async function settle() {
  for (let round = 0; round < 4; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

interface FakeTimer {
  id: number;
  at: number;
  every: number | null;
  fn: () => void;
}

/**
 * A clock the test drives. sync.js reaches the network only through the timers
 * it arms itself, so the schedule IS the subject here — and a real clock cannot
 * be fast-forwarded through an hour-long outage.
 */
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, FakeTimer>();

  const arm = (fn: () => void, delay: unknown, every: number | null) => {
    const id = nextId++;
    timers.set(id, { id, at: now + Math.max(0, Number(delay) || 0), every, fn });
    return id;
  };

  return {
    now: () => now,
    setTimeout: (fn: () => void, delay?: number) => arm(fn, delay, null),
    clearTimeout: (id: number) => void timers.delete(id),
    setInterval: (fn: () => void, delay?: number) =>
      arm(fn, delay, Math.max(1, Number(delay) || 1)),
    clearInterval: (id: number) => void timers.delete(id),
    /**
     * Run everything due inside the window in due order, letting the awaits in
     * syncOnce settle between two callbacks: the next retry is armed by the
     * round that just finished, and that only happens once its promise chain
     * has run.
     */
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: FakeTimer | undefined;
        for (const candidate of timers.values()) {
          if (candidate.at > target) continue;
          const earlier =
            !next || candidate.at < next.at || (candidate.at === next.at && candidate.id < next.id);
          if (earlier) next = candidate;
        }
        if (!next) break;
        now = next.at;
        if (next.every) next.at = now + next.every;
        else timers.delete(next.id);
        next.fn();
        await settle();
      }
      now = target;
    },
  };
}

interface SyncStatus {
  started: boolean;
  running: boolean;
  queued: boolean;
  consecutiveFailures: number;
}

interface RetryClient {
  clock: ReturnType<typeof createFakeClock>;
  /** Every request the client made, with the fake-clock time it was made at. */
  requests: { url: string; at: number }[];
  warnings: string[];
  start: () => void;
  status: () => SyncStatus;
  /** A storage.js broadcast, as a peer tab would send it. */
  post: (data: unknown) => void;
}

/**
 * sync.js in a vm over a stub store, a fake clock and a fake fetch whose first
 * `failures` requests answer 500 (an embedded server restarting, a 503, a
 * network blip) and every request after that works.
 *
 * The store holds no changes, so one sync round is exactly one request — the
 * pull — and the request count is the round count. No `online`, `focus` or
 * `visibilitychange` event is ever dispatched here: the whole point of the
 * regression is a tab that stayed connected and got no such event.
 */
function createRetryClient(options: { failures: number }): RetryClient {
  const clock = createFakeClock();
  const requests: { url: string; at: number }[] = [];
  const warnings: string[] = [];
  const channels: { onmessage: ((event: unknown) => void) | null }[] = [];
  const meta = new Map<string, unknown>();

  const store = {
    tabId: 'self-tab',
    getSyncMeta: async (key: string, fallback: unknown) =>
      meta.has(key) ? meta.get(key) : fallback,
    setSyncMeta: async (key: string, value: unknown) => {
      meta.set(key, value);
    },
    collectSyncChanges: async () => ({ puts: {}, deletes: {}, cursor: 0, count: 0 }),
    applySyncChanges: async () => 0,
    quarantineSyncEntries: async () => 0,
  };

  class FakeBroadcastChannel {
    onmessage: ((event: unknown) => void) | null = null;
    constructor(public readonly name: string) {
      channels.push(this);
    }
    unref() {
      // The real one is unref'd where Node supports it; the stub only needs to exist.
    }
  }

  const context: Record<string, unknown> = {
    HLabsStorage: store,
    console: {
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    document: { hidden: false, addEventListener: () => {} },
    BroadcastChannel: FakeBroadcastChannel,
    fetch: async (url: unknown) => {
      requests.push({ url: String(url), at: clock.now() });
      if (requests.length <= options.failures) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ rev: requests.length, tables: {} }) };
    },
    addEventListener: () => {},
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  // The backoff is jittered by design; pinning Math.random is what lets the
  // assertions name the exact millisecond each retry was due at.
  vm.runInContext('Math.random = () => 0.5;', ctx);
  vm.runInContext(syncSource, ctx, { filename: syncUrl.href });

  const api = context.HLabsSync as {
    start: () => void;
    getStatus: () => SyncStatus;
  };
  return {
    clock,
    requests,
    warnings,
    start: () => api.start(),
    status: () => api.getStatus(),
    post: (data: unknown) => {
      for (const channel of channels) channel.onmessage?.({ data });
    },
  };
}

/**
 * Regression: one failed round stopped the client for good.
 *
 * `schedule()` was only called from the `finally` when a round had been queued
 * behind the running one, while the 8s poll and the focus handlers all stood
 * down as long as `consecutiveFailures > 0`. Nothing else re-armed a round —
 * `app.js` only calls `start()` — and `online` never fires on a machine that
 * stayed connected, so a single 500 (a server restart, a 503, a blip) left the
 * tab pushing and pulling nothing for the rest of the session while the UI
 * looked perfectly healthy.
 *
 * With Math.random pinned the first retry is due at 6000ms — before the first
 * poll tick at 8000ms, and long after the failure itself.
 */
test('a failed round arms its own retry, with no online event to wait for', async () => {
  const client = createRetryClient({ failures: 1 });
  client.start();

  await client.clock.advance(0);
  assert.equal(client.requests.length, 1, 'the first round runs on start()');
  assert.match(client.requests[0].url, /^\/api\/sync\/changes/);
  assert.equal(client.status().consecutiveFailures, 1, 'the 500 counts as a failure');
  assert.match(client.warnings.join('\n'), /sync failed \(1 consecutive\)/);

  await client.clock.advance(5_999);
  assert.equal(client.requests.length, 1, 'the retry waits out the backoff');

  await client.clock.advance(1);
  assert.equal(client.requests.length, 2, 'the failure itself armed the next attempt');
  assert.equal(client.requests[1].at, 6_000, 'and it ran when the backoff expired');
  assert.equal(client.status().consecutiveFailures, 0, 'the retry recovered the client');
});

test('consecutive failures keep arming retries until the server answers again', async () => {
  const client = createRetryClient({ failures: 3 });
  client.start();

  await client.clock.advance(0);
  assert.equal(client.status().consecutiveFailures, 1);

  await client.clock.advance(6_000);
  assert.equal(client.status().consecutiveFailures, 2, 'the second failure is counted too');

  await client.clock.advance(12_000);
  assert.equal(client.status().consecutiveFailures, 3, 'and the third');

  await client.clock.advance(24_000);
  assert.deepEqual(
    client.requests.map((request) => request.at),
    [0, 6_000, 18_000, 42_000],
    'each failed round arms the next one, backing off as it goes'
  );
  assert.equal(client.status().consecutiveFailures, 0, 'the working server ends the outage');
});

/**
 * The guard that caused the regression is still correct for what it protects:
 * a healthy client polls every PULL_INTERVAL_MS, and the status surface added
 * alongside the fix reports that nothing is wrong.
 */
test('a healthy client still polls every 8s and reports its status', async () => {
  const client = createRetryClient({ failures: 0 });
  client.start();

  await client.clock.advance(0);
  await client.clock.advance(8_000);
  await client.clock.advance(8_000);

  assert.deepEqual(
    client.requests.map((request) => request.at),
    [0, 8_000, 16_000],
    'the poll interval still drives the idle rounds'
  );
  const status = client.status();
  assert.equal(status.started, true);
  assert.equal(status.running, false);
  assert.equal(status.queued, false);
  assert.equal(status.consecutiveFailures, 0);
});

/**
 * An outage that outlasts the fallback tick has to end on its own: the machine
 * never went offline, so no `online` event is coming to restart the client.
 */
test('an outage longer than the fallback interval still ends by itself', async () => {
  const client = createRetryClient({ failures: 6 });
  client.start();

  await client.clock.advance(0);
  await client.clock.advance(378_000);

  assert.deepEqual(
    client.requests.map((request) => request.at),
    [0, 6_000, 18_000, 42_000, 90_000, 186_000, 378_000],
    'the client keeps trying for the whole 6+ minute outage'
  );
  assert.equal(client.status().consecutiveFailures, 0, 'and recovers when the server does');
});

/**
 * The broadcast path is why a saved conversation pushes within ~1s, and the
 * debounce is what keeps a write-heavy tab from pushing per keystroke.
 */
test('a peer tab write still pushes on the debounce', async () => {
  const client = createRetryClient({ failures: 0 });
  client.start();
  await client.clock.advance(0);
  assert.equal(client.requests.length, 1);

  client.post({ tabId: 'peer-tab' });
  await client.clock.advance(600);
  client.post({ tabId: 'peer-tab' });

  await client.clock.advance(1_199);
  assert.equal(client.requests.length, 1, 'two writes inside the window push once');

  await client.clock.advance(1);
  assert.equal(client.requests.length, 2);
  assert.equal(client.requests[1].at, 1_800, 'the push lands a debounce after the last write');

  client.post({ tabId: 'self-tab' });
  await client.clock.advance(1_200);
  assert.equal(client.requests.length, 2, 'this tab already scheduled its own write');
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createApp } from '../src/app.js';
import { SyncStore } from '../src/services/sync-store.js';

const i18nUrl = new URL('../public/js/i18n.js', import.meta.url);
const i18nSource = await readFile(i18nUrl, 'utf8');
const storageUrl = new URL('../public/storage.js', import.meta.url);
const storageSource = await readFile(storageUrl, 'utf8');
const syncUrl = new URL('../public/js/sync.js', import.meta.url);
const syncSource = await readFile(syncUrl, 'utf8');

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

interface PushRecord {
  tag: string;
  /** Settings rows present in the request payload. */
  settings: string[];
  /** Changes the server actually ACCEPTED (journaled as a new revision). */
  accepted: number;
}

/** One simulated app instance: IndexedDB + storage.js + sync.js over HTTP. */
function createClient(baseUrl: string, tag: string, pushes: PushRecord[]) {
  const context: Record<string, unknown> = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    localStorage: new MemoryStorage(),
    navigator: { storage: { estimate: async () => ({ usage: 1, quota: 2 }) } },
    crypto: { randomUUID: () => `id-${Math.random().toString(36).slice(2)}` },
    BroadcastChannel,
    console,
    fetch: (
      input: unknown,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => {
      const url = new URL(String(input), baseUrl).toString();
      const request = fetch(
        url,
        init
          ? { method: init.method, headers: { ...(init.headers ?? {}) }, body: init.body }
          : undefined
      );
      if (init?.method === 'POST' && url.includes('/api/sync/changes')) {
        const body = JSON.parse(init.body as string);
        const settings = (body.changes?.settings?.puts || []).map((row: any) => row.key || row.id);
        return request.then(async (response) => {
          const result = await response
            .clone()
            .json()
            .catch(() => ({}));
          pushes.push({
            tag,
            settings,
            accepted: Number(result?.puts || 0) + Number(result?.deletes || 0),
          });
          return response;
        });
      }
      return request;
    },
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(i18nSource, ctx, { filename: i18nUrl.href });
  vm.runInContext(storageSource, ctx, { filename: storageUrl.href });
  vm.runInContext(syncSource, ctx, { filename: syncUrl.href });
  return context as unknown as {
    HLabsStorage: any;
    HLabsSync: { syncOnce: () => Promise<void> };
  };
}

/**
 * Regression: "老是同步数据，输入不了东西".
 *
 * A settings row written once used to be re-pushed on EVERY sync round, because
 * `collectSyncChanges` treated its cursor as an inclusive lower bound while the
 * cursor was the scan start time. Each redundant push still bumped the server
 * revision (same `at`, so LWW accepted it), which made the peer client pull the
 * row again, broadcast a settings change, and reload the page every few seconds
 * — wiping the composer mid-typing.
 */
test('a settings write is pushed once, not once per sync round', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-once-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pushes: PushRecord[] = [];
  const a = createClient(baseUrl, 'A', pushes);
  const b = createClient(baseUrl, 'B', pushes);

  try {
    await a.HLabsStorage.init();
    await b.HLabsStorage.init();
    // A non-secret setting: credential-bearing keys are excluded from sync,
    // so they cannot exercise the dedup path under test here.
    await a.HLabsStorage.setSetting('appearance', { theme: 'dark', density: 'cozy' });

    for (let round = 0; round < 5; round++) {
      await a.HLabsSync.syncOnce();
      await b.HLabsSync.syncOnce();
    }

    // The payload may be offered twice (push → pull → push closes the loop),
    // but only ONE of those may be accepted as a real change.
    const accepted = pushes.filter((p) => p.tag === 'A' && p.accepted > 0);
    assert.equal(
      accepted.length,
      1,
      `settings must be accepted exactly once, got ${JSON.stringify(pushes)}`
    );
    assert.ok(accepted[0].settings.includes('appearance'));

    // The peer still converges on the value.
    const seen = await b.HLabsStorage.getSetting('appearance');
    assert.deepEqual(seen, { theme: 'dark', density: 'cozy' });

    // And the store holds one revision per real change — not one per round.
    const revAfterFirst = store.pull(0).rev;
    for (let round = 0; round < 3; round++) {
      await a.HLabsSync.syncOnce();
      await b.HLabsSync.syncOnce();
    }
    assert.equal(store.pull(0).rev, revAfterFirst, 'idle sync rounds must not bump the revision');
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a genuinely newer settings write still propagates to the peer', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-newer-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pushes: PushRecord[] = [];
  const a = createClient(baseUrl, 'A', pushes);
  const b = createClient(baseUrl, 'B', pushes);

  try {
    await a.HLabsStorage.init();
    await b.HLabsStorage.init();
    await a.HLabsStorage.setSetting('appearance', { theme: 'dark', density: 'cozy' });
    await a.HLabsSync.syncOnce();
    await b.HLabsSync.syncOnce();
    assert.deepEqual(await b.HLabsStorage.getSetting('appearance'), {
      theme: 'dark',
      density: 'cozy',
    });

    await new Promise((resolve) => setTimeout(resolve, 2));
    await a.HLabsStorage.setSetting('appearance', { theme: 'light', density: 'compact' });
    await a.HLabsSync.syncOnce();
    await b.HLabsSync.syncOnce();

    assert.deepEqual(await b.HLabsStorage.getSetting('appearance'), {
      theme: 'light',
      density: 'compact',
    });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

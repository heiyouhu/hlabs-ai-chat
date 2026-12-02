import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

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

function createRepository() {
  const context: Record<string, unknown> = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    localStorage: new MemoryStorage(),
    navigator: { storage: { estimate: async () => ({ usage: 2048, quota: 4096 }) } },
    crypto: { randomUUID: () => `id-${Math.random()}` },
    BroadcastChannel,
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(i18nSource, ctx, { filename: i18nUrl.href });
  vm.runInContext(storageSource, ctx, { filename: storageUrl.href });
  return context.HLabsStorage as any;
}

test('collectSyncChanges reports new conversations, headers and shareable settings', async () => {
  const repo = createRepository();
  await repo.init();
  const conversation = await repo.saveConversation({
    title: '同步测试',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [{ role: 'user', content: '你好' }],
  });
  // Credential-bearing settings: provider keys and the Tavily key must never
  // travel to the shared store, which is why both are in SYNC_SETTING_SKIP.
  await repo.setSetting('modelSettings', { providers: [{ id: 'p1', apiKey: 'sk-leak' }] });
  await repo.setSetting('webSearch', { enabled: true, apiKey: 'tvly-leak' });
  await repo.setSetting('appearance', { theme: 'light' });
  await repo.setSetting('activeConversationId', conversation.id);

  const batch = await repo.collectSyncChanges(0);
  const convIds = (batch.puts.conversations || []).map((c: any) => c.id);
  assert.ok(convIds.includes(conversation.id), 'conversation is collected');
  assert.ok(
    (batch.puts.conversationHeaders || []).some((h: any) => h.id === conversation.id),
    'lightweight header travels with the conversation'
  );
  const settingKeys = (batch.puts.settings || []).map((s: any) => s.key);
  assert.ok(settingKeys.includes('appearance'), 'non-secret settings still sync');
  for (const blocked of ['modelSettings', 'webSearch', 'activeConversationId']) {
    assert.ok(!settingKeys.includes(blocked), `${blocked} must never sync`);
  }
  // Belt and braces: no secret value may appear anywhere in the pushed payload.
  assert.ok(!JSON.stringify(batch.puts).includes('sk-leak'), 'provider key must not be pushed');
  assert.ok(!JSON.stringify(batch.puts).includes('tvly-leak'), 'Tavily key must not be pushed');
  assert.equal(typeof batch.cursor, 'number');
  assert.ok(batch.cursor > 0);
});

test('collectSyncChanges respects the cursor', async () => {
  const repo = createRepository();
  await repo.init();
  // Let the clock advance past init()'s settings writes before taking the first
  // cursor. The cursor is `startedAt - 1` and the next call re-sends anything
  // with `updatedAt >= startedAt`, so a settings row written in the SAME
  // millisecond as the first collect is legitimately re-sent (at-least-once, by
  // design — a duplicate put is deduped by LWW, a dropped one loses data). That
  // made this assertion a coin flip on millisecond alignment; waiting first
  // makes the fixture deterministic without loosening what it checks.
  await new Promise((resolve) => setTimeout(resolve, 2));
  const first = await repo.collectSyncChanges(0);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const conversation = await repo.saveConversation({
    title: '第二条',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });
  const batch = await repo.collectSyncChanges(first.cursor);
  const convIds = (batch.puts.conversations || []).map((c: any) => c.id);
  assert.deepEqual(convIds, [conversation.id]);
  assert.ok(!(batch.puts.settings || []).length, 'unchanged settings are not re-sent');
});

test('deleteConversation records tombstones for the row and its header', async () => {
  const repo = createRepository();
  await repo.init();
  const conversation = await repo.saveConversation({
    title: '待删除',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });
  const beforeDelete = Date.now();
  await repo.deleteConversation(conversation.id);

  const batch = await repo.collectSyncChanges(0);
  const convDeletes = batch.deletes.conversations || [];
  const headerDeletes = batch.deletes.conversationHeaders || [];
  const ids = (list: unknown[]) => list.map((entry) => (entry as { id: string }).id);
  assert.ok(ids(convDeletes).includes(conversation.id));
  assert.ok(ids(headerDeletes).includes(conversation.id));

  // The deletion TIME must travel with the id. Sending a bare id made the
  // server stamp the push's arrival time instead, which let a late push delete
  // records that had been edited in between (P0: silent data loss).
  const at = (convDeletes[0] as { at: number }).at;
  assert.equal(typeof at, 'number', 'deletes must carry a timestamp, not a bare id');
  assert.ok(at >= beforeDelete, `delete timestamp ${at} must be the deletion time`);
  assert.ok(at <= Date.now(), 'delete timestamp must not be in the future');

  // The row and its header are tombstoned by two separate calls, each stamping
  // its own Date.now(), so they may legitimately differ by a millisecond. What
  // matters is that both carry the deletion time rather than nothing.
  const headerAt = (headerDeletes[0] as { at: number }).at;
  assert.ok(
    Math.abs(headerAt - at) <= 50,
    `row (${at}) and header (${headerAt}) tombstones must be stamped at deletion time`
  );
});

test('applySyncChanges is last-write-wins and honours remote deletes', async () => {
  const repo = createRepository();
  await repo.init();
  const conversation = await repo.saveConversation({
    title: '本地',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });
  const local = await repo.getConversation(conversation.id);

  // Older remote write is ignored.
  const older = await repo.applySyncChanges({
    conversations: {
      puts: [
        {
          id: conversation.id,
          at: Number(local.updatedAt) - 1_000,
          data: { ...local, title: '过期' },
        },
      ],
    },
  });
  assert.equal(older, 0);
  assert.equal((await repo.getConversation(conversation.id)).title, '本地');

  // Newer remote write wins.
  const newer = await repo.applySyncChanges({
    conversations: {
      puts: [
        {
          id: conversation.id,
          at: Number(local.updatedAt) + 1_000,
          data: { ...local, title: '远端新' },
        },
      ],
    },
  });
  assert.equal(newer, 1);
  assert.equal((await repo.getConversation(conversation.id)).title, '远端新');

  // A newer tombstone deletes it locally.
  const deleted = await repo.applySyncChanges({
    conversations: {
      deletes: [{ id: conversation.id, at: Number(local.updatedAt) + 2_000 }],
    },
  });
  assert.equal(deleted, 1);
  assert.equal(await repo.getConversation(conversation.id), undefined);
});

test('applySyncChanges ignores device-local and credential-bearing settings', async () => {
  const repo = createRepository();
  await repo.init();
  const applied = await repo.applySyncChanges({
    settings: {
      puts: [
        {
          id: 'activeConversationId',
          at: Date.now() + 1_000,
          data: { key: 'activeConversationId', value: 'remote' },
        },
        {
          // A peer (or an older client) must not be able to push provider keys
          // into this profile through the shared store.
          id: 'modelSettings',
          at: Date.now() + 1_000,
          data: { key: 'modelSettings', value: { providers: [{ apiKey: 'sk-remote' }] } },
        },
        {
          id: 'webSearch',
          at: Date.now() + 1_000,
          data: { key: 'webSearch', value: { apiKey: 'tvly-remote' } },
        },
        {
          id: 'appearance',
          at: Date.now() + 1_000,
          data: { key: 'appearance', value: { theme: 'dark' } },
        },
      ],
    },
  });
  assert.equal(applied, 1, 'only appearance is applied');
  assert.equal(await repo.getSetting('activeConversationId'), null);
  assert.equal(await repo.getSetting('modelSettings'), null);
  assert.equal(await repo.getSetting('webSearch'), null);
  assert.deepEqual(await repo.getSetting('appearance'), { theme: 'dark' });
});

test('clearAll tombstones the shared dataset and resets the sync cursors', async () => {
  const repo = createRepository();
  await repo.init();
  const conversation = await repo.saveConversation({
    title: '将被清空',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });
  await repo.setSyncMeta('lastServerRev', 7);
  await repo.clearAll();

  assert.equal(await repo.getSyncMeta('lastPushAt', null), 0);
  assert.equal(await repo.getSyncMeta('lastServerRev', null), 0);
  assert.equal(await repo.getConversation(conversation.id), undefined);

  const batch = await repo.collectSyncChanges(0);
  assert.ok(
    (batch.deletes.conversations || []).some(
      (entry: unknown) => (entry as { id: string }).id === conversation.id
    ),
    'the reset propagates as deletes, so the other version cannot re-download it'
  );
});

test('importAll forces a full re-push on the next sync', async () => {
  const repo = createRepository();
  await repo.init();
  await repo.setSyncMeta('lastPushAt', Date.now());
  await repo.importAll(
    {
      format: 'hlabs-backup',
      formatVersion: 2,
      projects: [],
      conversations: [
        {
          id: 'imported-1',
          title: '导入',
          projectId: repo.DEFAULT_PROJECT_ID,
          messages: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      runs: [],
      memories: [],
      kbDocs: [],
      kbChunks: [],
      settings: [],
    },
    { allowOverwrite: true }
  );
  assert.equal(await repo.getSyncMeta('lastPushAt', null), 0);
  const batch = await repo.collectSyncChanges(0);
  assert.ok((batch.puts.conversations || []).some((c: any) => c.id === 'imported-1'));
});

/**
 * A knowledge-base doc arriving from the sync store must not bring its
 * embedding bookkeeping with it.
 *
 * `kbVectors` is device-local and is NOT a synced table, and an embedding is
 * only valid for the model that produced it. The sync apply path wrote the peer's
 * `kbDocs` row verbatim, so the receiving client believed the document was
 * already indexed with the peer's model while its vectors were absent — which
 * silently degrades retrieval to keyword-only, or re-embeds on every round.
 * `importAll` has always reset this; the sync path bypassed it.
 */
test('applySyncChanges resets embedding bookkeeping on a remote kbDoc', async () => {
  const repo = createRepository();
  await repo.init();
  const applied = await repo.applySyncChanges({
    kbDocs: {
      puts: [
        {
          id: 'doc1',
          at: Date.now() + 1_000,
          data: {
            id: 'doc1',
            name: 'peer-doc.md',
            text: 'hello',
            embeddingModel: 'peer-model-v1',
            dims: 1024,
            updatedAt: Date.now() + 1_000,
          },
        },
      ],
    },
  });
  assert.equal(applied, 1);

  const doc = await repo.getKbDoc('doc1');
  assert.ok(doc, 'the document itself must still arrive');
  assert.equal(doc.name, 'peer-doc.md');
  assert.equal(
    doc.embeddingModel,
    '',
    'a peer model id must not make this device think it already has vectors'
  );
  assert.equal(doc.dims, 0);
});

test('collectSyncChanges can be cut by timestamp, and the cursor follows the cut', async () => {
  const repo = createRepository();
  await repo.init();
  // Let init's own writes settle so the fixture only sees the rows it creates.
  await new Promise((resolve) => setTimeout(resolve, 2));
  const first = await repo.collectSyncChanges(0);
  const a = await repo.saveConversation({
    title: 'a',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });
  await new Promise((resolve) => setTimeout(resolve, 3));
  const b = await repo.saveConversation({
    title: 'b',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });

  const cut = await repo.collectSyncChanges(first.cursor, { until: Number(a.updatedAt) });
  assert.deepEqual(
    (cut.puts.conversations || []).map((c: any) => c.id),
    [a.id],
    'only the row at or below the cut is collected'
  );
  assert.ok(cut.cursor <= Number(a.updatedAt), 'the cursor stops at the cut');

  const rest = await repo.collectSyncChanges(cut.cursor);
  assert.deepEqual(
    (rest.puts.conversations || []).map((c: any) => c.id),
    [b.id],
    'the next round picks up the rows above the cut'
  );
});

test('a quarantined entry is not re-sent, and a later edit travels again', async () => {
  const repo = createRepository();
  await repo.init();
  await new Promise((resolve) => setTimeout(resolve, 2));
  const conv = await repo.saveConversation({
    title: '被拒',
    projectId: repo.DEFAULT_PROJECT_ID,
    messages: [],
  });

  await repo.quarantineSyncEntries([
    { table: 'conversations', id: conv.id, at: Number(conv.updatedAt), reason: 'stale' },
  ]);
  const batch = await repo.collectSyncChanges(0);
  assert.ok(
    !(batch.puts.conversations || []).some((c: any) => c.id === conv.id),
    'a quarantined row is not re-sent'
  );

  // A later edit carries a new timestamp, so it must travel again — the
  // quarantine is per (row, timestamp), not per row forever.
  await new Promise((resolve) => setTimeout(resolve, 3));
  await repo.saveConversation({ ...conv, title: '改过' });
  const after = await repo.collectSyncChanges(0);
  assert.ok(
    (after.puts.conversations || []).some((c: any) => c.id === conv.id && c.title === '改过'),
    'editing the row clears its quarantine'
  );
});

// ─── push transport ───

interface TransportOptions {
  /** The batch collectSyncChanges would return. */
  batch?: Record<string, unknown>;
  /** What a size-capped re-collect (`{ until }`) returns. */
  shrunkBatch?: Record<string, unknown>;
  /** Full control over the re-collect, for tests that model `until`/quarantine. */
  collect?: (since: number, options: { until?: number }) => Record<string, unknown>;
  /** The server's answer, as `{ ok, status, json }`; receives body and URL. */
  respond: (
    body: string,
    url: string
  ) => { ok: boolean; status: number; json: () => Promise<unknown> };
  /** Called with every entry the client gives up on. */
  onQuarantine?: (entries: unknown[]) => void;
}

/**
 * sync.js in a vm with a stubbed storage and fetch, so the push transport can
 * be driven against arbitrary server answers (a real IndexedDB round trip
 * cannot produce a rejection on demand).
 */
function createSyncTransport(options: TransportOptions) {
  const meta = new Map<string, unknown>();
  const warnings: string[] = [];
  const requests: string[] = [];
  const bodies: string[] = [];
  const quarantined: unknown[] = [];
  const store = {
    getSyncMeta: async (key: string, fallback: unknown) =>
      meta.has(key) ? meta.get(key) : fallback,
    setSyncMeta: async (key: string, value: unknown) => {
      meta.set(key, value);
    },
    collectSyncChanges: async (since: number, collectOptions?: { until?: number }) => {
      if (options.collect) return options.collect(since, collectOptions ?? {});
      return collectOptions && collectOptions.until !== undefined
        ? (options.shrunkBatch ?? { puts: {}, deletes: {}, cursor: 1, count: 0 })
        : (options.batch ?? { puts: {}, deletes: {}, cursor: 4242, count: 0 });
    },
    quarantineSyncEntries: async (entries: unknown[]) => {
      const list = Array.isArray(entries) ? entries : [];
      quarantined.push(...list);
      options.onQuarantine?.(list);
      return list.length;
    },
    applySyncChanges: async () => 0,
  };
  const context: Record<string, unknown> = {
    HLabsStorage: store,
    console: {
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
    fetch: async (url: unknown, init?: { body?: unknown }) => {
      requests.push(String(url));
      bodies.push(String(init?.body ?? ''));
      return options.respond(String(init?.body ?? ''), String(url));
    },
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(syncSource, ctx, { filename: syncUrl.href });
  const api = context.HLabsSync as {
    push: () => Promise<number>;
    syncOnce: () => Promise<void>;
    getStatus: () => { blockedEntries: number };
  };
  return {
    push: (): Promise<number> => api.push(),
    syncOnce: (): Promise<void> => api.syncOnce(),
    status: () => api.getStatus(),
    meta,
    warnings,
    requests,
    bodies,
    quarantined,
  };
}

const batch = {
  puts: { conversations: [{ id: 'c1', updatedAt: 1000, title: '本地' }] },
  deletes: {},
  cursor: 7777,
  count: 1,
};

const ZERO_REJECTED = {
  stale: 0,
  tombstoned: 0,
  malformed: 0,
  blocked: 0,
  unsupported: 0,
  dropped: 0,
};

/**
 * Regression: the client only checked `response.ok`, so a 200 that silently
 * dropped entries advanced the push cursor past data the server never stored —
 * and never looked again.
 */
test('a push the server partly dropped keeps the cursor so the data is not forgotten', async () => {
  const client = createSyncTransport({
    batch,
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rev: 5,
        puts: 0,
        deletes: 0,
        persisted: true,
        rejected: { ...ZERO_REJECTED, malformed: 1 },
      }),
    }),
  });

  assert.equal(await client.push(), 0, 'nothing was stored, so nothing was pushed');
  assert.equal(
    client.meta.has('lastPushAt'),
    false,
    'the cursor must not advance past a rejection'
  );
  assert.match(client.warnings.join('\n'), /malformed=1/, 'the refusal must be diagnosable');
});

test('a push the server superseded keeps the cursor and reports the reasons', async () => {
  const client = createSyncTransport({
    batch,
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rev: 5,
        puts: 0,
        deletes: 0,
        persisted: true,
        rejected: { ...ZERO_REJECTED, stale: 2, tombstoned: 1 },
      }),
    }),
  });

  assert.equal(await client.push(), 0, 'nothing landed, so nothing may be marked as pushed');
  assert.equal(
    client.meta.has('lastPushAt'),
    false,
    'the pull that follows reconciles, and the re-push must still be attempted'
  );
  const log = client.warnings.join('\n');
  assert.match(log, /stale=2/);
  assert.match(log, /tombstoned=1/);
});

test('a rejection of unstorable entries keeps the cursor too, with a diagnostic', async () => {
  const client = createSyncTransport({
    batch,
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rev: 5,
        puts: 0,
        deletes: 0,
        persisted: true,
        rejected: { ...ZERO_REJECTED, blocked: 2, unsupported: 1 },
      }),
    }),
  });

  assert.equal(await client.push(), 0);
  assert.equal(client.meta.has('lastPushAt'), false);
  assert.match(client.warnings.join('\n'), /blocked=2/);
  assert.match(client.warnings.join('\n'), /unsupported=1/);
});

test('a 200 that reports persisted:false is treated as a failed push', async () => {
  const client = createSyncTransport({
    batch,
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rev: 5,
        puts: 1,
        deletes: 0,
        persisted: false,
        rejected: ZERO_REJECTED,
      }),
    }),
  });

  await assert.rejects(client.push(), /persisted/);
  assert.equal(client.meta.has('lastPushAt'), false, 'an unpersisted push must be retried');
});

test('an older server without rejected/persisted fields still works', async () => {
  const client = createSyncTransport({
    batch,
    respond: () => ({ ok: true, status: 200, json: async () => ({ rev: 5, puts: 1, deletes: 0 }) }),
  });

  assert.equal(await client.push(), batch.count);
  assert.equal(client.meta.get('lastPushAt'), batch.cursor);
  assert.deepEqual(client.warnings, [], 'an old server is not a rejection');
});

/**
 * Regression: any non-zero `rejected` used to keep the push cursor, so one entry
 * that lost last-write-wins (or that could never be stored) was re-collected
 * every round — the batch grew without bound and sync eventually died for good.
 * A server that names the refused entries lets the client give up on exactly
 * those and move on.
 */
test('refused entries are quarantined so the cursor can advance', async () => {
  const client = createSyncTransport({
    batch,
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rev: 5,
        puts: 0,
        deletes: 0,
        persisted: true,
        rejected: { ...ZERO_REJECTED, stale: 1 },
        rejectedEntries: [{ table: 'conversations', id: 'c1', at: 1000, reason: 'stale' }],
      }),
    }),
  });

  assert.equal(await client.push(), batch.count);
  assert.equal(
    client.meta.get('lastPushAt'),
    batch.cursor,
    'the cursor advances past the row the server will never take'
  );
  assert.deepEqual(client.quarantined, [
    { table: 'conversations', id: 'c1', at: 1000, reason: 'stale' },
  ]);
  assert.match(client.warnings.join('\n'), /stale=1/, 'the refusal is still diagnosable');
});

test('a batch too large for one request is cut by timestamp before it is sent', async () => {
  // Distinct timestamps: the cut is taken between them, so the batch really does
  // shrink. (Rows sharing one timestamp cannot be cut by timestamp at all — see
  // the "one timestamp cannot be cut" regression below.)
  const bigRow = (id: string, at: number) => ({
    id,
    updatedAt: at,
    title: 'x'.repeat(3 * 1024 * 1024),
  });
  const shrunk = {
    puts: { conversations: [bigRow('c1', 1000)] },
    deletes: {},
    cursor: 5555,
    count: 1,
  };
  const client = createSyncTransport({
    batch: {
      puts: { conversations: [bigRow('c1', 1000), bigRow('c2', 2000), bigRow('c3', 3000)] },
      deletes: {},
      cursor: 9999,
      count: 3,
    },
    shrunkBatch: shrunk,
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({ rev: 5, puts: 1, deletes: 0, persisted: true, rejected: ZERO_REJECTED }),
    }),
  });

  assert.equal(await client.push(), shrunk.count);
  assert.equal(client.requests.length, 1, 'one request: the oversized batch is cut first');
  assert.ok(
    !client.bodies[0].includes('"c3"'),
    'the cut batch carries only the rows below the cut'
  );
  assert.equal(client.meta.get('lastPushAt'), shrunk.cursor, 'the cursor stops at the cut');
});

test('a payload the server refused whole is retried smaller, not abandoned', async () => {
  // Distinct timestamps, as above: this is the "the payload was too big and a
  // smaller window of it fits" path.
  const row = (id: string, at: number) => ({ id, updatedAt: at, title: id });
  const shrunk = {
    puts: { conversations: [row('c1', 1000)] },
    deletes: {},
    cursor: 5555,
    count: 1,
  };
  let calls = 0;
  const client = createSyncTransport({
    batch: {
      puts: { conversations: [row('c1', 1000), row('c2', 2000)] },
      deletes: {},
      cursor: 9999,
      count: 2,
    },
    shrunkBatch: shrunk,
    respond: () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            rev: 5,
            puts: 0,
            deletes: 0,
            persisted: true,
            rejected: { ...ZERO_REJECTED, dropped: 1 },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rev: 6,
          puts: 1,
          deletes: 0,
          persisted: true,
          rejected: ZERO_REJECTED,
        }),
      };
    },
  });

  assert.equal(await client.push(), shrunk.count);
  assert.equal(client.requests.length, 2, 'the refused payload is retried smaller');
  assert.equal(client.meta.get('lastPushAt'), shrunk.cursor);
});

/**
 * Regression (P1-13): a two-entry batch could not be cut at all.
 *
 * `shrinkBatch` took its cut at `stamps[Math.floor(len / 2)]`, which for two
 * entries is the MAXIMUM — so `until` covered the whole batch, the re-collect
 * returned the same entries, `smaller.count === batch.count` and the function
 * reported "nothing to cut". The oversized row was then sent as-is, refused, and
 * sent again on every round; with a 413 that also threw before the pull.
 */
test('a two-entry oversized batch is cut, not declared unsplittable', async () => {
  const bigRow = (id: string, at: number) => ({
    id,
    updatedAt: at,
    title: 'x'.repeat(5 * 1024 * 1024),
  });
  const rows = [bigRow('c1', 1000), bigRow('c2', 2000)];
  const cuts: (number | undefined)[] = [];
  const client = createSyncTransport({
    collect: (_since, collectOptions) => {
      if (collectOptions.until === undefined) {
        return { puts: { conversations: rows }, deletes: {}, cursor: 9999, count: rows.length };
      }
      cuts.push(collectOptions.until);
      const until = Number(collectOptions.until) || 0;
      const kept = rows.filter((row) => row.updatedAt <= until);
      return { puts: { conversations: kept }, deletes: {}, cursor: until, count: kept.length };
    },
    respond: () => ({
      ok: true,
      status: 200,
      json: async () => ({ rev: 5, puts: 1, deletes: 0, persisted: true, rejected: ZERO_REJECTED }),
    }),
  });

  assert.equal(await client.push(), 1, 'only the rows below the cut are pushed');
  assert.deepEqual(cuts, [1000], 'the cut is the LOWER timestamp, so the batch really shrinks');
  assert.ok(!client.bodies[0].includes('"c2"'), 'the row above the cut waits for the next round');
  assert.equal(client.meta.get('lastPushAt'), 1000, 'the cursor stops at the cut');
});

/**
 * Regression (P1-13), the other half: a batch with no timestamp cut available
 * (every row written in the same millisecond) left the client re-sending a
 * payload the server refuses as a whole, forever. Nothing was ever stored, the
 * cursor never moved, and the console warning was the only trace of it.
 */
test('a batch that cannot be cut gives up on its biggest row and pushes the rest', async () => {
  const huge = { id: 'huge', updatedAt: 1000, title: 'x'.repeat(9 * 1024 * 1024) };
  const small = { id: 'small', updatedAt: 1000, title: 'ok' };
  const blocked = new Set<string>();
  const client = createSyncTransport({
    collect: () => {
      const kept = [huge, small].filter((row) => !blocked.has(row.id));
      return { puts: { conversations: kept }, deletes: {}, cursor: 7777, count: kept.length };
    },
    onQuarantine: (entries) => {
      for (const entry of entries as { id: string }[]) blocked.add(entry.id);
    },
    respond: (body) =>
      body.includes('"huge"')
        ? { ok: false, status: 413, json: async () => ({ error: 'sync payload too large' }) }
        : {
            ok: true,
            status: 200,
            json: async () => ({
              rev: 5,
              puts: 1,
              deletes: 0,
              persisted: true,
              rejected: ZERO_REJECTED,
            }),
          },
  });

  assert.equal(await client.push(), 1, 'the rest of the batch is pushed without the huge row');
  // Compared field by field: the entries are built inside the vm realm, so a
  // deep-equal against a test-realm object would fail on the prototype alone.
  assert.deepEqual(
    client.quarantined.map((entry) => {
      const item = entry as { table: string; id: string; at: number; reason: string };
      return `${item.table}:${item.id}:${item.at}:${item.reason}`;
    }),
    ['conversations:huge:1000:dropped'],
    'the row is quarantined by (row, timestamp), so a later edit is sent again'
  );
  assert.equal(client.status().blockedEntries, 1, 'the row is reported, not only logged');
  assert.match(client.warnings.join('\n'), /huge/, 'the console still explains which row it was');
  assert.equal(client.meta.get('lastPushAt'), 7777, 'the cursor advances past what was stored');
  assert.ok(client.bodies[1].includes('"small"'), 'the row that fits still travels');
});

/**
 * Regression (P1-13): a 413 on one oversized row stopped the device from
 * pulling.
 *
 * `push` threw on any non-ok status, and `syncOnce` runs push → pull → push in
 * one try block: the throw skipped the pull entirely. A row that can never be
 * pushed therefore froze this device's *incoming* sync as well — it stopped
 * seeing every other device's changes, on every round, for good.
 */
test('a 413 on a row that cannot be pushed does not stop the device from pulling', async () => {
  const huge = { id: 'huge', updatedAt: 1000, title: 'x'.repeat(9 * 1024 * 1024) };
  let blocked = false;
  const client = createSyncTransport({
    collect: () =>
      blocked
        ? { puts: {}, deletes: {}, cursor: 7777, count: 0 }
        : { puts: { conversations: [huge] }, deletes: {}, cursor: 7777, count: 1 },
    onQuarantine: () => {
      blocked = true;
    },
    respond: (body, url) => {
      if (url.includes('since=')) {
        return { ok: true, status: 200, json: async () => ({ rev: 9, full: false, tables: {} }) };
      }
      return body.includes('"huge"')
        ? { ok: false, status: 413, json: async () => ({ error: 'sync payload too large' }) }
        : {
            ok: true,
            status: 200,
            json: async () => ({
              rev: 9,
              puts: 0,
              deletes: 0,
              persisted: true,
              rejected: ZERO_REJECTED,
            }),
          };
    },
  });

  await client.syncOnce();

  assert.ok(
    client.requests.some((url) => url.includes('since=')),
    'the pull must still run in the same round as a refused push'
  );
  assert.deepEqual(
    client.quarantined.map((entry) => (entry as { id: string }).id),
    ['huge']
  );
  assert.equal(client.status().blockedEntries, 1);
});

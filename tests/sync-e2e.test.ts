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

/** One simulated app instance: IndexedDB + storage.js + sync.js over HTTP. */
function createClient(baseUrl: string) {
  const context: Record<string, unknown> = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    localStorage: new MemoryStorage(),
    navigator: { storage: { estimate: async () => ({ usage: 1, quota: 2 }) } },
    crypto: { randomUUID: () => `id-${Math.random().toString(36).slice(2)}` },
    BroadcastChannel,
    console,
    // Relative /api URLs resolve against the app under test. Rebuild the init
    // in the host realm: bare vm objects lose headers/body across realms.
    fetch: (
      input: unknown,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) =>
      fetch(
        new URL(String(input), baseUrl).toString(),
        init
          ? {
              method: init.method,
              headers: { ...(init.headers ?? {}) },
              body: init.body,
            }
          : undefined
      ),
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(i18nSource, ctx, { filename: i18nUrl.href });
  vm.runInContext(storageSource, ctx, { filename: storageUrl.href });
  vm.runInContext(syncSource, ctx, { filename: syncUrl.href });
  return context as unknown as { HLabsStorage: any; HLabsSync: { syncOnce: () => Promise<void> } };
}

/**
 * Wait until `Date.now()` is strictly past `target`.
 *
 * The sync protocol orders records by real wall-clock timestamps, so a test that
 * needs "this happened after that" has to let the clock actually tick. A fixed
 * sleep would be either flaky (too short) or slow (too long).
 */
async function waitUntilAfter(target: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() <= target) {
    if (Date.now() > deadline) throw new Error('clock did not advance');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test('a late-pushed delete does not destroy an edit made after it (P0-3)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-late-delete-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const web = createClient(baseUrl);
    const desktop = createClient(baseUrl);
    await web.HLabsStorage.init();
    await desktop.HLabsStorage.init();

    const conversation = await web.HLabsStorage.saveConversation({
      title: '原始标题',
      projectId: web.HLabsStorage.DEFAULT_PROJECT_ID,
      messages: [],
    });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    assert.ok(await desktop.HLabsStorage.getConversation(conversation.id));

    // 1. The web tab deletes the conversation while it cannot reach the server.
    //    Its tombstone is stamped with the deletion time (now).
    await web.HLabsStorage.deleteConversation(conversation.id);
    const deletedAt = Date.now();

    // 2. Meanwhile the desktop edits the same conversation — strictly AFTER the
    //    deletion — and syncs. This is the newer state by last-write-wins.
    await waitUntilAfter(deletedAt);
    const desktopCopy = await desktop.HLabsStorage.getConversation(conversation.id);
    await desktop.HLabsStorage.saveConversation({ ...desktopCopy, title: '删除之后的编辑' });
    await desktop.HLabsSync.syncOnce();

    // 3. The web tab finally reconnects and pushes its (now stale) delete.
    //    Before the fix the server replaced the missing timestamp with its own
    //    arrival time, so this delete won and the edit was destroyed for good.
    await web.HLabsSync.syncOnce();

    // 4. Both sides converge on the edit, not on the deletion.
    assert.equal(
      (await desktop.HLabsStorage.getConversation(conversation.id))?.title,
      '删除之后的编辑',
      'the newer edit must survive the late delete on the peer'
    );
    const webAfter = await web.HLabsStorage.getConversation(conversation.id);
    assert.equal(
      webAfter?.title,
      '删除之后的编辑',
      'the deleting client must accept the newer edit it pulled back'
    );

    // 5. Re-syncing must not resurrect the delete from the local tombstone — and
    //    the refused tombstone must not pin the push cursor forever (P0). Before
    //    this, any `stale` count kept the cursor: every round re-sent the same
    //    batch, it grew without bound, and sync eventually died for good.
    await desktop.HLabsSync.syncOnce();
    await web.HLabsSync.syncOnce();
    assert.equal(
      (await desktop.HLabsStorage.getConversation(conversation.id))?.title,
      '删除之后的编辑',
      'a second round must stay converged'
    );
    const cursor = Number(await web.HLabsStorage.getSyncMeta('lastPushAt', 0));
    assert.ok(cursor > deletedAt, 'the refused delete must not pin the push cursor');
    assert.ok(
      (await web.HLabsStorage.listSyncQuarantine()).some((key: string) =>
        key.startsWith(`conversations:${conversation.id}:`)
      ),
      'the refused tombstone is quarantined by (row, timestamp)'
    );
    const afterQuarantine = await web.HLabsStorage.collectSyncChanges(cursor);
    assert.equal(
      (afterQuarantine.deletes.conversations || []).length,
      0,
      'the quarantined tombstone is not collected again'
    );
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a delete that is genuinely newer still propagates end to end', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-real-delete-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const web = createClient(baseUrl);
    const desktop = createClient(baseUrl);
    await web.HLabsStorage.init();
    await desktop.HLabsStorage.init();

    const conversation = await web.HLabsStorage.saveConversation({
      title: '待删除',
      projectId: web.HLabsStorage.DEFAULT_PROJECT_ID,
      messages: [],
    });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();

    await waitUntilAfter(Number(conversation.updatedAt));
    await web.HLabsStorage.deleteConversation(conversation.id);
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();

    assert.equal(
      await desktop.HLabsStorage.getConversation(conversation.id),
      undefined,
      'a delete newer than the last edit must still delete'
    );
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

test('web and desktop clients converge on conversations but not on credentials', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-e2e-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const web = createClient(baseUrl);
    const desktop = createClient(baseUrl);
    await web.HLabsStorage.init();
    await desktop.HLabsStorage.init();

    // Web creates a conversation → desktop pulls it.
    const conversation = await web.HLabsStorage.saveConversation({
      title: '来自网页版',
      projectId: web.HLabsStorage.DEFAULT_PROJECT_ID,
      messages: [{ role: 'user', content: '你好' }],
    });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    const pulled = await desktop.HLabsStorage.getConversation(conversation.id);
    assert.ok(pulled, 'desktop sees the web conversation');
    assert.equal(pulled.title, '来自网页版');

    // Desktop continues the conversation → web sees the update.
    await desktop.HLabsStorage.saveConversation({ ...pulled, title: '桌面版续写' });
    await desktop.HLabsSync.syncOnce();
    await web.HLabsSync.syncOnce();
    assert.equal((await web.HLabsStorage.getConversation(conversation.id)).title, '桌面版续写');

    // Credentials do NOT sync: modelSettings and webSearch carry provider and
    // Tavily API keys, and the shared store is plaintext on disk. Each client
    // configures its own. (This block used to assert the opposite — the leak.)
    await web.HLabsStorage.setSetting('modelSettings', {
      providers: [{ id: 'custom', baseUrl: 'https://example.com/v1', apiKey: 'sk-test' }],
    });
    await web.HLabsStorage.setSetting('webSearch', { enabled: true, apiKey: 'tvly-test' });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    assert.equal(
      await desktop.HLabsStorage.getSetting('modelSettings'),
      null,
      'provider config (with its API key) must not reach the peer'
    );
    assert.equal(
      await desktop.HLabsStorage.getSetting('webSearch'),
      null,
      'Tavily key must not reach the peer'
    );

    // Non-secret settings still converge, so sync itself is not broken.
    await web.HLabsStorage.setSetting('appearance', { theme: 'light' });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    assert.deepEqual(await desktop.HLabsStorage.getSetting('appearance'), { theme: 'light' });

    // Device-local settings stay local.
    await web.HLabsStorage.setSetting('activeConversationId', conversation.id);
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    assert.equal(await desktop.HLabsStorage.getSetting('activeConversationId'), null);

    // Web deletes → desktop loses the conversation.
    await web.HLabsStorage.deleteConversation(conversation.id);
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    assert.equal(await desktop.HLabsStorage.getConversation(conversation.id), undefined);
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a pulled knowledge-base doc is not echoed back (P1: no push-pull loop)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-kb-echo-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const web = createClient(baseUrl);
    const desktop = createClient(baseUrl);
    await web.HLabsStorage.init();
    await desktop.HLabsStorage.init();

    const doc = await web.HLabsStorage.saveKbDoc({
      name: '手册.md',
      status: 'ready',
      chunkCount: 1,
    });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();

    const pulled = await desktop.HLabsStorage.getKbDoc(doc.id);
    assert.ok(pulled, 'the document reaches the peer');
    assert.equal(
      pulled.updatedAt,
      doc.updatedAt,
      'an applied row keeps the timestamp the peer edited it at'
    );

    // Let both cursors pass the fixture rows before measuring.
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();
    const settled = Number(await web.HLabsStorage.getSyncMeta('lastServerRev', 0));
    assert.ok(settled > 0, 'the fixture itself reached the server');

    // Ten idle rounds with no user action on either side. Applying a row used to
    // stamp it with the receiver's own "now", which made it look like a fresh
    // local edit: it was collected and pushed straight back, the peer applied
    // that as newer and pushed its own stamp, and the revision climbed on every
    // round without ever converging.
    for (let round = 0; round < 10; round += 1) {
      await web.HLabsSync.syncOnce();
      await desktop.HLabsSync.syncOnce();
    }
    assert.equal(
      Number(await web.HLabsStorage.getSyncMeta('lastServerRev', 0)),
      settled,
      'ten idle rounds must not push anything'
    );
    assert.equal(
      Number(await desktop.HLabsStorage.getSyncMeta('lastServerRev', 0)),
      settled,
      'the peer must not push anything either'
    );
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Regression (P1-14): a conversation restored from a backup was deleted again by
 * the server's tombstone on the first round after the import.
 *
 * `importAll` kept the row's `updatedAt` from the backup while clearing the
 * local cursors and tombstones, and `syncOnce` always pushes before it pulls.
 * The server still held the tombstone of the deletion that happened after the
 * backup was taken, compared it against the restored (older) timestamp, answered
 * "tombstoned", and the pull that followed applied the delete — the row the user
 * had just restored disappeared, with nothing but a console warning.
 */
test('a conversation restored from a backup survives the tombstones written since', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-restore-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const web = createClient(baseUrl);
    const desktop = createClient(baseUrl);
    await web.HLabsStorage.init();
    await desktop.HLabsStorage.init();

    const conversation = await web.HLabsStorage.saveConversation({
      title: '备份里的会话',
      projectId: web.HLabsStorage.DEFAULT_PROJECT_ID,
      messages: [{ role: 'user', content: '别丢了我' }],
    });
    await web.HLabsSync.syncOnce();
    await desktop.HLabsSync.syncOnce();

    // The user exports a backup on the desktop, then the conversation is deleted
    // on the web side and that deletion reaches the shared store.
    const backup = await desktop.HLabsStorage.exportAll();
    await waitUntilAfter(Number(conversation.updatedAt));
    await web.HLabsStorage.deleteConversation(conversation.id);
    await web.HLabsSync.syncOnce();

    // Restoring the backup brings the conversation back…
    await desktop.HLabsStorage.importAll(backup, { allowOverwrite: true });
    assert.ok(
      await desktop.HLabsStorage.getConversation(conversation.id),
      'the import itself must restore the row'
    );

    // …and one sync round must not take it away again.
    await desktop.HLabsSync.syncOnce();
    assert.ok(
      await desktop.HLabsStorage.getConversation(conversation.id),
      'the restored row must not be eaten by the tombstone that arrived after the backup'
    );

    // The restored copy wins on the device that deleted it too: an import means
    // "this data is the current one".
    await web.HLabsSync.syncOnce();
    assert.equal(
      (await web.HLabsStorage.getConversation(conversation.id))?.title,
      '备份里的会话',
      'the deletion is undone everywhere, which is what restoring a backup means'
    );
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a peer memory with the same text under its own id does not fail the pull', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-memory-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const web = createClient(baseUrl);
    const desktop = createClient(baseUrl);
    await web.HLabsStorage.init();
    await desktop.HLabsStorage.init();

    // Both devices remember the same sentence: same `normalized`, own id each.
    const webMemory = await web.HLabsStorage.saveMemory('记住这句话', null);
    const desktopMemory = await desktop.HLabsStorage.saveMemory('记住这句话', null);
    assert.notEqual(webMemory.id, desktopMemory.id);

    await web.HLabsSync.syncOnce();
    // The put used to collide with the unique `normalized` index, which aborted
    // the whole transaction: the pull threw, `lastServerRev` was never committed,
    // and every round re-pulled the same payload and failed at the same row.
    await desktop.HLabsSync.syncOnce();

    assert.ok(
      Number(await desktop.HLabsStorage.getSyncMeta('lastServerRev', 0)) > 0,
      'the pull must commit the server revision instead of aborting on the index'
    );
    const memories = await desktop.HLabsStorage.listMemories();
    assert.equal(memories.length, 1, 'the sentence keeps one row rather than a duplicate');
    assert.equal(memories[0].normalized, '记住这句话');
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

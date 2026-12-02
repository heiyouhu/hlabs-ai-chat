import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { IDBCursor, IDBFactory, IDBKeyRange, IDBObjectStore, IDBDatabase } from 'fake-indexeddb';

// i18n.js registers window.HLabsI18N and HLabsUtils.t; storage.js references
// them, so preload it into the same context the way index.html loads scripts.
const i18nUrl = new URL('../public/js/i18n.js', import.meta.url);
const i18nSource = await readFile(i18nUrl, 'utf8');
const storageUrl = new URL('../public/storage.js', import.meta.url);
const storageSource = await readFile(storageUrl, 'utf8');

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

function createRepository(
  options: { indexedDB?: unknown; legacy?: Array<Record<string, unknown>> } = {}
) {
  const localStorage = new MemoryStorage();
  if (options.legacy) {
    localStorage.setItem('hlabs_conversations', JSON.stringify(options.legacy));
    localStorage.setItem('hlabs_active_id', String(options.legacy[0]?.id || ''));
  }
  const context: Record<string, unknown> = {
    indexedDB: options.indexedDB || new IDBFactory(),
    // storage.js uses bounded key ranges for the derived message-search index.
    IDBKeyRange,
    localStorage,
    navigator: { storage: { estimate: async () => ({ usage: 2048, quota: 4096 }) } },
    crypto: { randomUUID: () => `id-${Math.random()}` },
    // Node's real BroadcastChannel — multi-tab invalidation broadcasts must be
    // observable from tests (same process, real channel machinery).
    BroadcastChannel,
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(i18nSource, ctx, { filename: i18nUrl.href });
  vm.runInContext(storageSource, ctx, { filename: storageUrl.href });
  return { repository: context.HLabsStorage as any, localStorage };
}

// ── IndexedDB operation counters ──
//
// Several regressions in the repository are invisible to behavioural
// assertions: the store still ends up holding the right rows, it just takes
// hundreds of writes to get there. These counters make the write volume itself
// assertable, and the transaction log proves which stores commit together.
const idbOps = { put: new Map<string, number>(), del: new Map<string, number>() };
const idbTransactions: Array<{ stores: string[]; mode: string }> = [];

function resetIdbOps() {
  idbOps.put.clear();
  idbOps.del.clear();
  idbTransactions.length = 0;
}

function opsOf(store: string) {
  return { put: idbOps.put.get(store) || 0, del: idbOps.del.get(store) || 0 };
}

/**
 * Values that cross the `vm` boundary carry that realm's prototypes, and
 * `assert/strict` compares prototypes: a `{}` built inside storage.js is not
 * deep-equal to a literal here even when the contents match. Round-tripping
 * through JSON compares content, which is what these assertions are about.
 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const originalPut = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: unknown[]) {
  idbOps.put.set(this.name, (idbOps.put.get(this.name) || 0) + 1);
  return (originalPut as (...a: unknown[]) => unknown).apply(this, args);
} as typeof IDBObjectStore.prototype.put;

const originalDelete = IDBObjectStore.prototype.delete;
IDBObjectStore.prototype.delete = function (this: IDBObjectStore, ...args: unknown[]) {
  idbOps.del.set(this.name, (idbOps.del.get(this.name) || 0) + 1);
  return (originalDelete as (...a: unknown[]) => unknown).apply(this, args);
} as typeof IDBObjectStore.prototype.delete;

// A cascade that walks a cursor deletes through the cursor, not the store; both
// paths are the same write and both must be counted. `source` is the store for
// a store cursor but the INDEX for an index cursor, so resolve through it.
const originalCursorDelete = IDBCursor.prototype.delete;
IDBCursor.prototype.delete = function (this: IDBCursor) {
  const source = this.source as unknown as { name: string; objectStore?: IDBObjectStore };
  const store = source.objectStore ?? (source as unknown as IDBObjectStore);
  idbOps.del.set(store.name, (idbOps.del.get(store.name) || 0) + 1);
  return originalCursorDelete.call(this);
};

const originalTransaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (
  this: IDBDatabase,
  storeNames: string | string[],
  mode?: IDBTransactionMode
) {
  idbTransactions.push({
    stores: Array.isArray(storeNames) ? Array.from(storeNames) : [storeNames],
    mode: String(mode || 'readonly'),
  });
  return originalTransaction.call(this, storeNames as string[], mode);
};

/** Open a second connection to inspect/write stores the repository does not expose. */
function openRaw(indexedDB: IDBFactory, version = 11): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('hlabs', version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function rawPut(indexedDB: IDBFactory, store: string, rows: unknown[]) {
  const database = await openRaw(indexedDB);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(store, 'readwrite');
      for (const row of rows) tx.objectStore(store).put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    database.close();
  }
}

async function rawRows(indexedDB: IDBFactory, store: string): Promise<any[]> {
  const database = await openRaw(indexedDB);
  try {
    return await new Promise<any[]>((resolve, reject) => {
      const request = database.transaction(store, 'readonly').objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
}

test('IndexedDB repository supports project, conversation and run CRUD', async () => {
  const { repository } = createRepository();
  await repository.init();
  const project = await repository.saveProject({
    name: '测试项目',
    instructions: '保持简洁',
    defaultModelId: 'deepseek',
    compareModelIds: ['deepseek', 'hy3'],
  });
  const conversation = await repository.saveConversation({
    id: 'conversation-1',
    projectId: project.id,
    title: '测试会话',
    messages: [],
  });
  await repository.saveRun({
    id: 'run-1',
    conversationId: conversation.id,
    modelId: 'deepseek',
    compareGroupId: 'group-1',
    status: 'completed',
    durationMs: 12,
  });

  assert.equal(
    (await repository.listProjects()).some((item: any) => item.id === project.id),
    true
  );
  assert.equal((await repository.listConversations(project.id)).length, 1);
  assert.equal((await repository.listRuns(conversation.id))[0].durationMs, 12);

  await repository.deleteProject(project.id);
  assert.equal(
    (await repository.getConversation(conversation.id)).projectId,
    repository.DEFAULT_PROJECT_ID
  );
  await repository.deleteConversation(conversation.id);
  assert.equal(await repository.getConversation(conversation.id), undefined);
  assert.equal((await repository.listRuns(conversation.id)).length, 0);
});

test('legacy migration verifies records before cleaning localStorage', async () => {
  const legacy = [{ id: 'legacy-1', title: '旧会话', messages: [], createdAt: 10 }];
  const { repository, localStorage } = createRepository({ legacy });
  const result = await repository.init();

  assert.deepEqual(JSON.parse(JSON.stringify(result.migration)), { migrated: true, count: 1 });
  assert.equal(
    (await repository.getConversation('legacy-1')).projectId,
    repository.DEFAULT_PROJECT_ID
  );
  assert.equal(localStorage.getItem('hlabs_conversations'), null);
  assert.equal(localStorage.getItem('hlabs_active_id'), null);
});

test('failed IndexedDB startup retains legacy localStorage data', async () => {
  const failure = new Error('storage unavailable');
  const indexedDB = {
    open() {
      const request: Record<string, unknown> = { error: failure };
      queueMicrotask(() => (request.onerror as (() => void) | undefined)?.());
      return request;
    },
  };
  const legacy = [{ id: 'legacy-retained', title: '保留', messages: [] }];
  const { repository, localStorage } = createRepository({ indexedDB, legacy });

  await assert.rejects(repository.init(), /storage unavailable/);
  assert.notEqual(localStorage.getItem('hlabs_conversations'), null);
});

test('saveProject normalizes the folder system prompt and bound documents', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveProject({
    name: '合同法',
    instructions: '  只讨论合同法  ',
    // Duplicates, blanks and non-strings all reach storage from the UI and from
    // a synced peer, so the repository — not the caller — owns the cleanup.
    kbDocIds: ['doc-a', 'doc-a', '', '  ', 42, null, 'doc-b'],
  });
  assert.equal(saved.instructions, '  只讨论合同法  ');
  assert.deepEqual([...saved.kbDocIds], ['doc-a', 'doc-b']);
  const reread = await repository.getProject(saved.id);
  assert.deepEqual([...reread.kbDocIds], ['doc-a', 'doc-b']);

  // A project saved without the field must not inherit a stale one.
  const cleared = await repository.saveProject({ ...reread, kbDocIds: [] });
  assert.deepEqual([...cleared.kbDocIds], []);
});

test('the default project starts with an empty document binding', async () => {
  const { repository } = createRepository();
  await repository.init();
  const projects = await repository.listProjects();
  const fallback = projects.find((p: any) => p.id === repository.DEFAULT_PROJECT_ID);
  assert.deepEqual([...(fallback as any).kbDocIds], []);
  assert.equal((fallback as any).instructions, '');
});

test('project context survives a backup round-trip and is clamped on import', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveProject({
    id: 'proj-1',
    name: '研究',
    instructions: '引用要给出处',
    kbDocIds: ['doc-a'],
  });
  const backup = await repository.exportAll();
  await repository.clearAll();
  await repository.importAll(backup);
  const restored = await repository.getProject('proj-1');
  assert.equal(restored.instructions, '引用要给出处');
  assert.deepEqual([...restored.kbDocIds], ['doc-a']);
});

test('importAll clamps hostile project rows instead of trusting the payload', async () => {
  const { repository } = createRepository();
  await repository.init();
  const at = Date.now() - 60_000;
  const beforeImport = Date.now();
  await repository.importAll({
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [
      {
        id: 'evil',
        name: 'x'.repeat(5000),
        instructions: 'y'.repeat(50_000),
        kbDocIds: [...Array(200).keys()].map((i) => `doc-${i}`),
        updatedAt: at,
      },
    ],
  });
  const imported = await repository.getProject('evil');
  assert.equal(imported.name.length, 80);
  assert.equal(imported.instructions.length, 10_000);
  assert.equal(imported.kbDocIds.length, 50);
  // The row is stamped with the import time, not the backup's: keeping the old
  // timestamp let a tombstone written since the backup delete the restored row
  // on the very next round (see importAll).
  assert.ok(
    imported.updatedAt >= beforeImport && imported.updatedAt <= Date.now(),
    `the imported row must carry the import time, got ${imported.updatedAt} (backup: ${at})`
  );
});

test('backup import/export excludes secrets and clearAll keeps the default project', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.setSetting('apiKey', 'must-not-export');
  await repository.saveConversation({ id: 'backup-1', title: '备份', messages: [] });
  const backup = await repository.exportAll();
  assert.equal(JSON.stringify(backup).includes('must-not-export'), false);

  await repository.clearAll();
  assert.equal((await repository.listConversations()).length, 0);
  assert.equal((await repository.listProjects()).length, 1);
  await repository.importAll(backup);
  assert.equal((await repository.listConversations()).length, 1);
});

test('backup export strips API keys nested inside custom provider settings', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.setSetting('modelSettings', {
    disabledModels: [],
    customProviders: [
      {
        id: 'p1',
        name: '供应商',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-super-secret-value',
        models: [{ id: 'm1', displayName: 'M1' }],
      },
    ],
  });
  const backup = await repository.exportAll();
  const serialized = JSON.stringify(backup);
  assert.equal(serialized.includes('sk-super-secret-value'), false);
  // Non-secret provider fields survive so restores keep the configuration shape.
  assert.equal(serialized.includes('https://api.example.com/v1'), true);
});

test('backup export redacts pasted third-party credentials inside setting values', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.setSetting('userNotes', {
    text: 'my token ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD and aws AKIAIOSFODNN7EXAMPLE',
  });
  const backup = await repository.exportAll();
  const serialized = JSON.stringify(backup);
  assert.equal(serialized.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD'), false);
  assert.equal(serialized.includes('AKIAIOSFODNN7EXAMPLE'), false);
});

test('memory CRUD deduplicates and persists local memories', async () => {
  const { repository } = createRepository();
  await repository.init();
  const first = await repository.saveMemory('我喜欢简洁的回答', 'conversation-1');
  await repository.saveMemory('我喜欢简洁的回答', 'conversation-2');
  assert.equal((await repository.listMemories()).length, 1);
  await repository.deleteMemory(first.id);
  assert.equal((await repository.listMemories()).length, 0);
});

test('v2 upgrade removes knowledge stores and creates memories', async () => {
  const indexedDB = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('hlabs', 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      database
        .createObjectStore('projects', { keyPath: 'id' })
        .createIndex('updatedAt', 'updatedAt');
      const conversations = database.createObjectStore('conversations', { keyPath: 'id' });
      conversations.createIndex('projectId', 'projectId');
      conversations.createIndex('updatedAt', 'updatedAt');
      const runs = database.createObjectStore('runs', { keyPath: 'id' });
      runs.createIndex('conversationId', 'conversationId');
      runs.createIndex('compareGroupId', 'compareGroupId');
      runs.createIndex('createdAt', 'createdAt');
      database.createObjectStore('settings', { keyPath: 'key' });
      database.createObjectStore('knowledgeFiles', { keyPath: 'id' });
      database.createObjectStore('knowledgeChunks', { keyPath: 'id' });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
  const { repository } = createRepository({ indexedDB });
  await repository.init();
  await repository.saveMemory('升级后的记忆', 'conversation-1');
  assert.equal((await repository.listMemories()).length, 1);
  assert.equal(repository.DB_VERSION, 11);
});

test('v2 backup includes memories', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveMemory('用户偏好中文回答', 'conversation-1');
  const backup = await repository.exportAll();
  assert.equal(backup.formatVersion, 2);
  assert.equal(backup.memories[0].content, '用户偏好中文回答');
});

test('v1 backups remain importable', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.importAll({
    format: 'hlabs-backup',
    formatVersion: 1,
    projects: [],
    runs: [],
    settings: [],
    conversations: [{ id: 'v1-conv', title: '旧备份', messages: [] }],
  });
  assert.equal((await repository.getConversation('v1-conv')).title, '旧备份');
});

test('clearAll wipes legacy localStorage keys', async () => {
  const { repository, localStorage } = createRepository();
  await repository.init();
  localStorage.setItem('hlabs_agent_remote_token', 'secret-token');
  await repository.clearAll();
  assert.equal(localStorage.getItem('hlabs_agent_remote_token'), null);
});

test('importAll dedupes memories by normalized content instead of aborting', async () => {
  const { repository } = createRepository();
  await repository.init();
  const backup = {
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [],
    conversations: [],
    runs: [],
    settings: [],
    memories: [
      { id: 'm1', content: 'Alpha beta', normalized: 'alpha beta', createdAt: 1, updatedAt: 1 },
      { id: 'm2', content: 'ALPHA BETA', normalized: 'alpha beta', createdAt: 2, updatedAt: 2 },
    ],
  };
  await repository.importAll(backup); // must not throw on unique-index conflict
  const list = await repository.listMemories();
  assert.equal(list.length, 1); // one survives
});

// Regression: importAll used to await an IndexedDB index get() inside the
// active readwrite transaction; per spec the transaction can auto-commit while
// the await yields, making later put() calls throw InvalidStateError (or
// aborting the import). The dedupe lookup now happens in a readonly
// transaction before the import transaction opens, so the memory loop runs
// fully synchronously inside it.
test('importAll dedupes memories without awaiting inside the readwrite transaction', async () => {
  const { repository } = createRepository();
  await repository.init();
  const seeded = await repository.saveMemory('Alpha  beta', 'seed-conv'); // normalized: 'alpha beta'
  const backup = {
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [],
    conversations: [],
    runs: [],
    settings: [],
    memories: [
      // Case/whitespace variants of the seeded memory — same normalized key.
      { id: 'm1', content: 'ALPHA beta', createdAt: 1, updatedAt: 1 },
      { id: 'm2', content: 'alpha   Beta', createdAt: 2, updatedAt: 2 },
      // A distinct memory that must survive on its own.
      { id: 'm3', content: 'Gamma delta', createdAt: 3, updatedAt: 3 },
    ],
  };
  await repository.importAll(backup); // must not throw
  const list = await repository.listMemories();
  assert.equal(list.length, 2); // deduped: seeded norm + distinct entry
  const reused = list.find((m: any) => m.normalized === 'alpha beta');
  assert.equal(reused.id, seeded.id); // same norm reuses the existing record id
  assert.ok(list.some((m: any) => m.id === 'm3' && m.normalized === 'gamma delta'));
});

test('importAll keeps existing provider apiKeys when backup stripped them', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.setSetting('modelSettings', {
    disabledModels: [],
    customProviders: [
      { id: 'p1', name: 'Local', baseUrl: 'http://127.0.0.1:11434', apiKey: 'keep-me', models: [] },
    ],
  });
  await repository.importAll({
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [],
    conversations: [],
    runs: [],
    memories: [],
    settings: [
      {
        key: 'modelSettings',
        value: {
          disabledModels: [],
          customProviders: [
            { id: 'p1', name: 'Local', baseUrl: 'http://127.0.0.1:11434', models: [] },
          ],
        },
      },
    ],
  });
  const settings = await repository.getSetting('modelSettings');
  assert.equal(settings.customProviders[0].apiKey, 'keep-me');
});

// ── Knowledge base (kbDocs / kbChunks / kbVectors) ──

test('v9 upgrade creates kb stores and conversations normalize mountedDocIds', async () => {
  const indexedDB = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('hlabs', 6);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('projects', { keyPath: 'id' });
      database.createObjectStore('conversations', { keyPath: 'id' });
      database.createObjectStore('runs', { keyPath: 'id' });
      database.createObjectStore('settings', { keyPath: 'key' });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
  const { repository } = createRepository({ indexedDB });
  await repository.init();
  assert.equal(repository.DB_VERSION, 11);
  const conversation = await repository.saveConversation({
    id: 'c-kb',
    title: 't',
    messages: [],
  });
  assert.deepEqual(Array.from(conversation.mountedDocIds), []);
  //kbDocs 可写即证明三个新 store 已随 v9 建立
  assert.ok(await repository.saveKbDoc({ name: '升级后文档', status: 'ready' }));
});

test('kb doc CRUD cascades to chunks and vectors', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({
    name: '手册.pdf',
    mimeType: 'application/pdf',
    size: 10,
    hash: 'hash-1',
    status: 'ready',
    chunkCount: 2,
  });
  const records = await repository.replaceKbChunks(doc.id, ['第一块文本', '第二块文本']);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record: any) => record.ord),
    [0, 1]
  );
  await repository.putKbVectors([
    { id: records[0].id, vector: new Float32Array([0.1, 0.2]) },
    { id: records[1].id, vector: new Float32Array([0.3, 0.4]) },
  ]);
  const chunks = await repository.listKbChunksByDoc(doc.id);
  assert.equal(chunks.length, 2);
  const vectors = await repository.listKbVectorsByDoc(chunks.map((c: any) => c.id));
  assert.equal(vectors.length, 2);

  // Re-chunking drops the stale vectors along with the old chunk ids.
  await repository.replaceKbChunks(doc.id, ['替换后的块']);
  const chunksAfter = await repository.listKbChunksByDoc(doc.id);
  assert.equal(chunksAfter.length, 1);
  assert.equal((await repository.listKbVectorsByDoc(chunks.map((c: any) => c.id))).length, 0);

  // Deleting the doc cascades to chunks and vectors.
  await repository.deleteKbDoc(doc.id);
  assert.equal(await repository.getKbDoc(doc.id), undefined);
  assert.equal((await repository.listKbChunksByDoc(doc.id)).length, 0);
});

test('exportAll includes kb docs and chunk text but never vectors', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({ name: 'a.md', status: 'ready', chunkCount: 1 });
  const records = await repository.replaceKbChunks(doc.id, ['知识库正文']);
  await repository.putKbVectors([{ id: records[0].id, vector: new Float32Array([1, 2, 3]) }]);

  const backup = await repository.exportAll();
  assert.equal(backup.formatVersion, 2);
  assert.equal(backup.kbDocs.length, 1);
  assert.equal(backup.kbChunks[0].text, '知识库正文');
  assert.equal('kbVectors' in backup, false);

  // Re-import into an empty library restores text but no vectors (re-index needed).
  const fresh = createRepository();
  await fresh.repository.init();
  await fresh.repository.importAll(backup);
  assert.equal((await fresh.repository.listKbDocs()).length, 1);
  assert.equal((await fresh.repository.listKbChunksByDoc(doc.id)).length, 1);
  assert.equal((await fresh.repository.listKbVectorsByDoc([records[0].id])).length, 0);
});

test('clearAll wipes the kb stores too', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({ name: 'x.md', status: 'ready', chunkCount: 1 });
  await repository.replaceKbChunks(doc.id, ['chunk']);
  await repository.clearAll();
  assert.deepEqual(await repository.listKbDocs(), []);
  assert.deepEqual(await repository.listKbChunksByDoc(doc.id), []);
});

test('normalizeInterruptedKbDocs flips stuck indexing docs to error', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveKbDoc({ name: '卡死文档', status: 'indexing' });
  await repository.saveKbDoc({ name: '正常文档', status: 'ready', chunkCount: 1 });
  const fixed = await repository.normalizeInterruptedKbDocs();
  assert.equal(fixed, 1);
  const docs = await repository.listKbDocs();
  const stuck = docs.find((d: any) => d.name === '卡死文档');
  assert.equal(stuck.status, 'error');
  assert.equal(stuck.error, 'indexing interrupted');
  assert.equal(docs.find((d: any) => d.name === '正常文档').status, 'ready');
  // Running recovery again is a no-op.
  assert.equal(await repository.normalizeInterruptedKbDocs(), 0);
});

test('clearKbVectorsByDoc drops every vector without touching chunks', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({ name: '重嵌.pdf', status: 'ready', chunkCount: 2 });
  const records = await repository.replaceKbChunks(doc.id, ['块一', '块二']);
  await repository.putKbVectors([
    { id: records[0].id, vector: new Float32Array([1]) },
    { id: records[1].id, vector: new Float32Array([2]) },
  ]);
  await repository.clearKbVectorsByDoc(doc.id);
  const remaining = await repository.listKbVectorsByDoc(records.map((r: any) => r.id));
  assert.equal(remaining.length, 0);
  assert.equal((await repository.listKbChunksByDoc(doc.id)).length, 2);
});

test('exportAll strips apiKey keys from nested modelSettings', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.setSetting('modelSettings', {
    customProviders: [
      { id: 'p1', name: 'Secret Provider', baseUrl: 'https://x.test/v1', apiKey: 'sk-secret-123' },
    ],
  });
  const backup = await repository.exportAll();
  assert.equal(JSON.stringify(backup).includes('sk-secret-123'), false);
});

test('exportAll strips the webSearch Tavily key (stored secret)', async () => {
  const { repository } = createRepository();
  await repository.init();
  // 联网搜索保存的密钥与其他凭据同规则：备份里不得出现明文。
  await repository.setSetting('webSearch', {
    enabled: true,
    mode: 'always',
    apiKey: 'tvly-secret-abc12345',
  });
  const backup = await repository.exportAll();
  const serialized = JSON.stringify(backup);
  assert.equal(serialized.includes('tvly-secret-abc12345'), false);
  const entry = (backup.settings || []).find((item: any) => item?.key === 'webSearch');
  assert.ok(entry, 'webSearch setting itself should still be exported');
  assert.equal(entry.value?.mode, 'always');
  assert.equal(entry.value?.apiKey, undefined);
});

test('storage writes broadcast cross-tab invalidation carrying the tab id', async () => {
  const { repository } = createRepository();
  await repository.init();
  const channel = new BroadcastChannel('hlabs-sync');
  const events: any[] = [];
  channel.addEventListener('message', (ev: MessageEvent) => events.push(ev.data));
  try {
    const conv = await repository.saveConversation({ id: 'c-sync', title: 't', messages: [] });
    await repository.deleteConversation(conv.id);
    await repository.saveMemory('remember this', null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      events.map((e) => e.topic),
      ['conversation', 'conversation', 'memory']
    );
    assert.equal(events[0].id, 'c-sync');
    // tabId lets app.js ignore this tab's own broadcasts.
    assert.equal(events[0].tabId, repository.tabId);
    assert.equal(events[1].id, 'c-sync');
  } finally {
    channel.close();
  }
});

test('optimistic lock refuses a stale write instead of clobbering the newer one', async () => {
  const { repository } = createRepository();
  await repository.init();
  const first = await repository.saveConversation({ id: 'c-rev', title: 'v1', messages: [] });
  assert.equal(first.rev, 1);

  // Another tab saves on top of rev 1 → rev 2.
  const second = await repository.saveConversation(
    { id: 'c-rev', title: 'v2', messages: [], rev: 1 },
    { baseRev: 1 }
  );
  assert.equal(second.rev, 2);

  // This tab still believes it is on rev 1: its flush must not overwrite v2.
  const stale = await repository.saveConversation(
    { id: 'c-rev', title: 'stale', messages: [], rev: 1 },
    { baseRev: 1 }
  );
  assert.equal(stale.conflict, true);
  assert.equal(stale.rev, 2);
  const stored = await repository.getConversation('c-rev');
  assert.equal(stored.title, 'v2');
});

test('optimistic lock stops a stale flush from resurrecting a deleted conversation', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({ id: 'c-del', title: 't', messages: [] });
  await repository.deleteConversation('c-del');
  const revived = await repository.saveConversation(
    { id: 'c-del', title: 't', messages: [], rev: 1 },
    { baseRev: 1 }
  );
  assert.equal(revived.conflict, true);
  assert.ok(!(await repository.getConversation('c-del')), 'conversation stays deleted');
});

// ── Sidebar header write-back (P0: a rename used to wipe the conversation) ──

test('a header-shaped rename keeps the stored messages and carries rev', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'c-header',
    title: '原始标题',
    messages: [
      { role: 'user', content: '第一句' },
      { role: 'assistant', content: '第二句' },
    ],
  });

  // The sidebar holds header rows (title + counters, no messages) and writes a
  // rename back through saveConversation — the exact shape that used to replace
  // the whole conversation with an empty message list.
  const [header] = await repository.listConversationHeaders(null, 10, 0);
  assert.equal(header.id, saved.id);
  assert.equal(header.messageCount, 2);
  assert.equal(header.rev, saved.rev, 'the sidebar row carries the revision it was derived from');

  await repository.saveConversation({ ...header, title: '改名之后' }, { baseRev: header.rev });

  const stored = await repository.getConversation(saved.id);
  assert.equal(stored.title, '改名之后');
  assert.equal(stored.messages.length, 2, 'the rename must not clear the messages');
  assert.equal(stored.rev, saved.rev + 1);

  const [after] = await repository.listConversationHeaders(null, 10, 0);
  assert.equal(after.rev, saved.rev + 1, 'the header row moves with the conversation row');
  assert.equal(after.messageCount, 2);

  // A row from an older build carries no revision to check against; the write
  // still may not remove the message list.
  await repository.saveConversation({ ...header, title: '再次改名' });
  const again = await repository.getConversation(saved.id);
  assert.equal(again.title, '再次改名');
  assert.equal(again.messages.length, 2);
});

test('a header-shaped write cannot resurrect a deleted conversation', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({
    id: 'c-gone',
    title: '待删',
    messages: [{ role: 'user', content: '正文' }],
  });
  await repository.deleteConversation('c-gone');

  // Without a baseRev the existence check has to hold on its own: otherwise a
  // stale sidebar row restores the conversation as an empty shell, and every
  // peer pulls that shell as the truth.
  const result = await repository.saveConversation({
    id: 'c-gone',
    title: '改名',
    projectId: repository.DEFAULT_PROJECT_ID,
    messageCount: 1,
  });
  assert.equal(result.conflict, true);
  assert.equal(await repository.getConversation('c-gone'), undefined);
});

test('a header rebuilt from an existing conversation carries its rev', async () => {
  const indexedDB = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('hlabs', 6);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('projects', { keyPath: 'id' });
      database.createObjectStore('conversations', { keyPath: 'id' });
      database.createObjectStore('runs', { keyPath: 'id' });
      database.createObjectStore('settings', { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const database = request.result;
      const tx = database.transaction('conversations', 'readwrite');
      tx.objectStore('conversations').put({
        id: 'c-repair',
        title: '旧库会话',
        projectId: 'default-project',
        messages: [{ role: 'user', content: '旧正文' }],
        createdAt: 1,
        updatedAt: 2,
        rev: 4,
      });
      tx.oncomplete = () => {
        database.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    request.onerror = () => reject(request.error);
  });

  const { repository } = createRepository({ indexedDB });
  await repository.init();

  // The upgrade creates an empty conversationHeaders table, so init() rebuilds
  // the row from the conversation. A rebuilt row without a revision would put
  // the sidebar straight back on a lockless full-row write.
  const [header] = await repository.listConversationHeaders(null, 10, 0);
  assert.equal(header.id, 'c-repair');
  assert.equal(header.rev, 4);
});

test('purgeWorkConversations runs once and the flag skips later boots', async () => {
  const { repository, localStorage } = createRepository();
  await repository.init();
  // v2: the first purge had no messageSearch cascade; the bumped flag reruns
  // the pass once per device so its ghosts get swept too.
  assert.equal(localStorage.getItem('hlabs_purge_work_done_v2'), '1');
});

test('importAll resets kb vector markers (no stale embeddingModel without vectors)', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({
    name: '向量文档.md',
    status: 'ready',
    chunkCount: 1,
    embeddingModel: 'old-model',
    dims: 1536,
  });
  const records = await repository.replaceKbChunks(doc.id, ['正文']);
  await repository.putKbVectors([{ id: records[0].id, vector: new Float32Array([1, 2]) }]);
  const backup = await repository.exportAll();

  const fresh = createRepository();
  await fresh.repository.init();
  await fresh.repository.importAll(backup);
  const imported = (await fresh.repository.listKbDocs())[0];
  // Text chunks survive (BM25 works) but the vector markers are gone — the
  // doc must not claim a vector model it no longer has vectors for.
  assert.equal(imported.embeddingModel, '');
  assert.equal(imported.dims, 0);
  assert.equal(imported.status, 'ready');
});

/**
 * Regression (P1-14): `importAll` kept the `updatedAt` a row had in the backup.
 * The shared store still holds the tombstones of everything deleted after that
 * backup was taken, and a sync round always pushes before it pulls — so the
 * restored row lost its last-write-wins comparison, the server answered
 * "tombstoned", and the pull that followed deleted it again. The conversation
 * the user had just restored vanished with nothing but a console warning.
 *
 * Every restored row is now stamped with the import time. That is also what
 * "restore this backup" means: the imported copy is the current one, so a row
 * the other device has edited since the backup is overwritten by it.
 */
test('importAll stamps every restored row with the import time', async () => {
  const indexedDB = new IDBFactory();
  const { repository } = createRepository({ indexedDB });
  await repository.init();
  const longAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const beforeImport = Date.now();
  await repository.importAll({
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [{ id: 'p1', name: '项目', updatedAt: longAgo }],
    conversations: [
      { id: 'c1', title: '会话', messages: [], createdAt: longAgo, updatedAt: longAgo },
    ],
    kbDocs: [{ id: 'd1', name: 'doc.md', text: '正文', updatedAt: longAgo }],
    kbChunks: [{ id: 'ch1', docId: 'd1', ord: 0, text: '正文', updatedAt: longAgo }],
    memories: [
      { id: 'm1', content: '记住我', normalized: '记住我', createdAt: longAgo, updatedAt: longAgo },
    ],
    settings: [{ key: 'appearance', value: { theme: 'dark' }, updatedAt: longAgo }],
    runs: [],
  });

  const settingRow = (await rawRows(indexedDB, 'settings')).find((row) => row.key === 'appearance');
  const stamps: Array<[string, number]> = [
    ['projects', (await repository.getProject('p1')).updatedAt],
    ['conversations', (await repository.getConversation('c1')).updatedAt],
    ['conversationHeaders', (await rawRows(indexedDB, 'conversationHeaders'))[0].updatedAt],
    ['kbDocs', (await repository.getKbDoc('d1')).updatedAt],
    ['kbChunks', (await repository.listKbChunksByDoc('d1'))[0].updatedAt],
    ['memories', (await repository.listMemories())[0].updatedAt],
    ['settings', settingRow.updatedAt],
  ];
  for (const [table, stamp] of stamps) {
    assert.ok(
      stamp >= beforeImport && stamp <= Date.now(),
      `${table}: a restored row must carry the import time, got ${stamp} (backup: ${longAgo})`
    );
  }
  // `createdAt` still says when the row was really created — only the LWW stamp
  // is rewritten.
  assert.equal((await repository.getConversation('c1')).createdAt, longAgo);
});

// ── Cross-conversation message search (v11 derived index) ──
test('searchMessages finds text inside message bodies, newest conversation first', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({
    id: 'old',
    title: '旧会话',
    messages: [{ role: 'user', content: '我们讨论过番茄种植' }],
  });
  // saveConversation stamps Date.now(), so two writes in the same millisecond
  // share an updatedAt and their relative order is arbitrary. Separate them.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await repository.saveConversation({
    id: 'new',
    title: '新会话',
    messages: [{ role: 'assistant', content: '番茄需要充足日照' }],
  });

  const hits = await repository.searchMessages('番茄');
  assert.deepEqual(
    Array.from(hits, (hit: any) => hit.conversationId),
    ['new', 'old']
  );
  assert.match(hits[0].hits[0].text, /番茄需要充足日照/);
  assert.equal(hits[0].hits[0].role, 'assistant');
  // Titles are not the index's job — it only mirrors message text.
  assert.equal((await repository.searchMessages('旧会话')).length, 0);
});

test('the search index follows edits, shrinkage and deletion', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'c1',
    title: 't',
    messages: [
      { role: 'user', content: '第一句 关键词' },
      { role: 'user', content: '第二句' },
      { role: 'user', content: '第三句' },
    ],
  });
  assert.equal((await repository.searchMessages('关键词')).length, 1);

  // Shrinking must not leave the removed messages searchable: the index is
  // keyed by message position, so an orphaned row would be a stale hit.
  await repository.saveConversation({
    ...saved,
    messages: [{ role: 'user', content: '只剩一句' }],
  });
  assert.equal((await repository.searchMessages('关键词')).length, 0);
  assert.equal((await repository.searchMessages('只剩一句')).length, 1);

  await repository.deleteConversation('c1');
  assert.equal((await repository.searchMessages('只剩一句')).length, 0);
});

test('searchMessages scopes to a project and reports one entry per conversation', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({
    id: 'in-a',
    projectId: 'proj-a',
    title: 'A',
    messages: [{ role: 'user', content: '共同关键词 甲' }],
  });
  await repository.saveConversation({
    id: 'in-b',
    projectId: 'proj-b',
    title: 'B',
    messages: [{ role: 'user', content: '共同关键词 乙' }],
  });

  const all = await repository.searchMessages('共同关键词');
  assert.equal(all.length, 2);
  const scoped = await repository.searchMessages('共同关键词', { projectId: 'proj-a' });
  assert.deepEqual(
    Array.from(scoped, (hit: any) => hit.conversationId),
    ['in-a']
  );

  // Several matching messages in one conversation collapse into one result.
  await repository.saveConversation({
    id: 'in-a',
    projectId: 'proj-a',
    title: 'A',
    messages: [
      { role: 'user', content: '共同关键词 一' },
      { role: 'assistant', content: '共同关键词 二' },
    ],
  });
  const collapsed = await repository.searchMessages('共同关键词', { projectId: 'proj-a' });
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].hits.length, 2);
});

test('a restored backup is searchable, and a full reset clears the index', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({
    id: 'c-backup',
    title: '备份会话',
    messages: [{ role: 'user', content: '需要被检索的正文' }],
  });
  const backup = await repository.exportAll();
  // The index is derived data: it must never bloat a backup. Assert on the store
  // itself — a substring check would also match the unrelated
  // `messageSearchBackfilled` bookkeeping setting.
  assert.equal((backup as any).messageSearch, undefined);
  assert.equal(Array.isArray(backup.conversations), true);

  await repository.clearAll();
  assert.equal((await repository.searchMessages('需要被检索的正文')).length, 0);

  await repository.importAll(backup);
  const restored = await repository.searchMessages('需要被检索的正文');
  assert.deepEqual(
    Array.from(restored, (hit: any) => hit.conversationId),
    ['c-backup']
  );
});

test('opening a pre-v11 database backfills the message search index', async () => {
  const indexedDB = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('hlabs', 10);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('projects', { keyPath: 'id' });
      const conversations = database.createObjectStore('conversations', { keyPath: 'id' });
      conversations.createIndex('updatedAt', 'updatedAt');
      database.createObjectStore('runs', { keyPath: 'id' });
      database.createObjectStore('settings', { keyPath: 'key' });
      conversations.put({
        id: 'legacy-conv',
        projectId: 'default-project',
        title: '升级前的会话',
        messages: [{ role: 'user', content: '升级前写下的正文' }],
        createdAt: 1,
        updatedAt: 1,
      });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });

  const { repository } = createRepository({ indexedDB });
  await repository.init();
  const hits = await repository.searchMessages('升级前写下的正文');
  assert.deepEqual(
    Array.from(hits, (hit: any) => hit.conversationId),
    ['legacy-conv']
  );
  // The backfill is one-shot; a second boot must not rescan.
  assert.equal(await repository.getSetting('messageSearchBackfilled'), true);
});

test('search results carry the conversation title so off-page hits render honestly', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'titled',
    title: '最初的标题',
    messages: [{ role: 'user', content: '可检索的正文' }],
  });
  const first = await repository.searchMessages('可检索的正文');
  assert.equal(first[0].title, '最初的标题');

  // A rename rewrites every index row for the conversation, so a stale title
  // cannot linger in search results.
  await repository.saveConversation({ ...saved, title: '改名之后' });
  const renamed = await repository.searchMessages('可检索的正文');
  assert.equal(renamed[0].title, '改名之后');
});

// ── Write-volume regressions ──
//
// saveConversation runs on the debounced persist path — once per streamed
// answer, i.e. the hot path of the whole app. Anything that scales with the
// conversation length turns "chat for an hour" into "every reply is slower
// than the last one".

const bulkMessages = (count: number, tag = '正文') =>
  Array.from({ length: count }, (_, i) => ({ role: 'user', content: `${tag}-${i}` }));

test('appending one message only rewrites the search rows it changed', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'incremental',
    title: 't',
    messages: bulkMessages(500),
  });

  resetIdbOps();
  await repository.saveConversation({
    ...saved,
    messages: [...saved.messages, { role: 'assistant', content: '新增的一条 尾注' }],
  });

  const { put, del } = opsOf('messageSearch');
  assert.ok(put <= 4, `appending one message must touch a handful of rows, got ${put} puts`);
  assert.equal(del, 0, `an append deletes nothing from the index, got ${del} deletes`);
  // Volume must not have bought correctness: old and new text both stay findable.
  assert.equal((await repository.searchMessages('尾注')).length, 1);
  assert.equal((await repository.searchMessages('正文-499')).length, 1);
});

test('a save whose messages did not change writes no search rows', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'unchanged',
    title: 't',
    messages: bulkMessages(500),
  });

  resetIdbOps();
  await repository.saveConversation({
    ...saved,
    messages: saved.messages.map((message: any) => ({ ...message })),
  });

  assert.deepEqual(opsOf('messageSearch'), { put: 0, del: 0 });
});

test('an edited message rewrites its own row and drops its old text', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'edited',
    title: 't',
    messages: [
      { role: 'user', content: '第一句' },
      { role: 'user', content: '第二句 旧关键词' },
      { role: 'user', content: '第三句' },
    ],
  });

  resetIdbOps();
  const edited = await repository.saveConversation({
    ...saved,
    messages: saved.messages.map((message: any, index: number) =>
      index === 1 ? { ...message, content: '改写后 新关键词' } : message
    ),
  });
  assert.deepEqual(opsOf('messageSearch'), { put: 1, del: 0 });
  assert.equal((await repository.searchMessages('旧关键词')).length, 0);
  assert.equal((await repository.searchMessages('新关键词')).length, 1);

  // The role is denormalized into the row as well, so a role change is a change.
  // Built on `edited` (not `saved`): the second save must differ from what is
  // stored now, otherwise it would also revert the text edited above.
  resetIdbOps();
  await repository.saveConversation({
    ...edited,
    messages: edited.messages.map((message: any, index: number) =>
      index === 2 ? { ...message, role: 'assistant' } : message
    ),
  });
  assert.equal(opsOf('messageSearch').put, 1);
  assert.equal((await repository.searchMessages('第三句'))[0].hits[0].role, 'assistant');
});

test('moving a conversation to another folder re-scopes its search rows', async () => {
  const { repository } = createRepository();
  await repository.init();
  const saved = await repository.saveConversation({
    id: 'moved',
    projectId: 'proj-a',
    title: 't',
    messages: [{ role: 'user', content: '可检索内容' }],
  });

  await repository.saveConversation({ ...saved, projectId: 'proj-b' });
  assert.equal((await repository.searchMessages('可检索内容', { projectId: 'proj-a' })).length, 0);
  assert.equal((await repository.searchMessages('可检索内容', { projectId: 'proj-b' })).length, 1);
});

test('search rows carry a lowercase mirror so a no-hit scan does not lowercase every row', async () => {
  const indexedDB = new IDBFactory();
  const { repository } = createRepository({ indexedDB });
  await repository.init();
  await repository.saveConversation({
    id: 'cased',
    title: 't',
    messages: [{ role: 'user', content: 'Mixed CASE KeyWord' }],
  });

  const rows = await rawRows(indexedDB, 'messageSearch');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].textLower, 'mixed case keyword');
  assert.equal((await repository.searchMessages('keyword')).length, 1);

  // Rows written before `textLower` existed must keep matching: a profile that
  // was already on v11 has them, and nothing rewrites them in place.
  await rawPut(indexedDB, 'messageSearch', [
    {
      id: 'legacy-conv:0',
      conversationId: 'legacy-conv',
      projectId: 'default-project',
      title: 'legacy',
      role: 'user',
      text: 'LegacyUpperCase Body',
      updatedAt: Date.now(),
    },
  ]);
  assert.equal((await repository.searchMessages('legacyuppercase')).length, 1);
});

// ── Knowledge-base cascade delete ──

test('deleting a large doc cascades to chunks and vectors with one bulk tombstone pass', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({ name: 'big.pdf', status: 'ready', chunkCount: 2000 });
  const records = await repository.replaceKbChunks(
    doc.id,
    Array.from({ length: 2000 }, (_, i) => `chunk ${i}`)
  );
  const chunkIds = records.map((record: any) => record.id);
  await repository.putKbVectors(
    chunkIds.map((id: string) => ({ id, vector: new Float32Array([1, 2]) }))
  );

  resetIdbOps();
  await repository.deleteKbDoc(doc.id);

  assert.equal(await repository.getKbDoc(doc.id), undefined);
  assert.equal((await repository.listKbChunksByDoc(doc.id)).length, 0);
  assert.equal((await repository.listKbVectorsByDoc(chunkIds)).length, 0);
  assert.deepEqual(opsOf('kbChunks'), { put: 0, del: 2000 });
  assert.deepEqual(opsOf('kbVectors'), { put: 0, del: 2000 });

  // The cascade and its tombstones commit together: a crash in between would
  // leave peers holding chunks that nothing will ever delete again, since the
  // tombstone is the only delete signal that reaches them.
  const readwrite = idbTransactions.filter((tx) => tx.mode === 'readwrite');
  assert.equal(readwrite.length, 1, `expected one transaction, got ${JSON.stringify(readwrite)}`);
  assert.ok(
    readwrite[0].stores.includes('syncTombstones') && readwrite[0].stores.includes('kbChunks'),
    `cascade must carry its tombstones, got ${JSON.stringify(readwrite[0].stores)}`
  );
  // Bulk, not one transaction (and one round) per chunk.
  assert.equal(opsOf('syncTombstones').put, chunkIds.length + 1);

  const batch = await repository.collectSyncChanges(0);
  assert.equal(batch.deletes.kbDocs.length, 1);
  assert.equal(batch.deletes.kbChunks.length, chunkIds.length);
  const tombstoned = new Set(batch.deletes.kbChunks.map((entry: any) => entry.id));
  assert.ok(chunkIds.every((id: string) => tombstoned.has(id)));
});

// ── Tombstone hygiene ──

test('deleting an id that never existed records no tombstone', async () => {
  const indexedDB = new IDBFactory();
  const { repository } = createRepository({ indexedDB });
  await repository.init();
  // A tombstone for an id that was never stored is permanent server-side (LWW)
  // and would silently outrank a future row that reuses the id — e.g. the same
  // id arriving from an imported backup.
  await repository.deleteConversation('ghost-conversation');
  await repository.deleteMemory('ghost-memory');
  await repository.deleteKbDoc('ghost-doc');
  await repository.deleteProject('ghost-project');

  // Assert on the tombstone table itself. A collected batch is cut against a
  // wall-clock cursor, so rows written in the same millisecond as the baseline
  // scan legitimately reappear in the next batch — comparing batches here would
  // be timing-dependent.
  assert.deepEqual(plain(await rawRows(indexedDB, 'syncTombstones')), []);
});

test('a real delete still records its tombstone', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({ id: 'real-conv', title: 't', messages: [] });
  const memory = await repository.saveMemory('真实记忆', null);
  const doc = await repository.saveKbDoc({ name: 'real.pdf', status: 'ready', chunkCount: 1 });
  const chunks = await repository.replaceKbChunks(doc.id, ['唯一分块']);

  await repository.deleteConversation('real-conv');
  await repository.deleteMemory(memory.id);
  await repository.deleteKbDoc(doc.id);

  const batch = await repository.collectSyncChanges(0);
  assert.deepEqual(plain(batch.deletes.conversations.map((entry: any) => entry.id)), ['real-conv']);
  assert.deepEqual(plain(batch.deletes.conversationHeaders.map((entry: any) => entry.id)), [
    'real-conv',
  ]);
  assert.deepEqual(plain(batch.deletes.memories.map((entry: any) => entry.id)), [memory.id]);
  assert.deepEqual(plain(batch.deletes.kbDocs.map((entry: any) => entry.id)), [doc.id]);
  assert.deepEqual(plain(batch.deletes.kbChunks.map((entry: any) => entry.id)), [chunks[0].id]);
});

// ── Backup scope ──

test('agent sessions survive a backup round-trip and older backups still import', async () => {
  const indexedDB = new IDBFactory();
  const { repository } = createRepository({ indexedDB });
  await repository.init();
  await rawPut(indexedDB, 'agentSessions', [{ id: 'session-1', createdAt: 5, title: 'agent' }]);

  const backup = await repository.exportAll();
  assert.deepEqual(
    (backup.agentSessions || []).map((session: any) => session.id),
    ['session-1']
  );
  assert.equal(backup.formatVersion, 2);

  await repository.clearAll();
  assert.equal((await rawRows(indexedDB, 'agentSessions')).length, 0);
  await repository.importAll(backup);
  assert.deepEqual(
    (await rawRows(indexedDB, 'agentSessions')).map((session: any) => session.id),
    ['session-1']
  );

  // A backup written before agentSessions were exported has no such field and
  // must still import (nothing is wiped, nothing throws).
  await repository.importAll({
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [],
    conversations: [],
    runs: [],
    settings: [],
    memories: [],
  });
  assert.deepEqual(
    (await rawRows(indexedDB, 'agentSessions')).map((session: any) => session.id),
    ['session-1']
  );
});

test('importAll finalizes its cursor in the import transaction without replaying shipped tombstones', async () => {
  const { repository } = createRepository();
  await repository.init();
  await repository.saveConversation({ id: 'old-row', title: 'old', messages: [] });
  await repository.deleteConversation('old-row');
  // Emulate a completed push: every tombstone written so far is server-side and
  // already journaled there.
  await repository.setSyncMeta('lastPushAt', Date.now());

  resetIdbOps();
  await repository.importAll({
    format: 'hlabs-backup',
    formatVersion: 2,
    projects: [],
    conversations: [
      { id: 'restored', title: 'restored', messages: [], updatedAt: Date.now() - 60_000 },
    ],
    runs: [],
    settings: [],
    memories: [],
  });

  // The cursor reset commits with the rows it describes, not after them.
  const readwrite = idbTransactions.filter((tx) => tx.mode === 'readwrite');
  assert.equal(readwrite.length, 1, `expected one transaction, got ${JSON.stringify(readwrite)}`);
  assert.ok(
    readwrite[0].stores.includes('syncMeta') && readwrite[0].stores.includes('conversations'),
    `cursor must ride the import transaction, got ${JSON.stringify(readwrite[0].stores)}`
  );
  assert.equal(await repository.getSyncMeta('lastPushAt', -1), 0);
  // A backup with no projects still leaves a usable workspace behind.
  assert.ok(
    (await repository.listProjects()).some((p: any) => p.id === repository.DEFAULT_PROJECT_ID)
  );

  // Historic tombstones are NOT replayed: each one bumps the server revision
  // and wakes every other client for a change they already applied.
  const batch = await repository.collectSyncChanges(0);
  assert.deepEqual(plain(batch.deletes), {});
  assert.equal((await repository.getConversation('restored')).title, 'restored');
});

// ── Folder deletion and re-index bookkeeping ──

test('deleting a folder moves its conversations for the sidebar too', async () => {
  const { repository } = createRepository();
  await repository.init();
  const project = await repository.saveProject({ name: '待删文件夹' });
  const conv = await repository.saveConversation({
    title: '文件夹里的会话',
    projectId: project.id,
    messages: [],
  });

  await repository.deleteProject(project.id);

  const moved = await repository.getConversation(conv.id);
  assert.equal(moved.projectId, repository.DEFAULT_PROJECT_ID);
  assert.ok(
    Number(moved.rev) > Number(conv.rev),
    'moving a row bumps rev, so a stale tab cannot write the old folder back'
  );
  // The sidebar lists headers by projectId, so a moved conversation whose header
  // still points at the deleted folder disappears from BOTH folders.
  const defaultHeaders = await repository.listConversationHeaders(repository.DEFAULT_PROJECT_ID);
  assert.ok(defaultHeaders.some((header: any) => header.id === conv.id));
  assert.equal((await repository.listConversationHeaders(project.id)).length, 0);
});

test('re-indexing a document tombstones its old chunks in the same transaction', async () => {
  const { repository } = createRepository();
  await repository.init();
  const doc = await repository.saveKbDoc({ name: 'doc.md', status: 'ready', chunkCount: 1 });
  const first = await repository.replaceKbChunks(doc.id, ['第一版内容']);

  resetIdbOps();
  await repository.replaceKbChunks(doc.id, ['第二版内容']);

  // A crash between two transactions would leave peers holding the old chunks
  // with nothing left to delete them: the tombstone is the only delete signal.
  const readwrite = idbTransactions.filter((tx) => tx.mode === 'readwrite');
  assert.equal(readwrite.length, 1, `expected one transaction, got ${JSON.stringify(readwrite)}`);
  assert.ok(
    readwrite[0].stores.includes('syncTombstones') && readwrite[0].stores.includes('kbChunks'),
    `the tombstones must ride the same transaction, got ${JSON.stringify(readwrite[0].stores)}`
  );
  const batch = await repository.collectSyncChanges(0);
  assert.ok(
    plain(batch.deletes.kbChunks.map((entry: any) => entry.id)).includes(first[0].id),
    'the replaced chunk is tombstoned'
  );
});

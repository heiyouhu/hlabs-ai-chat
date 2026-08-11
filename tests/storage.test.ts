import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';

const storageSource = await readFile(new URL('../public/storage.js', import.meta.url), 'utf8');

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

function createRepository(options: { indexedDB?: unknown; legacy?: unknown[] } = {}) {
  const localStorage = new MemoryStorage();
  if (options.legacy) {
    localStorage.setItem('hlabs_conversations', JSON.stringify(options.legacy));
    localStorage.setItem('hlabs_active_id', String(options.legacy[0]?.id || ''));
  }
  const context: Record<string, unknown> = {
    indexedDB: options.indexedDB || new IDBFactory(),
    localStorage,
    navigator: { storage: { estimate: async () => ({ usage: 2048, quota: 4096 }) } },
    crypto: { randomUUID: () => `id-${Math.random()}` },
  };
  context.window = context;
  context.globalThis = context;
  vm.runInContext(storageSource, vm.createContext(context));
  return { repository: context.HLabsStorage as any, localStorage };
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
  assert.equal(repository.DB_VERSION, 6);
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

test('clearAll wipes agentSessions and legacy localStorage keys', async () => {
  const { repository, localStorage } = createRepository();
  await repository.init();
  await repository.saveAgentSession({ id: 's1', status: 'running' });
  localStorage.setItem('hlabs_agent_remote_token', 'secret-token');
  await repository.clearAll();
  assert.deepEqual(await repository.listAgentSessions(), []);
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

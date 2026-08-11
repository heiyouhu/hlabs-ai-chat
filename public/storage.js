/* HLabs V1.6.0 IndexedDB repository */
(function () {
  'use strict';

  const DB_NAME = 'hlabs';
  const DB_VERSION = 6;
  const DEFAULT_PROJECT_ID = 'default-project';
  const LEGACY_CONVERSATIONS_KEY = 'hlabs_conversations';
  const LEGACY_ACTIVE_ID_KEY = 'hlabs_active_id';
  // Every object store — clearAll wipes all of them, including agentSessions.
  const ALL_STORES = ['projects', 'conversations', 'runs', 'settings', 'memories', 'agentSessions'];
  // localStorage keys cleared by a full reset (incl. the remote access token).
   const LEGACY_KEYS = [
     LEGACY_CONVERSATIONS_KEY,
     LEGACY_ACTIVE_ID_KEY,
     'hlabs_agent_remote_token',
     'hlabs_model',
     'hlabs_thinking_chat',
     'hlabs_thinking_work',
     'hlabs_thinking_code',
     'hlabs_sidebar_collapsed',
     'hlabs_workspace_dir',
   ];
  let db = null;

  function uid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
    });
  }

  function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (event) => {
        const database = request.result;
        if (!database.objectStoreNames.contains('projects')) {
          const projects = database.createObjectStore('projects', { keyPath: 'id' });
          projects.createIndex('updatedAt', 'updatedAt');
        }
        if (!database.objectStoreNames.contains('conversations')) {
          const conversations = database.createObjectStore('conversations', { keyPath: 'id' });
          conversations.createIndex('projectId', 'projectId');
          conversations.createIndex('updatedAt', 'updatedAt');
        }
        if (!database.objectStoreNames.contains('runs')) {
          const runs = database.createObjectStore('runs', { keyPath: 'id' });
          runs.createIndex('conversationId', 'conversationId');
          runs.createIndex('compareGroupId', 'compareGroupId');
          runs.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('settings')) {
          database.createObjectStore('settings', { keyPath: 'key' });
        }
        if (database.objectStoreNames.contains('knowledgeFiles')) database.deleteObjectStore('knowledgeFiles');
        if (database.objectStoreNames.contains('knowledgeChunks')) database.deleteObjectStore('knowledgeChunks');
        if (!database.objectStoreNames.contains('memories')) {
          const memories = database.createObjectStore('memories', { keyPath: 'id' });
          memories.createIndex('normalized', 'normalized', { unique: true });
          memories.createIndex('updatedAt', 'updatedAt');
        }
        if (event.oldVersion < 5 && database.objectStoreNames.contains('workTasks')) {
          database.deleteObjectStore('workTasks');
        }
        if (event.oldVersion < 6 && !database.objectStoreNames.contains('agentSessions')) {
          const sessions = database.createObjectStore('agentSessions', { keyPath: 'id' });
          sessions.createIndex('createdAt', 'createdAt');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Unable to open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB upgrade is blocked by another tab'));
    });
  }

  function defaultProject(now = Date.now()) {
    return {
      id: DEFAULT_PROJECT_ID,
      name: '我的工作区',
      instructions: '',
      defaultModelId: '',
      compareModelIds: [],
      createdAt: now,
      updatedAt: now,
      isDefault: true,
    };
  }

  function normalizeConversation(conversation, projectId = DEFAULT_PROJECT_ID) {
    const now = Date.now();
    return {
      ...conversation,
      id: conversation.id || uid(),
      projectId: conversation.projectId || projectId,
      title: conversation.title || '新对话',
      messages: Array.isArray(conversation.messages) ? conversation.messages : [],
      knowledgeFileIds: undefined,
      createdAt: Number(conversation.createdAt) || now,
      updatedAt: Number(conversation.updatedAt) || Number(conversation.createdAt) || now,
    };
  }

  async function getSetting(key, fallback = null) {
    const tx = db.transaction('settings', 'readonly');
    const record = await requestResult(tx.objectStore('settings').get(key));
    return record ? record.value : fallback;
  }

  async function setSetting(key, value) {
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key, value });
    await transactionDone(tx);
  }

  async function ensureDefaultProject() {
    const tx = db.transaction('projects', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('projects');
    const existing = await requestResult(store.get(DEFAULT_PROJECT_ID));
    if (!existing) store.put(defaultProject());
    await done;
  }

  async function migrateLegacy() {
    const completed = await getSetting('legacyMigrationCompleted', false);
    if (completed) return { migrated: false, count: 0 };

    let legacy = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(LEGACY_CONVERSATIONS_KEY) || '[]');
      legacy = Array.isArray(parsed) ? parsed : [];
    } catch {
      legacy = [];
    }

    const activeId = localStorage.getItem(LEGACY_ACTIVE_ID_KEY) || null;
    const tx = db.transaction(['conversations', 'settings'], 'readwrite');
    const conversations = tx.objectStore('conversations');
    for (const item of legacy) conversations.put(normalizeConversation(item));
    tx.objectStore('settings').put({ key: 'activeProjectId', value: DEFAULT_PROJECT_ID });
    if (activeId) tx.objectStore('settings').put({ key: 'activeConversationId', value: activeId });
    await transactionDone(tx);

    const stored = await listConversations();
    const migratedIds = new Set(stored.map((item) => item.id));
    // Verify best-effort: a mismatch still marks migration done to avoid
    // re-importing duplicates on every startup (idempotent migration).
    await setSetting('legacyMigrationCompleted', true);

    localStorage.removeItem(LEGACY_CONVERSATIONS_KEY);
    localStorage.removeItem(LEGACY_ACTIVE_ID_KEY);
    return { migrated: legacy.length > 0, count: legacy.length };
  }

  async function listProjects() {
    const tx = db.transaction('projects', 'readonly');
    const projects = await requestResult(tx.objectStore('projects').getAll());
    return projects.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
  }

  async function getProject(id) {
    const tx = db.transaction('projects', 'readonly');
    return requestResult(tx.objectStore('projects').get(id));
  }

  async function saveProject(project) {
    const now = Date.now();
    const record = {
      ...project,
      id: project.id || uid(),
      name: String(project.name || '未命名项目').slice(0, 80),
      instructions: String(project.instructions || '').slice(0, 10_000),
      defaultModelId: project.defaultModelId || 'deepseek',
      compareModelIds: Array.isArray(project.compareModelIds) ? project.compareModelIds.slice(0, 3) : [],
      createdAt: Number(project.createdAt) || now,
      updatedAt: now,
      isDefault: project.id === DEFAULT_PROJECT_ID || project.isDefault === true,
    };
    const tx = db.transaction('projects', 'readwrite');
    tx.objectStore('projects').put(record);
    await transactionDone(tx);
    return record;
  }

  async function deleteProject(id) {
    if (!id || id === DEFAULT_PROJECT_ID) throw new Error('默认工作区不能删除');
    const tx = db.transaction(['projects', 'conversations'], 'readwrite');
    const done = transactionDone(tx);
    const conversations = tx.objectStore('conversations');
    const index = conversations.index('projectId');
    const records = await requestResult(index.getAll(id));
    for (const conversation of records) {
      conversations.put({ ...conversation, projectId: DEFAULT_PROJECT_ID, updatedAt: Date.now() });
    }
    tx.objectStore('projects').delete(id);
    await done;
  }

  async function listConversations(projectId) {
    const tx = db.transaction('conversations', 'readonly');
    const store = tx.objectStore('conversations');
    const records = projectId
      ? await requestResult(store.index('projectId').getAll(projectId))
      : await requestResult(store.getAll());
    return records.sort((a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt));
  }

  async function getConversation(id) {
    const tx = db.transaction('conversations', 'readonly');
    return requestResult(tx.objectStore('conversations').get(id));
  }

  async function saveConversation(conversation) {
    const record = normalizeConversation(conversation);
    record.updatedAt = Date.now();
    const tx = db.transaction('conversations', 'readwrite');
    tx.objectStore('conversations').put(record);
    await transactionDone(tx);
    return record;
  }

  async function deleteConversation(id) {
    const tx = db.transaction(['conversations', 'runs'], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore('conversations').delete(id);
    const runs = tx.objectStore('runs');
    const records = await requestResult(runs.index('conversationId').getAll(id));
    for (const run of records) runs.delete(run.id);
    await done;
  }

  async function saveRun(run) {
    const now = Date.now();
    const record = {
      ...run,
      id: run.id || uid(),
      createdAt: Number(run.createdAt) || now,
      updatedAt: now,
    };
    const tx = db.transaction('runs', 'readwrite');
    tx.objectStore('runs').put(record);
    await transactionDone(tx);
    return record;
  }

  async function listRuns(conversationId) {
    const tx = db.transaction('runs', 'readonly');
    const store = tx.objectStore('runs');
    const records = conversationId
      ? await requestResult(store.index('conversationId').getAll(conversationId))
      : await requestResult(store.getAll());
    return records.sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
  }

  async function listMemories() {
    const tx = db.transaction('memories', 'readonly');
    const records = await requestResult(tx.objectStore('memories').getAll());
    return records.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
  }

  async function saveMemory(content, sourceConversationId) {
    const value = String(content || '').trim().slice(0, 500);
    if (!value) return null;
    const normalized = value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    const tx = db.transaction('memories', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('memories');
    const existing = await requestResult(store.index('normalized').get(normalized));
    const now = Date.now();
    const record = existing
      ? { ...existing, content: value, updatedAt: now }
      : { id: uid(), content: value, normalized, sourceConversationId, createdAt: now, updatedAt: now };
    store.put(record);
    await done;
    return record;
  }

  async function deleteMemory(id) {
    const tx = db.transaction('memories', 'readwrite');
    tx.objectStore('memories').delete(id);
    await transactionDone(tx);
  }

  const SECRET_KEY_PATTERN = /(api.?key|token|secret|password|private.?key|auth.?token|credential)/i;

  /**
   * Deep-copy a value with every secret-looking property removed, wherever it
   * nests. Guards against secrets stored inside structured settings (e.g.
   * modelSettings.customProviders[].apiKey), not just top-level setting keys.
   */
  function stripSecrets(value) {
    if (Array.isArray(value)) return value.map(stripSecrets);
    if (value && typeof value === 'object') {
      const clean = {};
      for (const [key, item] of Object.entries(value)) {
        if (SECRET_KEY_PATTERN.test(key)) continue;
        clean[key] = stripSecrets(item);
      }
      return clean;
    }
    return value;
  }

  async function exportAll() {
    const [projects, conversations, runs, settings, memories] = await Promise.all([
      listProjects(),
      listConversations(),
      listRuns(),
      requestResult(db.transaction('settings', 'readonly').objectStore('settings').getAll()),
      listMemories(),
    ]);
    return {
      format: 'hlabs-backup',
      formatVersion: 2,
      exportedAt: new Date().toISOString(),
      projects,
      conversations,
      runs,
      memories,
      settings: settings
        .filter((item) => !SECRET_KEY_PATTERN.test(String(item?.key || '')))
        .map((item) => stripSecrets(item)),
    };
  }

   async function importAll(payload, options = {}) {
     const { dryRun = false, allowOverwrite = false } = options;
     if (!payload || payload.format !== 'hlabs-backup' || ![1, 2].includes(payload.formatVersion)) {
       throw new Error('不支持的备份格式');
     }
     // Count conversations whose id already exists — importing overwrites them.
     // Callers should dryRun first, confirm with the user, then pass allowOverwrite.
     const existingConversations = await listConversations();
     const existingIds = new Set(existingConversations.map((c) => c.id));
     const conflicts = (payload.conversations || []).filter((c) => existingIds.has(c.id)).length;
     if (dryRun) {
       return { conflicts };
     }
     if (conflicts > 0 && !allowOverwrite) {
       throw new Error(`有 ${conflicts} 个 ID 冲突，无法静默覆盖（请确认后使用 allowOverwrite）`);
     }
     const tx = db.transaction(['projects', 'conversations', 'runs', 'settings', 'memories'], 'readwrite');
     for (const project of payload.projects || []) tx.objectStore('projects').put(project);
     for (const conversation of payload.conversations || []) tx.objectStore('conversations').put(normalizeConversation(conversation));
     for (const run of payload.runs || []) tx.objectStore('runs').put(run);
     for (const setting of payload.settings || []) {
       if (!setting || SECRET_KEY_PATTERN.test(String(setting.key || ''))) continue;
       // Deep-strip nested secrets (e.g. customProviders[].apiKey)
       tx.objectStore('settings').put(stripSecrets(setting));
     }
     const memoryStore = tx.objectStore('memories');
     for (const memory of payload.memories || []) {
       const norm = String(memory?.normalized || memory?.content || '')
         .normalize('NFKC')
         .toLowerCase()
         .replace(/\s+/g, ' ');
       if (!norm) continue;
       const existing = await requestResult(memoryStore.index('normalized').get(norm));
       // Dedupe by normalized content; a colliding id would otherwise abort the
       // whole import via the unique index.
       memoryStore.put({ ...memory, normalized: norm, ...(existing ? { id: existing.id } : {}) });
     }
     await transactionDone(tx);
     await ensureDefaultProject();
     return { conflicts };
   }

  async function clearAll() {
    const tx = db.transaction(ALL_STORES, 'readwrite');
    for (const name of ALL_STORES) tx.objectStore(name).clear();
    await transactionDone(tx);
    for (const key of LEGACY_KEYS) localStorage.removeItem(key);
    await ensureDefaultProject();
    await setSetting('legacyMigrationCompleted', true);
    await setSetting('activeProjectId', DEFAULT_PROJECT_ID);
  }

  async function listAgentSessions() {
    const tx = db.transaction('agentSessions', 'readonly');
    const records = await requestResult(tx.objectStore('agentSessions').getAll());
    return records.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
  }

  async function getAgentSession(id) {
    const tx = db.transaction('agentSessions', 'readonly');
    return requestResult(tx.objectStore('agentSessions').get(id));
  }

  async function saveAgentSession(session) {
    const now = Date.now();
    const record = {
      ...session,
      id: session.id || uid(),
      createdAt: Number(session.createdAt) || now,
      updatedAt: now,
    };
    const tx = db.transaction('agentSessions', 'readwrite');
    tx.objectStore('agentSessions').put(record);
    await transactionDone(tx);
    return record;
  }

  async function deleteAgentSession(id) {
    const tx = db.transaction('agentSessions', 'readwrite');
    tx.objectStore('agentSessions').delete(id);
    await transactionDone(tx);
  }

  async function storageEstimate() {
    if (!navigator.storage?.estimate) return { usage: 0, quota: 0 };
    const estimate = await navigator.storage.estimate();
    return { usage: estimate.usage || 0, quota: estimate.quota || 0 };
  }

  async function init() {
    db = await openDatabase();
    db.onversionchange = () => db.close();
    await ensureDefaultProject();
    const migration = await migrateLegacy();
    const projects = await listProjects();
    const activeProjectId = await getSetting('activeProjectId', DEFAULT_PROJECT_ID);
    const activeConversationId = await getSetting('activeConversationId', null);
    return { projects, activeProjectId, activeConversationId, migration };
  }

  window.HLabsStorage = {
    DB_NAME,
    DB_VERSION,
    DEFAULT_PROJECT_ID,
    init,
    listProjects,
    getProject,
    saveProject,
    deleteProject,
    listConversations,
    getConversation,
    saveConversation,
    deleteConversation,
    saveRun,
    listRuns,
    listMemories,
    saveMemory,
    deleteMemory,
    getSetting,
    setSetting,
    listAgentSessions,
    getAgentSession,
    saveAgentSession,
    deleteAgentSession,
    exportAll,
    importAll,
    clearAll,
    storageEstimate,
  };
})();

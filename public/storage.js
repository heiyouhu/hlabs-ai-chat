/* HLabs V2.0.1 IndexedDB repository */
(function () {
  'use strict';

  // i18n registration for the store namespace.
  // Defensive init so a single-file test harness (no i18n.js) does not crash.
  window.HLabsI18N = window.HLabsI18N || { 'zh-CN': {}, en: {} };
  Object.assign(window.HLabsI18N['zh-CN'], {
    'store.defaultProjectName': '我的工作区',
    'store.newConversationTitle': '新对话',
    'store.untitledProject': '未命名项目',
    'store.cannotDeleteDefault': '默认工作区不能删除',
    'store.unsupportedBackupFormat': '不支持的备份格式',
    'store.idConflict': '有 {{count}} 个 ID 冲突，无法静默覆盖（请确认后使用 allowOverwrite）',
    'store.tabOpenTitle': 'HLabs 已在其他标签页打开',
    'store.tabOpenBody': '本地数据已在另一个标签页更新，当前页面需要刷新后才能继续使用。',
    'store.refreshPage': '刷新页面',
  });
  Object.assign(window.HLabsI18N.en, {
    'store.defaultProjectName': 'My Workspace',
    'store.newConversationTitle': 'New chat',
    'store.untitledProject': 'Untitled project',
    'store.cannotDeleteDefault': 'Cannot delete the default workspace',
    'store.unsupportedBackupFormat': 'Unsupported backup format',
    'store.idConflict': '{{count}} ID conflicts — confirm overwrite to continue',
    'store.tabOpenTitle': 'HLabs is already open in another tab',
    'store.tabOpenBody': 'Local data changed in another tab — refresh this page to continue.',
    'store.refreshPage': 'Refresh page',
  });

  const DB_NAME = 'hlabs';
  const DB_VERSION = 11;
  const DEFAULT_PROJECT_ID = 'default-project';
  const LEGACY_CONVERSATIONS_KEY = 'hlabs_conversations';
  const LEGACY_ACTIVE_ID_KEY = 'hlabs_active_id';
  // Every object store — clearAll wipes all of them, including agentSessions.
  const ALL_STORES = [
    'projects',
    'conversations',
    'conversationHeaders',
    'runs',
    'settings',
    'memories',
    'agentSessions',
    'kbDocs',
    'kbChunks',
    'kbVectors',
    // Derived from conversations, but it must be cleared with them: a stale
    // index would keep deleted message text searchable after a full reset.
    'messageSearch',
  ];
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

  // Shared utility lives in /js/hlabs-utils.js (loaded before storage.js).
  // Fall back to a local copy so unit tests / embedders can load storage.js alone.
  const uid =
    window.HLabsUtils?.uid ||
    function uid() {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
    };

  // /js/project.js owns the project rules (clamping, dedupe, pruning); fall back
  // to a local copy so storage.js stays loadable on its own (tests, embedders).
  const cleanProjectDocIds =
    window.HLabsProject?.cleanDocIds ||
    function cleanProjectDocIds(value) {
      if (!Array.isArray(value)) return [];
      const seen = new Set();
      const out = [];
      for (const raw of value) {
        if (typeof raw !== 'string') continue;
        const id = raw.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (out.length >= 50) break;
      }
      return out;
    };

  // ── Multi-tab invalidation (best-effort BroadcastChannel) ──
  // Every tab writes its own IndexedDB connection; cached copies elsewhere go
  // stale the moment a write lands. Broadcasts carry this tab's id so the
  // local app.js listener can ignore its own writes (same-tab channel
  // instances DO receive each other). Invalidations are best-effort: a dirty
  // (in-flight) conversation still wins over a remote change — local-first
  // LWW, no server-side truth to arbitrate.
  const TAB_ID = uid();
  let syncChannel = null;
  try {
    syncChannel =
      typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('hlabs-sync') : null;
    // Node (tests/embedders): an open channel pins the event loop — don't.
    syncChannel?.unref?.();
  } catch {
    syncChannel = null;
  }
  function broadcastChange(topic, id, extra) {
    if (!syncChannel) return;
    try {
      syncChannel.postMessage({ topic, id: id ?? null, tabId: TAB_ID, at: Date.now(), ...extra });
    } catch {
      /* closed channel or unserializable payload — invalidation is best-effort */
    }
  }

  /**
   * Broadcast a change that came from the shared sync store. It carries no
   * tabId so the same tab's app.js listener treats it as remote (its own-write
   * filter compares tabId) and refreshes without a full reload.
   */
  function broadcastRemoteChange(topic, id, extra) {
    if (!syncChannel) return;
    try {
      syncChannel.postMessage({
        topic,
        id: id ?? null,
        tabId: null,
        remote: true,
        at: Date.now(),
        ...extra,
      });
    } catch {
      /* best-effort */
    }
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
      transaction.onerror = () =>
        reject(transaction.error || new Error('IndexedDB transaction failed'));
      transaction.onabort = () =>
        reject(transaction.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      let blockedTimer = null;
      let hasResolved = false;
      request.onupgradeneeded = (event) => {
        const database = request.result;
        const tx = event.target.transaction;
        // 升级事务错误/中断时给出可诊断日志，避免静默半空
        if (tx) {
          tx.onerror = () => {
            console.error('[HLabsStorage] upgrade transaction error', tx.error);
          };
          tx.onabort = () => {
            console.warn('[HLabsStorage] upgrade transaction aborted', tx.error);
          };
        }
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
        if (database.objectStoreNames.contains('knowledgeFiles'))
          database.deleteObjectStore('knowledgeFiles');
        if (database.objectStoreNames.contains('knowledgeChunks'))
          database.deleteObjectStore('knowledgeChunks');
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
        if (!database.objectStoreNames.contains('conversationHeaders')) {
          const headers = database.createObjectStore('conversationHeaders', { keyPath: 'id' });
          headers.createIndex('updatedAt', 'updatedAt');
          headers.createIndex('projectId', 'projectId');
        }
        // v9: knowledge base (docs metadata / text chunks / embedding vectors).
        // Vectors keyPath id mirrors the owning chunk id so cascade deletes are
        // a plain key delete instead of an index scan.
        if (!database.objectStoreNames.contains('kbDocs')) {
          const kbDocs = database.createObjectStore('kbDocs', { keyPath: 'id' });
          kbDocs.createIndex('updatedAt', 'updatedAt');
        }
        if (!database.objectStoreNames.contains('kbChunks')) {
          const kbChunks = database.createObjectStore('kbChunks', { keyPath: 'id' });
          kbChunks.createIndex('docId', 'docId');
          kbChunks.createIndex('updatedAt', 'updatedAt');
        } else if (!tx.objectStore('kbChunks').indexNames.contains('updatedAt')) {
          // v10: needed so the sync pusher can scan chunks by cursor.
          tx.objectStore('kbChunks').createIndex('updatedAt', 'updatedAt');
        }
        if (!database.objectStoreNames.contains('kbVectors')) {
          database.createObjectStore('kbVectors', { keyPath: 'id' });
        }
        // v10: cross-version Chat-data sync — delete tombstones + client
        // cursors (lastPushAt / lastServerRev). Kept out of ALL_STORES because
        // clearAll must preserve tombstones (they propagate the reset).
        // v11: message-text index for cross-conversation search. Derived data —
        // never exported and never synced (see SYNC_TABLES): it is rebuilt from
        // `conversations` if it is ever lost.
        //
        // It exists because searching must not read conversation records: those
        // carry base64 image payloads, so a scan would pull megabytes per
        // keystroke. These rows hold text only.
        if (!database.objectStoreNames.contains('messageSearch')) {
          const search = database.createObjectStore('messageSearch', { keyPath: 'id' });
          search.createIndex('conversationId', 'conversationId');
          // Newest-first cursor: search stops as soon as it has enough matches,
          // so the cost per query does not grow with the corpus.
          search.createIndex('updatedAt', 'updatedAt');
          search.createIndex('projectIdUpdatedAt', ['projectId', 'updatedAt']);
        }
        if (!database.objectStoreNames.contains('syncTombstones')) {
          const tombstones = database.createObjectStore('syncTombstones', { keyPath: 'key' });
          tombstones.createIndex('at', 'at');
        }
        if (!database.objectStoreNames.contains('syncMeta')) {
          database.createObjectStore('syncMeta', { keyPath: 'key' });
        }
        if (event.oldVersion < 8 && database.objectStoreNames.contains('conversations')) {
          // 迁移：将现有会话的轻量头信息写入新表，避免首次加载时全量扫描
          // 使用 cursor 逐条迁移，避免 getAll 一次性加载所有大对象导致升级事务阻塞/auto-commit
          const convStore = event.target.transaction.objectStore('conversations');
          const headerStore = event.target.transaction.objectStore('conversationHeaders');
          const cursorReq = convStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const c = cursor.value;
            try {
              headerStore.put({
                id: c.id,
                title: c.title,
                updatedAt: c.updatedAt,
                createdAt: c.createdAt,
                projectId: c.projectId,
                messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
                rev: Number(c.rev) || 0,
              });
            } catch (e) {
              console.warn('[HLabsStorage] header put failed for', c.id, e);
            }
            cursor.continue();
          };
          cursorReq.onerror = () => {
            console.error('[HLabsStorage] migration cursor failed', cursorReq.error);
          };
          // 兜底：若 cursor 事务因 auto-commit 半截，回退到 lazy repair（init 阶段补齐）
          if (tx) {
            // 监听 complete 以确认是否真的走完
            const origComplete = tx.oncomplete;
            tx.oncomplete = (ev) => {
              if (origComplete) origComplete.call(tx, ev);
              // 成功走完不需处理；失败时 init 阶段的 lazy-repair 会补齐 header
            };
          }
        }
      };
      request.onsuccess = () => {
        hasResolved = true;
        if (blockedTimer) clearTimeout(blockedTimer);
        resolve(request.result);
      };
      request.onerror = () => {
        hasResolved = true;
        if (blockedTimer) clearTimeout(blockedTimer);
        reject(request.error || new Error('Unable to open IndexedDB'));
      };
      request.onblocked = () => {
        console.warn(
          '[HLabsStorage] IndexedDB upgrade blocked by another tab — waiting 2s for close'
        );
        // 通知上层可展示更友好的遮罩
        try {
          document.dispatchEvent(new CustomEvent('hlabs:storage-blocked'));
        } catch {
          /* ignore: best-effort, failure is non-fatal */
        }
        // 给旧标签 2s 时间响应 onversionchange 关闭连接，若仍阻塞则再 reject
        blockedTimer = setTimeout(() => {
          if (!hasResolved) {
            reject(
              new Error(
                'IndexedDB upgrade is blocked by another tab — please close other HLabs tabs and retry'
              )
            );
          }
        }, 2000);
      };
    });
  }

  function defaultProject(now = Date.now()) {
    return {
      id: DEFAULT_PROJECT_ID,
      name: t('store.defaultProjectName'),
      instructions: '',
      kbDocIds: [],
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
      title: conversation.title || t('store.newConversationTitle'),
      messages: Array.isArray(conversation.messages) ? conversation.messages : [],
      // knowledgeFileIds stays deliberately undefined: it belonged to the
      // removed first-generation KB experiment. The current one is kbDocs +
      // conversation.mountedDocIds (doc references; the docs live in kbDocs).
      knowledgeFileIds: undefined,
      mountedDocIds: Array.isArray(conversation.mountedDocIds) ? conversation.mountedDocIds : [],
      createdAt: Number(conversation.createdAt) || now,
      updatedAt: Number(conversation.updatedAt) || Number(conversation.createdAt) || now,
    };
  }

  async function getSetting(key, fallback = null) {
    const tx = db.transaction('settings', 'readonly');
    const record = await requestResult(tx.objectStore('settings').get(key));
    return record ? record.value : fallback;
  }

  async function getSettings(keys, fallbacks = {}) {
    if (!keys || keys.length === 0) return {};
    const tx = db.transaction('settings', 'readonly');
    const store = tx.objectStore('settings');
    const results = {};
    await Promise.all(
      keys.map(async (key) => {
        const record = await requestResult(store.get(key));
        results[key] = record ? record.value : (fallbacks[key] ?? null);
      })
    );
    return results;
  }

  async function setSetting(key, value) {
    const tx = db.transaction('settings', 'readwrite');
    // updatedAt drives cross-version LWW; legacy rows without one sort as 0.
    tx.objectStore('settings').put({ key, value, updatedAt: Date.now() });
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

    // Best-effort: a verification mismatch still marks migration done to
    // avoid re-importing duplicates on every startup (idempotent migration).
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

  /**
   * Normalize a project row for storage.
   *
   * `instructions` is the folder's standing system prompt and `kbDocIds` the
   * documents every conversation inside it retrieves from; both are read by
   * app.js at send time. Normalizing here (rather than in the UI) keeps
   * export/import/sync generic — `projects` is a synced table, so a row that
   * arrives from a peer must be clamped exactly like a local one.
   *
   * `now` is the row's LWW timestamp. Import passes one timestamp shared by the
   * whole restore (see importAll); every other writer takes the current clock.
   */
  function normalizeProjectRecord(project, now = Date.now()) {
    return {
      ...project,
      id: project.id || uid(),
      name: String(project.name || t('store.untitledProject')).slice(0, 80),
      instructions: String(project.instructions || '').slice(0, 10_000),
      kbDocIds: cleanProjectDocIds(project.kbDocIds),
      defaultModelId: project.defaultModelId || 'deepseek',
      compareModelIds: Array.isArray(project.compareModelIds)
        ? project.compareModelIds.slice(0, 3)
        : [],
      createdAt: Number(project.createdAt) || now,
      updatedAt: now,
      isDefault: project.id === DEFAULT_PROJECT_ID || project.isDefault === true,
    };
  }

  async function saveProject(project) {
    const record = normalizeProjectRecord(project);
    const tx = db.transaction('projects', 'readwrite');
    tx.objectStore('projects').put(record);
    await transactionDone(tx);
    return record;
  }

  async function deleteProject(id) {
    if (!id || id === DEFAULT_PROJECT_ID) throw new Error(t('store.cannotDeleteDefault'));
    const stores = ['projects', 'conversations'];
    const hasHeaders = db.objectStoreNames.contains('conversationHeaders');
    const hasTombstones = db.objectStoreNames.contains('syncTombstones');
    if (hasHeaders) stores.push('conversationHeaders');
    if (hasTombstones) stores.push('syncTombstones');
    const tx = db.transaction(stores, 'readwrite');
    const done = transactionDone(tx);
    const projects = tx.objectStore('projects');
    // Read before deleting, in the same transaction: a tombstone for an id that
    // never existed is kept by the server's LWW forever and would block a future
    // row reusing that id (e.g. an imported backup).
    const existed = Boolean(await requestResult(projects.get(id)));
    const conversations = tx.objectStore('conversations');
    const index = conversations.index('projectId');
    const records = await requestResult(index.getAll(id));
    const headerStore = hasHeaders ? tx.objectStore('conversationHeaders') : null;
    for (const conversation of records) {
      const updatedAt = Date.now();
      // `rev` must move with the row: leaving it alone let another tab write a
      // stale copy back through saveConversation's optimistic-lock gate.
      const rev = (Number(conversation.rev) || 0) + 1;
      conversations.put({ ...conversation, projectId: DEFAULT_PROJECT_ID, updatedAt, rev });
      // The sidebar reads the header's projectId, so moving only the
      // conversation made the row vanish from BOTH folders until it was saved
      // again.
      if (headerStore) {
        const header = await requestResult(headerStore.get(conversation.id));
        if (header) headerStore.put({ ...header, projectId: DEFAULT_PROJECT_ID, updatedAt, rev });
      }
    }
    projects.delete(id);
    if (hasTombstones && existed) await putSyncTombstones('projects', id, tx);
    await done;
    if (!hasTombstones && existed) await putSyncTombstones('projects', id);
  }

  async function listConversations(projectId, limit = 0, offset = 0) {
    const off = Math.max(0, offset || 0);
    if (projectId) {
      // 优先走轻量头表拿 Top-N id，再按 id 取全量，避免一次性加载该 project 下所有大对象
      if (limit > 0) {
        try {
          if (db.objectStoreNames.contains('conversationHeaders')) {
            const hTx = db.transaction('conversationHeaders', 'readonly');
            const hStore = hTx.objectStore('conversationHeaders');
            const headers = await requestResult(hStore.index('projectId').getAll(projectId));
            if (headers.length > 0) {
              headers.sort(
                (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
              );
              const ids = headers.slice(off, off + limit).map((h) => h.id);
              // 新事务取全量，避免原事务因异步等待而 auto-commit
              const cTx = db.transaction('conversations', 'readonly');
              const cStore = cTx.objectStore('conversations');
              const results = await Promise.all(ids.map((id) => requestResult(cStore.get(id))));
              // 过滤已删除的空洞并保持 headers 的排序
              const byId = new Map(results.filter(Boolean).map((r) => [r.id, r]));
              return ids.map((id) => byId.get(id)).filter(Boolean);
            }
          }
        } catch {
          // 回退到旧路径
        }
        // 回退：projectId getAll + sort + slice（仍可能重，但仅在 header 表不可用时）
      }
      const tx = db.transaction('conversations', 'readonly');
      const store = tx.objectStore('conversations');
      const records = await requestResult(store.index('projectId').getAll(projectId));
      records.sort(
        (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
      );
      if (limit > 0) return records.slice(off, off + limit);
      return off ? records.slice(off) : records;
    }
    const tx = db.transaction('conversations', 'readonly');
    const store = tx.objectStore('conversations');
    // Use cursor for efficient reverse iteration with limit, avoid loading all + reverse
    if (limit > 0) {
      return new Promise((resolve, reject) => {
        const results = [];
        const index = store.index('updatedAt');
        const request = index.openCursor(null, 'prev');
        let skipped = 0;
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve(results);
            return;
          }
          if (skipped < off) {
            skipped++;
            cursor.continue();
            return;
          }
          if (results.length < limit) {
            results.push(cursor.value);
            cursor.continue();
          } else {
            resolve(results);
          }
        };
        request.onerror = () => reject(request.error);
      });
    }
    const records = await requestResult(store.index('updatedAt').getAll());
    records.reverse();
    return off ? records.slice(off) : records;
  }

  async function countConversations(projectId) {
    const tx = db.transaction('conversations', 'readonly');
    const store = tx.objectStore('conversations');
    if (projectId) {
      const count = await requestResult(store.index('projectId').count(projectId));
      return Number(count) || 0;
    }
    const count = await requestResult(store.count());
    return Number(count) || 0;
  }

  async function countConversationHeaders(projectId) {
    try {
      if (!db.objectStoreNames.contains('conversationHeaders')) return 0;
      const tx = db.transaction('conversationHeaders', 'readonly');
      const store = tx.objectStore('conversationHeaders');
      if (projectId) {
        const count = await requestResult(store.index('projectId').count(projectId));
        return Number(count) || 0;
      }
      const count = await requestResult(store.count());
      return Number(count) || 0;
    } catch {
      return 0;
    }
  }

  async function repairConversationHeaders() {
    // Two-way self-heal: add headers missing for existing conversations, and
    // delete orphan headers whose conversation is gone. Orphans render as
    // history entries that fail to open, so they must not be left behind.
    try {
      if (!db.objectStoreNames.contains('conversationHeaders')) return { repaired: 0 };
      // Keys only: getAll() would pull every full conversation (inline base64
      // images included) into memory on every boot.
      const kTx = db.transaction(['conversations', 'conversationHeaders'], 'readonly');
      const convKeyReq = kTx.objectStore('conversations').getAllKeys();
      const headerKeyReq = kTx.objectStore('conversationHeaders').getAllKeys();
      const convKeys = await requestResult(convKeyReq);
      const headerKeys = await requestResult(headerKeyReq);
      const convIds = new Set(convKeys);
      const headerIds = new Set(headerKeys);
      const missingIds = convKeys.filter((id) => !headerIds.has(id));
      const orphanIds = headerKeys.filter((id) => !convIds.has(id));
      if (missingIds.length === 0 && orphanIds.length === 0) return { repaired: 0 };

      // Read the needed records before opening the write transaction: awaiting
      // an unrelated request while the write transaction is open would let it
      // auto-commit before any put is issued.
      const needed = [];
      if (missingIds.length > 0) {
        const wanted = new Set(missingIds);
        const convs = await requestResult(
          db.transaction('conversations', 'readonly').objectStore('conversations').getAll()
        );
        for (const c of convs) {
          if (wanted.has(c.id)) needed.push(c);
        }
      }

      const wTx = db.transaction('conversationHeaders', 'readwrite');
      const wStore = wTx.objectStore('conversationHeaders');
      for (const c of needed) {
        wStore.put({
          id: c.id,
          title: c.title,
          updatedAt: c.updatedAt,
          createdAt: c.createdAt,
          projectId: c.projectId,
          messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
          rev: Number(c.rev) || 0,
        });
      }
      for (const id of orphanIds) wStore.delete(id);
      await transactionDone(wTx);
      console.warn(
        '[HLabsStorage] repaired headers: +' + needed.length + ' / -' + orphanIds.length
      );
      return { repaired: needed.length, removed: orphanIds.length };
    } catch (e) {
      console.warn('[HLabsStorage] repair headers failed', e);
      return { repaired: 0, error: e };
    }
  }

  /**
   * The row shape the sidebar holds and writes back through saveConversation.
   *
   * `rev` has to travel with the header: the sidebar renames a conversation by
   * saving the row it holds, and the optimistic lock can only engage when that
   * row carries the revision it was derived from. A header written before
   * revisions existed reads as 0, which is exactly what the lock derives from a
   * revision-less stored record — so it stays writable instead of conflicting
   * forever.
   */
  function toHeaderRow(record) {
    return { ...record, rev: Number(record.rev) || 0 };
  }

  async function listConversationHeaders(projectId, limit = 80, offset = 0) {
    // 优先走轻量表，避免加载完整 messages
    try {
      const tx = db.transaction('conversationHeaders', 'readonly');
      const store = tx.objectStore('conversationHeaders');
      let records;
      if (projectId) {
        // headers 体积小，getAll+sort 可接受；但 limit>0 时避免全量 sort 的重复开销
        if (limit > 0) {
          const all = await requestResult(store.index('projectId').getAll(projectId));
          all.sort(
            (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
          );
          const start = Math.max(0, offset || 0);
          records = all.slice(start, start + limit);
        } else {
          records = await requestResult(store.index('projectId').getAll(projectId));
          records.sort(
            (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
          );
          if (offset) records = records.slice(offset);
        }
      } else if (limit > 0) {
        records = await new Promise((resolve, reject) => {
          const results = [];
          const index = store.index('updatedAt');
          const request = index.openCursor(null, 'prev');
          let skipped = 0;
          const off = Math.max(0, offset || 0);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
              resolve(results);
              return;
            }
            if (skipped < off) {
              skipped++;
              cursor.continue();
              return;
            }
            if (results.length < limit) {
              results.push(cursor.value);
              cursor.continue();
            } else resolve(results);
          };
          request.onerror = () => reject(request.error);
        });
      } else {
        records = await requestResult(store.index('updatedAt').getAll());
        records.reverse();
        if (offset) records = records.slice(offset);
      }
      if (records.length > 0) return records.map(toHeaderRow);
      // 空表但全量表可能有数：静默触发单次懒修复，下次读取即命中
      // 避免无限递归，仅在 offset===0 时尝试
      if (offset === 0) {
        const cCount = await countConversations(projectId).catch(() => 0);
        if (cCount > 0) {
          console.warn(
            '[HLabsStorage] headers empty but conversations have',
            cCount,
            '— repairing'
          );
          await repairConversationHeaders().catch(() => {});
          // 修复后重试一次轻表读取
          try {
            const retryTx = db.transaction('conversationHeaders', 'readonly');
            const retryStore = retryTx.objectStore('conversationHeaders');
            let retryRecords;
            if (projectId) {
              const all = await requestResult(retryStore.index('projectId').getAll(projectId));
              all.sort(
                (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
              );
              retryRecords = limit > 0 ? all.slice(0, limit) : all;
            } else if (limit > 0) {
              retryRecords = await new Promise((resolve, reject) => {
                const results = [];
                const idx = retryStore.index('updatedAt');
                const req = idx.openCursor(null, 'prev');
                req.onsuccess = () => {
                  const cur = req.result;
                  if (cur && results.length < limit) {
                    results.push(cur.value);
                    cur.continue();
                  } else resolve(results);
                };
                req.onerror = () => reject(req.error);
              });
            } else {
              retryRecords = await requestResult(retryStore.getAll());
              retryRecords.reverse();
            }
            if (retryRecords.length > 0) return retryRecords.map(toHeaderRow);
          } catch {
            /* ignore: best-effort, failure is non-fatal */
          }
        }
      }
    } catch (e) {
      console.warn('[HLabsStorage] listConversationHeaders light table failed, fallback', e);
    }
    const full = await listConversations(projectId, limit, offset);
    return full.map((c) => ({
      id: c.id,
      title: c.title,
      updatedAt: c.updatedAt,
      createdAt: c.createdAt,
      projectId: c.projectId,
      messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
      rev: Number(c.rev) || 0,
    }));
  }

  async function getConversation(id) {
    const tx = db.transaction('conversations', 'readonly');
    const record = await requestResult(tx.objectStore('conversations').get(id));
    // 旧版本写入的记录可能缺 messages/mountedDocIds 字段，读取时统一补齐，
    // 避免 state 里出现没有 messages 数组的会话（发送时直接崩溃）。
    // 不存在时保持 undefined（与既有调用方/测试的判空约定一致）。
    if (!record) return undefined;
    return normalizeConversation(record);
  }

  // ── Message search index (v11) ───────────────────────────────────────────
  //
  // IndexedDB has no substring index, so cross-conversation full-text search is
  // a scan. Doing that scan over `conversations` would read base64 image
  // payloads on every keystroke, so message text is mirrored into a small
  // derived store instead. It is maintained inline by every write path that
  // touches conversations, and backfilled once for databases created before v11.
  const MAX_INDEXED_MESSAGES_PER_CONVERSATION = 2_000;
  const MAX_INDEXED_MESSAGE_CHARS = 20_000;
  /** Guard for a query that matches nothing: never walk an unbounded corpus. */
  const MAX_SEARCH_SCANNED_ROWS = 50_000;

  /** Trimmed, length-capped text of one message; '' when it carries none. */
  function indexedMessageText(message) {
    const text = typeof message?.content === 'string' ? message.content.trim() : '';
    return text.slice(0, MAX_INDEXED_MESSAGE_CHARS);
  }

  /**
   * Replace the search rows of one conversation.
   *
   * `previous` is the record this write replaces, or null when the index state
   * for the conversation is unknown (backfill, import) and every row must be
   * written. When it is known, only rows whose message actually changed are
   * rewritten: this runs on every debounced save — once per streamed answer —
   * and rewriting the whole conversation made each reply cost O(messages).
   * Rows denormalize the title and projectId, so a change to either one still
   * invalidates every row.
   *
   * Deliberately synchronous: it runs inside a caller-owned readwrite
   * transaction, where an extra `await` risks letting the transaction
   * auto-commit mid-way.
   */
  function indexConversationMessages(searchStore, conversation, previous = null) {
    const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
    const counted = Math.min(messages.length, MAX_INDEXED_MESSAGES_PER_CONVERSATION);
    const previousMessages = Array.isArray(previous?.messages) ? previous.messages : null;
    const previousCount = previousMessages
      ? Math.min(previousMessages.length, MAX_INDEXED_MESSAGES_PER_CONVERSATION)
      : 0;
    const updatedAt = Number(conversation.updatedAt) || Date.now();
    const projectId = conversation.projectId || DEFAULT_PROJECT_ID;
    // The title is denormalized into every row so a search result can be rendered
    // without joining back to conversationHeaders — a hit may be far outside the
    // page of headers the UI holds, and the stand-in would otherwise read
    // "New chat". Renames rewrite all of a conversation's rows anyway.
    const title = conversation.title || '';
    if (!previousMessages) {
      // Unknown index state: the previous rows are not described by any record
      // we hold (backfill of a pre-v11 database, a restore, or a repair after an
      // interrupted backfill). One bounded range delete clears every row this
      // conversation could own — including rows past the current count — so the
      // rewrite below cannot leave a stale row behind.
      dropConversationMessages(searchStore, conversation.id);
    }
    const rewriteAll =
      !previousMessages ||
      String(previous.title || '') !== title ||
      (previous.projectId || DEFAULT_PROJECT_ID) !== projectId;
    // Span is the longer of the previous and current lists, so shrinking a
    // conversation cannot leave orphaned rows behind.
    const span = Math.max(previousCount, counted);
    for (let i = 0; i < span; i += 1) {
      const text = i < counted ? indexedMessageText(messages[i]) : '';
      const previousText = i < previousCount ? indexedMessageText(previousMessages[i]) : '';
      const role = i < counted ? messages[i].role || 'user' : '';
      const previousRole = i < previousCount ? previousMessages[i].role || 'user' : '';
      if (!rewriteAll && text === previousText && role === previousRole) continue;
      const key = `${conversation.id}:${i}`;
      if (!text) {
        // Only touch keys a previous row could occupy; on an unknown snapshot
        // the range delete above already covered them.
        if (i < previousCount) searchStore.delete(key);
        continue;
      }
      searchStore.put({
        id: key,
        conversationId: conversation.id,
        projectId,
        title,
        role,
        text,
        // Precomputed: a query that matches nothing has to walk the corpus (no
        // inverted index exists), and lowercasing each row would allocate a
        // second string per row on the way.
        textLower: text.toLowerCase(),
        updatedAt,
      });
    }
  }

  /**
   * Delete every search row of one conversation.
   *
   * Primary keys are `<conversationId>:<index>`, so a bounded key range removes
   * them without a read. Conversation ids are UUIDs (no ':'), which keeps the
   * range from catching a different conversation.
   */
  function dropConversationMessages(searchStore, conversationId) {
    searchStore.delete(IDBKeyRange.bound(`${conversationId}:`, `${conversationId}:\uffff`));
  }

  /**
   * Full-text search across every conversation's messages, newest first.
   *
   * Walks the `updatedAt` cursor descending and stops once `limit` conversations
   * have matched, so a common query costs far less than a full scan. Returns one
   * entry per conversation with up to `perConversation` matching messages; the
   * caller joins them against `conversationHeaders` for titles.
   */
  async function searchMessages(rawQuery, options = {}) {
    const query = String(rawQuery || '')
      .trim()
      .toLowerCase();
    if (!query || !db) return [];
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 30));
    const perConversation = Math.max(1, Math.min(5, Number(options.perConversation) || 2));
    const projectId =
      typeof options.projectId === 'string' && options.projectId ? options.projectId : null;

    const tx = db.transaction('messageSearch', 'readonly');
    const store = tx.objectStore('messageSearch');
    let source;
    if (projectId && store.indexNames.contains('projectIdUpdatedAt')) {
      source = store
        .index('projectIdUpdatedAt')
        .openCursor(
          IDBKeyRange.bound([projectId, 0], [projectId, Number.MAX_SAFE_INTEGER]),
          'prev'
        );
    } else {
      source = store.index('updatedAt').openCursor(null, 'prev');
    }

    const matches = new Map();
    let scanned = 0;
    // A query with no hits walks the whole index (up to MAX_SEARCH_SCANNED_ROWS
    // rows, ~1s of blocked main thread at 24k rows). The caller passes a signal
    // so the next keystroke stops the running scan instead of queueing another
    // one on top of it. We stop advancing the cursor rather than aborting the
    // transaction: a read-only transaction aborts noisily, and each cursor step
    // is tens of microseconds, so the scan ends almost immediately anyway.
    const signal = options.signal;
    if (signal?.aborted) return [];
    await new Promise((resolve, reject) => {
      source.onerror = () => reject(source.error);
      source.onsuccess = () => {
        const cursor = source.result;
        if (!cursor || signal?.aborted === true) {
          resolve();
          return;
        }
        if (matches.size >= limit || scanned >= MAX_SEARCH_SCANNED_ROWS) {
          resolve();
          return;
        }
        scanned += 1;
        const row = cursor.value;
        const text = String(row.text || '');
        // `textLower` is written alongside every row (v11 rows before this
        // field, or a row imported from an older profile, fall back to a
        // per-row lowercase).
        const haystack = typeof row.textLower === 'string' ? row.textLower : text.toLowerCase();
        const index = haystack.indexOf(query);
        if (index >= 0) {
          const entry = matches.get(row.conversationId) || {
            conversationId: row.conversationId,
            // Carried so the caller can switch the active folder before opening
            // a hit that lives outside the one currently selected.
            projectId: row.projectId,
            title: row.title || '',
            updatedAt: Number(row.updatedAt) || 0,
            hits: [],
          };
          if (entry.hits.length < perConversation) {
            entry.hits.push({ role: row.role, index, text });
          }
          matches.set(row.conversationId, entry);
        }
        cursor.continue();
      };
    });
    // Cursor order is updatedAt-descending, so the map is already newest-first.
    return [...matches.values()];
  }

  /**
   * Build the search index for databases that predate v11 (and for any
   * conversation written before the inline maintenance existed). Runs once.
   */
  async function repairMessageSearch() {
    if (!db.objectStoreNames.contains('messageSearch')) return 0;
    if (await getSetting('messageSearchBackfilled', false)) return 0;
    const tx = db.transaction(['conversations', 'messageSearch'], 'readwrite');
    const done = transactionDone(tx);
    const conversations = tx.objectStore('conversations');
    const search = tx.objectStore('messageSearch');
    let indexed = 0;
    await new Promise((resolve, reject) => {
      const request = conversations.openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        indexConversationMessages(search, cursor.value);
        indexed += 1;
        cursor.continue();
      };
    });
    await done;
    // Only after a complete pass: a half-built index would otherwise be trusted
    // forever, and search would silently miss messages.
    await setSetting('messageSearchBackfilled', true);
    return indexed;
  }

  /**
   * Persist one conversation.
   *
   * `options.baseRev` is the revision this tab's copy was derived from. If the
   * stored record has moved on since (another tab saved, or deleted it), the
   * write is refused and `{ conflict: true }` is returned instead — otherwise
   * the last flush silently wins, dropping the other tab's edits, and a delete
   * followed by a stale flush would resurrect the conversation.
   *
   * A row without a `messages` array is a partial write: it is the shape the
   * sidebar holds (see listConversationHeaders) and renames a conversation
   * through. It may never remove what it does not describe — not the stored
   * messages, and not the conversation itself.
   */
  async function saveConversation(conversation, options = {}) {
    const record = normalizeConversation(conversation);
    const baseRev = Number.isFinite(options.baseRev) ? Number(options.baseRev) : undefined;
    const stores = ['conversations'];
    try {
      if (db.objectStoreNames.contains('conversationHeaders')) stores.push('conversationHeaders');
      if (db.objectStoreNames.contains('messageSearch')) stores.push('messageSearch');
    } catch {
      // ignore
    }
    const tx = db.transaction(stores, 'readwrite');
    const store = tx.objectStore('conversations');
    // Read-then-write in one transaction: a read outside it could race with the
    // other tab's write landing in between.
    const stored = await requestResult(store.get(record.id));
    // normalizeConversation reads a missing `messages` as "no messages", and the
    // put below replaces the whole row — so a header-shaped rename used to wipe
    // the conversation it was renaming. Only an explicit array replaces the
    // stored list; an absent one keeps it. With no stored row there is nothing
    // to rename: refuse instead of resurrecting a deleted conversation as an
    // empty shell, which peers would then pull as the truth.
    if (!Array.isArray(conversation.messages)) {
      if (!stored) {
        await transactionDone(tx); // nothing queued; let it settle
        return { conflict: true, id: record.id, rev: 0 };
      }
      if (Array.isArray(stored.messages)) record.messages = stored.messages;
    }
    if (baseRev !== undefined && Number(stored?.rev || 0) !== baseRev) {
      await transactionDone(tx); // nothing queued; let it settle
      return { conflict: true, id: record.id, rev: Number(stored?.rev || 0) };
    }
    record.rev = Number(stored?.rev || 0) + 1;
    record.updatedAt = Date.now();
    store.put(record);
    if (stores.includes('conversationHeaders')) {
      tx.objectStore('conversationHeaders').put({
        id: record.id,
        title: record.title,
        updatedAt: record.updatedAt,
        createdAt: record.createdAt,
        projectId: record.projectId,
        messageCount: Array.isArray(record.messages) ? record.messages.length : 0,
        // The sidebar writes back through this row, so it must carry the
        // revision its next save bases on — without it the lock above never
        // engaged and the rename went through as a blind full-row put.
        rev: record.rev,
      });
    }
    if (stores.includes('messageSearch')) {
      // The stored record is the pre-write copy: it tells the index which rows
      // are already up to date and only the changed tail needs writing.
      indexConversationMessages(tx.objectStore('messageSearch'), record, stored);
    }
    await transactionDone(tx);
    broadcastChange('conversation', record.id, { rev: record.rev });
    return record;
  }

  async function deleteConversation(id) {
    const stores = ['conversations', 'runs'];
    try {
      if (db.objectStoreNames.contains('conversationHeaders')) stores.push('conversationHeaders');
      if (db.objectStoreNames.contains('messageSearch')) stores.push('messageSearch');
      // Tombstones commit with the rows they describe (see putSyncTombstones).
      if (db.objectStoreNames.contains('syncTombstones')) stores.push('syncTombstones');
    } catch {
      // ignore
    }
    const tx = db.transaction(stores, 'readwrite');
    const done = transactionDone(tx);
    // Read before deleting: a tombstone for an id that never existed is
    // permanent server-side (LWW) and would block a future row with that id.
    // Both rows are independently synced, so each is checked on its own.
    const existed = Boolean(await requestResult(tx.objectStore('conversations').get(id)));
    const hasHeaders = stores.includes('conversationHeaders');
    const headerExisted = hasHeaders
      ? Boolean(await requestResult(tx.objectStore('conversationHeaders').get(id)))
      : false;
    tx.objectStore('conversations').delete(id);
    try {
      if (hasHeaders) tx.objectStore('conversationHeaders').delete(id);
      if (stores.includes('messageSearch'))
        dropConversationMessages(tx.objectStore('messageSearch'), id);
    } catch {
      // ignore
    }
    const runs = tx.objectStore('runs');
    const records = await requestResult(runs.index('conversationId').getAll(id));
    for (const run of records) runs.delete(run.id);
    if (stores.includes('syncTombstones')) {
      if (existed) await putSyncTombstones('conversations', id, tx);
      if (headerExisted) await putSyncTombstones('conversationHeaders', id, tx);
    }
    await done;
    if (!stores.includes('syncTombstones')) {
      if (existed) await putSyncTombstones('conversations', id);
      if (headerExisted) await putSyncTombstones('conversationHeaders', id);
    }
    broadcastChange('conversation', id, { deleted: true });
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

  /**
   * The unique-index key of a memory: NFKC, lowercased, whitespace collapsed.
   *
   * Every path that writes a memories row has to derive this the same way —
   * `saveMemory`, `importAll` and the sync apply path — or two rows for the same
   * sentence end up under different keys and the unique index aborts the write.
   */
  function normalizeMemoryText(text) {
    return String(text || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  async function saveMemory(content, sourceConversationId) {
    const value = String(content || '')
      .trim()
      .slice(0, 500);
    if (!value) return null;
    const normalized = normalizeMemoryText(value);
    const tx = db.transaction('memories', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('memories');
    const existing = await requestResult(store.index('normalized').get(normalized));
    const now = Date.now();
    const record = existing
      ? { ...existing, content: value, updatedAt: now }
      : {
          id: uid(),
          content: value,
          normalized,
          sourceConversationId,
          createdAt: now,
          updatedAt: now,
        };
    store.put(record);
    await done;
    broadcastChange('memory', record.id);
    return record;
  }

  async function deleteMemory(id) {
    const hasTombstones = db.objectStoreNames.contains('syncTombstones');
    const tx = db.transaction(
      hasTombstones ? ['memories', 'syncTombstones'] : 'memories',
      'readwrite'
    );
    const store = tx.objectStore('memories');
    // See deleteConversation: only a real deletion earns a tombstone, and it
    // commits with the delete itself.
    const existed = Boolean(await requestResult(store.get(id)));
    store.delete(id);
    if (hasTombstones && existed) await putSyncTombstones('memories', id, tx);
    await transactionDone(tx);
    if (!hasTombstones && existed) await putSyncTombstones('memories', id);
    broadcastChange('memory', id);
  }

  // ── Knowledge base (kbDocs / kbChunks / kbVectors) ──
  // One doc → many text chunks → one vector per chunk (kbVectors key mirrors
  // the chunk id). Deleting a doc cascades to both child stores.

  /**
   * Normalize a knowledge-base doc row for storage.
   *
   * `preserveUpdatedAt` is for the sync apply path (see normalizeProjectRecord):
   * a pulled row keeps the peer's last-write-wins timestamp. Stamping "now"
   * instead made every applied row look like a fresh local edit, so the next
   * push collected it and sent it straight back — the two peers bounced the same
   * doc between them forever, bumping the server revision on every round. A
   * local write (saveKbDoc) still stamps "now".
   */
  function normalizeKbDoc(doc, preserveUpdatedAt = false) {
    const now = Date.now();
    return {
      ...doc,
      id: doc.id || uid(),
      name: String(doc.name || 'document').slice(0, 240),
      mimeType: String(doc.mimeType || '').slice(0, 120),
      size: Number(doc.size) || 0,
      hash: doc.hash ? String(doc.hash) : '',
      status: ['indexing', 'ready', 'error'].includes(doc.status) ? doc.status : 'ready',
      error: doc.error ? String(doc.error).slice(0, 300) : '',
      chunkCount: Number(doc.chunkCount) || 0,
      textChars: Number(doc.textChars) || 0,
      embeddingModel: doc.embeddingModel ? String(doc.embeddingModel) : '',
      dims: Number(doc.dims) || 0,
      createdAt: Number(doc.createdAt) || now,
      updatedAt: preserveUpdatedAt ? Number(doc.updatedAt) || now : now,
    };
  }

  async function listKbDocs() {
    const tx = db.transaction('kbDocs', 'readonly');
    const records = await requestResult(tx.objectStore('kbDocs').getAll());
    return records.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
  }

  async function getKbDoc(id) {
    const tx = db.transaction('kbDocs', 'readonly');
    return requestResult(tx.objectStore('kbDocs').get(id));
  }

  async function saveKbDoc(doc) {
    const record = normalizeKbDoc(doc);
    const tx = db.transaction('kbDocs', 'readwrite');
    tx.objectStore('kbDocs').put(record);
    await transactionDone(tx);
    broadcastChange('kb', record.id);
    return record;
  }

  /**
   * Delete a doc and cascade to its chunks and vectors.
   *
   * The cascade walks the `docId` index with a cursor instead of a `getAll`:
   * a large doc holds thousands of chunks whose text would otherwise all be
   * materialized at once. Tombstones are written inside the same transaction as
   * the deletes — a crash in between used to leave peers holding rows nothing
   * would ever delete again (the tombstone is the only delete signal).
   *
   * Chunk tombstones stay per chunk: the server keeps chunks as independent
   * rows, so a doc-level tombstone alone would leave every peer's chunks in
   * place (and restore them on a full pull). Collapsing them needs a
   * server-side cascade — see the sync-store notes in the change report.
   */
  async function deleteKbDoc(id) {
    const stores = ['kbDocs', 'kbChunks', 'kbVectors'];
    const hasTombstones = db.objectStoreNames.contains('syncTombstones');
    if (hasTombstones) stores.push('syncTombstones');
    const tx = db.transaction(stores, 'readwrite');
    const done = transactionDone(tx);
    const docs = tx.objectStore('kbDocs');
    const chunks = tx.objectStore('kbChunks');
    const vectors = tx.objectStore('kbVectors');
    // Only a real deletion earns a tombstone (see deleteConversation).
    const docExisted = Boolean(await requestResult(docs.get(id)));
    const chunkIds = await new Promise((resolve, reject) => {
      const ids = [];
      const request = chunks.index('docId').openCursor(IDBKeyRange.only(id));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(ids);
          return;
        }
        ids.push(cursor.primaryKey);
        cursor.delete();
        vectors.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
    docs.delete(id);
    if (hasTombstones) {
      const tombStore = tx.objectStore('syncTombstones');
      const at = Date.now();
      if (docExisted) tombStore.put({ key: `kbDocs:${id}`, table: 'kbDocs', id, at });
      for (const chunkId of chunkIds) {
        tombStore.put({ key: `kbChunks:${chunkId}`, table: 'kbChunks', id: chunkId, at });
      }
    }
    await done;
    broadcastChange('kb', id);
  }

  /** Replace every chunk of a doc (and drop its stale vectors) in one transaction. */
  async function replaceKbChunks(docId, texts) {
    const list = (Array.isArray(texts) ? texts : []).map((text) => String(text ?? ''));
    const stores = ['kbChunks', 'kbVectors'];
    const hasTombstones = db.objectStoreNames.contains('syncTombstones');
    // The removed chunks and their tombstones commit together (see
    // putSyncTombstones): re-indexing is the common path, and a crash between
    // two transactions used to leave peers holding chunks nothing would delete.
    if (hasTombstones) stores.push('syncTombstones');
    const tx = db.transaction(stores, 'readwrite');
    const done = transactionDone(tx);
    const chunkStore = tx.objectStore('kbChunks');
    const vectorStore = tx.objectStore('kbVectors');
    const existing = await requestResult(chunkStore.index('docId').getAll(docId));
    for (const old of existing) {
      chunkStore.delete(old.id);
      vectorStore.delete(old.id);
    }
    const records = list.map((text, ord) => {
      const id = uid();
      chunkStore.put({ id, docId, ord, text, updatedAt: Date.now() });
      return { id, docId, ord, text };
    });
    const removedIds = existing.map((chunk) => chunk.id);
    if (hasTombstones) await putSyncTombstones('kbChunks', removedIds, tx);
    await done;
    if (!hasTombstones) await putSyncTombstones('kbChunks', removedIds);
    broadcastChange('kb', docId);
    return records;
  }

  /** Upsert embedding vectors keyed by chunk id (Float32Array is native IDB). */
  async function putKbVectors(entries) {
    const list = (Array.isArray(entries) ? entries : []).filter(
      (entry) => entry && entry.id && entry.vector
    );
    if (list.length === 0) return;
    const tx = db.transaction('kbVectors', 'readwrite');
    const store = tx.objectStore('kbVectors');
    for (const entry of list) store.put({ id: entry.id, vector: entry.vector });
    await transactionDone(tx);
  }

  async function listKbChunksByDoc(docId) {
    const tx = db.transaction('kbChunks', 'readonly');
    const records = await requestResult(tx.objectStore('kbChunks').index('docId').getAll(docId));
    return records.sort((a, b) => (Number(a.ord) || 0) - (Number(b.ord) || 0));
  }

  /** Fetch vectors for a set of chunk ids; missing entries are simply absent. */
  async function listKbVectorsByDoc(chunkIds) {
    const ids = (Array.isArray(chunkIds) ? chunkIds : []).filter(Boolean);
    if (ids.length === 0) return [];
    const tx = db.transaction('kbVectors', 'readonly');
    const store = tx.objectStore('kbVectors');
    const results = await Promise.all(ids.map((id) => requestResult(store.get(id))));
    return results.filter(Boolean);
  }

  /** Drop every vector for a doc's current chunks (used before a re-embed so a
   *  mid-way failure cannot mix vectors from two different embedding models). */
  async function clearKbVectorsByDoc(docId) {
    if (!docId) return;
    const tx = db.transaction(['kbChunks', 'kbVectors'], 'readwrite');
    const done = transactionDone(tx);
    const chunkRecords = await requestResult(
      tx.objectStore('kbChunks').index('docId').getAll(docId)
    );
    const vectors = tx.objectStore('kbVectors');
    for (const chunk of chunkRecords) vectors.delete(chunk.id);
    await done;
  }

  /** Crash recovery: a doc stuck in 'indexing' (browser closed mid-ingest) can
   *  never resume — flip it to 'error' so it can be deleted or re-indexed.
   *  Returns how many docs were fixed. */
  async function normalizeInterruptedKbDocs() {
    const tx = db.transaction('kbDocs', 'readwrite');
    const store = tx.objectStore('kbDocs');
    const records = await requestResult(store.getAll());
    let fixed = 0;
    for (const record of records) {
      if (record?.status !== 'indexing') continue;
      store.put(normalizeKbDoc({ ...record, status: 'error', error: 'indexing interrupted' }));
      fixed += 1;
    }
    await transactionDone(tx);
    return fixed;
  }

  const SECRET_KEY_PATTERN =
    /(api.?key|_key\b|token|secret|password|passwd|passphrase|private.?key|auth.?token|credential|\bpat\b|\bdsn\b|database.?url|sentry.?dsn)/i;

  const SECRET_VALUE_PATTERNS = [
    /sk-[A-Za-z0-9_-]{8,}/g,
    /tvly-[A-Za-z0-9_-]{8,}/gi,
    /deepseek-[A-Za-z0-9_-]{8,}/gi,
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /(?:api[_-]?key|token|secret)["']?\s*[:=]\s*"?[A-Za-z0-9._-]{8,}/gi,
    /ghp_[A-Za-z0-9]{8,}/g,
    /github_pat_[A-Za-z0-9_]{8,}/g,
    /AKIA[0-9A-Z]{16}/g,
    /xox[bpasr]-[A-Za-z0-9-]{10,}/g,
    /glpat-[A-Za-z0-9_-]{8,}/g,
    /sk_live_[A-Za-z0-9]{8,}/g,
  ];

  function redactSecretValues(text) {
    if (typeof text !== 'string') return text;
    let out = text;
    for (const pattern of SECRET_VALUE_PATTERNS) {
      out = out.replace(pattern, '***');
    }
    return out;
  }

  /**
   * Deep-copy a value with every secret-looking property removed, wherever it
   * nests. Guards against secrets stored inside structured settings (e.g.
   * modelSettings.customProviders[].apiKey), not just top-level setting keys.
   */
  function mergeProviderKeys(incoming, existingSetting) {
    const incomingVal = incoming && incoming.value;
    const existingVal = existingSetting && existingSetting.value;
    if (!incomingVal || !Array.isArray(incomingVal.customProviders)) return incoming;
    const existingProviders = Array.isArray(existingVal?.customProviders)
      ? existingVal.customProviders
      : [];
    const byId = new Map(existingProviders.map((p) => [p.id, p]));
    incomingVal.customProviders = incomingVal.customProviders.map((p) => {
      const prev = byId.get(p.id);
      if (prev && !p.apiKey && prev.apiKey) return { ...p, apiKey: prev.apiKey };
      return p;
    });
    return incoming;
  }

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
    if (typeof value === 'string') return redactSecretValues(value);
    return value;
  }

  async function exportAll() {
    const kbChunksStore = db.transaction('kbChunks', 'readonly').objectStore('kbChunks');
    const hasAgentSessions = db.objectStoreNames.contains('agentSessions');
    const [projects, conversations, runs, settings, memories, kbDocs, kbChunks, agentSessions] =
      await Promise.all([
        listProjects(),
        listConversations(),
        listRuns(),
        requestResult(db.transaction('settings', 'readonly').objectStore('settings').getAll()),
        listMemories(),
        listKbDocs(),
        requestResult(kbChunksStore.getAll()),
        hasAgentSessions
          ? requestResult(
              db.transaction('agentSessions', 'readonly').objectStore('agentSessions').getAll()
            )
          : [],
      ]);
    return {
      format: 'hlabs-backup',
      // formatVersion stays 2: kbDocs/kbChunks/agentSessions are additive fields
      // that older builds ignore. kbVectors are deliberately excluded — they are
      // the bulk of the data and are rebuilt on demand ("重建索引") after an
      // import. agentSessions are exported raw (no stripSecrets): they carry no
      // credentials in any build that writes them, and their row shape is opaque
      // to this layer.
      formatVersion: 2,
      exportedAt: new Date().toISOString(),
      projects,
      conversations,
      runs,
      memories,
      kbDocs,
      kbChunks,
      agentSessions,
      settings: settings
        .filter((item) => !SECRET_KEY_PATTERN.test(String(item?.key || '')))
        .map((item) => stripSecrets(item)),
    };
  }

  async function importAll(payload, options = {}) {
    const { dryRun = false, allowOverwrite = false } = options;
    if (!payload || payload.format !== 'hlabs-backup' || ![1, 2].includes(payload.formatVersion)) {
      throw new Error(t('store.unsupportedBackupFormat'));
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
      throw new Error(t('store.idConflict', { count: conflicts }));
    }
    const existingSettings = await requestResult(
      db.transaction('settings', 'readonly').objectStore('settings').getAll()
    );
    const existingModelSettings = (existingSettings || []).find(
      (item) => item && item.key === 'modelSettings'
    );
    // Read existing memories via a separate readonly transaction *before* the
    // readwrite import transaction opens. Awaiting a request inside an active
    // readwrite transaction lets IndexedDB auto-commit it mid-loop, so the
    // dedupe lookup must not happen there. The Map also catches duplicates
    // within the payload itself as the loop records every imported norm.
    const existingMemories = await requestResult(
      db.transaction('memories', 'readonly').objectStore('memories').getAll()
    );
    const memoryIdsByNorm = new Map(
      existingMemories.map((memory) => [memory.normalized, memory.id])
    );
    // Read the cursor before the import transaction opens: a readonly request on
    // a store the readwrite transaction also holds would queue behind it and
    // deadlock the await below.
    const lastPushedAt = Number(await getSyncMeta('lastPushAt', 0)) || 0;
    const storeNames = [
      'projects',
      'conversations',
      'runs',
      'settings',
      'memories',
      'kbDocs',
      'kbChunks',
      'conversationHeaders',
      'messageSearch',
    ];
    // Cursor bookkeeping rides in the same transaction as the imported rows:
    // the reset is only correct if it lands together with the data it describes.
    // agentSessions is imported too — leaving it out silently dropped it on
    // every restore.
    for (const name of ['agentSessions', 'syncMeta', 'syncTombstones']) {
      if (db.objectStoreNames.contains(name)) storeNames.push(name);
    }
    const tx = db.transaction(storeNames, 'readwrite');
    // Everything a restore writes is re-stamped with "now" instead of keeping the
    // timestamp from the backup. A restored row keeps its old `updatedAt`
    // otherwise, and the shared store still holds the tombstone of whatever was
    // deleted since the backup was taken: the first push after the import loses
    // that comparison, the server answers "tombstoned", and the row the user just
    // restored is deleted again on the next pull — silently. Stamping the import
    // as the newest write is also what "import this backup" means: for a row both
    // sides hold, the imported copy wins.
    const importedAt = Date.now();
    for (const project of payload.projects || [])
      tx.objectStore('projects').put(normalizeProjectRecord(project, importedAt));
    for (const conversation of payload.conversations || []) {
      const normalized = normalizeConversation({ ...conversation, updatedAt: importedAt });
      tx.objectStore('conversations').put(normalized);
      // Imported conversations bypass saveConversation, so the search index has
      // to be fed here too — otherwise a restore leaves message text unsearchable.
      indexConversationMessages(tx.objectStore('messageSearch'), normalized);
      tx.objectStore('conversationHeaders').put({
        id: normalized.id,
        title: normalized.title,
        updatedAt: normalized.updatedAt,
        createdAt: normalized.createdAt,
        projectId: normalized.projectId,
        messageCount: Array.isArray(normalized.messages) ? normalized.messages.length : 0,
        rev: Number(normalized.rev) || 0,
      });
    }
    for (const run of payload.runs || []) tx.objectStore('runs').put(run);
    // 导入不带 kbVectors（见 exportAll）——重置向量标记，避免"有旧模型标记却
    // 无向量"的脏状态让 canVector 误判后每轮白付一次 query embedding。
    // 文本块仍在，BM25 检索即刻可用；重建索引后恢复向量检索。
    for (const doc of payload.kbDocs || [])
      tx.objectStore('kbDocs').put(normalizeKbDoc({ ...doc, embeddingModel: '', dims: 0 }));
    for (const chunk of payload.kbChunks || []) {
      if (!chunk || !chunk.id || !chunk.docId) continue;
      // Chunks carry their own tombstones (the server keeps them as independent
      // rows), so they need the same fresh stamp as the doc that owns them.
      tx.objectStore('kbChunks').put({
        ...chunk,
        ord: Number(chunk.ord) || 0,
        updatedAt: importedAt,
      });
    }
    for (const setting of payload.settings || []) {
      if (!setting || SECRET_KEY_PATTERN.test(String(setting.key || ''))) continue;
      let next = stripSecrets(setting);
      if (setting.key === 'modelSettings') next = mergeProviderKeys(next, existingModelSettings);
      tx.objectStore('settings').put({ ...next, updatedAt: importedAt });
    }
    const memoryStore = tx.objectStore('memories');
    for (const memory of payload.memories || []) {
      const norm = normalizeMemoryText(memory?.normalized || memory?.content);
      if (!norm) continue;
      const existingId = memoryIdsByNorm.get(norm);
      // Dedupe by normalized content; a colliding id would otherwise abort the
      // whole import via the unique index.
      memoryStore.put({
        ...memory,
        normalized: norm,
        ...(existingId ? { id: existingId } : {}),
        updatedAt: importedAt,
      });
      memoryIdsByNorm.set(norm, existingId || memory.id);
    }
    if (storeNames.includes('agentSessions')) {
      const sessionStore = tx.objectStore('agentSessions');
      for (const session of payload.agentSessions || []) {
        if (!session || typeof session !== 'object' || !session.id) continue;
        sessionStore.put(session);
      }
    }
    // The default project is part of the data contract: a backup whose projects
    // array is empty must still leave the app with a workspace.
    const projectStore = tx.objectStore('projects');
    if (!(await requestResult(projectStore.get(DEFAULT_PROJECT_ID)))) {
      projectStore.put(defaultProject());
    }
    if (storeNames.includes('syncMeta')) {
      // Reset the push cursor so the whole restored dataset is re-pushed. The
      // rows are stamped "now" (see above), which is above any cursor this
      // profile could hold — but the bound is strict (`updatedAt > since`), so a
      // row stamped in the same millisecond as the cursor would be skipped
      // forever. Zero removes that case entirely.
      // Tombstones the previous cursor already shipped are dropped along with
      // it: replaying them would bump the server's revision once per tombstone
      // and wake every other client for changes they already applied.
      if (lastPushedAt > 0 && storeNames.includes('syncTombstones')) {
        const tombStore = tx.objectStore('syncTombstones');
        await new Promise((resolve, reject) => {
          const request = tombStore.index('at').openCursor(IDBKeyRange.upperBound(lastPushedAt));
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
              resolve();
              return;
            }
            cursor.delete();
            cursor.continue();
          };
        });
      }
      tx.objectStore('syncMeta').put({ key: 'lastPushAt', value: 0 });
      // Drop the server cursor too: zero forces one full re-pull, which is what
      // converges the restored rows with whatever the server holds right now —
      // including tombstones written since the backup was taken.
      tx.objectStore('syncMeta').put({ key: 'lastServerRev', value: 0 });
      // Everything is pushed again after a restore, including rows a previous
      // run gave up on — otherwise the restored copies stay out of the dataset.
      tx.objectStore('syncMeta').put({ key: 'syncQuarantine', value: [] });
    }
    await transactionDone(tx);
    broadcastChange('all');
    return { conflicts };
  }

  async function clearAll() {
    // Record tombstones for every synced row first: the reset must propagate
    // through the shared store, otherwise the other version re-downloads it.
    try {
      const at = Date.now();
      const tombstoneRows = [];
      for (const table of SYNC_TABLES) {
        if (!db.objectStoreNames.contains(table)) continue;
        const rows = await requestResult(
          db.transaction(table, 'readonly').objectStore(table).getAll()
        );
        for (const row of rows) {
          const id = table === 'settings' ? row?.key : row?.id;
          if (typeof id !== 'string' || !id) continue;
          if (table === 'settings' && !syncSettingAllowed(row)) continue;
          tombstoneRows.push({ key: `${table}:${id}`, table, id, at });
        }
      }
      if (tombstoneRows.length > 0 && db.objectStoreNames.contains('syncTombstones')) {
        const tombTx = db.transaction('syncTombstones', 'readwrite');
        const tombStore = tombTx.objectStore('syncTombstones');
        for (const row of tombstoneRows) tombStore.put(row);
        await transactionDone(tombTx);
      }
    } catch (err) {
      console.warn('[HLabsStorage] failed to record sync tombstones', err);
    }
    const existing = ALL_STORES.filter((name) => {
      try {
        return db.objectStoreNames.contains(name);
      } catch {
        return false;
      }
    });
    if (existing.length > 0) {
      const tx = db.transaction(existing, 'readwrite');
      for (const name of existing) tx.objectStore(name).clear();
      await transactionDone(tx);
    }
    for (const key of LEGACY_KEYS) localStorage.removeItem(key);
    // Cursors reset: tombstones are pushed first (lastPushAt=0), then the
    // revision restarts at 0 so the next pull cannot resurrect old rows.
    try {
      if (db.objectStoreNames.contains('syncMeta')) {
        const metaTx = db.transaction('syncMeta', 'readwrite');
        metaTx.objectStore('syncMeta').clear();
        metaTx.objectStore('syncMeta').put({ key: 'lastPushAt', value: 0 });
        metaTx.objectStore('syncMeta').put({ key: 'lastServerRev', value: 0 });
        await transactionDone(metaTx);
      }
    } catch {
      // best effort
    }
    await ensureDefaultProject();
    await setSetting('legacyMigrationCompleted', true);
    await setSetting('activeProjectId', DEFAULT_PROJECT_ID);
    broadcastChange('all');
  }

  /**
   * One-time cleanup: Work 模式已移除,启动时清除存量 work/code 会话与
   * agentSessions 数据。agentSessions 对象仓库保留(删除需升 DB 版本,
   * 会触发跨标签页阻塞流程),仅清空内容。
   */
  async function purgeWorkConversations() {
    try {
      // conversationHeaders must be listed in the transaction: objectStore() on a
      // store outside its scope throws NotFoundError, which the old inner catch
      // swallowed silently — leaving orphan headers that surface in the history
      // list as conversations that cannot be opened.
      const storeNames = ['conversations', 'runs'];
      const hasHeaders = db.objectStoreNames.contains('conversationHeaders');
      if (hasHeaders) storeNames.push('conversationHeaders');
      // messageSearch must ride the same transaction: purging without dropping
      // a conversation's search rows leaves permanent ghost hits — the v11
      // backfill flag stops any later repair from ever covering them.
      const hasSearch = db.objectStoreNames.contains('messageSearch');
      if (hasSearch) storeNames.push('messageSearch');
      const tx = db.transaction(storeNames, 'readwrite');
      const done = transactionDone(tx);
      const store = tx.objectStore('conversations');
      const headerStore = hasHeaders ? tx.objectStore('conversationHeaders') : null;
      const searchStore = hasSearch ? tx.objectStore('messageSearch') : null;
      const records = await requestResult(store.getAll());
      for (const record of records) {
        if (record && (record.appMode === 'work' || record.appMode === 'code')) {
          store.delete(record.id);
          if (headerStore) headerStore.delete(record.id);
          if (searchStore) dropConversationMessages(searchStore, record.id);
          try {
            const runsStore = tx.objectStore('runs');
            const runs = await requestResult(runsStore.index('conversationId').getAll(record.id));
            for (const run of runs) runsStore.delete(run.id);
          } catch {
            // runs store may not exist in very old schemas
          }
        }
      }
      await done;
      if (searchStore) {
        // Sweep ghosts the FIRST purge pass (which had no cascade) already
        // left behind: those conversations are gone from the store, so any
        // search row whose conversation id is unknown cannot ever resolve.
        const liveTx = db.transaction('conversations', 'readonly');
        const liveIds = new Set(
          await requestResult(liveTx.objectStore('conversations').getAllKeys())
        );
        const sweepTx = db.transaction('messageSearch', 'readwrite');
        const sweepDone = transactionDone(sweepTx);
        const keys = await requestResult(sweepTx.objectStore('messageSearch').getAllKeys());
        let swept = 0;
        for (const key of keys) {
          const colon = String(key).lastIndexOf(':');
          if (colon <= 0) continue;
          const conversationId = String(key).slice(0, colon);
          if (!liveIds.has(conversationId)) {
            sweepTx.objectStore('messageSearch').delete(key);
            swept += 1;
          }
        }
        await sweepDone;
        if (swept > 0) {
          console.warn(`[HLabsStorage] swept ${swept} ghost messageSearch row(s)`);
        }
      }
      if (db.objectStoreNames.contains('agentSessions')) {
        const tx2 = db.transaction('agentSessions', 'readwrite');
        tx2.objectStore('agentSessions').clear();
        await transactionDone(tx2);
      }
    } catch (e) {
      console.warn('[HLabsStorage] work conversation purge failed', e);
    }
  }

  /** Flag-guarded wrapper: after the first successful run, later boots skip
   *  the full-store getAll scan entirely. The v2 flag reruns the pass once per
   *  device: the first purge had no messageSearch cascade, and its ghosts can
   *  only be healed by one more sweep (see purgeWorkConversations). */
  async function purgeWorkConversationsOnce() {
    let done = false;
    try {
      done = localStorage.getItem('hlabs_purge_work_done_v2') === '1';
    } catch {
      /* storage blocked (private mode) — pay the scan again */
    }
    if (done) return;
    await purgeWorkConversations();
    try {
      localStorage.setItem('hlabs_purge_work_done_v2', '1');
    } catch {
      /* next boot pays the scan again */
    }
  }

  async function storageEstimate() {
    if (!navigator.storage?.estimate) return { usage: 0, quota: 0 };
    const estimate = await navigator.storage.estimate();
    return { usage: estimate.usage || 0, quota: estimate.quota || 0 };
  }

  /** Blocking notice: the database moved underneath this tab — reload required. */
  function showAnotherTabOpen() {
    let overlay = document.getElementById('hlabs-tab-reload-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'hlabs-tab-reload-overlay';
      overlay.className = 'tab-reload-overlay';
      overlay.setAttribute('role', 'alertdialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.innerHTML =
        '<div class="tab-reload-card">' +
        '<h2>' +
        t('store.tabOpenTitle') +
        '</h2>' +
        '<p>' +
        t('store.tabOpenBody') +
        '</p>' +
        '<button type="button" id="hlabs-tab-reload-btn">' +
        t('store.refreshPage') +
        '</button>' +
        '</div>';
      overlay.querySelector('#hlabs-tab-reload-btn').addEventListener('click', () => {
        location.reload();
      });
      document.body.appendChild(overlay);
    }
    overlay.hidden = false;
  }

  /** Best-effort persistent-storage request; null when the API is unavailable. */
  async function requestPersistentStorage() {
    if (!navigator.storage?.persist) return null;
    try {
      if (navigator.storage.persisted && (await navigator.storage.persisted())) return true;
      return await navigator.storage.persist();
    } catch {
      return null;
    }
  }

  async function init() {
    db = await openDatabase();
    // Another tab opened/upgraded the database (e.g. a newer app version).
    // Close quietly and tell the user to reload: continuing would throw on
    // every later transaction with no recovery path.
    db.onversionchange = () => {
      showAnotherTabOpen();
      try {
        db.close();
      } catch {
        // already closed
      }
      // Null the handle, not just close it. A closed IDBDatabase still looks
      // usable, so every later db.transaction() throws InvalidStateError — which
      // means anything not covered by the overlay (background sync, a queued
      // persist) spams errors forever with no recovery. Nulling makes the next
      // access re-open instead.
      db = null;
    };
    db.onclose = () => {
      console.warn('[HLabsStorage] IndexedDB connection closed');
    };
    await ensureDefaultProject();
    // 自愈：若 headers 表曾经迁移失败，启动时补齐（不阻塞主流程，失败仅警告）
    try {
      await repairConversationHeaders();
    } catch (e) {
      console.warn('[HLabsStorage] header repair on init failed', e);
    }
    // 自愈：v11 之前建立的库没有消息搜索索引，一次性回填（同样不阻塞启动）
    try {
      await repairMessageSearch();
    } catch (e) {
      console.warn('[HLabsStorage] message search backfill on init failed', e);
    }
    // Work 模式已移除:清除存量 work/code 会话(一次性,重复执行为空操作)
    await purgeWorkConversationsOnce();
    const [migration, projects, settings] = await Promise.all([
      migrateLegacy(),
      listProjects(),
      getSettings(['activeProjectId', 'activeConversationId'], {
        activeProjectId: DEFAULT_PROJECT_ID,
        activeConversationId: null,
      }),
    ]);
    const activeProjectId = settings.activeProjectId ?? DEFAULT_PROJECT_ID;
    const activeConversationId = settings.activeConversationId ?? null;
    // IndexedDB is best-effort unless the origin is granted persistent storage:
    // under disk pressure the browser may evict every conversation and knowledge
    // base without warning, and HLabs has no cloud copy to restore from.
    const persistentStorage = await requestPersistentStorage();
    return { projects, activeProjectId, activeConversationId, migration, persistentStorage };
  }

  // ── Cross-version sync (server-mediated shared store) ──
  // The local IndexedDB stays authoritative for this origin; the sync layer
  // pushes rows newer than a cursor plus delete tombstones, and applies remote
  // changes with per-record last-write-wins. Sync-only stores (syncTombstones /
  // syncMeta) are deliberately outside ALL_STORES: clearAll must keep the
  // tombstones that propagate the reset.
  const SYNC_TABLES = [
    'projects',
    'conversations',
    'conversationHeaders',
    'settings',
    'memories',
    'kbDocs',
    'kbChunks',
  ];
  // Device-local settings that must never leave this browser profile.
  //
  // The credential-bearing keys belong here too. `stripSecrets` is applied only
  // on the export/import path, so without these entries the sync push carried
  // `modelSettings.customProviders[].apiKey` and the Tavily key in
  // `webSearch.apiKey` to the server verbatim — keys the backup path
  // deliberately redacts — and every peer client pulled them back down. That
  // also contradicted the assertions in tests/storage.test.ts.
  //
  // Consequence by design: provider/web-search credentials are now per-device.
  // Each client configures its own (the app already treats keys as local).
  // `usageStats` is device-local for the same reason as the active ids: each
  // device counts the tokens IT spent, and a synced counter would double-count
  // every turn that both peers pulled down.
  const SYNC_SETTING_SKIP = new Set([
    'usageStats',
    'customPrices',
    'activeProjectId',
    'activeConversationId',
    'legacyMigrationCompleted',
    'modelSettings',
    'webSearch',
  ]);

  /**
   * Reset embedding bookkeeping on a knowledge-base doc arriving from the sync
   * store.
   *
   * `kbVectors` is device-local and is NOT synced, and embeddings are only valid
   * for the model that produced them. Without this, a peer's `embeddingModel`
   * came across verbatim while its vectors did not, so the receiving client
   * believed the doc was already indexed with that model and — depending on the
   * model id — either skipped embedding entirely (retrieval silently degraded to
   * BM25) or re-embedded on every round. `importAll` has always done this; the
   * sync path bypassed it.
   */
  function remoteKbDoc(data) {
    return { ...data, embeddingModel: '', dims: 0 };
  }

  function syncSettingAllowed(record) {
    const key = String(record?.key || '');
    return Boolean(key) && !SYNC_SETTING_SKIP.has(key) && !key.startsWith('sync.');
  }

  async function putSyncTombstones(table, ids, tx = null) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(
      (id) => typeof id === 'string' && id.length > 0
    );
    if (list.length === 0) return;
    if (!db.objectStoreNames.contains('syncTombstones')) return;
    const at = Date.now();
    // Callers that already own a readwrite transaction pass it in (with
    // 'syncTombstones' in its scope): the rows and their tombstones must commit
    // together. A crash between two transactions leaves peers holding rows that
    // nothing will ever delete again — the tombstone is the only delete signal
    // that reaches them, and a full pull would even restore the rows locally.
    const owned = tx || db.transaction('syncTombstones', 'readwrite');
    const store = owned.objectStore('syncTombstones');
    for (const id of list) store.put({ key: `${table}:${id}`, table, id, at });
    if (!tx) await transactionDone(owned);
  }

  async function getSyncMeta(key, fallback = null) {
    try {
      if (!db.objectStoreNames.contains('syncMeta')) return fallback;
      const tx = db.transaction('syncMeta', 'readonly');
      const row = await requestResult(tx.objectStore('syncMeta').get(key));
      return row ? row.value : fallback;
    } catch {
      return fallback;
    }
  }

  async function setSyncMeta(key, value) {
    if (!db.objectStoreNames.contains('syncMeta')) return;
    const tx = db.transaction('syncMeta', 'readwrite');
    tx.objectStore('syncMeta').put({ key, value });
    await transactionDone(tx);
  }

  /** How many quarantined entries to remember (see quarantineSyncEntries). */
  const MAX_SYNC_QUARANTINE = 1_000;

  /**
   * Entries the server refused for good — they lost last-write-wins, or they can
   * never be stored (a blocked settings key, a table that server does not know).
   *
   * Quarantining them is what lets the push cursor advance: without it a single
   * refused entry is re-collected every round, the batch grows without bound,
   * and sync eventually dies for good with nothing in the UI to explain it. The
   * key carries the entry's timestamp, so a later edit of the same row (a new
   * `updatedAt`) is collected again instead of staying blocked forever.
   */
  function quarantineKeyOf(table, id, at) {
    return `${table}:${id}:${Number(at) || 0}`;
  }

  /** The timestamp the server will derive for a pushed row (see recordAtOf). */
  function syncRecordAtOf(table, record) {
    if (table === 'settings') return Number(record?.updatedAt) || 0;
    return Number(record?.updatedAt ?? record?.createdAt) || 0;
  }

  async function listSyncQuarantine() {
    const raw = await getSyncMeta('syncQuarantine', []);
    return Array.isArray(raw) ? raw.filter((key) => typeof key === 'string') : [];
  }

  async function quarantineSyncEntries(entries) {
    const list = (Array.isArray(entries) ? entries : []).filter(
      (entry) => entry && typeof entry.table === 'string' && typeof entry.id === 'string'
    );
    if (list.length === 0) return 0;
    const existing = await listSyncQuarantine();
    const seen = new Set(existing);
    for (const entry of list) {
      const key = quarantineKeyOf(entry.table, entry.id, entry.at);
      if (seen.has(key)) continue;
      seen.add(key);
      existing.push(key);
    }
    // Newest survive: an old entry only matters while its row is unchanged, and
    // dropping the oldest keeps the list bounded on a long-lived profile.
    await setSyncMeta('syncQuarantine', existing.slice(-MAX_SYNC_QUARANTINE));
    return list.length;
  }

  /**
   * Rows with `updatedAt > since` across every synced table, plus tombstones
   * after the cursor.
   *
   * The bound is STRICT and the returned `cursor` is `startedAt - 1`, so the
   * two agree: a row whose `updatedAt` equals the stored cursor (every row from
   * the previous round, including the ones we just pushed) is NOT re-sent. The
   * earlier `>=` bound with a `startedAt` cursor re-sent the newest row on every
   * single round forever — a harmless-looking duplicate that the server accepted
   * (same `at`, so no LWW rejection) and journaled as a revision bump, which made
   * every other client pull it back, broadcast a "remote settings change" and
   * reload the page every few seconds.
   *
   * Rows written *during* a scan (`updatedAt >= startedAt`) stay above the
   * cursor and are picked up next round — nothing is skipped, because the cursor
   * only ever excludes rows that were already in this batch.
   *
   * Two things shape a batch beyond the cursor: `options.until` caps it at a
   * timestamp (an oversized dataset is pushed over several rounds instead of
   * being refused forever, and the returned cursor becomes that bound), and
   * entries the server refused for good are skipped outright (see
   * quarantineSyncEntries).
   */
  async function collectSyncChanges(sinceRaw = 0, options = {}) {
    const since = Number(sinceRaw) > 0 ? Number(sinceRaw) : 0;
    const startedAt = Date.now();
    /** Strict lower bound: rows with `updatedAt === since` were already sent. */
    const bound = since + 1;
    // `until` caps the batch at a timestamp (see the doc comment): a dataset too
    // large for one request is pushed over several rounds instead of being
    // refused forever. Absent means "everything since the cursor".
    const until = Number(options.until) > 0 ? Number(options.until) : Infinity;
    const bounded = Number.isFinite(until);
    const range = bounded ? IDBKeyRange.bound(bound, until) : IDBKeyRange.lowerBound(bound);
    const quarantined = new Set(await listSyncQuarantine());
    const puts = {};
    const deletes = {};
    let count = 0;

    for (const table of SYNC_TABLES) {
      if (!db.objectStoreNames.contains(table)) continue;
      const store = db.transaction(table, 'readonly').objectStore(table);
      let records;
      if (table === 'settings') {
        records = (await requestResult(store.getAll())).filter(
          (record) =>
            syncSettingAllowed(record) &&
            (Number(record.updatedAt) || 0) >= bound &&
            (Number(record.updatedAt) || 0) <= until
        );
      } else if (store.indexNames.contains('updatedAt')) {
        records = await requestResult(store.index('updatedAt').getAll(range));
      } else {
        records = (await requestResult(store.getAll())).filter(
          (record) =>
            (Number(record.updatedAt) || 0) >= bound && (Number(record.updatedAt) || 0) <= until
        );
      }
      if (quarantined.size > 0) {
        records = records.filter((record) => {
          const id = table === 'settings' ? record.key : record.id;
          if (typeof id !== 'string' || !id) return true;
          return !quarantined.has(quarantineKeyOf(table, id, syncRecordAtOf(table, record)));
        });
      }
      if (records.length > 0) {
        puts[table] = records;
        count += records.length;
      }
    }

    if (db.objectStoreNames.contains('syncTombstones')) {
      const store = db.transaction('syncTombstones', 'readonly').objectStore('syncTombstones');
      const rows = store.indexNames.contains('at')
        ? await requestResult(store.index('at').getAll(range))
        : await requestResult(store.getAll());
      for (const row of rows) {
        const at = Number(row.at) || 0;
        if (at < bound || at > until) continue;
        if (quarantined.has(quarantineKeyOf(row.table, row.id, at))) continue;
        // Carry the time the deletion HAPPENED (putSyncTombstones stamped it).
        // Sending a bare id forced the server to substitute its own arrival
        // time, so a delete pushed late — offline device, slow tab, skewed
        // clock — won against records edited in between and destroyed them.
        (deletes[row.table] = deletes[row.table] || []).push({
          id: row.id,
          at,
        });
        count += 1;
      }
    }

    // With an upper bound the cursor is that bound: everything at or below it is
    // in this batch, and the rows above it are the next round's work.
    const cursor = bounded ? Math.min(startedAt - 1, until) : startedAt - 1;
    return { puts, deletes, cursor, count };
  }
  /** Apply a server pull with per-record LWW; returns the applied count. */
  async function applySyncChanges(tables = {}) {
    let applied = 0;
    const touchedConversations = [];
    const touchedMemories = new Set();
    const touchedKbDocs = new Set();
    let touchedGroup = false;
    for (const [table, change] of Object.entries(tables || {})) {
      if (!SYNC_TABLES.includes(table) || !change || !db.objectStoreNames.contains(table)) {
        continue;
      }
      const puts = Array.isArray(change.puts) ? change.puts : [];
      const dels = Array.isArray(change.deletes) ? change.deletes : [];
      if (puts.length === 0 && dels.length === 0) continue;
      // Conversations carry a derived search index, so a pull has to update both
      // in one transaction — otherwise synced text is silently unsearchable.
      const scope =
        table === 'conversations' && db.objectStoreNames.contains('messageSearch')
          ? [table, 'messageSearch']
          : table;
      const tx = db.transaction(scope, 'readwrite');
      const done = transactionDone(tx);
      const store = tx.objectStore(table);
      // The `normalized` index on memories is unique, so a peer that stored the
      // same sentence under its own id used to abort this transaction with a
      // ConstraintError: the pull threw, `lastServerRev` was never committed, and
      // every round re-pulled the same payload and failed at the same row — while
      // the tables after memories (kbDocs, kbChunks) never landed at all. Look the
      // sentence up first and reuse the id this device already holds, exactly as
      // importAll does.
      const memoryIndex = table === 'memories' ? store.index('normalized') : null;
      for (const envelope of puts) {
        const data = envelope && envelope.data ? envelope.data : envelope;
        if (!data || typeof data !== 'object') continue;
        const id = table === 'settings' ? data.key : data.id;
        if (typeof id !== 'string' || !id) continue;
        if (table === 'settings' && !syncSettingAllowed(data)) continue;
        let local = await requestResult(store.get(id));
        let targetId = id;
        let memoryKey = '';
        if (memoryIndex) {
          memoryKey = normalizeMemoryText(data.normalized || data.content);
          const clash = memoryKey ? await requestResult(memoryIndex.get(memoryKey)) : null;
          if (clash && clash.id !== id) {
            targetId = clash.id;
            local = clash;
          }
        }
        const at = Number(envelope.at) > 0 ? Number(envelope.at) : Number(data.updatedAt) || 0;
        const localAt = local ? Number(local.updatedAt) || 0 : -1;
        if (!local || localAt < at) {
          // The prompt library is one settings row; taking the remote row
          // wholesale would let two devices that each edited it silently drop
          // one side's prompts. Merge per prompt (with deletion tombstones)
          // instead — see HLabsPromptLib.mergeLibraries.
          const payload =
            table === 'settings' && id === 'promptLibrary' && local
              ? { ...data, value: window.HLabsPromptLib.mergeLibraries(local.value, data.value) }
              : data;
          store.put(
            table === 'kbDocs'
              ? normalizeKbDoc(remoteKbDoc(data), true)
              : memoryKey
                ? { ...data, id: targetId, normalized: memoryKey }
                : payload
          );
          applied += 1;
          if (table === 'conversations') {
            touchedConversations.push({ id, deleted: false });
            if (scope !== table) {
              // `local` is the row this pull replaces; when the conversation is
              // new there is no previous snapshot and the index rows are rebuilt
              // from scratch.
              indexConversationMessages(
                tx.objectStore('messageSearch'),
                normalizeConversation(data),
                local || null
              );
            }
          } else if (table === 'memories') touchedMemories.add(targetId);
          else if (table === 'kbDocs') touchedKbDocs.add(id);
          else if (table === 'kbChunks' && data.docId) touchedKbDocs.add(data.docId);
          else if (table === 'projects' || table === 'settings') touchedGroup = true;
        }
      }
      for (const entry of dels) {
        const id = typeof entry === 'string' ? entry : entry?.id;
        if (typeof id !== 'string' || !id) continue;
        const at = typeof entry === 'object' ? Number(entry.at) || 0 : 0;
        const local = await requestResult(store.get(id));
        if (!local) continue;
        if ((Number(local.updatedAt) || 0) <= at) {
          store.delete(id);
          applied += 1;
          if (table === 'conversations') {
            touchedConversations.push({ id, deleted: true });
            if (scope !== table) dropConversationMessages(tx.objectStore('messageSearch'), id);
          } else if (table === 'memories') touchedMemories.add(id);
          else if (table === 'kbDocs') touchedKbDocs.add(id);
          else if (table === 'kbChunks') touchedKbDocs.add(null);
          else if (table === 'projects' || table === 'settings') touchedGroup = true;
        }
      }
      await done;
    }
    // Remote data landed in IndexedDB: ask the live UI to refetch clean rows
    // (no full reload for per-record topics; group changes reload once).
    if (applied > 0) {
      for (const item of touchedConversations) {
        broadcastRemoteChange(
          'conversation',
          item.id,
          item.deleted ? { deleted: true } : undefined
        );
      }
      for (const id of touchedMemories) broadcastRemoteChange('memory', id);
      for (const id of touchedKbDocs) broadcastRemoteChange('kb', id);
      if (touchedGroup) broadcastRemoteChange('all', null);
    }
    return applied;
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
    listConversationHeaders,
    countConversations,
    countConversationHeaders,
    repairConversationHeaders,
    repairMessageSearch,
    searchMessages,
    getConversation,
    saveConversation,
    deleteConversation,
    saveRun,
    listRuns,
    listMemories,
    saveMemory,
    deleteMemory,
    listKbDocs,
    getKbDoc,
    saveKbDoc,
    deleteKbDoc,
    replaceKbChunks,
    putKbVectors,
    listKbChunksByDoc,
    listKbVectorsByDoc,
    clearKbVectorsByDoc,
    normalizeInterruptedKbDocs,
    getSetting,
    getSettings,
    setSetting,
    collectSyncChanges,
    applySyncChanges,
    getSyncMeta,
    setSyncMeta,
    listSyncQuarantine,
    quarantineSyncEntries,
    exportAll,
    importAll,
    clearAll,
    storageEstimate,
    requestPersistentStorage,
    tabId: TAB_ID,
  };
})();

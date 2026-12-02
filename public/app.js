/* ─── HLabs Chat Application ─── */
(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════════════
  //  STATE
  // ═══════════════════════════════════════════════════════════════════
  const HISTORY_PAGE_SIZE = 80;
  const state = {
    mode: 'welcome',
    conversations: [],
    activeProjectId: window.HLabsStorage?.DEFAULT_PROJECT_ID || 'default-project',
    activeId: null,
    storageReady: false,
    isStreaming: false,
    attachments: [],
    textAttachments: [],
    thinkingDepth: 'max',
    userScrolledUp: false,
    abortController: null,
    model: null,
    modelList: [],
    personalization: { tone: 'default', customInstructions: '' },
    profile: { nickname: '', occupation: '', details: '' },
    memories: [],
    memoryEnabled: true,
    appMode: 'chat',
    // 联网搜索设置（开关在输入框「智能搜索」，没有设置页）；默认自动判断，
    // 密钥可留空走服务器 .env。
    webSearch: { enabled: true, mode: 'auto', apiKey: '' },
    // 工具调用默认关闭：v1 只有一个内置工具，且不是所有供应商都接得住。
    toolsEnabled: false,
    // 深度研究（+ 菜单）：armed 是一次性待发状态（发送后清除，不持久化），
    // preset 是快速/深入档位偏好（settings store，随设置同步）。
    deepResearch: { armed: false, preset: 'deep' },
    serverSearchConfigured: null,
    // /api/health 探测失败（远程部署未带令牌等）时为 true，避免误报「未配置」。
    serverSearchProbeFailed: false,
    modelSettings: { disabledModels: [], customProviders: [] },
    selectedProviderId: null,
    kbDocs: [],
    kbEmbedding: null,
    // Token usage per model, device-local (see usageStats in the sync skip list):
    // two devices summing into one counter would double-count.
    usageStats: {},
    // USD per 1M tokens from /api/pricing; absent for models the catalog omits.
    modelPrices: {},
    // Hand-entered USD per 1M tokens, keyed by model id. Needed because the
    // catalog is unreachable on some networks (a proxy in fake-IP mode resolves
    // models.dev into a special-use range, which the SSRF gate correctly
    // rejects), and because local/self-hosted models are in no catalog at all.
    customPrices: {},
    // Projects (= folders). Each carries a standing system prompt and a set of
    // bound knowledge-base documents; a conversation's projectId links to one.
    projects: [],
    // Saved prompts (`/command` + `{{variables}}`). Lives in the settings store
    // rather than its own table so it syncs and exports with everything else.
    promptLibrary: { prompts: [] },
    // 历史列表分页/错误状态：与 CSS :empty 解耦，避免静默空
    historyLoading: false,
    historyError: null,
    historyHasMore: false,
    historyTotalHint: null,
  };

  // Expose state and toast for the agent mode module
  window.__appState = state;
  window.__toast = (msg) => showToast(msg);
  // mode-capsule 等同源模块的受控命令接口：不再直改 appState 裸字段，
  // 卡死自愈走 setStreamingMode 的正规 UI 同步路径。
  window.__appApi = {
    /** 流式进行中却没有 abortController = 上次异常残留，安全解锁。 */
    clearStuckStream() {
      if (state.isStreaming && !state.abortController) {
        state.isStreaming = false;
        setStreamingMode(false);
        return true;
      }
      return false;
    },
    /** 仅允许回 chat 模式（code 是同源跳转，不需要写状态）。 */
    applyChatMode() {
      if (state.appMode !== 'chat') {
        state.appMode = 'chat';
        return true;
      }
      return false;
    },
  };

  // Model is an explicit choice from the user's custom providers
  function getModel() {
    if (state.model) return state.model;
    // Auto-select first available model
    if (state.modelList.length > 0) {
      const first = state.modelList.find((m) => m.available !== false);
      if (first) {
        state.model = first.id;
        localStorage.setItem('hlabs_model', first.id);
        return first.id;
      }
    }
    return null;
  }

  // ═══════════════════════════════════════════════════════════════════
  //  DOM REFS
  // ═══════════════════════════════════════════════════════════════════
  const $ = (s) => document.querySelector(s);
  const dom = {
    sidebar: $('#sidebar'),
    sidebarToggle: $('#sidebar-toggle'),
    searchTrigger: $('#search-trigger'),
    historyList: $('#history-list'),
    projectSelect: $('#project-select'),
    projectSettingsBtn: $('#project-settings-btn'),
    newChatBtn: $('#new-chat-btn'),
    kbTrigger: $('#kb-trigger'),
    settingsBtn: $('#settings-btn'),
    messages: $('#messages'),
    messagesContainer: $('#messages-container'),
    inputContent: $('#input-content'),
    sendBtn: $('#send-btn'),
    toolsBtn: $('#tools-btn'),
    toolsMenu: $('#tools-menu'),
    researchModeBtn: $('#research-mode-btn'),
    searchToggleBtn: $('#search-toggle-btn'),
    searchToggleLabel: $('#search-toggle-label'),
    fileInput: $('#file-input'),
    attachmentPreview: $('#attachment-preview'),
    modeControlBtn: $('#model-control-btn'),
    modeControlLabel: $('#model-control-label'),
    modeControlMenu: $('#mode-control-menu'),
    depthControlBtn: $('#depth-control-btn'),
    depthControlLabel: $('#depth-control-label'),
  };

  // Code-block storage (avoids huge/fragile data-code attributes).
  // Bounded: old entries are evicted so long sessions cannot grow unbounded.
  const MAX_CODE_BLOCKS = 500;
  const codeBlocks = new Map();
  const objectUrls = new Set();

  function rememberCodeBlock(id, code) {
    codeBlocks.set(id, code);
    if (codeBlocks.size > MAX_CODE_BLOCKS) {
      const oldest = codeBlocks.keys().next().value;
      codeBlocks.delete(oldest);
    }
  }

  function clearCodeBlocks() {
    codeBlocks.clear();
  }

  function trackObjectUrl(url) {
    objectUrls.add(url);
    return url;
  }

  function releaseObjectUrl(url) {
    if (!url) return;
    objectUrls.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }

  function releaseAllObjectUrls() {
    for (const url of [...objectUrls]) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    objectUrls.clear();
  }

  // ═══════════════════════════════════════════════════════════════════
  //  UTILITIES
  // ═══════════════════════════════════════════════════════════════════
  // Pure helpers now live in /js/hlabs-utils.js; keep local names so the rest
  // of this file can migrate incrementally without touching every call site.
  // Markdown 专用的 configureMarked / sanitizeMarkdownHtml / injectCitationChips /
  // safeCodeLanguage 已随渲染逻辑移入 js/markdown-render.js，此处不再解构。
  const {
    uid,
    generateTitle,
    escapeHtml,
    escapeAttr,
    authHeaders,
    safeExternalUrl,
    readComposerText,
    MAX_COMPOSER_CHARS,
    MAX_API_MESSAGES,
    apiMessageWindow,
    assistantInsertIndex,
    hostFromUrl,
    siteLabelFromHost,
    formatSourceDate,
    textToProcessBullets,
    createThrottledTextWriter,
    readableBytes,
    formatProcessDuration,
    formatTime,
  } = window.HLabsUtils;
  // ─── app i18n strings (HLabs) ─────────────────────────────────────────────

  function openSearchResultsDrawer(sources, highlightIndex) {
    const drawer = document.getElementById('search-results-drawer');
    const listEl = document.getElementById('search-results-list');
    const backdrop = document.getElementById('search-results-backdrop');
    if (!drawer || !listEl) return;
    const items = Array.isArray(sources) ? sources : [];
    listEl.innerHTML = items
      .map((s, i) => {
        const url = safeExternalUrl(s.url);
        const host = hostFromUrl(url);
        // `index` arrives from imported backups and from the sync store, not
        // only from this app's own code — it must not reach the template as
        // markup. Coerce to a positive integer, and keep the fallback ordinal.
        const n = Math.max(1, Math.trunc(Number(s.index)) || i + 1);
        const snip = String(s.content || s.snippet || '')
          .replace(/\s+/g, ' ')
          .slice(0, 120);
        const date = formatSourceDate(s.publishedDate || s.date);
        const label = siteLabelFromHost(host);
        const active = highlightIndex != null && Number(highlightIndex) === n ? ' is-active' : '';
        return `<a class="search-result-card${active}" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer" data-cite="${n}">
          <div class="search-result-card-top">
            <span class="search-result-favicon-fallback"></span>
            <span class="search-result-meta">
              <span class="search-result-host">${escapeHtml(label || host || t('app.srcFallback'))}</span>
              ${date ? `<span class="search-result-dot">|</span><span class="search-result-date">${escapeHtml(date)}</span>` : ''}
            </span>
            <span class="search-result-idx">${n}</span>
          </div>
          <div class="search-result-title">${escapeHtml(s.title || url)}</div>
          ${snip ? `<div class="search-result-snippet">${escapeHtml(snip)}</div>` : ''}
        </a>`;
      })
      .join('');
    drawer.style.display = '';
    drawer.setAttribute('aria-hidden', 'false');
    if (backdrop) backdrop.style.display = '';
    if (highlightIndex != null) {
      const card = listEl.querySelector(`[data-cite="${Number(highlightIndex)}"]`);
      card?.scrollIntoView({ block: 'nearest' });
    }
  }

  function closeSearchResultsDrawer() {
    const drawer = document.getElementById('search-results-drawer');
    const backdrop = document.getElementById('search-results-backdrop');
    if (drawer) {
      drawer.style.display = 'none';
      drawer.setAttribute('aria-hidden', 'true');
    }
    if (backdrop) backdrop.style.display = 'none';
  }

  function bindCitationClicks(root, sources) {
    if (!root || !sources?.length) return;
    root.querySelectorAll('.cite-chip').forEach((el) => {
      if (el.dataset.boundCite) return;
      el.dataset.boundCite = '1';
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openSearchResultsDrawer(sources, el.dataset.cite);
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  MODE CAPSULE & LABEL
  // ═══════════════════════════════════════════════════════════════════

  /**
   * The Chat/Code capsule is only offered on welcome screens. Once a
   * conversation exists, it is replaced by a static mode label —
   * switching modes mid-conversation is done by starting a new session.
   */
  function modeTopLabel() {
    return 'Chat';
  }

  function updateTopBar() {
    const capsule = document.getElementById('mode-capsule');
    const label = document.getElementById('mode-label');
    if (!capsule || !label) return;

    const conversationActive = state.mode === 'chat';

    if (conversationActive || state.isStreaming) {
      capsule.style.display = 'none';
      label.style.display = '';
      label.style.zIndex = '500';
      label.textContent = modeTopLabel();
    } else {
      capsule.style.display = '';
      label.style.display = 'none';
    }
  }

  /** Show/hide the mode capsule and top-center label based on streaming state. */
  function setStreamingMode(active) {
    document.getElementById('main-area')?.classList.toggle('is-streaming', !!active);
    if (active) {
      const capsule = document.getElementById('mode-capsule');
      const label = document.getElementById('mode-label');
      if (!capsule || !label) return;
      capsule.style.display = 'none';
      label.style.display = '';
      label.style.zIndex = '500';
      label.textContent = modeTopLabel();
    } else {
      updateTopBar();
    }
  }

  /** Expose for agent module */
  window.__setStreamingMode = setStreamingMode;
  window.__updateTopBar = updateTopBar;

  // ═══════════════════════════════════════════════════════════════════
  //  ROUTING & LAYOUT
  // ═══════════════════════════════════════════════════════════════════
  function applyLayout(mode) {
    const main = document.getElementById('main-area');
    main.classList.toggle('welcome-layout', mode === 'welcome');
    main.classList.toggle('chat-layout', mode === 'chat');
    main.classList.toggle('library-layout', mode === 'library');
    // The library owns the main area in place of the chat, so the composer and
    // the message list have to stand down rather than render behind it.
    const kbView = document.getElementById('kb-view');
    if (kbView) kbView.hidden = mode !== 'library';
    state.mode = mode;
    updateTopBar();
  }

  function navigateTo(path) {
    history.pushState(null, '', path);
    handleRoute();
  }

  // Monotonic navigation ticket; see the guard in handleRoute().
  let routeSeq = 0;

  async function handleRoute() {
    // Rapid navigation interleaves awaits: a slow getConversation for A could
    // resolve after B was already rendered and overwrite it. Every navigation
    // takes a ticket and stale ones bail out after awaiting.
    const seq = ++routeSeq;
    // Chat: abort stream on navigation.
    if (state.isStreaming && state.appMode === 'chat') {
      stopStreaming();
    }
    // Staged attachments belong to the conversation the user was just in.
    clearComposerAttachments();
    const path = location.pathname;
    const match = path.match(/^\/c\/([a-f0-9-]+)$/);

    if (match) {
      const id = match[1];
      let conv = state.conversations.find((c) => c.id === id);
      // 若不在内存 headers（分页 80 外）或仅为轻量 header（无 messages），按需拉全量
      const needsFull = !conv || !Array.isArray(conv.messages);
      if (needsFull && window.HLabsStorage?.getConversation) {
        try {
          const full = await window.HLabsStorage.getConversation(id);
          if (seq !== routeSeq) return; // superseded by a newer navigation
          if (full) {
            const idx = state.conversations.findIndex((c) => c.id === id);
            if (idx >= 0) state.conversations[idx] = full;
            else {
              state.conversations.unshift(full);
              // 保持按 updatedAt 排序，避免历史列表错序
              state.conversations.sort(
                (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
              );
            }
            invalidateConvIndex();
            conv = full;
          }
        } catch (e) {
          console.warn('getConversation failed', e);
        }
      }
      if (conv) {
        state.activeId = id;
        persist();
        state.appMode = 'chat';
        state.isStreaming = false;
        applyLayout('chat');
        renderHistory();
        renderMessages();
        scrollBottom(true);
        return;
      }
      // Conversation not found
      state.activeId = null;
      applyLayout('welcome');
      renderHistory();
      dom.messages.innerHTML = `
        <div class="welcome">
          <h1>${window.HLabsUtils.t('app.convNotFound')}</h1>
          <p style="color:var(--text-muted);margin-top:8px">${window.HLabsUtils.t('app.convNotFoundDesc')}</p>
        </div>`;
      return;
    }

    // Knowledge library: a main-area view, not a chat. Reached from the sidebar
    // entry (and from the two settings panels that used to own document
    // management), so a reload and the back button both land here.
    if (path === '/library') {
      state.activeId = null;
      applyLayout('library');
      renderHistory();
      renderMessages();
      renderKbDocList();
      return;
    }

    // Default: welcome page
    state.activeId = null;
    applyLayout('welcome');
    renderHistory();
    renderMessages();
  }

  function showToast(msg) {
    const old = document.querySelector('.toast');
    if (old) old.remove();
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
  }

  /**
   * Labels the Markdown exporter needs.
   *
   * Resolved through `t()` at call time, not captured at load: the language can
   * change while the app is running, and an export taken afterwards must come
   * out in the language the user is currently reading.
   */
  function exportLabels() {
    return {
      you: t('app.exportRoleYou'),
      assistant: t('app.exportRoleAssistant'),
      sources: t('app.searchSourcesTitle'),
      searchAnalysis: t('app.searchAnalysisTitle'),
      thinking: t('app.exportThoughts'),
      tokensIn: t('app.exportTokensIn'),
      tokensOut: t('app.exportTokensOut'),
      tokensTotal: t('app.exportTokensTotal'),
      images: (n) => t('app.exportImages', { n }),
      empty: t('app.exportEmptyTurn'),
      untitled: t('app.untitledConversation'),
      noMessages: t('app.exportNoMessages'),
      exportedAt: t('app.exportStamp'),
      footer: t('app.exportFooter'),
    };
  }

  /** One message as Markdown, including the parts the copy button drops. */
  function messageToMarkdown(msg) {
    return window.HLabsExportMarkdown.renderMessage(msg, exportLabels());
  }

  /** Trigger a download without leaving an object URL behind. */
  function downloadTextFile(name, text, mime) {
    const blob = new Blob([text], { type: mime || 'text/markdown;charset=utf-8' });
    const url = trackObjectUrl(URL.createObjectURL(blob));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    releaseObjectUrl(url);
  }

  /** The whole conversation as a Markdown file. */
  function exportConversation(conv) {
    if (!conv) return;
    const text = window.HLabsExportMarkdown.renderConversation(conv, exportLabels());
    downloadTextFile(window.HLabsExportMarkdown.fileName(conv.title), text);
    showToast(t('app.exportedConversation'));
  }

  /** Announce to screen readers without moving focus. The streaming area is
   *  aria-live="off" (per-token rewrites would flood it), so completion is
   *  reported here once. Clearing first re-announces identical strings. */
  function announce(msg) {
    const el = document.getElementById('sr-announcer');
    if (!el) return;
    el.textContent = '';
    requestAnimationFrame(() => {
      el.textContent = msg;
    });
  }

  function lastUserIdx(msgs) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') return i;
    }
    return -1;
  }

  // Coalesce scroll requests: at most one rAF callback per frame
  let scrollPending = false;
  function scrollBottom(force = false) {
    if (!force && state.userScrolledUp) return;
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(() => {
      scrollPending = false;
      dom.messagesContainer.scrollTop = dom.messagesContainer.scrollHeight;
    });
  }

  // Track manual scroll to pause auto-scroll
  function initScrollTracking() {
    dom.messagesContainer.addEventListener('scroll', () => {
      const el = dom.messagesContainer;
      const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      // User intent wins, including mid-stream: the old code only set this when
      // !isStreaming and then force-rescrolled after 3s, so scrolling up to read
      // during a reply was impossible — the view snapped straight back down.
      state.userScrolledUp = !isAtBottom;
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  MARKDOWN RENDER
  // ═══════════════════════════════════════════════════════════════════
  // ── Markdown 渲染已拆分至 js/markdown-render.js：上下文经 init() 桥接，此处保留同名
  //    薄委托，调用点零改动。代码块缓存（codeBlocks / MAX_CODE_BLOCKS）仍在本文件，
  //    模块通过桥接的 rememberCodeBlock 写入，复制/下载按钮的查表不变。
  const markdownRender = window.HLabsMarkdownRender;
  markdownRender.init({ t, escapeHtml, rememberCodeBlock, dom });
  const renderMarkdown = (...args) => markdownRender.renderMarkdown(...args);
  const createThrottledMarkdownRenderer = (...args) =>
    markdownRender.createThrottledMarkdownRenderer(...args);

  // ═══════════════════════════════════════════════════════════════════
  //  CONVERSATIONS
  // ═══════════════════════════════════════════════════════════════════
  let convById = null;
  function invalidateConvIndex() {
    convById = null;
  }
  function getConv() {
    if (!convById) {
      convById = new Map(state.conversations.map((c) => [c.id, c]));
    }
    return convById.get(state.activeId) || null;
  }

  let persistQueue = Promise.resolve();
  let persistTimer = null;
  const dirtyConversationIds = new Set();
  // Objects captured by markDirty: if the state entry a dirty id maps to has
  // since become a bare header (any wholesale refresh), the snapshot below
  // still needs the full object or the streamed answer never lands.
  const dirtyObjects = new Map();
  const deletedConversationIds = new Set();
  let persistWaiters = [];

  function markDirty(conv) {
    if (!conv || !conv.id || deletedConversationIds.has(conv.id)) return;
    dirtyConversationIds.add(conv.id);
    if (Array.isArray(conv.messages)) dirtyObjects.set(conv.id, conv);
  }

  function persist(opts) {
    if (!state.storageReady || !window.HLabsStorage) return Promise.resolve();
    if (opts?.immediate && persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const waiter = new Promise((resolve) => {
      persistWaiters.push(resolve);
    });
    if (opts?.immediate) {
      flushPersist();
      return waiter;
    }
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushPersist();
    }, 50);
    return waiter;
  }

  function flushPersist() {
    const waiters = persistWaiters;
    persistWaiters = [];
    const settle = (p) => {
      const done = Promise.resolve(p);
      for (const resolve of waiters) resolve(done);
    };

    const snapshotIds = [...dirtyConversationIds].filter((id) => !deletedConversationIds.has(id));
    for (const id of snapshotIds) {
      dirtyConversationIds.delete(id);
      dirtyObjects.delete(id);
    }
    const activeId = state.activeId;
    const activeProjectId = state.activeProjectId;
    const snapshotSet = new Set(snapshotIds);
    const dirtyConvs = state.conversations
      .filter((c) => snapshotSet.has(c.id))
      .map((c) => (Array.isArray(c.messages) ? c : (dirtyObjects.get(c.id) ?? c)))
      .filter(Boolean);

    if (dirtyConvs.length === 0) {
      persistQueue = persistQueue
        .then(async () => {
          await window.HLabsStorage.setSetting('activeConversationId', activeId);
          await window.HLabsStorage.setSetting('activeProjectId', activeProjectId);
        })
        .catch((error) => {
          console.error(error);
          showToast(persistErrorMessage(error));
        });
      settle(persistQueue);
      return;
    }
    let conversations;
    try {
      conversations = dirtyConvs.map((conversation) => structuredClone(conversation));
    } catch (err) {
      console.error('persist: structuredClone failed', err);
      for (const id of snapshotIds) {
        if (!deletedConversationIds.has(id)) dirtyConversationIds.add(id);
      }
      showToast(persistErrorMessage(err));
      settle(Promise.resolve());
      return;
    }
    persistQueue = persistQueue
      .then(async () => {
        try {
          for (const conversation of conversations) {
            if (deletedConversationIds.has(conversation.id)) continue;
            const saved = await window.HLabsStorage.saveConversation(conversation, {
              baseRev: conversation.rev,
            });
            if (saved && saved.conflict) {
              // Another tab saved (or deleted) this conversation after our
              // snapshot. Keep the stored version rather than clobbering it, and
              // re-sync the UI so the surviving state is what the user sees.
              const latest = await window.HLabsStorage.getConversation(conversation.id).catch(
                () => null
              );
              const live = state.conversations.find((c) => c.id === conversation.id);
              if (latest && live) {
                Object.assign(live, latest);
                invalidateConvIndex();
                if (state.activeId === conversation.id) renderMessages();
                renderHistory();
              } else if (!latest && live) {
                // Deleted remotely while we held a dirty copy — do not resurrect.
                deletedConversationIds.add(conversation.id);
                dirtyObjects.delete(conversation.id);
                state.conversations = state.conversations.filter((c) => c.id !== conversation.id);
                invalidateConvIndex();
                if (state.activeId === conversation.id) {
                  state.activeId = null;
                  applyLayout('welcome');
                  renderMessages();
                }
                renderHistory();
              }
              if (!remoteConflictToastShown) {
                remoteConflictToastShown = true;
                showToast(t('app.remoteConflict'));
              }
              continue;
            }
            if (saved && Number.isFinite(saved.rev)) {
              const live = state.conversations.find((c) => c.id === conversation.id);
              if (live) live.rev = saved.rev;
            }
          }
          await window.HLabsStorage.setSetting('activeConversationId', activeId);
          await window.HLabsStorage.setSetting('activeProjectId', activeProjectId);
        } catch (error) {
          for (const id of snapshotIds) {
            if (!deletedConversationIds.has(id)) dirtyConversationIds.add(id);
          }
          throw error;
        }
      })
      .catch((error) => {
        console.error(error);
        showToast(persistErrorMessage(error));
      });
    settle(persistQueue);
  }

  /** Distinguish a full storage quota from generic persist failures. */
  function persistErrorMessage(error) {
    const name = error?.name || '';
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      return t('app.storageQuota');
    }
    return t('app.saveFailed');
  }

  // ── Multi-tab invalidation (paired with broadcasts in storage.js) ──
  // A remote change must not clobber OUR in-flight state: dirty/deleted ids
  // win (local-first LWW). Clean conversations are refetched; a remote delete
  // drops the cached copy and, for the active conversation, returns to the
  // welcome view. importAll/clearAll in another tab rewrites every store —
  // the only honest reconciliation is a reload.
  try {
    const syncChannel =
      typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('hlabs-sync') : null;
    syncChannel?.addEventListener('message', (event) => {
      void handleRemoteStorageChange(event.data);
    });
  } catch {
    /* BroadcastChannel unavailable — single-tab behavior */
  }

  let remoteConflictToastShown = false;
  /** Peer-client settings arrived while a turn was streaming — adopt next turn. */
  let pendingSharedSettingsRefresh = false;
  /** Last settings snapshot we announced, so a repeated broadcast stays quiet. */
  let lastAppliedSettingsSnapshot = '';

  // Global last-resort error surface: a thrown error anywhere in the UI must
  // be visible to the user once, not only in the console.
  let globalErrorToastShown = false;
  window.addEventListener('error', (event) => {
    console.error('[hlabs] global error', event.error || event.message);
    if (globalErrorToastShown) return;
    globalErrorToastShown = true;
    showToast(t('app.globalError'));
  });
  window.addEventListener('unhandledrejection', (event) => {
    console.warn('[hlabs] unhandled rejection', event.reason);
  });

  async function handleRemoteStorageChange(msg) {
    if (!msg || typeof msg !== 'object' || !state.storageReady) return;
    // Same-tab channel instances receive each other — ignore our own writes.
    if (msg.tabId && msg.tabId === window.HLabsStorage?.tabId) return;
    if (msg.topic === 'all') {
      // Project/settings rows from the peer client (web ⇄ desktop). These are
      // applied to IndexedDB already; adopt them in place instead of reloading.
      // The old reload wiped the composer mid-typing and, because a redundant
      // settings re-push also reached this branch, it could fire every few
      // seconds — "老是同步数据，输入不了东西".
      if (state.isStreaming) {
        // Never yank settings out from under a running turn; the next turn picks
        // them up (sendMessage re-reads settings).
        pendingSharedSettingsRefresh = true;
        return;
      }
      await refreshSharedSettings().catch((err) =>
        console.warn('[HLabs] shared settings refresh failed', err)
      );
      // Toast once per distinct snapshot — a repeated identical broadcast (e.g.
      // the peer re-saving the same value) must not keep nagging.
      const snapshot =
        JSON.stringify(state.modelSettings ?? null) + JSON.stringify(state.webSearch ?? null);
      if (snapshot !== lastAppliedSettingsSnapshot) {
        lastAppliedSettingsSnapshot = snapshot;
        showToast(t('app.remoteSettingsApplied'));
      }
      return;
    }
    if (msg.topic === 'memory') {
      state.memories = await window.HLabsStorage.listMemories().catch(() => state.memories);
      renderMemories();
      return;
    }
    if (msg.topic === 'kb') {
      state.kbDocs = await window.HLabsStorage.listKbDocs().catch(() => state.kbDocs);
      if (msg.id) invalidateKbCache(msg.id);
      refreshKnowledgeUi();
      return;
    }
    if (msg.topic !== 'conversation' || !msg.id) return;
    const id = msg.id;
    const idx = state.conversations.findIndex((c) => c.id === id);
    if (msg.deleted) {
      // A remote delete must win over a locally dirty copy: otherwise the next
      // flush writes the conversation back and resurrects it.
      dirtyConversationIds.delete(id);
      dirtyObjects.delete(id);
      deletedConversationIds.add(id);
      // Stop a stream running for this conversation: the local delete path
      // does the same, and without it the turn keeps generating — burning
      // tokens to produce an answer whose persistence is already cancelled.
      if (state.activeId === id && state.isStreaming && state.abortController) {
        state.abortController.abort();
      }
      if (idx >= 0) state.conversations.splice(idx, 1);
      invalidateConvIndex();
      if (state.activeId === id) {
        state.activeId = null;
        applyLayout('welcome');
        renderMessages();
      }
      renderHistory();
      return;
    }
    if (deletedConversationIds.has(id)) return;
    if (dirtyConversationIds.has(id)) {
      // Pending local edits: yield to the remote copy only when it is genuinely
      // newer (higher rev), matching the optimistic lock in saveConversation.
      const local = idx >= 0 ? state.conversations[idx] : null;
      if (Number(msg.rev || 0) <= Number(local?.rev || 0)) return;
      dirtyConversationIds.delete(id);
    }
    let conv;
    try {
      conv = await window.HLabsStorage.getConversation(id);
    } catch (e) {
      // A failed read is not a deletion. Treating it as one dropped the
      // conversation from the sidebar, blanked the view when it was active, and
      // threw away any edit that had not reached disk yet.
      console.warn('conversation refresh failed; keeping the local copy', e);
      return;
    }
    if (!conv) {
      if (idx >= 0) state.conversations.splice(idx, 1);
      invalidateConvIndex();
      if (state.activeId === id) {
        state.activeId = null;
        applyLayout('welcome');
        renderMessages();
      }
      renderHistory();
      return;
    }
    if (idx >= 0) {
      // Merge in place instead of replacing the array entry. `doSend` holds the
      // conversation object for the whole stream, and swapping the entry orphaned
      // it: the streamed answer was appended to an object nothing would persist,
      // and the answer vanished. Assigning keeps the identity the send path and
      // the dirty-tracking rely on.
      Object.assign(state.conversations[idx], conv);
    } else {
      state.conversations.unshift(conv);
    }
    invalidateConvIndex();
    // Never rebuild the message list mid-stream: the streaming bubble would be
    // detached from the document and every later token written into a detached
    // node — the answer disappears from the screen while it is being written.
    if (state.activeId === id && !state.isStreaming) renderMessages();
    renderHistory();
  }

  function newConv() {
    const now = Date.now();
    const c = {
      id: uid(),
      projectId: state.activeProjectId,
      title: t('app.newChat'),
      messages: [],
      mountedDocIds: [],
      createdAt: now,
      updatedAt: now,
    };
    state.conversations.unshift(c);
    invalidateConvIndex();
    state.activeId = c.id;
    markDirty(c);
    persist();
    return c;
  }

  /**
   * Drop staged composer attachments.
   *
   * These lived only in `state` and were cleared in exactly one place — inside
   * doSend, after a successful send. Switching conversation, starting a new
   * session or routing to a conversation therefore carried the previous
   * conversation's images and text files into the next message, silently
   * attaching content the user never chose for that conversation.
   */
  function clearComposerAttachments() {
    if (state.attachments?.length || state.textAttachments?.length) {
      state.attachments = [];
      // 「解析中…」的文档附件不发随消息走，也不能被清掉：解析完成后它还
      // 停在输入卡上，用户可以随下一条消息发送。
      state.textAttachments = state.textAttachments.filter((item) => item.parsing);
      renderAttachments();
      updateSendBtn();
    }
  }

  /**
   * True when a stored user turn has no text of its own — either empty (the
   * shape written from now on) or the legacy Chinese sentinel left by older
   * builds, so old conversations keep working.
   */
  function isEmptyImageOnlyContent(content) {
    const text = typeof content === 'string' ? content.trim() : '';
    return text === '' || text === '(图片分析)';
  }

  function switchConv(id) {
    // Attachments belong to the turn they were staged for, not to the session.
    clearComposerAttachments();
    state.activeId = id;
    persist();
    // The KB context pill is per-conversation (each chat can hold its own
    // documents); re-render it against the conversation we just switched to.
    renderKbModeToggle();
    navigateTo('/c/' + id);
  }
  window.__switchConv = switchConv;

  async function startNewSession() {
    if (state.isStreaming) stopStreaming();
    clearComposerAttachments();
    state.activeId = null;
    await window.HLabsStorage.setSetting('activeConversationId', null);
    if (location.pathname !== '/') history.pushState(null, '', '/');
    applyLayout('welcome');
    renderHistory();
    renderMessages();
    updateSendBtn();
    renderKbModeToggle();
  }
  window.__startNewSession = startNewSession;

  async function deleteConv(id) {
    const target = state.conversations.find((c) => c.id === id);
    const title = target?.title || id;
    if (!window.confirm(t('app.confirmDeleteConv', { title }))) return;
    if (state.activeId === id && state.isStreaming && state.appMode === 'chat') {
      stopStreaming();
    }
    const wasActive = state.activeId === id;
    deletedConversationIds.add(id);
    dirtyConversationIds.delete(id);
    dirtyObjects.delete(id);
    await persist({ immediate: true });
    try {
      await window.HLabsStorage.deleteConversation(id);
    } catch {
      // Storage refused the delete (quota / blocked upgrade tx): roll back so
      // the conversation does not silently reappear after a reload while the
      // UI already forgot it.
      deletedConversationIds.delete(id);
      invalidateConvIndex();
      renderHistory();
      showToast(t('app.deleteFailed'));
      return;
    }
    deletedConversationIds.delete(id);
    state.conversations = state.conversations.filter((c) => c.id !== id);
    invalidateConvIndex();
    if (wasActive) {
      if (state.conversations.length) {
        state.activeId = state.conversations[0].id;
        persist();
        navigateTo('/c/' + state.activeId);
      } else {
        state.activeId = null;
        persist();
        navigateTo('/');
      }
      return;
    }
    persist();
    renderHistory();
  }

  function ensureConv() {
    return getConv() || newConv();
  }

  function retryConversation(conv, targetMsg) {
    if (!conv || !Array.isArray(conv.messages) || conv.messages.length < 2) return;
    if (state.isStreaming) {
      showToast(t('app.stopGenFirst'));
      return;
    }
    let idx;
    if (targetMsg) {
      const targetIdx = conv.messages.indexOf(targetMsg);
      if (targetIdx < 0) return;
      idx = targetIdx;
      while (idx >= 0 && conv.messages[idx].role !== 'user') idx--;
      if (idx < 0) return;
    } else {
      idx = lastUserIdx(conv.messages);
    }
    if (idx < 0) return;
    // Regenerating from a message that is not the last one DROPS every turn
    // after it (the slice below) — with no undo and no branch to recover from,
    // and the deletion is persisted and then synced to the other device. It
    // used to happen silently on a single click of a button that sits next to
    // "copy" in the same row. Ask first; the proper fix (keep the old answer as
    // a candidate version) is tracked as the edit/branch work item.
    const dropsLater = idx < conv.messages.length - 1;
    if (dropsLater && typeof window.confirm === 'function') {
      if (!window.confirm(t('app.retryDropsLater'))) return;
    }
    conv.messages = conv.messages.slice(0, idx + 1);
    markDirty(conv);
    persist();
    renderMessages();
    doSend(undefined, { reuseLastUser: true });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  USAGE & COST
  //
  //  Token counts come from the upstream (`done.usage`); prices come from
  //  /api/pricing, which reads the public models.dev catalog server-side. Both
  //  are best-effort: a provider that reports nothing, or a model the catalog
  //  does not price, shows tokens and no money rather than a made-up figure.
  // ── 已拆分至 js/usage-cost.js：上下文经 init() 桥接，此处保留同名薄委托，调用点零改动 ──
  // ═══════════════════════════════════════════════════════════════════
  const usageCost = window.HLabsUsageCost;
  usageCost.init({ state, t, escapeHtml, escapeAttr, authHeaders });
  const recordUsage = (...args) => usageCost.recordUsage(...args);
  const appendUsageNote = (...args) => usageCost.appendUsageNote(...args);
  const loadModelPrices = (...args) => usageCost.loadModelPrices(...args);
  const usageTotals = (...args) => usageCost.usageTotals(...args);
  const renderUsagePanel = (...args) => usageCost.renderUsagePanel(...args);
  const setCustomPrice = (...args) => usageCost.setCustomPrice(...args);
  const resetUsageStats = (...args) => usageCost.resetUsageStats(...args);

  // ═══════════════════════════════════════════════════════════════════
  //  PROJECTS (= folders)
  //
  //  A project carries a standing system prompt and a set of bound KB
  //  documents. The sidebar select picks the *active* folder (it filters
  //  history and seeds new conversations); the settings panel edits it.
  //  The rules worth testing live in /js/project.js.
  // ═══════════════════════════════════════════════════════════════════
  const projectRules = window.HLabsProject || {};
  const DEFAULT_PROJECT_ID = window.HLabsStorage?.DEFAULT_PROJECT_ID || 'default-project';

  function activeProject() {
    return state.projects.find((project) => project.id === state.activeProjectId) || null;
  }

  /** The project a conversation belongs to, falling back to the active folder. */
  function projectForConversation(conversation) {
    const id = conversation?.projectId || state.activeProjectId;
    return state.projects.find((project) => project.id === id) || null;
  }

  async function reloadProjects() {
    if (!window.HLabsStorage?.listProjects) return;
    state.projects = await window.HLabsStorage.listProjects().catch(() => state.projects);
    // A project deleted on another device (or in another tab) must not leave the
    // active id pointing at nothing — history would just look empty.
    if (!state.projects.some((project) => project.id === state.activeProjectId)) {
      state.activeProjectId = DEFAULT_PROJECT_ID;
    }
  }

  function projectLabel(project) {
    if (!project) return t('store.untitledProject');
    return project.id === DEFAULT_PROJECT_ID
      ? t('store.defaultProjectName')
      : project.name || t('store.untitledProject');
  }

  function renderProjectBar() {
    if (!dom.projectSelect) return;
    const options = state.projects.map(
      (project) =>
        `<option value="${escapeAttr(project.id)}">${escapeHtml(projectLabel(project))}</option>`
    );
    options.push(`<option value="__new__">${escapeHtml(t('app.projectNew'))}</option>`);
    dom.projectSelect.innerHTML = options.join('');
    dom.projectSelect.value = state.activeProjectId;
  }

  async function createProject() {
    const saved = await window.HLabsStorage.saveProject({
      name: t('store.untitledProject'),
      instructions: '',
      kbDocIds: [],
    });
    await reloadProjects();
    await switchProject(saved.id);
    // Drop the user straight into the name field: this is the only moment they
    // are thinking about what the folder is for.
    const nameInput = document.getElementById('project-name');
    if (nameInput) {
      nameInput.focus();
      nameInput.select();
    }
    showToast(t('app.projectCreated'));
    return saved;
  }

  async function switchProject(projectId) {
    if (!projectId) return;
    state.activeProjectId = projectId;
    await window.HLabsStorage.setSetting('activeProjectId', projectId).catch(() => {});
    // Keep the open conversation only if it belongs to the folder we switched to;
    // otherwise the main pane would show a chat the filtered sidebar no longer
    // lists.
    const open = getConv();
    if (open && (open.projectId || DEFAULT_PROJECT_ID) !== projectId) {
      state.activeId = null;
      applyLayout('welcome');
      renderMessages();
    }
    renderProjectBar();
    renderProjectPanel();
    // The knowledge drawer and its sidebar badge are project-scoped.
    window.HLabsKbUi.refreshKnowledgeUi();
    await refreshHistory();
  }

  function projectPanel() {
    return document.querySelector('.settings-panel[data-panel="projects"]');
  }

  function renderProjectPanel() {
    const panel = projectPanel();
    if (!panel) return;
    const project = activeProject();
    const draft = projectRules.normalizeDraft
      ? projectRules.normalizeDraft(project || {})
      : {
          name: project?.name || '',
          instructions: project?.instructions || '',
          kbDocIds: project?.kbDocIds || [],
        };
    const isDefault = project?.id === DEFAULT_PROJECT_ID;
    const nameInput = panel.querySelector('#project-name');
    // The default folder is a real folder — it holds every pre-existing chat —
    // so its instructions/KB are editable. Only deletion is refused (by storage),
    // and its name stays the localized label rather than an empty field.
    nameInput.value = isDefault ? '' : draft.name;
    nameInput.disabled = isDefault;
    nameInput.placeholder = isDefault
      ? t('store.defaultProjectName')
      : t('app.projectNamePlaceholder');
    const instructions = panel.querySelector('#project-instructions');
    instructions.value = draft.instructions;
    panel.querySelector('#project-instructions-count').textContent =
      `${instructions.value.length} / 10000`;
    panel.querySelector('#project-context-hint').textContent = projectRules.hasContext?.(project)
      ? t('app.projectContextOn')
      : t('app.projectContextOff');
    // The document binding moved to the knowledge drawer (每篇文档一个「属于本项目」
    // 开关). The panel only reports the count and provides the way in.
    const boundCount = projectRules.cleanDocIds?.(project?.kbDocIds || []).length ?? 0;
    panel.querySelector('#project-docs-summary').textContent = t('app.kbProjectDocsSummary', {
      n: boundCount,
    });
    const deleteBtn = panel.querySelector('#project-delete');
    if (deleteBtn) deleteBtn.disabled = isDefault;
  }

  async function saveProjectFromPanel() {
    const panel = projectPanel();
    const project = activeProject();
    if (!panel || !project) return;
    const raw = {
      name: panel.querySelector('#project-name').value,
      instructions: panel.querySelector('#project-instructions').value,
      // Documents are edited in the knowledge drawer; leave the binding as it is.
      kbDocIds: project.kbDocIds || [],
    };
    const draft = projectRules.normalizeDraft
      ? projectRules.normalizeDraft(raw)
      : { name: raw.name.trim(), instructions: raw.instructions.trim(), kbDocIds: raw.kbDocIds };
    // The default folder keeps its fixed localized label; an empty field there
    // means "leave the name alone", not "rename to nothing".
    const name = project.id === DEFAULT_PROJECT_ID ? project.name : draft.name;
    if (project.id !== DEFAULT_PROJECT_ID && !name) {
      showToast(t('app.projectNameRequired'));
      return;
    }
    await window.HLabsStorage.saveProject({ ...project, ...draft, name });
    await reloadProjects();
    renderProjectBar();
    renderProjectPanel();
    showToast(t('app.projectSaved'));
  }

  async function deleteActiveProject() {
    const project = activeProject();
    if (!project || project.id === DEFAULT_PROJECT_ID) return;
    if (!window.confirm(t('app.projectDeleteConfirm', { name: projectLabel(project) }))) return;
    try {
      await window.HLabsStorage.deleteProject(project.id);
    } catch {
      showToast(t('app.projectDeleteDefaultDenied'));
      return;
    }
    await reloadProjects();
    await switchProject(DEFAULT_PROJECT_ID);
    showToast(t('app.projectDeleted'));
  }

  // ═══════════════════════════════════════════════════════════════════
  //  PROMPT LIBRARY (/ commands)
  //
  //  Saved prompts with `{{variable}}` placeholders. The library is one
  //  `promptLibrary` row in the settings store, so it rides the existing sync
  //  protocol and export/import path without a schema migration. All parsing
  //  and interpolation rules live in public/js/prompt-lib.js (pure, tested);
  //  this section is only the UI around them.
  // ═══════════════════════════════════════════════════════════════════
  function promptLibrary() {
    return window.HLabsPromptLib.normalizeLibrary(state.promptLibrary);
  }

  async function savePromptLibrary(library) {
    const normalized = window.HLabsPromptLib.normalizeLibrary(library);
    // Only the entries are stored: `truncated` describes the input this call
    // was handed, and persisting it would push that fact to every peer.
    const stored = { prompts: normalized.prompts };
    // Deletion tombstones ride with the row: without them the sync merge
    // (HLabsPromptLib.mergeLibraries) cannot tell "deleted on this device"
    // from "this device never saw the prompt", and deletes would resurrect.
    const tombstones =
      (Array.isArray(library?.deletedIds) && library.deletedIds) ||
      (Array.isArray(state.promptLibrary?.deletedIds) && state.promptLibrary.deletedIds) ||
      null;
    if (tombstones) stored.deletedIds = tombstones.slice(-500);
    state.promptLibrary = stored;
    await window.HLabsStorage.setSetting('promptLibrary', stored);
    renderPromptPanel();
    // The slash menu reads the same state; refresh it if it happens to be open.
    updateSlashMenu();
  }

  function renderPromptPanel() {
    const container = document.getElementById('prompt-list');
    if (!container) return;
    const { prompts } = promptLibrary();
    if (!prompts.length) {
      container.innerHTML = `<p class="prompt-empty">${t('app.promptEmpty')}</p>`;
      return;
    }
    container.innerHTML = prompts
      .map(
        (prompt) => `
      <div class="prompt-row" data-id="${escapeAttr(prompt.id)}">
        <div class="prompt-row-main">
          <div class="prompt-row-name">${escapeHtml(prompt.name)}</div>
          <div class="prompt-row-command">/${escapeHtml(prompt.command)}</div>
        </div>
        <div class="prompt-row-actions">
          <button class="secondary" data-prompt-action="insert" data-id="${escapeAttr(prompt.id)}">${t('app.promptInsert')}</button>
          <button class="secondary" data-prompt-action="edit" data-id="${escapeAttr(prompt.id)}">${t('app.edit')}</button>
          <button class="secondary" data-prompt-action="delete" data-id="${escapeAttr(prompt.id)}">${t('app.delete')}</button>
        </div>
      </div>`
      )
      .join('');
  }

  /** Simple prompt editor dialog: name, command, body. */
  function openPromptEditor(existing) {
    const isNew = !existing;
    const dialog = document.createElement('div');
    dialog.className = 'prompt-editor';
    dialog.innerHTML = `
      <div class="prompt-editor-card" role="dialog" aria-modal="true" aria-label="${escapeAttr(t('app.promptNew'))}">
        <h3>${isNew ? t('app.promptNew') : t('app.promptEdit')}</h3>
        <label class="prompt-field">
          <span>${t('app.promptName')}</span>
          <input id="prompt-field-name" maxlength="80" value="${escapeAttr(existing?.name || '')}">
        </label>
        <label class="prompt-field">
          <span>${t('app.promptCommand')}</span>
          <input id="prompt-field-command" maxlength="80" placeholder="${escapeAttr(t('app.promptCommandHint'))}" value="${escapeAttr(existing?.command || '')}">
        </label>
        <label class="prompt-field">
          <span>${t('app.promptBody')}</span>
          <textarea id="prompt-field-body" rows="7" maxlength="20000">${escapeHtml(existing?.body || '')}</textarea>
        </label>
        <small class="prompt-var-hint" id="prompt-var-hint"></small>
        <div class="prompt-editor-actions">
          <button class="secondary" data-prompt-editor="cancel">${t('app.cancel')}</button>
          <button class="primary" data-prompt-editor="save">${t('app.save')}</button>
        </div>
      </div>`;
    document.body.appendChild(dialog);

    // `role="dialog" aria-modal="true"` is only honest if the dialog behaves
    // like one: contain Tab inside it, keep the background unreachable (unless
    // the settings modal is already holding it inert), and give focus back to
    // whatever opened it.
    const restoreFocus = document.activeElement;
    const ownsInert = !document.querySelector('#settings-modal.open');
    if (ownsInert) setModalBackgroundInert(dialog, true);
    dialog.addEventListener('keydown', (event) => trapFocus(event, dialog));

    const nameInput = dialog.querySelector('#prompt-field-name');
    const commandInput = dialog.querySelector('#prompt-field-command');
    const bodyInput = dialog.querySelector('#prompt-field-body');
    const varHint = dialog.querySelector('#prompt-var-hint');
    const syncHint = () => {
      const vars = window.HLabsPromptLib.extractVars(bodyInput.value);
      varHint.textContent = vars.length
        ? t('app.promptVarsDetected', { vars: vars.map((name) => `{{${name}}}`).join(' ') })
        : t('app.promptVarsNone');
    };
    bodyInput.addEventListener('input', syncHint);
    syncHint();

    const close = () => {
      dialog.remove();
      document.removeEventListener('keydown', onKey);
      if (ownsInert) setModalBackgroundInert(dialog, false);
      if (
        restoreFocus &&
        typeof restoreFocus.focus === 'function' &&
        document.contains(restoreFocus)
      ) {
        restoreFocus.focus();
      }
    };
    const onKey = (event) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    nameInput.focus();

    const save = async () => {
      const prompt = {
        id: existing?.id,
        name: nameInput.value,
        command: commandInput.value.trim() || nameInput.value,
        body: bodyInput.value,
        createdAt: existing?.createdAt,
        updatedAt: Date.now(),
      };
      const { prompts } = promptLibrary();
      const next = isNew
        ? [...prompts, prompt]
        : prompts.map((item) => (item.id === existing.id ? prompt : item));
      const normalized = window.HLabsPromptLib.normalizePrompt(prompt);
      if (!normalized) {
        showToast(t('app.promptInvalid'));
        return;
      }
      // A command collision would make one of the two prompts unreachable.
      const clash = prompts.find(
        (item) => item.command === normalized.command && item.id !== normalized.id
      );
      if (clash) {
        showToast(t('app.promptCommandTaken', { command: `/${normalized.command}` }));
        return;
      }
      // The cap drops whatever sits past it, so a new prompt added to a full
      // library would vanish while the toast still claimed it was saved.
      if (isNew && !window.HLabsPromptLib.canAddPrompt(prompts)) {
        showToast(t('app.promptLibraryFull'));
        return;
      }
      await savePromptLibrary(next);
      close();
      showToast(t('app.promptSaved'));
    };
    dialog.querySelector('[data-prompt-editor="save"]').addEventListener('click', save);
    dialog.querySelector('[data-prompt-editor="cancel"]').addEventListener('click', close);
    nameInput.focus();
  }

  async function deletePrompt(id) {
    const { prompts } = promptLibrary();
    const target = prompts.find((item) => item.id === id);
    if (!target) return;
    const next = prompts.filter((item) => item.id !== id);
    const previousTombstones = Array.isArray(state.promptLibrary?.deletedIds)
      ? state.promptLibrary.deletedIds.filter((entry) => (entry?.id ?? entry) !== id)
      : [];
    await savePromptLibrary({
      prompts: next,
      deletedIds: [...previousTombstones, { id, at: Date.now() }],
    });
    showToast(t('app.promptDeleted'));
  }

  /** Insert a prompt's text into the composer, asking for variables first. */
  function insertPrompt(prompt) {
    const vars = window.HLabsPromptLib.extractVars(prompt.body);
    if (!vars.length) {
      applyPromptToComposer(window.HLabsPromptLib.applyTemplate(prompt.body, {}));
      return;
    }
    openPromptVarForm(prompt, vars);
  }

  /** Fill-in form for `{{variables}}`; cancelling leaves the composer untouched. */
  function openPromptVarForm(prompt, vars) {
    const dialog = document.createElement('div');
    dialog.className = 'prompt-editor';
    dialog.innerHTML = `
      <div class="prompt-editor-card" role="dialog" aria-modal="true" aria-label="${escapeAttr(prompt.name)}">
        <h3>${escapeHtml(prompt.name)}</h3>
        <p class="prompt-var-lead">${t('app.promptFillVars')}</p>
        ${vars
          .map(
            (name, index) => `
          <label class="prompt-field">
            <span>${escapeHtml(name)}</span>
            <input data-var="${escapeAttr(name)}" data-index="${index}" maxlength="4000">
          </label>`
          )
          .join('')}
        <div class="prompt-editor-actions">
          <button class="secondary" data-prompt-editor="cancel">${t('app.cancel')}</button>
          <button class="primary" data-prompt-editor="apply">${t('app.promptApply')}</button>
        </div>
      </div>`;
    document.body.appendChild(dialog);

    // Same contract as the editor dialog above: contain Tab, keep the
    // background unreachable unless another modal already does, restore focus.
    const restoreFocus = document.activeElement;
    const ownsInert = !document.querySelector('#settings-modal.open');
    if (ownsInert) setModalBackgroundInert(dialog, true);
    dialog.addEventListener('keydown', (event) => trapFocus(event, dialog));

    const close = () => {
      dialog.remove();
      document.removeEventListener('keydown', onKey);
      if (ownsInert) setModalBackgroundInert(dialog, false);
      if (
        restoreFocus &&
        typeof restoreFocus.focus === 'function' &&
        document.contains(restoreFocus)
      ) {
        restoreFocus.focus();
      }
    };
    const onKey = (event) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);

    dialog.querySelector('[data-prompt-editor="apply"]').addEventListener('click', () => {
      const values = {};
      dialog.querySelectorAll('[data-var]').forEach((input) => {
        values[input.dataset.var] = input.value;
      });
      applyPromptToComposer(window.HLabsPromptLib.applyTemplate(prompt.body, values));
      close();
    });
    dialog.querySelector('[data-prompt-editor="cancel"]').addEventListener('click', close);
    dialog.querySelector('[data-var]')?.focus();
  }

  /**
   * Put prompt text in the composer.
   *
   * Replaces the composer rather than appending: the `/command` the user typed
   * is a request for this prompt, and leaving it in front of the body would
   * send both. Never auto-sends — the user still gets to edit and confirm.
   */
  function applyPromptToComposer(text) {
    if (!dom.inputContent) return;
    dom.inputContent.textContent = text;
    dom.inputContent.dispatchEvent(new Event('input', { bubbles: true }));
    dom.inputContent.focus();
    // Caret to the end so the user continues writing where the prompt stops.
    const range = document.createRange();
    range.selectNodeContents(dom.inputContent);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  const slashMenuState = { items: [], active: -1 };

  function slashMenuElement() {
    return document.getElementById('slash-menu');
  }

  function closeSlashMenu() {
    const menu = slashMenuElement();
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    menu.innerHTML = '';
    slashMenuState.items = [];
    slashMenuState.active = -1;
  }

  /** Show/hide the `/` completion menu for the composer's current text. */
  function updateSlashMenu() {
    const menu = slashMenuElement();
    if (!menu || !dom.inputContent) return;
    const text = window.HLabsUtils.readComposerText(dom.inputContent);
    const query = window.HLabsPromptLib.slashQueryFrom(text);
    if (query === null) {
      closeSlashMenu();
      return;
    }
    const items = window.HLabsPromptLib.matchCommands(promptLibrary(), query);
    if (!items.length) {
      // Keep the menu open with an explanation: a silently vanishing popup
      // reads as a broken feature rather than "no prompt matches".
      menu.innerHTML = `<div class="slash-menu-empty">${t('app.promptNoMatch')}</div>`;
      menu.hidden = false;
      slashMenuState.items = [];
      slashMenuState.active = -1;
      return;
    }
    slashMenuState.items = items;
    slashMenuState.active = 0;
    menu.innerHTML = items
      .map(
        (prompt, index) => `
      <button type="button" class="slash-menu-item${index === 0 ? ' active' : ''}" data-index="${index}" role="option" aria-selected="${index === 0}">
        <span class="slash-menu-name">${escapeHtml(prompt.name)}</span>
        <span class="slash-menu-command">/${escapeHtml(prompt.command)}</span>
      </button>`
      )
      .join('');
    menu.hidden = false;
  }

  function moveSlashSelection(delta) {
    const menu = slashMenuElement();
    if (!menu || menu.hidden || !slashMenuState.items.length) return;
    const count = slashMenuState.items.length;
    slashMenuState.active = (slashMenuState.active + delta + count) % count;
    menu.querySelectorAll('.slash-menu-item').forEach((item, index) => {
      const on = index === slashMenuState.active;
      item.classList.toggle('active', on);
      item.setAttribute('aria-selected', String(on));
    });
  }

  /** Replace the `/query` text with the chosen prompt's body. */
  function chooseSlashItem(index) {
    const prompt = slashMenuState.items[index];
    closeSlashMenu();
    if (!prompt) return;
    insertPrompt(prompt);
  }

  // ─── `@` document references ──────────────────────────────────────────
  // Typing `@` in the composer lists the knowledge-base documents; picking one
  // mounts it on this conversation. The prompt text is left alone apart from
  // removing the `@fragment` the user typed — the referent is the mount, not a
  // token in the message, so nothing about the document is smuggled into the
  // question itself.
  const mentionMenuState = { items: [], active: -1, range: null };

  function mentionMenuElement() {
    return document.getElementById('mention-menu');
  }

  function closeMentionMenu() {
    const menu = mentionMenuElement();
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    menu.innerHTML = '';
    mentionMenuState.items = [];
    mentionMenuState.active = -1;
    mentionMenuState.range = null;
  }

  /** Caret offset inside the contenteditable's plain text. */
  function composerCaret() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!dom.inputContent.contains(range.startContainer)) return null;
    const before = range.cloneRange();
    before.selectNodeContents(dom.inputContent);
    before.setEnd(range.startContainer, range.startOffset);
    return before.toString().length;
  }

  function updateMentionMenu() {
    const menu = mentionMenuElement();
    if (!menu || !dom.inputContent) return;
    const text = window.HLabsUtils.readComposerText(dom.inputContent);
    const caret = composerCaret();
    const fragment = window.HLabsPromptLib.mentionQueryFrom(text, caret ?? text.length);
    if (!fragment) {
      closeMentionMenu();
      return;
    }
    const needle = fragment.query.trim().toLowerCase();
    const docs = (state.kbDocs || [])
      .filter(
        (doc) =>
          !needle ||
          String(doc.name || '')
            .toLowerCase()
            .includes(needle)
      )
      .slice(0, 8);
    if (!docs.length) {
      menu.innerHTML = `<div class="slash-menu-empty">${t('app.mentionNoMatch')}</div>`;
      menu.hidden = false;
      mentionMenuState.items = [];
      mentionMenuState.active = -1;
      mentionMenuState.range = fragment;
      return;
    }
    mentionMenuState.items = docs;
    mentionMenuState.active = 0;
    mentionMenuState.range = fragment;
    menu.innerHTML = docs
      .map(
        (doc, index) => `
      <button type="button" class="slash-menu-item${index === 0 ? ' active' : ''}" data-index="${index}" role="option" aria-selected="${index === 0}">
        <span class="slash-menu-name">${escapeHtml(doc.name || '')}</span>
        <span class="slash-menu-command">${escapeHtml(window.HLabsKbUi.kbDocStatusText(doc))}</span>
      </button>`
      )
      .join('');
    menu.hidden = false;
  }

  function moveMentionSelection(delta) {
    const menu = mentionMenuElement();
    if (!menu || menu.hidden || !mentionMenuState.items.length) return;
    const count = mentionMenuState.items.length;
    mentionMenuState.active = (mentionMenuState.active + delta + count) % count;
    menu.querySelectorAll('.slash-menu-item').forEach((item, index) => {
      const on = index === mentionMenuState.active;
      item.classList.toggle('active', on);
      item.setAttribute('aria-selected', String(on));
    });
  }

  /** Mount the chosen document and strip the `@fragment` from the composer. */
  function chooseMentionItem(index) {
    const doc = mentionMenuState.items[index];
    const range = mentionMenuState.range;
    closeMentionMenu();
    if (!doc) return;
    const conv = ensureConv();
    void window.HLabsKbUi.toggleKbMount(conv, doc.id, true);
    // Mounting from the composer can be the first document this conversation
    // has; without this the mode pill stays hidden until the next send.
    renderKbModeToggle();
    if (range) {
      const text = window.HLabsUtils.readComposerText(dom.inputContent);
      // Rebuild the composer without the mention fragment, keeping whatever
      // followed the caret intact.
      const next = text.slice(0, range.start) + text.slice(range.end);
      // Collapse runs of spaces/tabs only: a `\s{2,}` run also swallowed blank
      // lines, so inserting a mention silently rewrote the user's paragraphs
      // (prompt templates, markdown) into one line.
      applyPromptToComposer(next.replace(/[ \t]{2,}/g, ' ').trim());
    }
    showToast(t('app.mentionMounted', { name: doc.name || '' }));
  }

  // ─── Knowledge-base context mode (retrieval vs 全文注入) ────────────────

  /** Does the active conversation have any document available to it? */
  function activeConversationHasDocs() {
    const available = new Set(state.kbDocs.map((doc) => doc.id));
    const conv = getConv();
    if (!conv) {
      // No conversation yet: the ACTIVE folder's bindings are what the next one
      // will inherit. Answering false here meant a user who had just bound
      // documents to their folder saw no mode control until after a first send.
      const projectIds = activeProject()?.kbDocIds || [];
      return projectIds.some((id) => available.has(id));
    }
    if ((conv.mountedDocIds || []).some((id) => available.has(id))) return true;
    const projectIds = projectForConversation(conv)?.kbDocIds || [];
    return projectIds.some((id) => available.has(id));
  }

  function renderKbModeToggle() {
    const button = document.getElementById('kb-mode-btn');
    const label = document.getElementById('kb-mode-label');
    if (!button || !label) return;
    if (!activeConversationHasDocs()) {
      button.hidden = true;
      return;
    }
    const conv = getConv();
    const full = conv?.kbContextMode === 'full';
    button.hidden = false;
    button.classList.toggle('is-on', full);
    button.setAttribute('aria-pressed', String(full));
    label.textContent = full ? t('app.kbModeFull') : t('app.kbModeRetrieve');
    button.title = full ? t('app.kbModeFullHint') : t('app.kbModeRetrieveHint');
  }

  function toggleKbContextMode() {
    const conv = ensureConv();
    conv.kbContextMode = conv.kbContextMode === 'full' ? 'retrieve' : 'full';
    markDirty(conv);
    persist();
    renderKbModeToggle();
    showToast(conv.kbContextMode === 'full' ? t('app.kbModeFullOn') : t('app.kbModeRetrieveOn'));
  }

  function groupConversationsByDate(convs) {
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const todayStart = startOfDay(new Date());
    const yesterdayStart = todayStart - 86400000;
    const weekStart = todayStart - 6 * 86400000;
    const today = [],
      yesterday = [],
      last7Days = [],
      earlier = [];
    for (const c of convs) {
      const ts = c.updatedAt || c.createdAt || 0;
      if (ts >= todayStart) today.push(c);
      else if (ts >= yesterdayStart) yesterday.push(c);
      else if (ts >= weekStart) last7Days.push(c);
      else earlier.push(c);
    }
    return [
      { label: t('app.today'), items: today },
      { label: t('app.yesterday'), items: yesterday },
      { label: t('app.last7Days'), items: last7Days },
      { label: t('app.earlier'), items: earlier },
    ];
  }

  function renderHistory() {
    // 区分：加载中 / 错误 / 真空，避免纯 CSS :empty 误导为“正常无数据”
    if (state.historyLoading) {
      dom.historyList.innerHTML =
        '<div class="history-loading" role="status" aria-live="polite" style="padding:16px;color:var(--text-muted);font-size:13px">' +
        t('app.historyLoading') +
        '</div>';
      return;
    }
    if (state.historyError) {
      const msg = escapeHtml(state.historyError);
      dom.historyList.innerHTML =
        '<div class="history-error" role="alert" style="padding:12px"><div style="color:var(--text-muted);font-size:13px;margin-bottom:8px">' +
        msg +
        '</div><button type="button" class="history-retry-btn" style="padding:6px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);cursor:pointer;font-size:12px">' +
        t('app.retryShort') +
        '</button></div>';
      const btn = dom.historyList.querySelector('.history-retry-btn');
      if (btn) btn.addEventListener('click', () => void refreshHistory());
      return;
    }
    if (state.conversations.length === 0) {
      // 真空：保留 CSS :empty 兜底，同时提供可操作 hint
      dom.historyList.innerHTML = '';
      // 若既无 hasMore 也无 error，则视为真空，CSS :empty 会显示“暂无”
      return;
    }

    const groups = groupConversationsByDate(state.conversations);
    const fragment = document.createDocumentFragment();
    for (const group of groups) {
      if (group.items.length === 0) continue;
      const groupDiv = document.createElement('div');
      groupDiv.className = 'history-group';
      const label = document.createElement('div');
      label.className = 'history-group-date';
      label.textContent = group.label;
      groupDiv.appendChild(label);

      for (const conv of group.items) {
        const el = document.createElement('div');
        el.className = 'history-item' + (conv.id === state.activeId ? ' active' : '');
        el.dataset.id = conv.id;
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute(
          'aria-label',
          `${window.HLabsUtils.t('app.openConv', { title: conv.title })}`
        );
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            switchConv(conv.id);
          }
        });
        el.innerHTML = `
          <span class="history-title">${escapeHtml(conv.title)}</span>
          <span class="history-actions">
            <button class="history-action-btn rename-btn" title="${t('app.rename')}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
            </button>
            <button class="history-action-btn export-btn" title="${t('app.exportMarkdown')}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
            </button>
            <button class="history-action-btn danger delete-btn" title="${t('app.delete')}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
              </svg>
            </button>
          </span>`;
        const titleSpan = el.querySelector('.history-title');
        titleSpan.addEventListener('click', () => {
          switchConv(conv.id);
        });
        titleSpan.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          startRename(conv, titleSpan);
        });
        el.querySelector('.rename-btn').addEventListener('click', (e) => {
          e.stopPropagation();
          startRename(conv, titleSpan);
        });
        el.querySelector('.export-btn').addEventListener('click', async (e) => {
          e.stopPropagation();
          // The sidebar header is a summary; the full transcript lives in the
          // store. Using the header here would export an empty file.
          const full =
            conv.messages && conv.messages.length
              ? conv
              : await window.HLabsStorage.getConversation(conv.id).catch(() => null);
          exportConversation(full || conv);
        });
        el.querySelector('.delete-btn').addEventListener('click', (e) => {
          e.stopPropagation();
          deleteConv(conv.id);
        });
        groupDiv.appendChild(el);
      }
      fragment.appendChild(groupDiv);
    }
    // 分页：若还有更多，尾部追加“加载更多”
    if (state.historyHasMore) {
      const moreWrap = document.createElement('div');
      moreWrap.className = 'history-load-more-wrap';
      moreWrap.style.cssText = 'padding:10px 8px;display:flex;justify-content:center';
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'history-load-more-btn';
      moreBtn.style.cssText =
        'padding:6px 14px;border:1px solid var(--border);border-radius:999px;background:var(--bg-surface);cursor:pointer;font-size:12px;color:var(--text-muted)';
      moreBtn.textContent = state.historyLoading ? t('app.loading') : t('app.loadMore');
      moreBtn.disabled = !!state.historyLoading;
      moreBtn.addEventListener('click', () => void loadMoreHistory());
      moreWrap.appendChild(moreBtn);
      if (state.historyTotalHint) {
        const hint = document.createElement('div');
        hint.style.cssText =
          'font-size:11px;color:var(--text-muted);text-align:center;margin-top:6px';
        hint.textContent = state.historyTotalHint;
        moreWrap.appendChild(hint);
      }
      fragment.appendChild(moreWrap);
    }
    dom.historyList.innerHTML = '';
    dom.historyList.appendChild(fragment);
  }

  async function refreshHistory() {
    if (!window.HLabsStorage) return;
    state.historyError = null;
    state.historyLoading = true;
    renderHistory();
    try {
      // Scoped to the active project (folder): switching folders is a filter,
      // not a separate data set — conversations keep their projectId.
      const projectId = state.activeProjectId || null;
      const headers = window.HLabsStorage.listConversationHeaders
        ? await window.HLabsStorage.listConversationHeaders(projectId, HISTORY_PAGE_SIZE, 0)
        : await window.HLabsStorage.listConversations(projectId, HISTORY_PAGE_SIZE, 0);
      // Keep the live object (its messages array, its unsaved edits) when one
      // is already in memory: swapping it for a bare header orphans the exact
      // object doSend is streaming into, and the answer is then spliced into
      // something flushPersist will never see.
      state.conversations = headers.map((header) => {
        const existing = state.conversations.find((c) => c.id === header.id);
        return existing && Array.isArray(existing.messages) ? existing : header;
      });
      invalidateConvIndex();
      state.historyHasMore = headers.length === HISTORY_PAGE_SIZE;
      // 若总数可得，给 hint（可选）
      try {
        const total = window.HLabsStorage.countConversations
          ? await window.HLabsStorage.countConversations(projectId)
          : null;
        if (total != null && total > headers.length) {
          state.historyTotalHint = t('app.historyLoadedOf', { n: headers.length, total });
        } else state.historyTotalHint = null;
      } catch {
        state.historyTotalHint = null;
      }
      state.historyLoading = false;
      state.historyError = null;
    } catch (e) {
      state.historyLoading = false;
      state.historyError = e?.message || t('app.historyLoadFailed');
      console.warn('refreshHistory failed', e);
    }
    renderHistory();
  }

  async function loadMoreHistory() {
    if (state.historyLoading || !state.historyHasMore || !window.HLabsStorage) return;
    state.historyLoading = true;
    // 保持当前列表，按钮置 loading
    const btn = dom.historyList.querySelector('.history-load-more-btn');
    if (btn) {
      btn.textContent = t('app.loading');
      btn.disabled = true;
    }
    try {
      const offset = state.conversations.length;
      const projectId = state.activeProjectId || null;
      const more = window.HLabsStorage.listConversationHeaders
        ? await window.HLabsStorage.listConversationHeaders(projectId, HISTORY_PAGE_SIZE, offset)
        : await window.HLabsStorage.listConversations(projectId, HISTORY_PAGE_SIZE, offset);
      if (more.length === 0) {
        state.historyHasMore = false;
      } else {
        // 去重（防止并发写入导致重复）
        const existing = new Set(state.conversations.map((c) => c.id));
        const deduped = more.filter((c) => !existing.has(c.id));
        state.conversations.push(...deduped);
        state.conversations.sort(
          (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
        );
        invalidateConvIndex();
        state.historyHasMore = more.length === HISTORY_PAGE_SIZE;
        try {
          const total = window.HLabsStorage.countConversations
            ? await window.HLabsStorage.countConversations(projectId)
            : null;
          if (total != null)
            state.historyTotalHint = t('app.historyLoadedOf', {
              n: state.conversations.length,
              total,
            });
        } catch {
          /* ignore: best-effort, failure is non-fatal */
        }
      }
      state.historyLoading = false;
      state.historyError = null;
    } catch (e) {
      state.historyLoading = false;
      showToast(e?.message || t('app.loadMoreFailed'));
      console.warn('loadMoreHistory failed', e);
    }
    renderHistory();
  }
  window.__refreshHistory = refreshHistory;
  window.__loadMoreHistory = loadMoreHistory;

  function startRename(c, titleSpan) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'history-rename-input';
    input.value = c.title;
    input.style.margin = '0';
    input.style.padding = '4px 8px';
    input.style.fontSize = '13px';
    titleSpan.replaceWith(input);
    input.focus();
    input.select();
    let cancelled = false;
    let settled = false;
    // 侧栏条目是轻量 header（没有 messages/rev）：把它当全量记录写回，会用一行
    // 标题覆盖整段对话。改名因此落在读回来的全量记录上；读不到就一个字节都不写。
    const finishRename = async () => {
      // Enter 走 blur()，blur 事件会再触发一次：只让第一次生效。
      if (cancelled || settled) return;
      settled = true;
      const newTitle = input.value.trim() || c.title;
      let full = null;
      try {
        full = await window.HLabsStorage.getConversation(c.id);
      } catch (e) {
        console.warn('rename: getConversation failed, title not saved', e);
      }
      if (full) {
        const idx = state.conversations.findIndex((item) => item.id === c.id);
        // 内存里已是全量记录时就地改标题：流式中的那个对象仍被 doSend 持有，
        // 用刚读到的快照替换它会丢掉正在生成的回答和尚未落盘的编辑。
        const target =
          idx >= 0 && Array.isArray(state.conversations[idx].messages)
            ? state.conversations[idx]
            : full;
        if (target === full) {
          if (idx >= 0) state.conversations[idx] = full;
          else state.conversations.unshift(full);
          invalidateConvIndex();
        }
        target.title = newTitle;
        markDirty(target);
        persist();
      }
      renderHistory();
    };
    input.addEventListener('blur', finishRename);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        input.blur();
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        cancelled = true;
        renderHistory();
      }
    });
  }

  const WELCOME_MODE_ICONS = {
    chat: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
    code: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  };

  /** Centered welcome screen: mode segmented control on top + brand heading. */
  function welcomeScreenHtml() {
    const modes = [
      ['chat', 'ui.modeChat'],
      ['code', 'ui.modeCode'],
    ]
      .map(
        ([mode, key]) => `
        <button type="button" class="welcome-mode-item${state.appMode === mode ? ' active' : ''}" data-mode="${mode}" role="tab" aria-selected="${state.appMode === mode}">
          ${WELCOME_MODE_ICONS[mode]}
          <span>${window.HLabsUtils.t(key)}</span>
        </button>`
      )
      .join('');
    // 首启向导：没有任何可用模型时，给出三步引导（选预设 → 粘贴 Key → 保存）。
    const needsSetup = !(state.modelList || []).length;
    const setupCard = needsSetup
      ? `
        <div class="setup-wizard" role="region" aria-label="${window.HLabsUtils.t('app.setupTitle')}">
          <div class="setup-title">${window.HLabsUtils.t('app.setupTitle')}</div>
          <div class="setup-hint">${window.HLabsUtils.t('app.setupHint')}</div>
          <div class="setup-presets">
            ${Object.entries(SETUP_PRESETS)
              .map(
                ([key, preset]) =>
                  `<button type="button" class="setup-preset-item" data-preset="${key}">${window.HLabsUtils.escapeHtml(preset.name)}</button>`
              )
              .join('')}
          </div>
        </div>`
      : '';
    return `
      <div class="welcome">
        <div class="welcome-modes" role="tablist"><div class="welcome-modes-indicator" aria-hidden="true"></div>${modes}</div>
        <div class="welcome-head">
          <img src="/assets/logo.png" alt="HLabs" />
          <h1>${window.HLabsUtils.t('app.welcomeTitle')}</h1>
        </div>
        ${setupCard}
      </div>
    `;
  }

  /** First-run provider presets: click → provider pre-filled → user pastes key. */
  const SETUP_PRESETS = {
    deepseek: {
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      ctx: '64K',
    },
    openai: {
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      ctx: '128K',
    },
    siliconflow: {
      name: 'SiliconFlow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'deepseek-ai/DeepSeek-V3',
      ctx: '96K',
    },
    ollama: { name: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434/v1', model: '', ctx: '32K' },
    lmstudio: {
      name: 'LM Studio（本机）',
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: '',
      ctx: '32K',
    },
  };

  function startSetupWithPreset(key) {
    const preset = SETUP_PRESETS[key];
    if (!preset) return;
    const settings = getModelSettings();
    const existing = settings.customProviders.find((p) => p.baseUrl === preset.baseUrl);
    if (existing) {
      state.selectedProviderId = existing.id;
      renderModelSettings();
    } else {
      // 复用 add-provider 既有管线创建，再预填预设值（模型给一个默认条目）。
      handleModelAction('add-provider', {});
      const created = settings.customProviders[settings.customProviders.length - 1];
      if (created) {
        created.name = preset.name;
        created.baseUrl = preset.baseUrl;
        if (preset.model) {
          created.models = [
            {
              id: preset.model,
              displayName: preset.model,
              contextLength: preset.ctx,
              inputTypes: ['text'],
            },
          ];
        }
        state.selectedProviderId = created.id;
      }
      saveModelSettings().then(() => renderModelSettings());
    }
    openSettingsModal('models');
    showToast(t('app.setupPresetApplied', { name: preset.name }));
  }

  /**
   * Ask the server which local inference servers are running, then fold the
   * answer into the provider list.
   *
   * The merge rules live in public/js/local-providers.js (pure, unit-tested):
   * re-running discovery updates the existing entry for the same base URL
   * instead of duplicating it, and never removes a model the user added.
   */
  async function discoverLocalProviders() {
    const button = document.getElementById('discover-local-btn');
    if (button) button.disabled = true;
    showToast(t('app.discovering'));
    try {
      const response = await fetch('/api/providers/local', { headers: authHeaders() });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const found = Array.isArray(body?.providers) ? body.providers : [];
      const settings = getModelSettings();
      let totalAdded = 0;
      let serverCount = 0;
      for (const discovered of found) {
        const summary = window.HLabsLocalProviders.mergeDiscoveredProvider(settings, discovered);
        totalAdded += summary.added;
        if (summary.total > 0 || summary.added > 0) serverCount += 1;
        // Select the first server we actually added something for, so the user
        // lands on a filled-in panel instead of an unchanged list.
        if (summary.added > 0 && !state.selectedProviderId) {
          const match = window.HLabsLocalProviders.findProviderForBaseUrl(
            settings.customProviders,
            discovered.baseUrl
          );
          if (match) state.selectedProviderId = match.id;
        }
      }
      await saveModelSettings();
      renderModelSettings();
      if (!found.length) {
        // Nothing running: name what we looked for instead of a bare failure.
        const errors = Array.isArray(body?.errors) ? body.errors : [];
        showToast(
          errors.length
            ? t('app.discoverNone', { names: errors.map((e) => e.name).join(' / ') })
            : t('app.discoverNoneGeneric')
        );
      } else {
        showToast(t('app.discoverDone', { n: totalAdded, servers: serverCount }));
      }
    } catch {
      showToast(t('app.connectFailNet'));
    } finally {
      if (button) button.disabled = false;
    }
  }

  /**
   * 拉取供应商自己的模型列表（POST /api/providers/models）。
   *
   * 与「发现本地模型」走同一条合并链路（HLabsLocalProviders.mergeDiscoveredProvider），
   * 因此重跑是幂等的：已存在的模型不动、只补空缺的元数据，用户手填的字段永远优先。
   * 表单里尚未保存的 URL/Key 先暂存进内存对象再拉取，否则用的是旧值，合并也会按旧
   * baseUrl 匹配成另一个供应商（与 add-model 面板同一套暂存约定）。
   */
  async function fetchProviderModels(providerId) {
    const settings = getModelSettings();
    const prov = settings.customProviders.find((p) => p.id === providerId);
    if (!prov) return null;
    stashProviderForm(document.getElementById('provider-detail'), prov);
    if (!prov.baseUrl) {
      showToast(t('app.needBaseUrl'));
      return null;
    }
    showToast(t('app.fetchingModels'));
    try {
      const response = await fetch('/api/providers/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          baseUrl: prov.baseUrl,
          apiKey: prov.apiKey,
          apiFormat: prov.apiFormat,
        }),
      });
      const data = await response.json();
      if (!data.success) {
        showToast(t('app.connectFailPrefix') + (data.error || t('app.unknownError')));
        return null;
      }
      const summary = window.HLabsLocalProviders.mergeDiscoveredProvider(settings, {
        name: prov.name,
        baseUrl: prov.baseUrl,
        models: Array.isArray(data.models) ? data.models : [],
      });
      await saveModelSettings();
      renderModelSettings();
      if (!summary.total) {
        showToast(t('app.fetchModelsNone'));
      } else {
        showToast(t('app.fetchModelsDone', { n: summary.total, added: summary.added }));
      }
      return summary;
    } catch {
      showToast(t('app.connectFailNet'));
      return null;
    }
  }

  let catalogEnriching = false;

  /**
   * Back-fill catalog metadata (window, name, thinking levels) for models that
   * were saved before a lookup, or saved from the add-model form without a blur.
   * One round trip; a miss is remembered so the next page load does not ask again.
   * A network failure is not remembered — the next load retries.
   */
  async function enrichConfiguredModels() {
    if (catalogEnriching || !window.HLabsLocalProviders?.modelNeedsCatalogMeta) return;
    const settings = getModelSettings();
    const pending = [];
    for (const provider of settings.customProviders || []) {
      for (const model of provider.models || []) {
        if (window.HLabsLocalProviders.modelNeedsCatalogMeta(model)) pending.push(model);
      }
    }
    if (!pending.length) return;
    catalogEnriching = true;
    try {
      const ids = [...new Set(pending.map((model) => model.id))].slice(0, 40);
      const response = await fetch(
        `/api/providers/model-meta?ids=${encodeURIComponent(ids.join(','))}`,
        { headers: authHeaders(), signal: AbortSignal.timeout(8_000) }
      );
      const data = await response.json();
      const metas = data?.metas && typeof data.metas === 'object' ? data.metas : null;
      if (!metas) return;
      let changed = 0;
      for (const model of pending) {
        const meta = metas[model.id];
        if (!meta || typeof meta !== 'object') continue;
        model.catalogChecked = true;
        if (window.HLabsLocalProviders.applyCatalogMeta(model, meta)) changed += 1;
      }
      if (changed > 0 || pending.some((model) => model.catalogChecked)) {
        await saveModelSettings();
        if (canRefreshModelSettings()) renderModelSettings();
      }
      if (changed > 0) showToast(t('app.catalogMetaFilled', { n: changed }));
    } catch {
      // Catalog unreachable is a normal outcome. Leave catalogChecked unset so
      // the next load tries again; the composer keeps the generic depth menu.
    } finally {
      catalogEnriching = false;
    }
  }

  function canRefreshModelSettings() {
    const panel = document.querySelector('.settings-panel[data-panel="models"].active');
    if (!panel || document.getElementById('add-model-modal')) return false;
    const active = document.activeElement;
    if (!active || !panel.contains(active)) return true;
    return !/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
  }

  // 分页渲染：长会话仅渲染末尾 N 条，顶部提供“加载更早消息”
  const MESSAGE_PAGE_SIZE = 50;
  const messageVisibleCount = new Map(); // convId -> visible count

  function getVisibleCount(conv) {
    if (!conv) return MESSAGE_PAGE_SIZE;
    return messageVisibleCount.get(conv.id) || MESSAGE_PAGE_SIZE;
  }

  function renderMessages() {
    clearCodeBlocks();
    const conv = getConv();

    if (!conv || !Array.isArray(conv.messages) || conv.messages.length === 0) {
      const existingWelcome = dom.messages.querySelector('.welcome');
      const existingModes = dom.messages.querySelector('.welcome-modes');
      const canPatch =
        existingWelcome &&
        existingModes &&
        existingModes.querySelectorAll('.welcome-mode-item').length === 2;
      if (canPatch) {
        // 保留胶囊 DOM 做弹簧滑动，避免整块替换导致的无动画/闪烁
        const temp = document.createElement('div');
        temp.innerHTML = welcomeScreenHtml();
        const newWelcome = temp.firstElementChild;
        const newChildren = [...newWelcome.children].filter(
          (c) => !c.classList.contains('welcome-modes')
        );
        [...existingWelcome.children].forEach((child) => {
          if (!child.classList.contains('welcome-modes')) child.remove();
        });
        newChildren.forEach((child) => existingWelcome.appendChild(child));
        // 同步胶囊 active（switchAppMode 已调 updateCapsule，但直接打开页面时也需同步）
        const mode = state.appMode;
        existingModes.querySelectorAll('.welcome-mode-item').forEach((el) => {
          const on = el.dataset.mode === mode;
          el.classList.toggle('active', on);
          el.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        requestAnimationFrame(() => {
          if (window.__agentCapsuleAttach) window.__agentCapsuleAttach();
          else {
            existingModes.querySelectorAll('.welcome-mode-item').forEach(() => {});
          }
        });
        return;
      }
      dom.messages.innerHTML = welcomeScreenHtml();
      // Attach swipe handling to the freshly injected welcome capsule
      requestAnimationFrame(() => {
        if (window.__agentCapsuleAttach) window.__agentCapsuleAttach();
      });
      return;
    }
    // 分页：仅渲染末尾 visibleCount 条，避免长会话全量 marked.parse 阻塞
    const total = conv.messages.length;
    let visible = getVisibleCount(conv);
    if (visible > total) visible = total;
    const start = total - visible;
    const slice = conv.messages.slice(start);
    const fragment = document.createDocumentFragment();
    // 加载更早按钮
    if (start > 0) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'load-earlier-btn';
      btn.textContent = t('app.loadEarlier', {
        n: Math.min(MESSAGE_PAGE_SIZE, start),
        total,
      });
      btn.addEventListener('click', () => {
        const cur = getVisibleCount(conv);
        messageVisibleCount.set(conv.id, cur + MESSAGE_PAGE_SIZE);
        renderMessages();
        // 保持滚动位置不跳至底部（覆盖 renderMessages 的 scrollBottom）
        setTimeout(() => {
          const container = dom.messagesContainer;
          if (container) container.scrollTop = 100;
        }, 50);
      });
      const wrap = document.createElement('div');
      wrap.className = 'load-earlier-wrap';
      wrap.appendChild(btn);
      fragment.appendChild(wrap);
    }
    dom.messages.innerHTML = '';
    // 批量 append 到 fragment 再一次性挂载，减少回流
    // 为避免改动 appendMsg 签名，这里劫持 dom.messages 的 appendChild
    const origAppend = dom.messages.appendChild.bind(dom.messages);
    // 临时重定向
    dom.messages.appendChild = (node) => fragment.appendChild(node);
    try {
      for (const msg of slice) {
        try {
          appendMsg(msg);
        } catch (err) {
          // One malformed legacy message must not blank the whole history.
          console.warn('[hlabs] message render failed', msg?.id, err);
          const fallback = document.createElement('div');
          fallback.className = 'message-render-error';
          fallback.textContent = t('app.msgRenderFailed');
          fragment.appendChild(fallback);
        }
      }
    } finally {
      dom.messages.appendChild = origAppend;
    }
    dom.messages.appendChild(fragment);
    scrollBottom(true);
    // 若是分页（start>0），滚动到底部后，加载更早的按钮在顶部可见，用户可点击
    // 加载更早的点击处理中会覆盖 scrollTop=100 以保持位置
  }

  function appendMsg(msg) {
    if (msg.role === 'user') {
      const div = document.createElement('div');
      div.className = 'message message-user';
      const inner = document.createElement('div');
      inner.className = 'message-content';

      if (msg.images) {
        for (const img of msg.images) {
          const p = document.createElement('div');
          p.className = 'msg-image-preview';
          const src = img.base64 ? safeExternalUrl(imageDataUrl(img), true) : '';
          if (src) {
            const image = document.createElement('img');
            image.src = src;
            image.alt = '';
            p.appendChild(image);
          }
          const status = document.createElement('span');
          status.className = 'msg-image-status';
          status.textContent =
            img.unavailable || !src ? t('app.imgUnavailable') : t('app.imgUploaded');
          p.appendChild(status);
          inner.appendChild(p);
        }
      }
      if (msg.attachments?.length) {
        const files = document.createElement('div');
        files.className = 'message-file-list';
        files.innerHTML = msg.attachments
          .map(
            (file) =>
              `<span>▤ ${escapeHtml(file.name)}${file.truncated ? ' · ' + t('app.truncated') : ''}</span>`
          )
          .join('');
        inner.appendChild(files);
      }
      if (msg.content) {
        // NB: not named `t` — that shadows the i18n helper for the whole block.
        const textEl = document.createElement('div');
        textEl.textContent = msg.content;
        inner.appendChild(textEl);
      } else if (isEmptyImageOnlyContent(msg.content) && msg.images?.length) {
        // An image-only turn has no text of its own; label it in the UI language
        // rather than persisting a placeholder (see isEmptyImageOnlyContent).
        const label = document.createElement('div');
        label.textContent = t('app.imageOnlyMessage');
        label.style.color = 'var(--text-muted)';
        inner.appendChild(label);
      }
      div.appendChild(inner);
      dom.messages.appendChild(div);
    } else if (msg.role === 'assistant') {
      const div = document.createElement('div');
      div.className = 'message message-assistant';
      div.innerHTML = `
        <div class="message-avatar"><img src="/assets/logo.png" alt="HLabs" width="28" height="28" /></div>
        <div class="message-body">
          <div class="message-content markdown-body"></div>
          <div class="message-actions" style="opacity:1">
            <button class="action-btn copy-btn" title="${t('app.copy')}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
              </svg>
              <span class="action-label">${window.HLabsUtils.t('app.copy')}</span>
            </button>
            <button class="action-btn md-btn" title="${t('app.copyMarkdown')}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M4 5h16v14H4z"/><path d="M8 9v6M8 15l-2-2M8 15l2-2M13 9v6M13 15l3-3v3"/>
              </svg>
              <span class="action-label">${window.HLabsUtils.t('app.copyMarkdown')}</span>
            </button>
            <button class="action-btn retry-btn" title="${t('app.retry')}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
              </svg>
              <span class="action-label">${window.HLabsUtils.t('app.retry')}</span>
            </button>
          </div>
        </div>
      `;
      const contentDiv = div.querySelector('.message-content');

      // Deep-research clarify brief: replays above the timeline exactly where
      // the live card collapsed into it.
      if (msg.researchClarify) {
        contentDiv.appendChild(buildClarifySummaryElement(msg.researchClarify));
      }

      // Search-process timeline only (DeepSeek-style narrative; no final-model reasoning)
      const hasSearch = Boolean(
        msg.searchSources?.length || msg.searchResultCount || msg.searchPlanThought
      );
      if (hasSearch || msg.searchAnalysis) {
        const researchMeta =
          msg.researchRounds > 0 || msg.researchOutline?.length
            ? {
                rounds: msg.researchRounds || 0,
                sources: msg.searchResultCount || msg.searchSources?.length || 0,
              }
            : null;
        const timeline = createProcessTimelineElement(
          completedProcessLabel(true, true, msg.durationMs, researchMeta)
        );
        const timelineBody = timeline.querySelector('.process-timeline-body');
        // plan thought → search+favicon → analysis → outline → browse
        const planText = msg.searchPlanThought || '';
        if (planText) addProcessThought(timelineBody, planText);
        if (msg.searchSources?.length || msg.searchResultCount) {
          updateProcessSearch(
            timelineBody,
            msg.searchSources || [],
            msg.searchResultCount || msg.searchSources?.length || 0
          );
        }
        if (msg.searchAnalysis) updateProcessAnalysis(timelineBody, msg.searchAnalysis);
        if (msg.researchOutline?.length) addProcessOutline(timelineBody, msg.researchOutline);
        contentDiv.appendChild(timeline);
      } else if (msg.thinking) {
        // No search: optional plain thinking block
        const timeline = createProcessTimelineElement(
          completedProcessLabel(true, false, msg.durationMs)
        );
        addProcessThought(timeline.querySelector('.process-timeline-body'), msg.thinking);
        contentDiv.appendChild(timeline);
      }

      // Vision description
      if (msg.visionDescription) {
        const details = document.createElement('details');
        details.className = 'thinking-block';
        details.open = true;
        details.innerHTML = `
          <summary>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.5.4 1 1 1 2v.3h6v-.3c0-1 .5-1.6 1-2A7 7 0 0 0 12 2z"/></svg>
            <span class="thinking-label">${window.HLabsUtils.t('app.imgAnalysis')}</span>
            <span class="thinking-toggle">▼</span>
          </summary>
          <div class="thinking-content">${escapeHtml(msg.visionDescription)}</div>`;
        contentDiv.appendChild(details);
      }

      // Knowledge-base retrieval refs
      if (msg.kbRefs?.length) {
        contentDiv.appendChild(buildKbRefsElement(msg.kbRefs, msg.kbTrimmed));
      }

      // A stored answer that hit the upstream output cap stays marked as clipped
      // after a reload — otherwise reopening the conversation makes it look like
      // a finished answer again.
      // What this stored turn cost, when it was recorded at the time.
      appendUsageNote(contentDiv, msg.usage, msg.modelId, msg.contextWindow);

      if (msg.truncated === true) {
        const truncNote = document.createElement('div');
        truncNote.className = 'truncated-note';
        truncNote.style.cssText = 'margin-top:8px;font-size:12px;color:var(--text-muted)';
        truncNote.textContent = t('app.answerTruncated');
        contentDiv.appendChild(truncNote);
      }

      if (msg.content) {
        const md = document.createElement('div');
        md.innerHTML = renderMarkdown(msg.content, { sources: msg.searchSources });
        contentDiv.appendChild(md);
        bindCitationClicks(md, msg.searchSources);
        if (msg.searchSources?.length) {
          const viewBtn = document.createElement('button');
          viewBtn.type = 'button';
          viewBtn.className = 'view-search-results-btn';
          viewBtn.textContent = t('app.viewResults');
          viewBtn.addEventListener('click', () => openSearchResultsDrawer(msg.searchSources));
          contentDiv.appendChild(viewBtn);
        }
      }

      // Actions
      div.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(msg.content).then(() => showToast(t('app.copied')));
      });
      // The plain copy above is the answer text only. This one is the whole
      // turn — sources, usage, thinking — as Markdown, which is what survives
      // being pasted into a document.
      div.querySelector('.md-btn')?.addEventListener('click', () => {
        navigator.clipboard
          .writeText(messageToMarkdown(msg))
          .then(() => showToast(t('app.copiedMarkdown')));
      });
      div.querySelector('.retry-btn').addEventListener('click', () => {
        retryConversation(getConv(), msg);
      });

      dom.messages.appendChild(div);
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  ATTACHMENTS
  // ═══════════════════════════════════════════════════════════════════
  // Downscale images to ≤1568px JPEG ~0.85 before IndexedDB/API so 4MB photos
  // don't bloat storage. Falls back to the original file on any failure.
  function compressImageToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          URL.revokeObjectURL(url);
          const maxEdge = 1568;
          const scale = Math.min(1, maxEdge / Math.max(img.width || 1, img.height || 1));
          const width = Math.max(1, Math.round((img.width || 1) * scale));
          const height = Math.max(1, Math.round((img.height || 1) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('no 2d context');
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  // 文档附件（PDF/DOCX）与纯文本附件共用的文本预算：与服务端
  // MAX_TEXT_ATTACHMENT_CHARS / MAX_TOTAL_TEXT_ATTACHMENT_CHARS 同值，前端
  // 预截断避免超限 400；最终仍由服务端的上下文预算裁剪兜底。
  const DOC_ATTACHMENT_CHARS = 60_000;
  const DOC_ATTACHMENT_TOTAL_CHARS = 120_000;

  /**
   * Parse one document attachment in the background and fill its placeholder
   * entry in place. The entry shows 「解析中…」 until this resolves; if the
   * user removed it meanwhile the result is discarded.
   */
  async function parseDocumentAttachment(file, item) {
    const removeParsed = () => {
      const idx = state.textAttachments.indexOf(item);
      if (idx >= 0) state.textAttachments.splice(idx, 1);
    };
    try {
      const raw = await window.HLabsKbUi.extractKbText(file);
      if (!state.textAttachments.includes(item)) return;
      const text = String(raw || '');
      if (!text.trim()) {
        // 无文本层（典型：扫描版 PDF）——复用 KB 的那句话，移除占位条目。
        removeParsed();
        showToast(t('app.kbNoText'));
        renderAttachments();
        updateSendBtn();
        return;
      }
      const usedByOthers = state.textAttachments.reduce(
        (sum, it) => sum + (it === item ? 0 : it.content.length),
        0
      );
      const remaining = Math.max(0, DOC_ATTACHMENT_TOTAL_CHARS - usedByOthers);
      if (!remaining) {
        removeParsed();
        showToast(t('app.attachLimit'));
        renderAttachments();
        updateSendBtn();
        return;
      }
      const content = text.slice(0, Math.min(DOC_ATTACHMENT_CHARS, remaining));
      item.content = content;
      item.truncated = content.length < text.length;
      item.parsing = false;
      if (item.truncated) showToast(t('app.fileTruncated', { name: file.name }));
      renderAttachments();
      updateSendBtn();
    } catch (err) {
      console.warn('document attachment parse failed', err);
      if (!state.textAttachments.includes(item)) return;
      removeParsed();
      showToast(window.HLabsUtils.t('app.docParseFailed', { name: file.name }));
      renderAttachments();
      updateSendBtn();
    }
  }

  async function handleFiles(files) {
    if (!files) return;
    const selectedModel = state.modelList.find((m) => m.id === state.model);
    const imageAllowed =
      !Array.isArray(selectedModel?.inputTypes) || selectedModel.inputTypes.includes('image');
    const textExtensions =
      /\.(txt|md|markdown|json|csv|js|mjs|cjs|ts|tsx|jsx|html|css|py|java|go|rs|sh|ya?ml|toml|xml|sql)$/i;
    // Document attachments parse in parallel after the loop; their placeholder
    // entries are visible (「解析中…」) the moment the files are picked.
    const docParseJobs = [];
    for (const f of Array.from(files)) {
      if (f.type.startsWith('image/')) {
        if (!imageAllowed) {
          showToast(t('app.modelNoImage'));
          continue;
        }
        if (state.attachments.length >= 4) {
          showToast(t('app.max4Images'));
          continue;
        }
        if (f.size > 4 * 1024 * 1024) {
          showToast(t('app.imgMax4MB'));
          continue;
        }
        const base64 = await compressImageToDataUrl(f).catch(
          () =>
            new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(f);
            })
        );
        const detectedMime = /^data:([^;]+);/.exec(base64 || '')?.[1] || 'image/jpeg';
        state.attachments.push({ base64, name: f.name, mimeType: detectedMime });
        continue;
      }
      // PDF/DOCX：客户端解析出文本后作为附件直接给模型读（ChatGPT 式）。
      // 占位条目先显示「解析中…」，解析并行进行；不再静默路由进知识库
      // （知识库摄取仍走知识库页面的上传入口）。
      if (/\.(pdf|docx)$/i.test(f.name) || f.type === 'application/pdf') {
        if (state.textAttachments.length >= 5) {
          showToast(t('app.max5Files'));
          continue;
        }
        const maxBytes = window.HLabsKbUi?.KB_MAX_FILE_BYTES || 30 * 1024 * 1024;
        if (f.size > maxBytes) {
          showToast(`${window.HLabsUtils.t('app.kbFileTooLarge', { name: f.name })}`);
          continue;
        }
        const placeholder = {
          name: f.name,
          mimeType: f.type || 'application/pdf',
          content: '',
          parsing: true,
        };
        state.textAttachments.push(placeholder);
        docParseJobs.push(parseDocumentAttachment(f, placeholder));
        renderAttachments();
        updateSendBtn();
        continue;
      }
      if (!textExtensions.test(f.name)) {
        showToast(`${window.HLabsUtils.t('app.unsupportedFormat', { name: f.name })}`);
        continue;
      }
      if (state.textAttachments.length >= 5) {
        showToast(t('app.max5Files'));
        continue;
      }
      if (f.size > 1024 * 1024) {
        showToast(`${window.HLabsUtils.t('app.fileMax1MB', { name: f.name })}`);
        continue;
      }
      const raw = await f.text();
      const currentTotal = state.textAttachments.reduce(
        (sum, item) => sum + item.content.length,
        0
      );
      const remaining = Math.max(0, DOC_ATTACHMENT_TOTAL_CHARS - currentTotal);
      if (!remaining) {
        showToast(t('app.attachLimit'));
        continue;
      }
      const content = raw.slice(0, Math.min(DOC_ATTACHMENT_CHARS, remaining));
      const truncated = content.length < raw.length;
      state.textAttachments.push({
        name: f.name,
        mimeType: f.type || 'text/plain',
        content,
        truncated,
      });
      if (truncated) showToast(t('app.fileTruncated', { name: f.name }));
    }
    if (docParseJobs.length) await Promise.all(docParseJobs);
    renderAttachments();
    updateSendBtn();
  }

  function renderAttachments() {
    dom.attachmentPreview.innerHTML = '';
    if (!state.attachments.length && !state.textAttachments.length) {
      dom.attachmentPreview.style.display = 'none';
      return;
    }
    dom.attachmentPreview.style.display = 'flex';
    state.attachments.forEach((att, i) => {
      const div = document.createElement('div');
      div.className = 'attachment-item';
      const image = document.createElement('img');
      image.src = att.base64;
      image.alt = att.name || '';
      const removeButton = document.createElement('button');
      removeButton.className = 'attachment-remove';
      removeButton.type = 'button';
      removeButton.title = t('app.removeImg');
      removeButton.setAttribute('aria-label', t('app.removeImg'));
      removeButton.textContent = '×';
      removeButton.addEventListener('click', () => {
        state.attachments.splice(i, 1);
        renderAttachments();
        updateSendBtn();
      });
      div.append(image, removeButton);
      dom.attachmentPreview.appendChild(div);
    });
    state.textAttachments.forEach((att, i) => {
      const div = document.createElement('div');
      div.className = 'attachment-item attachment-file';
      const label = document.createElement('span');
      const badge = att.parsing
        ? `<small>${t('app.docParsing')}</small>`
        : att.truncated
          ? `<small>${t('app.truncated')}</small>`
          : '';
      label.innerHTML = `<strong>${escapeHtml(att.name)}</strong>${badge}`;
      const removeButton = document.createElement('button');
      removeButton.className = 'attachment-remove';
      removeButton.type = 'button';
      removeButton.title = t('app.removeFile');
      removeButton.setAttribute('aria-label', t('app.removeFile'));
      removeButton.textContent = '×';
      removeButton.addEventListener('click', () => {
        state.textAttachments.splice(i, 1);
        renderAttachments();
        updateSendBtn();
      });
      div.append(label, removeButton);
      dom.attachmentPreview.appendChild(div);
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  KNOWLEDGE BASE (RAG)
  // ═══════════════════════════════════════════════════════════════════
  // Chunking / BM25 / cosine live in /js/kb.js (window.HLabsKB). Vectors and
  // chunk text live in IndexedDB, so retrieval is orchestrated here; the
  // server only proxies /api/embeddings and injects the selected blocks.
  // ── KB UI 已拆分至 js/kb-ui.js：上下文经 init() 桥接，此处保留同名薄委托，调用点零改动 ──
  const kbUi = window.HLabsKbUi;
  kbUi.init({
    state,
    t,
    showToast,
    markDirty,
    persist,
    getConv,
    escapeHtml,
    escapeAttr,
    authHeaders,
    openSettings: openSettingsModal,
  });
  const retrieveForSend = (...args) => kbUi.retrieveForSend(...args);
  const invalidateKbCache = (...args) => kbUi.invalidateKbCache(...args);
  const refreshKnowledgeUi = (...args) => kbUi.refreshKnowledgeUi(...args);
  const buildKbRefsElement = (...args) => kbUi.buildKbRefsElement(...args);
  // （processKbFile 委托已删：聊天拖放的 PDF/DOCX 现在作为附件直接解析，
  // 知识库摄取只剩知识库页面自己的上传入口，不经过 app.js。）
  const renderKnowledge = (...args) => kbUi.renderKnowledge(...args);
  const renderKbDocList = (...args) => kbUi.renderKbDocList(...args);

  // ═══════════════════════════════════════════════════════════════════
  //  INPUT
  // ═══════════════════════════════════════════════════════════════════
  function isActiveStreamLocked() {
    return !!state.isStreaming;
  }

  function updateSendBtn() {
    const raw = readComposerText(dom.inputContent);
    const hasText = raw.length > 0;
    // 「解析中…」的文档附件还没有内容：它们不能把发送键点亮。
    const hasImg =
      state.attachments.length > 0 || state.textAttachments.some((item) => !item.parsing);
    if (isActiveStreamLocked()) {
      // Stop button while the active conversation is streaming
      dom.sendBtn.disabled = false;
      dom.sendBtn.classList.add('is-stop');
      dom.sendBtn.title = t('app.stopGenerate');
    } else {
      dom.sendBtn.classList.remove('is-stop');
      dom.sendBtn.title = t('app.send');
      dom.sendBtn.disabled = !(hasText || hasImg);
    }
  }

  function stopStreaming() {
    if (state.abortController) {
      state.abortController.abort();
    }
    state.isStreaming = false;
    updateSendBtn();
  }

  // ─── Composer tool / mode menus ────────────────────────────────────────
  function initChipStates() {
    updateChipStates();
  }

  function updateChipStates() {
    if (dom.modeControlLabel) dom.modeControlLabel.textContent = modelDisplayLabel(state.model);
    if (dom.depthControlLabel) dom.depthControlLabel.textContent = depthLabel(state.thinkingDepth);
    dom.depthControlBtn?.classList.toggle('is-on', state.thinkingDepth !== 'none');
    if (dom.modeControlMenu && !dom.modeControlMenu.hidden) {
      renderModeControlMenu(dom.modeControlMenu.dataset.view || 'root');
    }
  }

  function depthLabel(value) {
    const key = {
      none: 'app.depthNone',
      minimal: 'app.depthMinimal',
      low: 'app.depthLow',
      medium: 'app.depthMedium',
      high: 'app.depthHigh',
      xhigh: 'app.depthXHigh',
      max: 'app.depthMax',
    }[value];
    return key ? t(key) : t('app.depthHigh');
  }

  function modelDisplayLabel(modelId) {
    return (
      state.modelList.find((model) => model.id === modelId)?.displayName || t('app.modelLabel')
    );
  }

  function allowedDepths(modelId) {
    const id = modelId || state.model;
    const model = state.modelList.find((item) => item.id === id) || null;
    return window.HLabsUtils.thinkingDepthsFor(model);
  }

  function normalizeDepthForModel(modelId, depth) {
    const model = state.modelList.find((item) => item.id === modelId) || null;
    return window.HLabsUtils.normalizeThinkingDepth(model, depth);
  }

  /**
   * The welcome card is painted once, before a model exists. Configuring one
   * updates the composer through rebuildModelList but used to leave the
   * "三步开始" card in place until the next full render.
   */
  function refreshWelcomeSetup() {
    if (!dom.messages?.querySelector('.welcome')) return;
    const conv = getConv();
    if (conv && Array.isArray(conv.messages) && conv.messages.length > 0) return;
    renderMessages();
  }

  function currentMeta() {
    return state.modelList.find((m) => m.id === state.model) || null;
  }

  // Recompute chip availability based on the chosen model's capabilities
  function updateModelDependentUI() {
    const meta = currentMeta();
    const supportsThinking = meta ? meta.thinking : true;
    if (!supportsThinking && state.thinkingDepth !== 'none') {
      // MiMo (and other non-thinking models): force no thinking
      state.thinkingDepth = 'none';
    }
    state.thinkingDepth = normalizeDepthForModel(state.model, state.thinkingDepth);
    localStorage.setItem(`hlabs_thinking_${state.appMode}`, state.thinkingDepth);
    updateChipStates();
  }

  /**
   * Paint the composer's search toggle from `state.webSearch.enabled`.
   *
   * One source of truth: the settings panel writes the same value, and both
   * repaint from it, so the button and the panel can never claim different
   * things about whether the next turn will search.
   */
  function renderSearchToggle() {
    if (!dom.searchToggleBtn) return;
    const on = Boolean(state.webSearch?.enabled);
    dom.searchToggleBtn.setAttribute('aria-pressed', String(on));
    dom.searchToggleBtn.classList.toggle('is-on', on);
    if (dom.searchToggleLabel) dom.searchToggleLabel.textContent = t('ui.searchToggle');
  }

  /** Flip web search from the composer; persists like the settings panel does. */
  async function toggleWebSearchFromComposer() {
    if (!state.webSearch) state.webSearch = { enabled: true, mode: 'auto', apiKey: '' };
    state.webSearch.enabled = !state.webSearch.enabled;
    renderSearchToggle();
    try {
      await window.HLabsStorage.setSetting('webSearch', state.webSearch);
    } catch {
      // Persisting is best-effort: the toggle still applies to this session,
      // and the settings panel remains the place that reports a write failure.
    }
    showToast(t(state.webSearch.enabled ? 'app.webSearchEnabled' : 'app.webSearchDisabled'));
    if (!state.webSearch.enabled) return;
    // A switch that lights up while nothing can search is the misleading state
    // this button exists to avoid. Ask the same health probe the settings panel
    // uses (a local key short-circuits it) and say so when search is unusable.
    if (state.webSearch.apiKey) return;
    if (state.serverSearchConfigured === null && !state.serverSearchProbeFailed) {
      const data = await probeHealth();
      if (data) state.serverSearchConfigured = Boolean(data?.search?.configured);
      else state.serverSearchProbeFailed = true;
    }
    if (state.serverSearchConfigured === false) {
      showToast(t('app.webSearchStatusMissing'));
    }
  }

  function closeComposerMenus() {
    if (dom.modeControlMenu) {
      dom.modeControlMenu.hidden = true;
      dom.modeControlMenu.classList.remove('submenu-active');
    }
    if (dom.toolsMenu) dom.toolsMenu.hidden = true;
    dom.toolsBtn?.setAttribute('aria-expanded', 'false');
    dom.modeControlBtn?.setAttribute('aria-expanded', 'false');
    dom.depthControlBtn?.setAttribute('aria-expanded', 'false');
  }

  // ─── Deep research (armed toggle + preset) ────────────────────────────
  /** Paint the armed pill from `state.deepResearch.armed` (hidden until armed). */
  function renderResearchToggle() {
    const armed = Boolean(state.deepResearch?.armed);
    if (dom.researchModeBtn) {
      dom.researchModeBtn.hidden = !armed;
      dom.researchModeBtn.setAttribute('aria-pressed', String(armed));
      dom.researchModeBtn.classList.toggle('is-on', armed);
    }
    document.getElementById('tools-menu-research')?.setAttribute('aria-checked', String(armed));
  }

  async function persistResearchPreset() {
    try {
      await window.HLabsStorage.setSetting('deepResearch', {
        preset: state.deepResearch?.preset || 'deep',
      });
    } catch {
      // Best-effort, same contract as the search toggle: the session keeps it.
    }
  }

  function setResearchPreset(preset) {
    if (preset !== 'quick' && preset !== 'deep') return;
    if (!state.deepResearch) state.deepResearch = { armed: false, preset: 'deep' };
    state.deepResearch.preset = preset;
    void persistResearchPreset();
  }

  function toggleDeepResearchArmed() {
    if (!state.deepResearch) state.deepResearch = { armed: false, preset: 'deep' };
    state.deepResearch.armed = !state.deepResearch.armed;
    renderResearchToggle();
    showToast(t(state.deepResearch.armed ? 'app.researchArmed' : 'app.researchDisarmed'));
  }

  function renderToolsMenu() {
    if (!dom.toolsMenu) return;
    const researchItem = dom.toolsMenu.querySelector('#tools-menu-research');
    if (!researchItem) return;
    // Deep research runs on the same Tavily key as search: without it the turn
    // would silently degrade to a plain answer, so the item is refused up front.
    const searchOff = !state.webSearch?.enabled;
    researchItem.disabled = searchOff;
    researchItem.title = searchOff ? t('app.researchNeedsSearch') : '';
    researchItem.setAttribute('aria-checked', String(Boolean(state.deepResearch?.armed)));
  }

  function openToolsMenu() {
    if (!dom.toolsMenu) return;
    const alreadyOpen = !dom.toolsMenu.hidden;
    closeComposerMenus();
    if (alreadyOpen) return;
    renderToolsMenu();
    dom.toolsMenu.hidden = false;
    dom.toolsBtn?.setAttribute('aria-expanded', 'true');
    // Anchor above the `+` button, left-aligned with it (the search toggle and
    // pills sit to its right, so the menu grows into empty composer space).
    const wrapper = dom.toolsMenu.closest('.input-wrapper');
    if (wrapper) {
      const wrapperRect = wrapper.getBoundingClientRect();
      const btnRect = dom.toolsBtn.getBoundingClientRect();
      dom.toolsMenu.style.right = 'auto';
      dom.toolsMenu.style.left = Math.max(8, btnRect.left - wrapperRect.left) + 'px';
    }
  }

  function renderModeControlMenu(view = 'root') {
    if (!dom.modeControlMenu) return;
    dom.modeControlMenu.dataset.view = view;
    dom.modeControlMenu.classList.toggle('submenu-active', view !== 'root');

    if (view === 'root') {
      // Root view: two rows to pick model or depth
      dom.modeControlMenu.innerHTML = `
        <div class="mode-menu-primary">
          <button type="button" class="mode-menu-row" data-section="model"><span>${window.HLabsUtils.t('app.modelLabel')}</span><span class="mode-menu-value">${escapeHtml(modelDisplayLabel(state.model))}</span><span class="mode-menu-chevron">›</span></button>
          <button type="button" class="mode-menu-row" data-section="depth"><span>${window.HLabsUtils.t('app.depthTitle')}</span><span class="mode-menu-value">${escapeHtml(depthLabel(state.thinkingDepth))}</span><span class="mode-menu-chevron">›</span></button>
        </div>`;
      return;
    }

    // Flat list: model or depth
    let items = '';
    if (view === 'model') {
      const models = state.modelList.filter((m) => m.available !== false);
      if (models.length === 0) {
        items = `<div class="composer-menu-label">${escapeHtml(t('app.noModelsHint'))}</div><button type="button" data-action="open-settings">${escapeHtml(t('app.openSettings'))}</button>`;
      } else {
        items = models
          .map(
            (model) =>
              `<button type="button" role="menuitemradio" aria-checked="${model.id === state.model}" data-model="${escapeAttr(model.id)}"><span>${escapeHtml(model.displayName)}</span><span class="menu-check">${model.id === state.model ? '✓' : ''}</span></button>`
          )
          .join('');
      }
    } else {
      items = allowedDepths()
        .map(
          (depth) =>
            `<button type="button" role="menuitemradio" aria-checked="${depth === state.thinkingDepth}" data-depth="${depth}"><span>${depthLabel(depth)}</span><span class="menu-check">${depth === state.thinkingDepth ? '✓' : ''}</span></button>`
        )
        .join('');
    }
    dom.modeControlMenu.innerHTML = items;
  }

  const tones = [
    ['default', t('app.toneDefault'), t('app.toneDefaultHint')],
    ['professional', t('app.toneProfessional'), t('app.toneProfessionalHint')],
    ['friendly', t('app.toneFriendly'), t('app.toneFriendlyHint')],
    ['candid', t('app.toneCandid'), t('app.toneCandidHint')],
    ['imaginative', t('app.toneImaginative'), t('app.toneImaginativeHint')],
    ['efficient', t('app.toneEfficient'), t('app.toneEfficientHint')],
    ['roast', t('app.toneRoast'), t('app.toneRoastHint')],
  ];

  // ─── Settings modal ────────────────────────────────────────────────────
  const settingsIcon = (paths) =>
    `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const settingsNavIcons = {
    personalization: settingsIcon(
      '<circle cx="12" cy="8.2" r="3.6"/><path d="M5 19.4c1.3-3 4-4.7 7-4.7s5.7 1.7 7 4.7"/>'
    ),
    memory: settingsIcon('<path d="M7 4.5h10c.6 0 1 .4 1 1V20l-6-3.5L6 20V5.5c0-.6.4-1 1-1z"/>'),
    language: settingsIcon(
      '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.4 2.2 3.7 5 3.7 8s-1.3 5.8-3.7 8c-2.4-2.2-3.7-5-3.7-8S9.6 6.2 12 4z"/>'
    ),
    models: settingsIcon(
      '<rect x="6.2" y="6.2" width="11.6" height="11.6" rx="2"/><rect x="10.2" y="10.2" width="3.6" height="3.6" rx="0.6"/><path d="M9 3.2v3M15 3.2v3M9 17.8v3M15 17.8v3M3.2 9h3M3.2 15h3M17.8 9h3M17.8 15h3"/>'
    ),
    knowledge: settingsIcon(
      '<path d="M12 6.8C10.8 5 8.9 4.2 5.6 4.2c-.6 0-1.1.5-1.1 1.1v11.9c0 .6.5 1.1 1.1 1.1 3.3 0 5.2.8 6.4 2.5 1.2-1.7 3.1-2.5 6.4-2.5.6 0 1.1-.5 1.1-1.1V5.3c0-.6-.5-1.1-1.1-1.1-3.3 0-5.2.8-6.4 2.6z"/><path d="M12 6.8v13.9"/>'
    ),
    projects: settingsIcon(
      '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'
    ),
    usage: settingsIcon('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
    prompts: settingsIcon(
      '<path d="M4 6.5A2.5 2.5 0 0 1 6.5 4H20v13H6.5A2.5 2.5 0 0 0 4 19.5z"/><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20v3H6.5A2.5 2.5 0 0 1 4 19.5z"/><path d="M9 8.5h7"/>'
    ),
    data: settingsIcon(
      '<ellipse cx="12" cy="5.6" rx="7" ry="2.8"/><path d="M5 5.6v12.8c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V5.6"/><path d="M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8"/>'
    ),
  };

  // 联网搜索没有设置页：开关在输入框「智能搜索」。触发方式与密钥沿用已保存的值，
  // 密钥留空则走服务器 .env 的 TAVILY_API_KEY。
  const WEB_SEARCH_MODES = ['auto', 'always'];
  const DEFAULT_WEB_SEARCH = { enabled: true, mode: 'auto', apiKey: '' };

  /** 存储里的值可能来自旧版本或被手改，读回来一律收敛到合法形状。 */
  function normalizeWebSearch(value) {
    const raw = value && typeof value === 'object' ? value : {};
    return {
      enabled: raw.enabled === undefined ? DEFAULT_WEB_SEARCH.enabled : Boolean(raw.enabled),
      mode: WEB_SEARCH_MODES.includes(raw.mode) ? raw.mode : DEFAULT_WEB_SEARCH.mode,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim().slice(0, 512) : '',
    };
  }

  /** 把旧的 localStorage 开关（hlabs_smart_search）迁移成设置项，只做一次。 */
  function migrateLegacyWebSearch(stored) {
    if (stored) return stored;
    let legacy = null;
    try {
      legacy = localStorage.getItem('hlabs_smart_search');
      if (legacy !== null) localStorage.removeItem('hlabs_smart_search');
    } catch {
      legacy = null;
    }
    return legacy === '1' ? { ...DEFAULT_WEB_SEARCH, mode: 'always' } : null;
  }

  /**
   * Adopt a settings snapshot into live state (boot, and remote sync changes).
   * Extracted from boot so a cross-version settings change can be applied
   * WITHOUT reloading the page: a reload wipes whatever the user was typing,
   * and it used to fire every time the peer client rewrote a settings row.
   */
  function adoptSettings(settings = {}) {
    if (settings.personalization) state.personalization = settings.personalization;
    if (settings.profile) state.profile = settings.profile;
    if (typeof settings.memoryEnabled === 'boolean') state.memoryEnabled = settings.memoryEnabled;
    if (settings.modelSettings) state.modelSettings = settings.modelSettings;
    if (settings.usageStats && typeof settings.usageStats === 'object') {
      state.usageStats = settings.usageStats;
    }
    if (settings.customPrices && typeof settings.customPrices === 'object') {
      state.customPrices = settings.customPrices;
    }
    // Normalized on read: the row may come from an older build, a peer device
    // or a hand-edited backup, and the slash menu must never see a malformed
    // library (normalizeLibrary drops unusable entries instead of throwing).
    if (settings.promptLibrary !== undefined) {
      const normalized = window.HLabsPromptLib.normalizeLibrary(settings.promptLibrary);
      // Tombstones must survive the load: they are what lets the sync merge
      // keep a deletion from resurrecting on the peer.
      if (Array.isArray(settings.promptLibrary?.deletedIds)) {
        normalized.deletedIds = settings.promptLibrary.deletedIds;
      }
      state.promptLibrary = normalized;
    }
    // 联网搜索设置：含旧版 localStorage 开关（hlabs_smart_search）的一次性迁移。
    // `undefined` 表示这次快照没带该键（单键刷新），不能把它重置成默认值。
    if (settings.webSearch !== undefined) {
      const migratedWebSearch = migrateLegacyWebSearch(settings.webSearch);
      state.webSearch = normalizeWebSearch(migratedWebSearch);
      if (migratedWebSearch) {
        window.HLabsStorage.setSetting('webSearch', state.webSearch).catch(() => {});
      }
      // Adopted settings (including remote changes synced from another device)
      // must reach the composer switch, or it would show the stale state.
      renderSearchToggle();
    }
    // 工具调用开关：随设备同步（settings 表）。只认布尔值，其他形状回落关闭。
    if (settings.tools !== undefined && settings.tools !== null) {
      state.toolsEnabled = settings.tools?.enabled === true;
      renderToolsToggle();
    }
    // 深度研究档位偏好：只认 quick/deep，armed 永不从存储恢复（一次性状态）。
    if (settings.deepResearch !== undefined && settings.deepResearch !== null) {
      const preset = settings.deepResearch?.preset;
      if (preset === 'quick' || preset === 'deep') {
        if (!state.deepResearch) state.deepResearch = { armed: false, preset: 'deep' };
        state.deepResearch.preset = preset;
      }
    }
  }

  /** Keys adoptSettings() consumes — the remote-change path refetches these. */
  const SHARED_SETTING_KEYS = [
    'personalization',
    'profile',
    'memoryEnabled',
    'modelSettings',
    'webSearch',
    'promptLibrary',
    'deepResearch',
    'tools',
  ];
  const DEFAULT_SHARED_SETTINGS = {
    personalization: { tone: 'default', customInstructions: '' },
    profile: { nickname: '', occupation: '', details: '' },
    memoryEnabled: true,
    modelSettings: { disabledModels: [], customProviders: [] },
    webSearch: null,
    promptLibrary: { prompts: [] },
    deepResearch: null,
  };

  /** Re-read the shared settings and adopt them in place (no reload, no draft loss). */
  async function refreshSharedSettings() {
    if (!window.HLabsStorage?.getSettings) return;
    const settings = await window.HLabsStorage.getSettings(
      SHARED_SETTING_KEYS,
      DEFAULT_SHARED_SETTINGS
    );
    adoptSettings(settings);
    updateChipStates();
  }

  /**
   * /api/health 探测：一次请求、多处复用（联网搜索可用性 + 代码模式入口开关）。
   * 失败缓存为 null（调用方按「未知」处理），不重试、不重复打点。
   */
  let healthProbe = null;
  function probeHealth() {
    if (!healthProbe) {
      // fetch 调用放进微任务：环境里没有 fetch 时也只是一次 null 探测，
      // 而不是从 init 同步抛出、把首屏带崩。
      healthProbe = Promise.resolve()
        .then(() => fetch('/api/health', { headers: authHeaders() }))
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
    }
    return healthProbe;
  }

  function initSettingsPopover() {
    if (document.getElementById('settings-modal')) return;
    const modal = document.createElement('div');
    modal.id = 'settings-modal';
    modal.className = 'settings-modal';
    modal.innerHTML = `
      <div class="settings-dialog" role="dialog" aria-modal="true" aria-label="${t('app.settings')}">
        <aside class="settings-nav">
          <button class="settings-close" type="button" aria-label="${t('app.close')}">${settingsIcon('<path d="M6 6l12 12M18 6L6 18"/>')}</button>
          <div class="settings-search">
            ${settingsIcon('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.4-4.4"/>')}
            <input id="settings-search" type="text" placeholder="${t('app.searchSettings')}" aria-label="${t('app.searchSettings')}" autocomplete="off">
          </div>
          <nav class="settings-nav-list">
            <button class="active" data-panel="personalization">${settingsNavIcons.personalization}<span>${window.HLabsUtils.t('app.navPersonalization')}</span></button>
            <button data-panel="memory">${settingsNavIcons.memory}<span>${window.HLabsUtils.t('app.navMemory')}</span></button>
            <button data-panel="language">${settingsNavIcons.language}<span>${t('app.langTitle')}</span></button>
            <button data-panel="models">${settingsNavIcons.models}<span>${window.HLabsUtils.t('app.navModels')}</span></button>
            <button data-panel="knowledge">${settingsNavIcons.knowledge}<span>${window.HLabsUtils.t('app.navKnowledge')}</span></button>
            <button data-panel="projects">${settingsNavIcons.projects}<span>${t('app.navProjects')}</span></button>
            <button data-panel="prompts">${settingsNavIcons.prompts}<span>${t('app.navPrompts')}</span></button>
            <button data-panel="usage">${settingsNavIcons.usage}<span>${t('app.navUsage')}</span></button>
            <button data-panel="data">${settingsNavIcons.data}<span>${window.HLabsUtils.t('app.navData')}</span></button>
          </nav>
          <div id="settings-search-empty" class="settings-search-empty" hidden>${t('app.searchNoResults')}</div>
        </aside>
        <main class="settings-main">
          <section class="settings-panel active" data-panel="personalization">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navPersonalization')}</h2><p>${window.HLabsUtils.t('app.persHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><label for="profile-nickname">${window.HLabsUtils.t('app.nickname')}</label></div>
              <input id="profile-nickname" class="setting-inline-input" maxlength="80" placeholder="${t('app.nicknamePlaceholder')}">
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><label for="profile-occupation">${window.HLabsUtils.t('app.occupation')}</label></div>
              <input id="profile-occupation" class="setting-inline-input" maxlength="120" placeholder="${t('app.occupationPlaceholder')}">
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="profile-details">${window.HLabsUtils.t('app.details')}</label></div>
              <textarea id="profile-details" maxlength="2000" placeholder="${t('app.detailsPlaceholder')}"></textarea>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><label for="tone-select">${window.HLabsUtils.t('app.tone')}</label><small id="tone-hint"></small></div>
              <select id="tone-select" class="settings-select">${tones
                .map(([id, name]) => `<option value="${id}">${name}</option>`)
                .join('')}</select>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.theme')}</strong><small>${window.HLabsUtils.t('app.themeHint')}</small></div>
              <div class="theme-choice" role="group" aria-label="${window.HLabsUtils.t('app.theme')}">
                <button type="button" class="theme-choice-btn" data-theme-choice="system" aria-pressed="false">${window.HLabsUtils.t('app.themeSystem')}</button>
                <button type="button" class="theme-choice-btn" data-theme-choice="light" aria-pressed="false">${window.HLabsUtils.t('app.themeLight')}</button>
                <button type="button" class="theme-choice-btn" data-theme-choice="dark" aria-pressed="false">${window.HLabsUtils.t('app.themeDark')}</button>
              </div>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.tools')}</strong><small>${window.HLabsUtils.t('app.toolsHint')}</small></div>
              <label class="switch"><input id="tools-enabled" type="checkbox" aria-label="${window.HLabsUtils.t('app.tools')}"><span></span></label>
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="custom-instructions">${window.HLabsUtils.t('app.customInstructions')}</label></div>
              <textarea id="custom-instructions" maxlength="10000" placeholder="${t('app.customInstructionsPlaceholder')}"></textarea>
              <small id="instructions-count" class="setting-count">0 / 10000</small>
            </div>
            <div class="settings-footer"><button id="personalization-reset" class="secondary">${window.HLabsUtils.t('app.resetDefault')}</button><button id="personalization-save" class="primary">${window.HLabsUtils.t('app.save')}</button></div>
          </section>
          <section class="settings-panel" data-panel="memory">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navMemory')}</h2><p>${window.HLabsUtils.t('app.memHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.memEnable')}</strong><small>${window.HLabsUtils.t('app.memEnableHint')}</small></div>
              <label class="switch"><input id="memory-enabled" type="checkbox" aria-label="${window.HLabsUtils.t('app.memEnable')}"><span></span></label>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.memSaved')}</strong><small>${window.HLabsUtils.t('app.memSavedHint')}</small></div>
              <button id="memory-clear" class="secondary">${window.HLabsUtils.t('app.memClearAll')}</button>
            </div>
            <div id="memory-list" class="memory-list"></div>
          </section>
          <section class="settings-panel" data-panel="language">
            <header class="settings-panel-head"><h2>${t('app.langTitle')}</h2><p>${t('app.langHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${t('app.langTitle')}</strong></div>
              <select id="language-select" class="settings-select" aria-label="${t('app.langTitle')}">
                <option value="zh-CN">${t('app.langZh')}</option>
                <option value="en">${t('app.langEn')}</option>
              </select>
            </div>
          </section>
          <section class="settings-panel" data-panel="models">
            <header class="settings-panel-head models-panel-head">
              <div>
                <h2>${window.HLabsUtils.t('app.navModels')}</h2>
                <p>${window.HLabsUtils.t('app.modelsHint')}</p>
              </div>
              <div class="models-head-actions">
                <button class="icon-btn" id="models-fetch-btn" type="button" title="${t('app.fetchModelsHint')}" aria-label="${t('app.fetchModels')}">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
                </button>
                <button class="primary" data-action="add-provider" type="button">${window.HLabsUtils.t('app.addProvider')}</button>
              </div>
            </header>
            <div class="models-layout">
              <aside class="provider-list" id="provider-list"></aside>
              <div class="provider-detail" id="provider-detail"></div>
            </div>
            <div class="setting-item setting-item-block models-token-row">
              <div class="setting-item-info"><label for="agent-remote-token">${window.HLabsUtils.t('app.remoteToken')}</label><small>${t('app.remoteTokenPlaceholder')}</small></div>
              <input id="agent-remote-token" type="password" autocomplete="off" placeholder="${t('app.remoteTokenPlaceholder')}">
            </div>
          </section>
          <section class="settings-panel" data-panel="knowledge">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navKnowledge')}</h2><p>${window.HLabsUtils.t('app.kbHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><label for="kb-embed-provider">${window.HLabsUtils.t('app.kbEmbedProvider')}</label><small>${window.HLabsUtils.t('app.kbEmbedHint')}</small></div>
              <select id="kb-embed-provider" class="settings-select"></select>
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="kb-embed-model">${window.HLabsUtils.t('app.kbEmbedModel')}</label></div>
              <input id="kb-embed-model" maxlength="120" autocomplete="off" placeholder="${t('app.kbEmbedModelPlaceholder')}">
            </div>
            <div class="settings-footer"><button id="kb-embed-save" class="primary">${window.HLabsUtils.t('app.save')}</button></div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.kbDocsTitle')}</strong><small>${window.HLabsUtils.t('app.kbDocsHint')}</small></div>
              <button id="kb-open-library" class="secondary">${window.HLabsUtils.t('ui.openKnowledgeBase')}</button>
            </div>
          </section>
          <section class="settings-panel" data-panel="projects">
            <header class="settings-panel-head"><h2>${t('app.navProjects')}</h2><p>${t('app.projectsHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><label for="project-name">${t('app.projectName')}</label><small id="project-context-hint"></small></div>
              <input id="project-name" class="setting-inline-input" maxlength="80">
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="project-instructions">${t('app.projectInstructions')}</label></div>
              <textarea id="project-instructions" maxlength="10000" placeholder="${t('app.projectInstructionsPlaceholder')}"></textarea>
              <small id="project-instructions-count" class="setting-count">0 / 10000</small>
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><strong>${t('app.projectDocs')}</strong><small id="project-docs-summary">${t('app.projectDocsHint')}</small></div>
              <button id="project-open-kb" class="secondary">${window.HLabsUtils.t('ui.openKnowledgeBase')}</button>
            </div>
            <div class="settings-footer">
              <button id="project-delete" class="secondary">${t('app.projectDelete')}</button>
              <button id="project-new" class="secondary">${t('app.projectNew')}</button>
              <button id="project-save" class="primary">${window.HLabsUtils.t('app.save')}</button>
            </div>
          </section>
          <section class="settings-panel" data-panel="prompts">
            <header class="settings-panel-head"><h2>${t('app.navPrompts')}</h2><p>${t('app.promptsHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${t('app.promptNew')}</strong><small>${t('app.promptNewHint')}</small></div>
              <button id="prompt-new" class="primary">${t('app.promptAdd')}</button>
            </div>
            <div id="prompt-list" class="prompt-list"></div>
          </section>
          <section class="settings-panel" data-panel="usage">
            <header class="settings-panel-head"><h2>${t('app.navUsage')}</h2><p>${t('app.usageHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${t('app.usageTotalLabel')}</strong><small id="usage-summary"></small></div>
              <button id="usage-reset" class="secondary">${t('app.usageReset')}</button>
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><strong>${t('app.usagePrices')}</strong><small>${t('app.usagePricesHint')}</small></div>
              <div id="usage-prices" class="usage-prices"></div>
            </div>
            <table id="usage-table" class="usage-table" hidden>
              <thead><tr>
                <th>${t('app.usageModel')}</th><th>${t('app.usageTurns')}</th><th>${t('app.usageInput')}</th><th>${t('app.usageOutput')}</th><th>${t('app.usageCost')}</th>
              </tr></thead>
              <tbody id="usage-tbody"></tbody>
            </table>
          </section>
          <section class="settings-panel" data-panel="data">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navData')}</h2><p>${window.HLabsUtils.t('app.aboutText')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.storageUsage')}</strong></div>
              <span id="settings-storage-value" class="setting-item-value">${window.HLabsUtils.t('app.calculating')}</span>
            </div>
            <div class="setting-item" id="settings-persist-row" hidden>
              <div class="setting-item-info"><strong>${t('app.persistTitle')}</strong><small>${t('app.persistHint')}</small></div>
              <button id="settings-persist-request" class="secondary">${t('app.persistAction')}</button>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.exportJson')}</strong><small>${window.HLabsUtils.t('app.jsonBackupNote')}</small></div>
              <button id="settings-export" class="secondary">${t('app.exportAction')}</button>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.importJson')}</strong></div>
              <button id="settings-import" class="secondary">${t('app.importAction')}</button>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.clearData')}</strong></div>
              <button id="settings-clear" class="secondary danger">${t('app.clearAction')}</button>
            </div>
          </section>
          <input id="settings-import-file" type="file" accept="application/json,.json" hidden />
        </main>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('.settings-close').addEventListener('click', closeSettingsModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeSettingsModal();
    });
    modal._onEscape = (e) => {
      if (e.key === 'Escape' && modal.classList.contains('open')) closeSettingsModal();
    };
    document.addEventListener('keydown', modal._onEscape);
    modal.querySelectorAll('.settings-nav-list button').forEach((button) =>
      button.addEventListener('click', () => {
        modal
          .querySelectorAll('[data-panel]')
          .forEach((element) =>
            element.classList.toggle('active', element.dataset.panel === button.dataset.panel)
          );
        if (button.dataset.panel === 'memory') renderMemories();
        if (button.dataset.panel === 'models') renderModelSettings();
        if (button.dataset.panel === 'knowledge') renderKnowledge();
        if (button.dataset.panel === 'projects') renderProjectPanel();
        if (button.dataset.panel === 'prompts') renderPromptPanel();
        if (button.dataset.panel === 'usage') renderUsagePanel();
        if (button.dataset.panel === 'data') refreshStorageEstimate();
      })
    );
    // 侧栏搜索：按导航标题过滤，全部隐藏时显示空态提示。
    const searchInput = modal.querySelector('#settings-search');
    const navButtons = [...modal.querySelectorAll('.settings-nav-list button')];
    const searchEmpty = modal.querySelector('#settings-search-empty');
    searchInput.addEventListener('input', () => {
      const query = searchInput.value.trim().toLowerCase();
      let visible = 0;
      navButtons.forEach((button) => {
        const hit = !query || button.textContent.toLowerCase().includes(query);
        button.hidden = !hit;
        if (hit) visible += 1;
      });
      searchEmpty.hidden = visible > 0;
    });
    const toneSelect = modal.querySelector('#tone-select');
    const toneHint = modal.querySelector('#tone-hint');
    const syncToneHint = () => {
      const tone = tones.find(([id]) => id === toneSelect.value) || tones[0];
      toneHint.textContent = tone[2];
    };
    toneSelect.addEventListener('change', syncToneHint);
    const langSelect = modal.querySelector('#language-select');
    langSelect.value = window.HLabsUtils.languagePreference();
    langSelect.addEventListener('change', () => {
      window.HLabsUtils.setLanguagePreference(langSelect.value);
      showToast(t('app.langSwitched'));
      setTimeout(() => location.reload(), 700);
    });
    const remoteTokenInput = modal.querySelector('#agent-remote-token');
    remoteTokenInput.value = localStorage.getItem('hlabs_agent_remote_token') || '';
    remoteTokenInput.addEventListener('input', () => {
      localStorage.setItem('hlabs_agent_remote_token', remoteTokenInput.value.trim());
    });
    const instructions = modal.querySelector('#custom-instructions');
    const counter = modal.querySelector('#instructions-count');
    instructions.addEventListener('input', () => {
      counter.textContent = `${instructions.value.length} / 10000`;
    });
    // Project panel: edits whichever folder is active in the sidebar. Creating
    // one is a single click that lands the caret in the name field.
    const projectInstructions = modal.querySelector('#project-instructions');
    projectInstructions.addEventListener('input', () => {
      modal.querySelector('#project-instructions-count').textContent =
        `${projectInstructions.value.length} / 10000`;
    });
    modal
      .querySelector('#project-save')
      .addEventListener('click', () => void saveProjectFromPanel());
    modal.querySelector('#project-new').addEventListener('click', () => void createProject());
    modal
      .querySelector('#project-delete')
      .addEventListener('click', () => void deleteActiveProject());
    // Prompt library: delegated, because the list re-renders on every change.
    modal.querySelector('#prompt-new').addEventListener('click', () => openPromptEditor(null));
    modal.querySelector('#prompt-list').addEventListener('click', (event) => {
      const button = event.target.closest('[data-prompt-action]');
      if (!button) return;
      const { prompts } = promptLibrary();
      const prompt = prompts.find((item) => item.id === button.dataset.id);
      if (!prompt) return;
      if (button.dataset.promptAction === 'insert') {
        closeSettingsModal();
        insertPrompt(prompt);
      } else if (button.dataset.promptAction === 'edit') {
        openPromptEditor(prompt);
      } else if (button.dataset.promptAction === 'delete') {
        void deletePrompt(prompt.id);
      }
    });
    // Delegated: the rows are re-rendered on every change.
    modal.querySelector('#usage-prices').addEventListener('change', (event) => {
      const input = event.target.closest('input[data-price]');
      const row = event.target.closest('.usage-price-row');
      if (!input || !row) return;
      setCustomPrice(row.dataset.model, input.dataset.price, input.value);
    });
    modal.querySelector('#usage-reset').addEventListener('click', () => {
      if (!usageTotals().turns) return;
      if (!window.confirm(t('app.usageResetConfirm'))) return;
      resetUsageStats();
      showToast(t('app.usageResetDone'));
    });
    modal.querySelector('#personalization-save').addEventListener('click', async () => {
      state.personalization = {
        tone: toneSelect.value || 'default',
        customInstructions: instructions.value.trim(),
      };
      state.profile = {
        nickname: modal.querySelector('#profile-nickname').value.trim(),
        occupation: modal.querySelector('#profile-occupation').value.trim(),
        details: modal.querySelector('#profile-details').value.trim(),
      };
      await Promise.all([
        window.HLabsStorage.setSetting('personalization', state.personalization),
        window.HLabsStorage.setSetting('profile', state.profile),
      ]);
      showToast(t('app.persSaved'));
    });
    // 主题三态：写 localStorage（hlabs_theme）并立即生效；首帧落地与系统偏好
    // 跟随都在 theme-boot.js，这里只搬 DOM 状态。设备同步走不到它——主题是这
    // 台机器的显示偏好，不该跟着账号漂移（settings 表不参与）。
    const toolsBox = modal.querySelector('#tools-enabled');
    if (toolsBox) {
      toolsBox.checked = state.toolsEnabled === true;
      toolsBox.addEventListener('change', () => {
        void toggleToolsEnabled();
      });
    }
    modal.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyThemePreference(btn.dataset.themeChoice);
        syncThemeForm();
      });
    });
    modal.querySelector('#personalization-reset').addEventListener('click', async () => {
      state.personalization = { tone: 'default', customInstructions: '' };
      state.profile = { nickname: '', occupation: '', details: '' };
      await Promise.all([
        window.HLabsStorage.setSetting('personalization', state.personalization),
        window.HLabsStorage.setSetting('profile', state.profile),
      ]);
      syncPersonalizationForm();
      showToast(t('app.defaultRestored'));
    });
    modal.querySelector('#memory-enabled').addEventListener('change', async (event) => {
      state.memoryEnabled = event.target.checked;
      await window.HLabsStorage.setSetting('memoryEnabled', state.memoryEnabled);
    });
    modal.querySelector('#memory-clear').addEventListener('click', async () => {
      if (!state.memories.length || !confirm(t('app.confirmClearMem'))) return;
      await Promise.all(
        state.memories.map((memory) => window.HLabsStorage.deleteMemory(memory.id))
      );
      state.memories = [];
      renderMemories();
    });
    // ── Knowledge base tab (embedding model only — documents live in the
    // knowledge drawer, opened from the sidebar) ──
    modal.querySelector('#kb-embed-save').addEventListener('click', async () => {
      const providerId = modal.querySelector('#kb-embed-provider').value;
      const model = modal.querySelector('#kb-embed-model').value.trim();
      state.kbEmbedding = providerId && model ? { providerId, model } : null;
      await window.HLabsStorage.setSetting('kb.embedding', state.kbEmbedding);
      showToast(t('app.kbEmbedSaved'));
      window.HLabsKbUi.refreshKnowledgeUi();
    });
    // The library page wires its own upload/search/density/drop handlers once
    // (kb-ui initKbPage) — they belong to that view, not to the settings modal.
    window.HLabsKbUi.initKbPage();
    // Both panels point at the library page instead of managing documents.
    const openKbLibrary = () => {
      closeSettingsModal();
      navigateTo('/library');
    };
    modal.querySelector('#kb-open-library')?.addEventListener('click', openKbLibrary);
    modal.querySelector('#project-open-kb')?.addEventListener('click', openKbLibrary);
    const persistRequest = modal.querySelector('#settings-persist-request');
    if (persistRequest) {
      persistRequest.addEventListener('click', async () => {
        const granted = await window.HLabsStorage.requestPersistentStorage();
        state.persistentStorage = granted;
        refreshStorageEstimate();
        if (granted) showToast(t('app.persistGranted'));
      });
    }
    modal.querySelector('#settings-export').addEventListener('click', async () => {
      const payload = await window.HLabsStorage.exportAll();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = trackObjectUrl(URL.createObjectURL(blob));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `hlabs-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      releaseObjectUrl(url);
      showToast(t('app.dataExported'));
    });
    const importFile = modal.querySelector('#settings-import-file');
    modal.querySelector('#settings-import').addEventListener('click', () => importFile.click());
    importFile.addEventListener('change', async () => {
      const file = importFile.files?.[0];
      if (!file) return;
      try {
        const payload = JSON.parse(await file.text());
        const preview = await window.HLabsStorage.importAll(payload, { dryRun: true });
        const conflicts = Number(preview?.conflicts || 0);
        if (conflicts > 0) {
          const ok = confirm(`${window.HLabsUtils.t('app.confirmImport', { conflicts })}`);
          if (!ok) {
            showToast(t('app.importCancelled'));
            return;
          }
        }
        const result = await window.HLabsStorage.importAll(payload, {
          allowOverwrite: conflicts > 0,
        });
        const note = result?.conflicts
          ? t('app.importOverwriteNote', { conflicts: result.conflicts })
          : '';
        showToast(`${window.HLabsUtils.t('app.importDone', { note })}`);
        setTimeout(() => location.reload(), 500);
      } catch (error) {
        showToast(t('app.importFailedPrefix') + error.message);
      } finally {
        importFile.value = '';
      }
    });
    modal.querySelector('#settings-clear').addEventListener('click', async () => {
      if (!confirm(t('app.confirmClearAll'))) return;
      await window.HLabsStorage.clearAll();
      showToast(t('app.dataCleared'));
      setTimeout(() => location.assign('/'), 300);
    });
  }

  function syncPersonalizationForm() {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    const toneSelect = modal.querySelector('#tone-select');
    toneSelect.value = state.personalization.tone || 'default';
    const tone = tones.find(([id]) => id === toneSelect.value) || tones[0];
    modal.querySelector('#tone-hint').textContent = tone[2];
    const textarea = modal.querySelector('#custom-instructions');
    textarea.value = state.personalization.customInstructions || '';
    modal.querySelector('#instructions-count').textContent = `${textarea.value.length} / 10000`;
    modal.querySelector('#profile-nickname').value = state.profile.nickname || '';
    modal.querySelector('#profile-occupation').value = state.profile.occupation || '';
    modal.querySelector('#profile-details').value = state.profile.details || '';
    modal.querySelector('#memory-enabled').checked = state.memoryEnabled;
    syncThemeForm();
    renderToolsToggle();
  }

  /** 工具调用开关：设置面板与水合共用同一个渲染入口。 */
  function renderToolsToggle() {
    const box = document.getElementById('settings-modal')?.querySelector('#tools-enabled');
    if (box) box.checked = state.toolsEnabled === true;
  }

  /** 打开/关闭工具调用；与联网开关同一条持久化通道（settings 表随设备同步）。 */
  async function toggleToolsEnabled() {
    state.toolsEnabled = !state.toolsEnabled;
    renderToolsToggle();
    try {
      await window.HLabsStorage.setSetting('tools', { enabled: state.toolsEnabled });
    } catch {
      // 持久化失败不阻断本次会话：开关仍对后续消息生效。
    }
    showToast(t(state.toolsEnabled ? 'app.toolsEnabled' : 'app.toolsDisabled'));
  }

  /** 读回当前主题偏好（system|light|dark），非法值一律回落 system。 */
  function themePreference() {
    try {
      const v = (localStorage.getItem('hlabs_theme') || 'system').trim();
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch {
      return 'system';
    }
  }

  function applyThemePreference(pref) {
    const p = pref === 'light' || pref === 'dark' ? pref : 'system';
    // theme-boot.js（head，早于样式表）负责落 data-theme 与跟随系统；
    // 这里争取同一条写入路径，避免两处定义"偏好长什么样"。
    if (window.HLabsTheme && typeof window.HLabsTheme.set === 'function') {
      window.HLabsTheme.set(p);
      return;
    }
    try {
      localStorage.setItem('hlabs_theme', p);
    } catch {
      /* storage unavailable — 下次启动生效 */
    }
  }

  function syncThemeForm() {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    const pref = themePreference();
    modal.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.themeChoice === pref));
    });
  }

  function initThemeChoice() {
    // 系统在 system 档切换深浅色时，按钮态要跟着亮（theme-boot 已重画页面）。
    if (window.HLabsTheme && typeof window.HLabsTheme.subscribe === 'function') {
      window.HLabsTheme.subscribe(() => syncThemeForm());
    }
    syncThemeForm();
  }

  // 模态焦点管理：打开聚焦首个可交互控件，Tab 圈闭，关闭归还焦点。
  let lastFocusedBeforeModal = null;

  /** Focusable descendants that are actually visible — hidden inputs must not
   *  count as the last stop, or Tab walks straight out of the modal. */
  function visibleFocusables(root) {
    return Array.from(
      root.querySelectorAll(
        'button, [href], input, select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])'
      )
    ).filter(
      (el) =>
        !el.disabled &&
        !el.closest('[hidden]') &&
        el.getAttribute('aria-hidden') !== 'true' &&
        el.offsetParent !== null
    );
  }

  function trapFocus(event, modal) {
    if (event.key !== 'Tab') return;
    const focusables = visibleFocusables(modal);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /** Containers beside the modal: unreachable while it is open. */
  const MODAL_BACKGROUND_SELECTORS = ['#sidebar', '#sidebar-scrim', '#main-area'];

  function setModalBackgroundInert(modal, inert) {
    for (const selector of MODAL_BACKGROUND_SELECTORS) {
      const el = document.querySelector(selector);
      if (!el || el === modal || el.contains(modal)) continue;
      if (inert) {
        el.setAttribute('inert', '');
        el.setAttribute('aria-hidden', 'true');
      } else {
        el.removeAttribute('inert');
        el.removeAttribute('aria-hidden');
      }
    }
  }

  function openSettingsModal(panel = 'personalization') {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    // Idempotent: re-opening (e.g. the #settings hash fires again) must not
    // overwrite _onTrapKey, which would leak the previous keydown listener and
    // make close() unable to remove it.
    if (modal.classList.contains('open')) return;
    lastFocusedBeforeModal = document.activeElement;
    modal.classList.add('open');
    setModalBackgroundInert(modal, true);
    modal
      .querySelectorAll('[data-panel]')
      .forEach((element) => element.classList.toggle('active', element.dataset.panel === panel));
    syncPersonalizationForm();
    if (panel === 'memory') renderMemories();
    if (panel === 'models') renderModelSettings();
    if (panel === 'knowledge') renderKnowledge();
    if (panel === 'projects') renderProjectPanel();
    if (panel === 'prompts') renderPromptPanel();
    if (panel === 'usage') renderUsagePanel();
    if (panel === 'data') refreshStorageEstimate();
    // ARIA 模态应有焦点（首个可交互控件），并把 keydown 圈闭挂到模态上。
    const firstField = modal.querySelector('input, select, textarea, button');
    if (firstField) firstField.focus();
    modal._onTrapKey = (event) => trapFocus(event, modal);
    modal.addEventListener('keydown', modal._onTrapKey);
  }

  function closeSettingsModal() {
    const modal = document.getElementById('settings-modal');
    if (modal?.classList.contains('open')) {
      modal.classList.remove('open');
      setModalBackgroundInert(modal, false);
      if (modal._onTrapKey) modal.removeEventListener('keydown', modal._onTrapKey);
      if (
        lastFocusedBeforeModal &&
        typeof lastFocusedBeforeModal.focus === 'function' &&
        document.contains(lastFocusedBeforeModal)
      ) {
        lastFocusedBeforeModal.focus();
      }
      lastFocusedBeforeModal = null;
    }
  }

  /** Returns { baseUrl, apiKey, apiFormat } for a custom model, or {} when unconfigured. */
  function getModelProviderConfig(modelId) {
    const model = state.modelList.find((m) => m.id === modelId);
    if (model?.baseUrl) {
      return {
        baseUrl: model.baseUrl,
        apiKey: model.apiKey || undefined,
        // The provider's wire dialect. The server refuses the ones it cannot
        // chat over with one actionable sentence, instead of posting an
        // OpenAI-shaped body to an endpoint that cannot read it.
        apiFormat: model.apiFormat || undefined,
      };
    }
    return {};
  }

  /**
   * The model's configured context window in tokens, or 0 when unknown.
   *
   * Configured per model in 设置 → 模型 (`contextLength`, free text: "64K" or
   * "200000"). Sending it lets the server size the prompt budget without a
   * catalog round-trip; an unparseable value yields 0 so the field is omitted
   * and the server falls back on its own lookup.
   */
  function contextWindowFor(modelId) {
    const model = state.modelList.find((m) => m.id === modelId);
    if (!model) return 0;
    return window.HLabsUtils.parseContextLength(model.contextLength) || 0;
  }

  /**
   * The character budget the SERVER will trim this turn's prompt to.
   *
   * Mirrors src/utils/token-budget.ts via HLabsUtils.budgetCharsForWindow (a
   * test pins the two formulas together), so client-side decisions such as
   * "how much of the window may a whole document occupy" are made against the
   * same number the server enforces — not against the raw window.
   */
  function serverBudgetChars(modelId) {
    const window_ = contextWindowFor(modelId);
    return window.HLabsUtils.budgetCharsForWindow(window_ || undefined);
  }

  // ─── Model Settings Panel (two-column) ─────────────────────

  function getModelSettings() {
    if (!state.modelSettings) state.modelSettings = { disabledModels: [], customProviders: [] };
    if (!state.modelSettings.disabledModels) state.modelSettings.disabledModels = [];
    if (!state.modelSettings.customProviders) state.modelSettings.customProviders = [];
    return state.modelSettings;
  }

  async function saveModelSettings() {
    await window.HLabsStorage.setSetting('modelSettings', state.modelSettings);
    rebuildModelList();
  }

  /** Rebuild state.modelList from base models + custom providers. */
  function rebuildModelList() {
    const base = Array.isArray(state._baseModelList) ? state._baseModelList : [];
    state.modelList = [...base];
    try {
      applyModelSettings();
    } catch (e) {
      console.error('applyModelSettings failed', e);
    }

    const firstAvail = state.modelList.find((m) => m.available !== false) || null;
    const saved = state.model || localStorage.getItem('hlabs_model');
    const savedAvail = state.modelList.find((m) => m.id === saved && m.available !== false) || null;
    state.model = savedAvail ? savedAvail.id : firstAvail ? firstAvail.id : null;
    if (state.model) localStorage.setItem('hlabs_model', state.model);

    updateModelDependentUI();
    refreshWelcomeSetup();

    // Always re-init selector if menu exists (safe to call multiple times)
    if (dom.modeControlMenu) {
      if (dom.modeControlMenu.dataset.ready !== '1') {
        initModelSelector();
      }
      // Re-render the dropdown content so new models appear immediately
      if (!dom.modeControlMenu.hidden) {
        renderModeControlMenu(dom.modeControlMenu.dataset.view || 'model');
      }
    }
  }

  const CUBE_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';

  function renderModelSettings() {
    const list = document.getElementById('provider-list');
    const detail = document.getElementById('provider-detail');
    if (!list || !detail) return;

    const settings = getModelSettings();
    if (
      !state.selectedProviderId ||
      (!settings.customProviders.find((p) => p.id === state.selectedProviderId) &&
        settings.customProviders.length > 0)
    ) {
      state.selectedProviderId = settings.customProviders[0]?.id || null;
    }

    // Build provider list
    const customHtml = settings.customProviders
      .map((p) => {
        const enabled = !settings.disabledModels.includes(p.id);
        return `<button class="provider-item${state.selectedProviderId === p.id ? ' active' : ''}" data-provider="${escapeAttr(p.id)}" type="button">
        <span class="provider-item-icon">${CUBE_SVG}</span>
        <span class="provider-item-name">${escapeHtml(p.name)}</span>
        <span class="provider-item-status${enabled ? ' is-on' : ''}"></span>
      </button>`;
      })
      .join('');

    list.innerHTML = `
		      ${customHtml}
		      <button class="add-provider-btn discover-provider-btn" data-action="discover-local" type="button" id="discover-local-btn">${window.HLabsUtils.t('app.discoverLocal')}</button>
		    `;

    // Bind provider selection
    list.querySelectorAll('.provider-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedProviderId = btn.dataset.provider;
        renderModelSettings();
      });
    });
    list
      .querySelector('[data-action="discover-local"]')
      ?.addEventListener('click', () => handleModelAction('discover-local', {}));

    // Render detail for selected provider
    const selectedCustom = settings.customProviders.find((p) => p.id === state.selectedProviderId);

    if (selectedCustom) {
      detail.innerHTML = renderCustomDetail(selectedCustom, settings);
    } else {
      detail.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--text-muted);font-size:13px">' +
        t('app.selectProvider') +
        '</div>';
    }

    // Bind detail events
    detail.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () =>
        handleModelAction(btn.dataset.action, btn.dataset, detail)
      );
    });
    // 开关监听 input 的 change，且动作属性用 data-switch-action 而非
    // data-action：label 会把点击转发给里面的 checkbox，冒泡回来再触发一次
    // click 委派——一次点击切换两次，净效果为零（曾经就是这样）。
    detail.querySelectorAll('input[data-switch-action]').forEach((input) => {
      input.addEventListener('change', () =>
        handleModelAction(input.dataset.switchAction, input.dataset, detail)
      );
    });
    detail.querySelectorAll('.detail-field-eye').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = btn.previousElementSibling;
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
      });
    });

    // 顶栏按钮在面板头里，不在 list/detail 的重绘范围内——元素跨渲染存活，
    // 每次渲染都 addEventListener 会叠加处理器（点一次建两个供应商），所以
    // 只绑一次；禁用/标题状态每次渲染照常刷新。
    const fetchBtn = document.getElementById('models-fetch-btn');
    if (fetchBtn) {
      const target = settings.customProviders.find((p) => p.id === state.selectedProviderId);
      const ready = Boolean(target && target.baseUrl);
      fetchBtn.disabled = !ready;
      fetchBtn.title = ready ? t('app.fetchModelsHint') : t('app.needBaseUrl');
      if (fetchBtn.dataset.bound !== '1') {
        fetchBtn.dataset.bound = '1';
        fetchBtn.addEventListener('click', () => {
          if (state.selectedProviderId) void fetchProviderModels(state.selectedProviderId);
        });
      }
    }
    const addProviderBtn = document.querySelector(
      '.settings-panel[data-panel="models"] .models-head-actions [data-action="add-provider"]'
    );
    if (addProviderBtn && addProviderBtn.dataset.bound !== '1') {
      addProviderBtn.dataset.bound = '1';
      addProviderBtn.addEventListener('click', () => handleModelAction('add-provider', {}, detail));
    }
  }

  function renderCustomDetail(p, settings) {
    const models = Array.isArray(p.models) ? p.models : [];
    const providerOn = !settings.disabledModels.includes(p.id);
    const modelsHtml = models
      .map((m) => {
        const badge =
          window.HLabsUtils.formatContextBadge(m.contextLength) ||
          (m.contextLength ? String(m.contextLength) : '200K');
        const vision = Array.isArray(m.inputTypes) && m.inputTypes.includes('image');
        const modelOn = !settings.disabledModels.includes(m.id);
        return `
	      <div class="model-list-item">
	        <span class="model-list-item-name">${escapeHtml(m.displayName || m.id)}</span>
	        <span class="model-list-item-badge">${escapeHtml(badge)}</span>
	        ${vision ? `<span class="model-list-item-badge is-vision">${escapeHtml(t('app.modalityImage'))}</span>` : ''}
	        <div class="model-list-item-actions">
	          <button class="model-list-item-icon" data-action="test-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.testConn')}">
	            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
	          </button>
	          <button class="model-list-item-icon" data-action="edit-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.editModel')}">
	            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
	          </button>
	          <button class="model-list-item-icon danger" data-action="delete-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.deleteModel')}">
	            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/></svg>
	          </button>
	          <label class="switch model-switch" title="${t('app.enabled')}">
	            <input type="checkbox" data-switch-action="toggle-model" data-model="${escapeAttr(m.id)}"${modelOn ? ' checked' : ''} aria-label="${t('app.enabled')}" />
	            <span></span>
	          </label>
	        </div>
	      </div>`;
      })
      .join('');

    return `
      <div class="provider-detail-header">
        <div class="provider-detail-name">${escapeHtml(p.name)}</div>
        <label class="switch provider-switch" title="${t('app.enabled')}">
          <input type="checkbox" data-switch-action="toggle-provider" data-provider="${escapeAttr(p.id)}"${providerOn ? ' checked' : ''} aria-label="${t('app.enabled')}" />
          <span></span>
        </label>
        <button class="provider-delete-btn" data-action="delete-provider" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.deleteProvider')}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">${window.HLabsUtils.t('app.displayName')}</div>
        <input class="detail-field-input" type="text" data-field="providerName" value="${escapeAttr(p.name)}" placeholder="${t('app.providerNamePlaceholder')}" maxlength="40" />
      </div>
      <div class="detail-field">
        <div class="detail-field-label">Base URL</div>
        <input class="detail-field-input" type="text" data-field="baseUrl" value="${escapeAttr(p.baseUrl || '')}" placeholder="https://api.example.com/v1" />
      </div>
      <div class="detail-field">
        <div class="detail-field-label">${window.HLabsUtils.t('app.apiFormat')}</div>
        <select class="detail-field-select" data-field="apiFormat">
          <option value="chat-completions"${p.apiFormat === 'chat-completions' ? ' selected' : ''}>Chat Completions (/chat/completions)</option>
          <option value="anthropic-messages"${p.apiFormat === 'anthropic-messages' ? ' selected' : ''}>Anthropic Messages (/v1/messages)</option>
          <option value="responses"${p.apiFormat === 'responses' ? ' selected' : ''}>Responses (/responses)</option>
        </select>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">API Key</div>
        <div class="detail-field-password">
          <input class="detail-field-input" type="password" data-field="apiKey" value="${escapeAttr(p.apiKey || '')}" placeholder="sk-..." autocomplete="off" />
          <button class="detail-field-eye" type="button" title="${t('app.showHide')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
        </div>
      </div>
      <div class="model-list-head">
        <div class="detail-field-label" style="margin-bottom:0">${window.HLabsUtils.t('app.modelList')}</div>
        <button class="add-model-btn" data-action="add-model" data-provider="${escapeAttr(p.id)}" type="button">${window.HLabsUtils.t('app.addModel')}</button>
      </div>
      <div class="model-list">
        ${modelsHtml || '<div style="font-size:13px;color:var(--text-muted);padding:8px 0">' + t('app.noModels') + '</div>'}
      </div>
      <div class="provider-actions">
        <button class="provider-toggle-btn" data-action="test-connection" data-provider="${escapeAttr(p.id)}" type="button">${window.HLabsUtils.t('app.testConn')}</button>
        <button class="provider-toggle-btn active" data-action="save-provider" data-provider="${escapeAttr(p.id)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">${window.HLabsUtils.t('app.saveConfig')}</button>
      </div>
    `;
  }

  function readProviderForm(detail, prov) {
    const root = detail || document;
    const val = (field) => root.querySelector(`[data-field="${field}"]`)?.value;
    return {
      baseUrl: (val('baseUrl') ?? prov?.baseUrl ?? '').trim(),
      apiKey: val('apiKey') ?? prov?.apiKey ?? '',
      apiFormat: val('apiFormat') || prov?.apiFormat,
    };
  }

  /**
   * 把 provider 表单里尚未保存的编辑写回内存对象。add/edit-model 面板会整体
   * 替换 detail DOM，若不先暂存，用户已输入但没点「Save configuration」的
   * 名称/URL/Key 会被下一次重渲染用旧值冲掉。
   */
  function stashProviderForm(detail, prov) {
    if (!detail || !prov) return;
    const nameField = detail.querySelector('[data-field="providerName"]');
    if (nameField) prov.name = nameField.value.trim() || prov.name;
    const form = readProviderForm(detail, prov);
    prov.baseUrl = form.baseUrl;
    prov.apiKey = form.apiKey;
    prov.apiFormat = form.apiFormat;
  }

  function handleModelAction(action, dataset, detail) {
    const settings = getModelSettings();
    const toggle = (id) => {
      const idx = settings.disabledModels.indexOf(id);
      if (idx >= 0) settings.disabledModels.splice(idx, 1);
      else settings.disabledModels.push(id);
    };

    if (action === 'toggle-model') {
      toggle(dataset.model);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'toggle-provider') {
      toggle(dataset.provider);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'add-provider') {
      const id = 'custom-' + Date.now().toString(36);
      settings.customProviders.push({
        id,
        name: t('app.newProvider'),
        baseUrl: '',
        apiKey: '',
        apiFormat: 'chat-completions',
        models: [],
      });
      state.selectedProviderId = id;
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'discover-local') {
      discoverLocalProviders();
    } else if (action === 'save-provider') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      const fields = detail.querySelectorAll('[data-field]');
      fields.forEach((f) => {
        if (f.dataset.field === 'providerName') prov.name = f.value.trim() || prov.name;
        else if (f.dataset.field === 'baseUrl') prov.baseUrl = f.value.trim();
        else if (f.dataset.field === 'apiFormat') prov.apiFormat = f.value;
        else if (f.dataset.field === 'apiKey') prov.apiKey = f.value;
      });
      saveModelSettings().then(() => {
        showToast(t('app.configSaved'));
        renderModelSettings();
        // 填了 URL+Key 保存即拉模型：还没有任何模型的供应商自动拉一次，之后要
        // 刷新列表（网关上了新模型）用「拉取模型」按钮。已有模型的（预设或手填）
        // 不再整表重拉，但缺的目录元数据和思考等级仍要补上。拉取失败只多个 toast，
        // 不影响已保存的配置。
        const saved = settings.customProviders.find((p) => p.id === pid);
        if (saved && saved.baseUrl && !(saved.models || []).length) {
          void fetchProviderModels(pid);
        } else {
          void enrichConfiguredModels();
        }
      });
    } else if (action === 'fetch-models') {
      void fetchProviderModels(dataset.provider);
    } else if (action === 'test-connection') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      const form = readProviderForm(detail, prov);
      if (!form.baseUrl) {
        showToast(t('app.needBaseUrl'));
        return;
      }
      showToast(t('app.testing'));
      fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          baseUrl: form.baseUrl,
          apiKey: form.apiKey,
          apiFormat: form.apiFormat,
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          showToast(
            d.success
              ? t('app.connectOk')
              : t('app.connectFailPrefix') + (d.error || t('app.unknownError'))
          );
        })
        .catch(() => showToast(t('app.connectFailNet')));
    } else if (action === 'test-model') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      const form = readProviderForm(detail, prov);
      if (!form.baseUrl) {
        showToast(t('app.needBaseUrl'));
        return;
      }
      showToast(t('app.testing'));
      fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          baseUrl: form.baseUrl,
          apiKey: form.apiKey,
          apiFormat: form.apiFormat,
          model: dataset.model,
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          showToast(
            d.success
              ? t('app.connectOk')
              : t('app.connectFailPrefix') + (d.error || t('app.unknownError'))
          );
        })
        .catch(() => showToast(t('app.connectFailNet')));
    } else if (action === 'edit-model') {
      const pid = dataset.provider;
      const mid = dataset.model;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      const model = (prov.models || []).find((m) => m.id === mid);
      if (!model) return;
      stashProviderForm(detail, prov);
      detail.innerHTML = `
        <div class="provider-detail-header">
          <div class="provider-detail-name" style="font-size:17px">${window.HLabsUtils.t('app.editModelTitle')}</div>
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.modelId')}</div>
          <input class="detail-field-input" type="text" value="${escapeAttr(model.id)}" disabled style="opacity:0.6" />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.contextWindow')}</div>
          <input class="detail-field-input" id="edit-model-ctx" type="text" value="${escapeAttr(model.contextLength || '200000')}" maxlength="20" />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.maxOutputTokens')}</div>
          <input class="detail-field-input" id="edit-model-maxout" type="text" inputMode="numeric" value="${escapeAttr(model.maxOutputTokens || '')}" placeholder="${window.HLabsUtils.t('app.maxOutPlaceholder')}" maxlength="20" />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.modelInputTypes')}</div>
          <div class="modality-pills">
            <span class="modality-pill is-locked"><input type="checkbox" checked disabled aria-label="${window.HLabsUtils.t('app.modalityText')}" />${window.HLabsUtils.t('app.modalityText')}<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></span>
            <label class="modality-pill"><input type="checkbox" id="edit-model-image"${!Array.isArray(model.inputTypes) || model.inputTypes.includes('image') ? ' checked' : ''} />${window.HLabsUtils.t('app.modalityImage')}</label>
          </div>
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.modelOutputTypes')}</div>
          <div class="modality-pills">
            <span class="modality-pill is-locked"><input type="checkbox" checked disabled aria-label="${window.HLabsUtils.t('app.modalityText')}" />${window.HLabsUtils.t('app.modalityText')}<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></span>
          </div>
        </div>
        <div class="provider-actions" style="margin-top:20px">
          <button class="provider-toggle-btn" data-action="cancel-edit-model" type="button">${window.HLabsUtils.t('app.cancel')}</button>
          <button class="provider-toggle-btn active" data-action="confirm-edit-model" data-provider="${escapeAttr(pid)}" data-model="${escapeAttr(mid)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">${window.HLabsUtils.t('app.save')}</button>
        </div>
      `;
      detail
        .querySelector('[data-action="cancel-edit-model"]')
        ?.addEventListener('click', () => renderModelSettings());
      detail.querySelector('[data-action="confirm-edit-model"]')?.addEventListener('click', () => {
        const prov2 = settings.customProviders.find((p) => p.id === pid);
        if (!prov2) return;
        const model2 = (prov2.models || []).find((m) => m.id === mid);
        if (!model2) return;
        // 表单无显示名称字段:保留既有 displayName 不动
        const displayEl = document.getElementById('edit-model-display');
        if (displayEl) model2.displayName = displayEl.value.trim() || model2.id;
        model2.contextLength = document.getElementById('edit-model-ctx')?.value.trim() || '200000';
        const maxOut = document.getElementById('edit-model-maxout')?.value.trim();
        if (maxOut) model2.maxOutputTokens = maxOut;
        else delete model2.maxOutputTokens;
        // 勾选图片 = 显式声明 ['text','image'];取消 = ['text'] 显式仅文本
        const imageOn = document.getElementById('edit-model-image')?.checked;
        model2.inputTypes = imageOn ? ['text', 'image'] : ['text'];
        saveModelSettings().then(() => renderModelSettings());
      });
    } else if (action === 'add-model') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      stashProviderForm(detail, prov);
      openAddModelModal(pid);
    } else if (action === 'delete-model') {
      const prov = settings.customProviders.find((p) => p.id === dataset.provider);
      if (!prov) return;
      prov.models = (prov.models || []).filter((m) => m.id !== dataset.model);
      const idx = settings.disabledModels.indexOf(dataset.model);
      if (idx >= 0) settings.disabledModels.splice(idx, 1);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'delete-provider') {
      if (!confirm(t('app.confirmDeleteProvider'))) return;
      settings.customProviders = settings.customProviders.filter((p) => p.id !== dataset.provider);
      state.selectedProviderId = null;
      saveModelSettings().then(() => renderModelSettings());
    }
  }

  /**
   * 「添加模型」模态框（获取不到模型时的手动录入通道）。
   *
   * 智能配置开着时，模型 ID 失焦即向 /api/providers/model-meta 查一份公开目录
   * 元数据，把上下文窗口 / 最大输出 / 输入类型补上空缺；关掉则完全手填。
   * 目录里没有这个模型是正常结果——留默认值，不报错。
   */
  function openAddModelModal(pid) {
    document.getElementById('add-model-modal')?.remove();
    const dialog = document.querySelector('.settings-dialog');
    if (!dialog) return;

    const overlay = document.createElement('div');
    overlay.className = 'model-modal-overlay';
    overlay.id = 'add-model-modal';
    overlay.innerHTML = `
      <div class="model-modal-card" role="dialog" aria-modal="true" aria-label="${escapeAttr(t('app.addModelTitle'))}">
        <header class="model-modal-head">
          <span>${escapeHtml(t('app.addModelTitle'))}</span>
          <button class="model-modal-close" type="button" data-mm="close" aria-label="${t('app.cancel')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </header>
        <div class="model-modal-body">
          <div class="model-modal-smart">
            <span class="model-modal-smart-label">${escapeHtml(t('app.smartConfig'))}<span class="hint-dot" title="${escapeAttr(t('app.smartConfigHint'))}">?</span></span>
            <label class="switch"><input type="checkbox" id="mm-smart" checked aria-label="${t('app.smartConfig')}" /><span></span></label>
          </div>
          <div class="model-modal-field">
            <label for="mm-id">${escapeHtml(t('app.modelId'))}</label>
            <input class="detail-field-input" id="mm-id" type="text" placeholder="${escapeAttr(t('app.modelId'))}" maxlength="100" autofocus />
            <small class="model-modal-hint" id="mm-smart-hint">${escapeHtml(t('app.smartConfigHint'))}</small>
          </div>
          <div class="model-modal-field">
            <label for="mm-ctx">${escapeHtml(t('app.contextWindow'))}</label>
            <input class="detail-field-input" id="mm-ctx" type="text" value="200000" placeholder="${escapeAttr(t('app.ctxPlaceholder'))}" maxlength="20" />
          </div>
          <div class="model-modal-field">
            <label for="mm-maxout">${escapeHtml(t('app.maxOutputTokens'))}</label>
            <input class="detail-field-input" id="mm-maxout" type="text" inputMode="numeric" placeholder="${escapeAttr(t('app.maxOutPlaceholder'))}" maxlength="20" />
          </div>
          <details class="model-modal-advanced">
            <summary>${escapeHtml(t('app.advancedConfig'))}</summary>
            <div class="model-modal-field">
              <span class="model-modal-label">${escapeHtml(t('app.modelInputTypes'))}</span>
              <div class="modality-pills">
                <span class="modality-pill is-locked"><input type="checkbox" checked disabled aria-label="${t('app.modalityText')}" />${escapeHtml(t('app.modalityText'))}<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></span>
                <label class="modality-pill"><input type="checkbox" id="mm-image" checked />${escapeHtml(t('app.modalityImage'))}</label>
                <span class="modality-pill is-disabled" title="${escapeAttr(t('app.modalityUnsupported'))}">${escapeHtml(t('app.modalityVideo'))}</span>
                <span class="modality-pill is-disabled" title="${escapeAttr(t('app.modalityUnsupported'))}">${escapeHtml(t('app.modalityPdf'))}</span>
              </div>
            </div>
          </details>
        </div>
        <footer class="model-modal-foot">
          <button class="model-modal-reset" type="button" data-mm="reset">${escapeHtml(t('app.resetForm'))}</button>
          <div class="model-modal-foot-actions">
            <button class="secondary model-modal-cancel" type="button" data-mm="close">${escapeHtml(t('app.cancel'))}</button>
            <button class="primary model-modal-save" type="button" data-mm="save">${escapeHtml(t('app.save'))}</button>
          </div>
        </footer>
      </div>`;
    dialog.appendChild(overlay);

    const $ = (sel) => overlay.querySelector(sel);
    const close = () => overlay.remove();
    const idInput = $('#mm-id');
    const ctxInput = $('#mm-ctx');
    const maxOutInput = $('#mm-maxout');
    const imageInput = $('#mm-image');
    const smartInput = $('#mm-smart');
    const smartHint = $('#mm-smart-hint');
    let pendingMeta = null;
    let pendingMetaId = '';
    let pendingFetch = null;
    idInput?.focus();

    const syncSmartHint = () => {
      if (smartHint) smartHint.hidden = !smartInput?.checked;
    };
    syncSmartHint();
    smartInput?.addEventListener('change', syncSmartHint);

    // 智能配置：失焦查一次目录，只补空缺——用户已改过的字段不动。
    // 6 秒客户端超时：目录拉取在最坏情况下（代理挡了 models.dev）要十几秒，
    // 表单不能为此干等——查不到就保持手填值，用户照常能保存。思考等级没有表单
    // 字段，挂在 pendingMeta 上，保存时一并写入模型。
    const applySmartMeta = (meta) => {
      if (!meta || typeof meta !== 'object') return;
      if (
        ctxInput &&
        meta.contextLength &&
        (!ctxInput.value.trim() ||
          window.HLabsLocalProviders?.isPlaceholderContext?.(ctxInput.value))
      ) {
        ctxInput.value = meta.contextLength;
      }
      if (maxOutInput && meta.maxOutputTokens && !maxOutInput.value.trim()) {
        maxOutInput.value = meta.maxOutputTokens;
      }
      if (imageInput && Array.isArray(meta.inputTypes)) {
        imageInput.checked = meta.inputTypes.includes('image');
      }
    };
    const fetchSmartMeta = (id) => {
      if (!id) return Promise.resolve(null);
      // Join the blur lookup instead of resolving with a meta that has not
      // arrived yet — save-without-leaving-the-field used to persist nothing.
      if (pendingMetaId === id && pendingFetch) return pendingFetch;
      pendingMetaId = id;
      pendingMeta = null;
      pendingFetch = fetch(`/api/providers/model-meta?id=${encodeURIComponent(id)}`, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(6_000),
      })
        .then((r) => r.json())
        .then((d) => {
          if (idInput.value.trim() !== id) return pendingMeta;
          pendingMeta = d?.meta || {};
          applySmartMeta(pendingMeta);
          return pendingMeta;
        })
        .catch(() => pendingMeta);
      return pendingFetch;
    };
    idInput?.addEventListener('blur', () => {
      if (!smartInput?.checked) return;
      const id = idInput.value.trim();
      if (!id) return;
      void fetchSmartMeta(id);
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
    overlay.querySelectorAll('[data-mm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const what = btn.dataset.mm;
        if (what === 'close') {
          close();
          return;
        }
        if (what === 'reset') {
          idInput.value = '';
          ctxInput.value = '200000';
          maxOutInput.value = '';
          imageInput.checked = true;
          idInput.focus();
          return;
        }
        // save — if 智能配置 is on and the blur lookup has not landed yet, wait
        // for it so a click-save without leaving the id field still gets the
        // window and the thinking levels.
        const name = idInput.value.trim();
        if (!name) {
          showToast(t('app.needModelId'));
          return;
        }
        const finishSave = (meta) => {
          const prov2 = getModelSettings().customProviders.find((p) => p.id === pid);
          if (!prov2) return;
          if (!Array.isArray(prov2.models)) prov2.models = [];
          if (prov2.models.some((m) => m.id === name)) {
            showToast(t('app.modelExists'));
            return;
          }
          const entry = { id: name, displayName: name };
          const ctx = ctxInput.value.trim();
          if (ctx) entry.contextLength = ctx;
          const maxOut = maxOutInput.value.trim();
          if (maxOut) entry.maxOutputTokens = maxOut;
          entry.inputTypes = imageInput.checked ? ['text', 'image'] : ['text'];
          // Catalog fills only gaps, and treats the form default 200000 as a
          // gap. A window the user actually typed is left alone. Thinking
          // levels have no field — they land here or not at all.
          if (smartInput?.checked && meta && typeof meta === 'object') {
            entry.catalogChecked = true;
            window.HLabsLocalProviders?.applyCatalogMeta?.(entry, meta);
          }
          prov2.models.push(entry);
          close();
          saveModelSettings().then(() => renderModelSettings());
        };
        if (smartInput?.checked) {
          fetchSmartMeta(name).then((meta) => finishSave(meta));
          return;
        }
        finishSave(null);
      });
    });
  }

  async function refreshStorageEstimate() {
    const element = document.getElementById('settings-storage-value');
    if (!element) return;
    // Only warn when the browser explicitly refused persistence (null = the API
    // is unavailable, which is not actionable for the user).
    const persistRow = document.getElementById('settings-persist-row');
    if (persistRow) persistRow.hidden = state.persistentStorage !== false;
    try {
      const estimate = await window.HLabsStorage.storageEstimate();
      element.textContent = estimate.quota
        ? `${readableBytes(estimate.usage)} / ${readableBytes(estimate.quota)}`
        : readableBytes(estimate.usage);
    } catch {
      element.textContent = t('app.unavailable');
    }
  }

  function renderMemories() {
    const list = document.getElementById('memory-list');
    if (!list) return;
    list.innerHTML = '';
    if (!state.memories.length) {
      list.innerHTML = '<div class="memory-empty">' + t('app.memEmpty') + '</div>';
      return;
    }
    state.memories.forEach((memory) => {
      const row = document.createElement('div');
      row.className = 'memory-row';
      const text = document.createElement('span');
      text.textContent = memory.content;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = t('app.delete');
      remove.addEventListener('click', async () => {
        await window.HLabsStorage.deleteMemory(memory.id);
        state.memories = state.memories.filter((item) => item.id !== memory.id);
        renderMemories();
      });
      row.append(text, remove);
      list.appendChild(row);
    });
  }

  async function rememberFromUserMessage(text, conversationId) {
    const value = String(text || '').trim();
    if (!state.memoryEnabled || !value || value.length > 2_000) return;
    try {
      const response = await fetch('/api/memory/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          message: value,
          existingMemories: state.memories
            .slice(0, 50)
            .map((memory) => String(memory?.content ?? '').slice(0, 500)),
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      });
      if (!response.ok) {
        // 静默吞掉 400 时，记忆判定坏掉与「本次不值得记」无法区分。
        console.warn('memory decide failed', response.status);
        return;
      }
      const decision = await response.json();
      if (!state.memoryEnabled) return;
      if (decision.shouldRemember !== true || typeof decision.memory !== 'string') return;
      const saved = await window.HLabsStorage.saveMemory(decision.memory, conversationId);
      if (!saved) return;
      state.memories = await window.HLabsStorage.listMemories();
      showToast(t('app.memRemembered'));
      renderMemories();
    } catch {
      // Memory is optional and must never interrupt the chat flow.
    }
  }

  function effectivePersonalization(project) {
    const context = [];
    if (state.profile.nickname) context.push(`用户${t('app.nickname')}：${state.profile.nickname}`);
    if (state.profile.occupation)
      context.push(`用户${t('app.occupation')}：${state.profile.occupation}`);
    if (state.profile.details) context.push(`用户详情：${state.profile.details}`);
    if (state.memoryEnabled && state.memories.length) {
      context.push(
        '已保存记忆：\n' +
          state.memories
            .slice(0, 30)
            .map((memory) => `- ${memory.content}`)
            .join('\n')
      );
    }
    const custom = [state.personalization.customInstructions, context.join('\n')]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 10_000);
    // The folder's standing prompt travels as its own field so the server can
    // place it between the tone and the user's custom instructions, and so the
    // two are capped independently.
    const projectInstructions = projectRules.instructionsFor
      ? projectRules.instructionsFor(project)
      : '';
    return {
      tone: state.personalization.tone,
      customInstructions: custom || undefined,
      ...(projectInstructions ? { projectInstructions } : {}),
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  //  SEND (the main function)
  // ═══════════════════════════════════════════════════════════════════
  function imageDataUrl(image) {
    const value = image?.base64 || '';
    if (value.startsWith('data:')) return value;
    return `data:${image?.mimeType || 'image/jpeg'};base64,${value}`;
  }

  function serializeMessagesForApi(messages, currentUser) {
    // 服务端 MAX_MESSAGES=100 直接 400：只发尾部窗口，本地历史保持完整。
    return apiMessageWindow(messages, MAX_API_MESSAGES).map((message) => {
      if (message !== currentUser && message.images?.length) {
        const description = message.imageDescription || '[历史图片已上传，但没有可用的图片描述]';
        return {
          role: message.role,
          content: `${description}\n\n${message.content || '(图片消息)'}`,
        };
      }
      if (message.imageDescription && message !== currentUser) {
        return {
          role: message.role,
          content: `${message.imageDescription}\n\n${message.content || ''}`,
        };
      }
      if (
        message === currentUser &&
        message.imageDescription &&
        !message.images?.some((image) => Boolean(image.base64))
      ) {
        return {
          role: message.role,
          content: `${message.imageDescription}\n\n${message.content || ''}`,
        };
      }
      return { role: message.role, content: message.content };
    });
  }

  // The gate itself lives in the tested helper (public/js/hlabs-utils.js) so the
  // "is this reasoning worth showing" rule has coverage; it decides whether a
  // turn's thought block is rendered at all, not just what gets persisted.
  const isLeakedSearchMetaThought = (text) => window.HLabsUtils.isLeakedSearchMetaThought(text);

  function completedProcessLabel(hasThinking, hasSearch, durationMs, researchMeta) {
    const duration = formatProcessDuration(durationMs);
    let prefix;
    if (researchMeta && (researchMeta.rounds > 0 || researchMeta.sources > 0)) {
      prefix = window.HLabsUtils.t('app.researchDoneWith', {
        rounds: researchMeta.rounds || 0,
        n: researchMeta.sources || 0,
      });
    } else {
      prefix = hasThinking
        ? t('app.thought')
        : hasSearch
          ? t('app.searched')
          : t('app.processDone');
    }
    return duration
      ? `${prefix}${window.HLabsUtils.t('app.processDuration', { duration })}`
      : prefix;
  }

  function createProcessTimelineElement(label = t('app.processing')) {
    const timeline = document.createElement('details');
    timeline.className = 'process-timeline';
    timeline.open = true;
    timeline.innerHTML = `
      <summary>
        <svg class="process-timeline-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <circle cx="12" cy="12" r="2.2" />
          <ellipse cx="12" cy="12" rx="9" ry="4.2" />
          <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(60 12 12)" />
          <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(120 12 12)" />
        </svg>
        <span class="process-timeline-label"></span>
        <svg class="process-timeline-toggle" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </summary>
      <div class="process-timeline-body"></div>`;
    setProcessTimelineLabel(timeline, label);
    return timeline;
  }

  function setProcessTimelineLabel(timeline, label) {
    const element = timeline?.querySelector('.process-timeline-label');
    if (element) element.textContent = label;
  }

  /** Append process steps in chronological order (after status bar if present). */
  function appendProcessStep(body, el, options = {}) {
    if (!body || !el) return;
    if (options.beforeSelector) {
      const anchor = body.querySelector(options.beforeSelector);
      if (anchor) {
        body.insertBefore(el, anchor);
        return;
      }
    }
    // Keep live status bar at the end while running; otherwise append.
    const status = body.querySelector('.process-status');
    if (status && options.beforeStatus !== false && body.contains(status)) {
      body.insertBefore(el, status);
    } else {
      body.appendChild(el);
    }
  }

  function fillProcessTextContent(container, text) {
    if (!container) return;
    container.innerHTML = '';
    const bullets = textToProcessBullets(text);
    if (bullets.length > 1) {
      const ul = document.createElement('ul');
      ul.className = 'process-thought-list';
      for (const line of bullets) {
        const li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
      }
      container.appendChild(ul);
    } else {
      const div = document.createElement('div');
      div.className = 'process-step-text';
      div.textContent = text || '';
      container.appendChild(div);
    }
  }

  function addProcessThought(body, text) {
    if (!body) return null;
    let step = body.querySelector('.process-thought');
    if (!step) {
      step = document.createElement('div');
      step.className = 'process-step process-thought';
      step.innerHTML = '<div class="process-step-inner"></div>';
      // Thought often arrives after search — append in timeline order
      appendProcessStep(body, step);
    }
    const content = step.querySelector('.process-step-inner') || step;
    fillProcessTextContent(content, text);
    return step;
  }

  function updateProcessAnalysis(body, analysisText) {
    if (!body) return;
    const text = String(analysisText || '').trim();
    if (!text || /规划步骤异常|推理失败|fetch failed/i.test(text)) return;
    let step = body.querySelector('.process-analysis');
    if (!step) {
      step = document.createElement('div');
      step.className = 'process-step process-analysis';
      step.innerHTML =
        '<div class="process-step-inner"><div class="process-step-text"></div></div>';
      const search = body.querySelector('.process-search-count');
      const browse = body.querySelector('.process-browse');
      if (search) search.after(step);
      else if (browse) body.insertBefore(step, browse);
      else appendProcessStep(body, step);
    }
    const inner = step.querySelector('.process-step-inner') || step;
    let textEl = inner.querySelector(':scope > .process-step-text');
    if (!textEl) {
      inner.innerHTML = '<div class="process-step-text"></div>';
      textEl = inner.querySelector('.process-step-text');
    }
    textEl.textContent = text;
  }

  // ─── Deep research: clarify card, brief replay, outline step ──────────
  function addProcessOutline(body, outline) {
    if (!body) return;
    const items = (Array.isArray(outline) ? outline : [])
      .map((item) => String(item))
      .filter(Boolean);
    if (!items.length) return;
    let step = body.querySelector('.process-outline');
    if (!step) {
      step = document.createElement('div');
      step.className = 'process-step process-outline';
      step.innerHTML =
        `<div class="process-step-inner"><div class="process-outline-label">${escapeHtml(t('app.researchOutline'))}</div>` +
        '<ul class="process-thought-list"></ul></div>';
      appendProcessStep(body, step);
    }
    const ul = step.querySelector('ul');
    if (!ul) return;
    ul.innerHTML = '';
    for (const item of items.slice(0, 8)) {
      const li = document.createElement('li');
      li.textContent = item;
      ul.appendChild(li);
    }
  }

  /** Ask the server for up to three clarifying questions. [] on any failure. */
  async function fetchClarifyQuestions(question, conv, signal) {
    try {
      const recent = (conv.messages || [])
        .slice(-8)
        .map(
          (m) =>
            `${m.role === 'user' ? '用户' : '助手'}：${String(
              typeof m.content === 'string' ? m.content : ''
            ).slice(0, 400)}`
        )
        .join('\n');
      const res = await fetch('/api/research/clarify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        signal,
        body: JSON.stringify({
          question,
          conversationContext: recent.slice(0, 4000),
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      });
      if (!res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data?.questions)) return [];
      return data.questions
        .map((q) => String(q || '').trim())
        .filter(Boolean)
        .slice(0, 3);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      console.warn('clarify request failed', err);
      return [];
    }
  }

  /** Compact「研究简报」block: what was asked, what the user added, which preset. */
  function buildClarifySummaryElement(record) {
    const record_ = record || {};
    const questions = Array.isArray(record_.questions) ? record_.questions : [];
    const answers = Array.isArray(record_.answers) ? record_.answers : [];
    const presetLabel = t(
      record_.preset === 'quick' ? 'app.researchDepthQuick' : 'app.researchDepthDeep'
    );
    const box = document.createElement('details');
    box.className = 'research-brief';
    box.open = true;
    const rows = questions
      .map((q, i) => {
        const answer = String(answers[i] || '').trim();
        return (
          `<div class="research-brief-row">` +
          `<span class="research-brief-q">${escapeHtml(q)}</span>` +
          `<span class="research-brief-a">${escapeHtml(
            answer || window.HLabsUtils.t('app.researchBriefUnanswered')
          )}</span>` +
          `</div>`
        );
      })
      .join('');
    box.innerHTML =
      `<summary>` +
      `<span class="research-brief-title">${escapeHtml(t('app.researchBrief'))}</span>` +
      `<span class="research-brief-preset">${escapeHtml(presetLabel)}</span>` +
      `<span class="research-brief-toggle">▼</span>` +
      `</summary>` +
      `<div class="research-brief-body">${rows}</div>`;
    return box;
  }

  /**
   * Render the clarify card inside the assistant shell and wait for the user.
   * Resolves `{ skipped, answers, preset }` (answers aligned with questions,
   * '' where left blank) or `null` when the turn was aborted while waiting.
   */
  function showClarifyCardAwait(asstDiv, questions, signal) {
    return new Promise((resolve) => {
      const contentDiv = asstDiv.querySelector('.message-content');
      if (!contentDiv) {
        resolve(null);
        return;
      }
      contentDiv.innerHTML = '';
      let preset = state.deepResearch?.preset === 'quick' ? 'quick' : 'deep';

      const card = document.createElement('div');
      card.className = 'research-clarify-card';
      const questionHtml = questions
        .map(
          (q, i) =>
            `<label class="research-clarify-q">` +
            `<span class="research-clarify-q-text">${i + 1}. ${escapeHtml(q)}</span>` +
            `<textarea rows="2" data-clarify-index="${i}" placeholder="${escapeAttr(
              window.HLabsUtils.t('app.researchClarifyPlaceholder')
            )}"></textarea>` +
            `</label>`
        )
        .join('');
      card.innerHTML =
        `<div class="research-clarify-head">` +
        `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/><path d="M8 11h6M11 8v6"/></svg>` +
        `<span class="research-clarify-title">${escapeHtml(t('app.researchClarifyTitle'))}</span>` +
        `</div>` +
        `<div class="research-clarify-hint">${escapeHtml(t('app.researchClarifyHint'))}</div>` +
        `<div class="research-clarify-questions">${questionHtml}</div>` +
        `<div class="research-clarify-depth">` +
        `<span class="research-clarify-depth-label">${escapeHtml(t('app.researchDepthLabel'))}</span>` +
        `<div class="research-depth-seg" role="radiogroup">` +
        `<button type="button" data-preset="quick">${escapeHtml(t('app.researchDepthQuick'))}</button>` +
        `<button type="button" data-preset="deep" class="is-on">${escapeHtml(t('app.researchDepthDeep'))}</button>` +
        `</div></div>` +
        `<div class="research-clarify-actions">` +
        `<button type="button" class="research-skip-btn">${escapeHtml(t('app.researchSkip'))}</button>` +
        `<button type="button" class="research-start-btn">${escapeHtml(t('app.researchStart'))}</button>` +
        `</div>`;
      contentDiv.appendChild(card);
      scrollBottom();

      let settled = false;
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      function onAbort() {
        settle(null);
      }
      function settle(value) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }

      card.querySelectorAll('.research-depth-seg button').forEach((btn) => {
        btn.addEventListener('click', () => {
          preset = btn.dataset.preset === 'quick' ? 'quick' : 'deep';
          card
            .querySelectorAll('.research-depth-seg button')
            .forEach((b) => b.classList.toggle('is-on', b === btn));
        });
      });

      const collect = () => {
        const answers = questions.map(() => '');
        card.querySelectorAll('textarea[data-clarify-index]').forEach((ta) => {
          const idx = Number(ta.dataset.clarifyIndex);
          if (Number.isInteger(idx) && idx >= 0 && idx < answers.length) {
            answers[idx] = String(ta.value || '')
              .trim()
              .slice(0, 2000);
          }
        });
        return answers;
      };

      card.querySelector('.research-start-btn')?.addEventListener('click', () => {
        setResearchPreset(preset);
        settle({ skipped: false, answers: collect(), preset });
      });
      card.querySelector('.research-skip-btn')?.addEventListener('click', () => {
        setResearchPreset(preset);
        settle({ skipped: true, answers: questions.map(() => ''), preset });
      });
      signal?.addEventListener('abort', onAbort);
    });
  }

  /** Collapse the clarify card into the persisted brief + a fresh typing row. */
  function renderClarifySummary(asstDiv, record) {
    const contentDiv = asstDiv.querySelector('.message-content');
    if (!contentDiv) return;
    contentDiv.innerHTML = '';
    contentDiv.appendChild(buildClarifySummaryElement(record));
    contentDiv.insertAdjacentHTML(
      'beforeend',
      '<div class="typing-indicator"><span class="typing-text">' +
        escapeHtml(window.HLabsUtils.t('app.thinking')) +
        '</span><span></span><span></span><span></span></div>'
    );
    scrollBottom();
  }

  function buildFaviconCluster(sources) {
    const hosts = [];
    const seen = new Set();
    for (const s of sources) {
      const host = hostFromUrl(s.url);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      hosts.push(host);
      if (hosts.length >= 8) break;
    }
    if (!hosts.length) return '';
    const imgs = hosts
      .map(
        (host) =>
          `<span class="process-favicon search-result-favicon-fallback" aria-hidden="true" data-host="${escapeAttr(host)}"></span>`
      )
      .join('');
    return `<div class="process-favicon-cluster" aria-hidden="true">${imgs}</div>`;
  }

  function updateProcessSearch(body, sources = [], totalResults = 0) {
    if (!body) return;
    body
      .querySelectorAll('.process-search-count, .process-browse')
      .forEach((element) => element.remove());
    const safeSources = (Array.isArray(sources) ? sources : [])
      .map((source, index) => ({
        title: String(source?.title || t('app.webSource')),
        url: safeExternalUrl(source?.url),
        index: source?.index || index + 1,
      }))
      .filter((source) => source.url);
    const count = Math.max(Number(totalResults) || 0, safeSources.length);
    if (!count && !safeSources.length) return;

    const countStep = document.createElement('div');
    countStep.className = 'process-step process-search-count';
    countStep.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" />
      </svg>
      <span class="process-search-label">${window.HLabsUtils.t('app.searchCount', { n: count || safeSources.length })}</span>
      ${buildFaviconCluster(safeSources)}`;

    // Order: thought → search → analysis → browse
    const thought = body.querySelector('.process-thought');
    const analysis = body.querySelector('.process-analysis');
    if (thought && !analysis) thought.after(countStep);
    else if (thought && analysis) body.insertBefore(countStep, analysis);
    else if (analysis) body.insertBefore(countStep, analysis);
    else appendProcessStep(body, countStep);

    if (!safeSources.length) return;

    const PREVIEW = 4;
    const browseStep = document.createElement('div');
    browseStep.className = 'process-step process-browse';
    browseStep.innerHTML = `
      <div class="process-browse-heading">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
        </svg>
        <span class="process-browse-label">${window.HLabsUtils.t('app.browseCount', { n: safeSources.length })}</span>
      </div>
      <div class="process-source-links"></div>`;
    const links = browseStep.querySelector('.process-source-links');
    safeSources.forEach((source, i) => {
      const link = document.createElement('a');
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = source.url;
      link.dataset.sourceIndex = String(source.index || i + 1);
      link.innerHTML = `${escapeHtml(source.title)}<span class="process-link-ext" aria-hidden="true">↗</span>`;
      if (i >= PREVIEW) link.hidden = true;
      link.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.button === 1) return;
        e.preventDefault();
        openSearchResultsDrawer(safeSources, source.index || i + 1);
      });
      links.appendChild(link);
    });
    if (safeSources.length > PREVIEW) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'process-view-all';
      moreBtn.textContent = t('app.viewAll');
      moreBtn.addEventListener('click', () => {
        const open = moreBtn.dataset.open === '1';
        links.querySelectorAll('a').forEach((a, i) => {
          if (i >= PREVIEW) a.hidden = open;
        });
        moreBtn.dataset.open = open ? '' : '1';
        moreBtn.textContent = open ? t('app.viewAll') : t('app.collapse');
      });
      browseStep.appendChild(moreBtn);
    }
    // After analysis if present, else after search count
    if (analysis && analysis.parentNode === body) analysis.after(browseStep);
    else countStep.after(browseStep);
  }

  /**
   * 服务端 4xx 正文里的原因（`{ error: "..." }`，见 doSend 的 res.text 分支）。
   * HTTP 400 有两种形态：SSRF 闸门返回的是可操作的中文句子（"baseUrl 指向不允许的
   * 地址（api.stepfun.com）"——代理 fake-IP 场景要把该主机加进
   * HLABS_TRUSTED_PROVIDER_HOSTS），请求体校验返回的是英文句子。前者原样透出，
   * 后者对读中文界面的用户没有意义。
   */
  function serverErrorDetail(err) {
    const message = (err && err.message) || String(err || '');
    const match = /^HTTP \d{3}: (.+)$/.exec(message.trim());
    return match ? match[1].trim() : '';
  }

  function friendlyError(err) {
    if (!err) return t('app.requestFailed');
    const msg = (err.message || String(err)).toLowerCase();
    if (
      msg.includes('failed to fetch') ||
      msg.includes('fetch failed') ||
      msg.includes('networkerror') ||
      msg.includes('network error')
    ) {
      return t('app.networkFailed');
    }
    if (msg.includes('abort') || msg.includes('aborted')) {
      return t('app.requestCancelled');
    }
    // The server's 400s are English validation sentences ("messages must be a
    // non-empty array of valid messages") — meaningless to a user reading a
    // Chinese UI, so they map to one localized hint. The exception is the
    // outbound gate's own message, which is Chinese and actionable: it names the
    // host and the reason, so it is shown verbatim instead of the generic hint.
    if (msg.includes('400') || msg.includes('bad request')) {
      const detail = serverErrorDetail(err);
      if (detail && /[\u4e00-\u9fff]/.test(detail)) return detail;
      return t('util.requestRejected');
    }
    // 图片超限（413）正是这句提示说的那件事。
    if (msg.includes('413') || msg.includes('too large') || msg.includes('payload too large')) {
      return t('util.requestRejected');
    }
    if (msg.includes('401') || msg.includes('unauthorized')) {
      return t('app.apiKeyInvalid');
    }
    if (msg.includes('402') || msg.includes('payment required')) {
      return t('app.apiQuota');
    }
    if (msg.includes('429') || msg.includes('rate limit')) {
      return t('app.tooFrequent');
    }
    if (msg.includes('500') || msg.includes('internal server error')) {
      return t('app.serverError');
    }
    return err.message || t('app.requestFailedConfig');
  }
  window.__friendlyError = friendlyError;

  async function doSend(text, options = {}) {
    if (!options.force) {
      if (state.isStreaming) {
        return;
      }
    }

    if (!getModel()) {
      showToast(t('app.configModelFirst'));
      return;
    }

    const reuseLastUser = options.reuseLastUser === true;
    let userText = text || readComposerText(dom.inputContent);
    if (userText.length > MAX_COMPOSER_CHARS) {
      showToast(
        `${window.HLabsUtils.t('app.msgTooLong', { max: MAX_COMPOSER_CHARS, len: userText.length })}`
      );
      return;
    }
    if (
      !reuseLastUser &&
      !userText &&
      !state.attachments.length &&
      !state.textAttachments.some((item) => !item.parsing)
    )
      return;

    // Snapshot the composer's pending attachments BEFORE any navigation. The
    // route handler clears them (it must, for a real route change), and on the
    // welcome page the send navigates first — so reading `state.attachments`
    // afterwards found an empty list and dropped what the user had staged,
    // images and files alike, without saying so.
    const pendingImages = reuseLastUser ? [] : state.attachments.slice();
    // 发送键已把「解析中」的条目排除在外，这里再滤一道：真发出去的附件必须有内容。
    const pendingTextAttachments = reuseLastUser
      ? []
      : state.textAttachments.filter((item) => !item.parsing);
    // 提前发送时仍在解析的文档附件不随消息走，也不被清除（见 clearComposerAttachments）：
    // 解析完成后它们留在输入卡上，用户可随下一条消息发送。
    const stillParsing = state.textAttachments.filter((item) => item.parsing);
    if (stillParsing.length) {
      showToast(
        window.HLabsUtils.t('app.docStillParsing', {
          names: stillParsing.map((item) => item.name).join('、'),
        })
      );
    }

    // If in welcome mode, create first conversation and navigate
    let conv;
    if (state.mode === 'welcome') {
      conv = newConv();
      navigateTo('/c/' + conv.id);
    } else {
      conv = ensureConv();
    }

    if (!conv) return;
    // 旧版本持久化的会话可能缺 messages 数组（读路径已规范化，这里兜底防御）
    if (!Array.isArray(conv.messages)) conv.messages = [];

    let userMsg;
    /** This turn's user message index, recorded before the request goes out. */
    let userAnchorIndex = -1;
    if (reuseLastUser) {
      const idx = lastUserIdx(conv.messages);
      if (idx < 0) return;
      userMsg = conv.messages[idx];
      userAnchorIndex = idx;
      userText = isEmptyImageOnlyContent(userMsg.content) ? '' : userMsg.content;
    } else {
      userMsg = {
        role: 'user',
        // An image-only turn carries its content in `images`; storing a
        // placeholder here put a Chinese string in the user's conversation
        // and showed it in an English UI. Empty is valid (`isMessageContent`
        // accepts it) and the UI renders a localised label instead.
        content: userText || '',
        images: pendingImages.length
          ? pendingImages.map((a) => ({ base64: a.base64, name: a.name, mimeType: a.mimeType }))
          : undefined,
        attachments: pendingTextAttachments.length
          ? pendingTextAttachments.map((item) => ({ ...item }))
          : undefined,
      };
      conv.messages.push(userMsg);
      userAnchorIndex = conv.messages.length - 1;
      markDirty(conv);
      void rememberFromUserMessage(userText, conv.id);
    }

    if (!reuseLastUser && conv.title === t('app.newChat')) {
      conv.title = '…';
      markDirty(conv);
      persist();
      renderHistory();
      // Model-generated title, using the active model's own provider
      const titleController = new AbortController();
      const titleTimer = setTimeout(() => titleController.abort(), 20_000);
      fetch('/api/title', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        signal: titleController.signal,
        body: JSON.stringify({
          message: userText || '',
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((d) => {
          // 期间会话可能已被删除/切换：仅当目标会话仍存在时才落标题
          if (!state.conversations.some((c) => c.id === conv.id)) return;
          if (d.title && d.title.length > 1) conv.title = d.title;
          else conv.title = generateTitle(userText || t('app.imageMessage'));
          markDirty(conv);
          persist();
          renderHistory();
        })
        .catch((err) => {
          if (err.name === 'AbortError') return;
          if (!state.conversations.some((c) => c.id === conv.id)) return;
          conv.title = generateTitle(userText || t('app.imageMessage'));
          markDirty(conv);
          persist();
          renderHistory();
        })
        .finally(() => clearTimeout(titleTimer));
    } else {
      persist();
      renderHistory();
    }
    renderMessages();

    dom.inputContent.textContent = '';
    // Same helper the navigation paths use, so there is one definition of
    // "attachments are consumed".
    clearComposerAttachments();
    scrollBottom();

    // Create assistant message shell with typing indicator (single element, no remove+add jump)
    const asstDiv = document.createElement('div');
    asstDiv.className = 'message message-assistant';
    asstDiv.innerHTML = `
      <div class="message-avatar"><img src="/assets/logo.png" alt="HLabs" width="28" height="28" /></div>
      <div class="message-body">
        <div class="message-content markdown-body">
	          <div class="typing-indicator"><span class="typing-text">${window.HLabsUtils.t('app.thinking')}</span><span></span><span></span><span></span></div>
	        </div>
		        <div class="message-actions" style="display:none">
          <button class="action-btn copy-btn" title="${t('app.copy')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
          <button class="action-btn md-btn" title="${t('app.copyMarkdown')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M4 5h16v14H4z"/><path d="M8 9v6M8 15l-2-2M8 15l2-2M13 9v6M13 15l3-3v3"/>
            </svg>
          </button>
          <button class="action-btn retry-btn" title="${t('app.retry')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
            </svg>
          </button>
        </div>
      </div>
    `;
    dom.messages.appendChild(asstDiv);
    scrollBottom();

    const selectedModel = getModel();
    const singleRunId = uid();
    const singleStartedAt = Date.now();

    let fullContent = '';
    let searchSources = null;
    let thinkingContent = '';
    /** Live element holding the streamed thought text (replaced on rebuild). */
    let thinkingTextEl = null;
    // 思考是逐 token 到达的，泄漏判定因此是增量的：一旦命中就锁死，避免后续
    // token 又把同一段被判定泄漏的思考重新累积、重新渲染出来。
    let thinkingLeaked = false;
    // Throttled thought writer: its target is read at write time, so rebuilding
    // the thought surface mid-stream can never strand the accumulated text in a
    // detached node (see HLabsUtils.createThrottledTextWriter).
    const thinkingWriter = createThrottledTextWriter({
      target: () => thinkingTextEl,
    });
    let visionFullDesc = '';
    let streamFailed = false;
    let streamCompleted = false;
    /**
     * The `error` event's message, when one arrived.
     *
     * The failure is normally printed into the bubble by that handler. This is
     * the fallback for the case where the bubble has no visible text at all
     * (the turn produced nothing before dying): an empty assistant turn plus
     * 「模型没有返回任何内容」 hides the one actionable sentence the server
     * sent, which is exactly what a misconfigured provider (e.g. an API Format
     * the chat path cannot use) needs to say.
     */
    let streamErrorText = '';
    /** Upstream hit its output cap — the visible answer is clipped. */
    let answerTruncated = false;
    // Token usage reported by the upstream for this turn, if any.
    let answerUsage = null;
    /** Context window the server budgeted this turn against (0 = unknown). */
    let answerContextWindow = 0;
    /** Web search was requested but the provider was unreachable this turn. */
    let searchDegraded = false;
    let streamRenderer = null;
    let searchResultCount = 0;
    let searchAnalysisText = '';
    let searchPlanThought = '';
    /** Deep-research metadata replayed by the timeline on reload. */
    let researchOutline = [];
    let researchRounds = 0;
    /**
     * Deep-research request params ({depth, clarifications}) once the clarify
     * phase resolves, and the clarify record persisted on the assistant
     * message. Declared at function scope: `persistAssistantTurn` below runs
     * on failure paths and must see them even when the turn died mid-clarify.
     */
    let researchParams = null;
    let clarifyRecord = null;
    let kbRefs = null;
    let kbRefsEl = null;
    let trimmedRetrieved = null;

    /**
     * Persist the assistant turn exactly once, from any terminal path
     * (success, server `error` event, transport drop, manual stop).
     *
     * Before this helper the error paths returned/threw *before* the assistant
     * message was pushed, so the partial text the user was looking at was never
     * written to IndexedDB — reopening the conversation showed an error with the
     * answer gone. The manual-stop path already persisted; this makes the other
     * paths match it.
     *
     * Idempotent on purpose: the `error` event and the catch block can both fire
     * for the same turn, and two copies of one answer would be worse than none.
     */
    let assistantPersisted = false;
    function persistAssistantTurn(status, content) {
      if (assistantPersisted) return false;
      assistantPersisted = true;
      const msg = Object.assign(
        {
          id: uid(),
          role: 'assistant',
          content,
          modelId: selectedModel,
          runId: singleRunId,
          status,
          durationMs: Date.now() - singleStartedAt,
        },
        // Rules for which turn metadata survives a failure live in the tested
        // helper (public/js/hlabs-utils.js) rather than inline here.
        window.HLabsUtils.assistantMessageFields(
          {
            searchSources,
            searchResultCount,
            searchAnalysis: searchAnalysisText,
            searchPlanThought,
            thinkingContent,
            visionDescription: visionFullDesc,
            kbRefs,
            truncated: answerTruncated,
            usage: answerUsage,
            contextWindow: answerContextWindow,
            searchDegraded,
            researchOutline,
            researchRounds,
            researchClarify: clarifyRecord,
          },
          isLeakedSearchMetaThought
        )
      );
      if (visionFullDesc) userMsg.imageDescription = visionFullDesc;
      // Inserted after this turn's own user message, not appended: Stop flips
      // `isStreaming` false before the aborted fetch settles, so the next
      // question can already be in the array by the time this runs — appending
      // put the old answer after the new question.
      conv.messages.splice(assistantInsertIndex(conv.messages, userMsg, userAnchorIndex), 0, msg);
      markDirty(conv);
      persist();
      return true;
    }

    state.isStreaming = true;
    // A peer client changed settings while the previous turn was streaming:
    // adopt them now, before this turn captures its provider configuration.
    if (pendingSharedSettingsRefresh) {
      pendingSharedSettingsRefresh = false;
      void refreshSharedSettings().catch(() => {});
    }
    const streamController = new AbortController();
    state.abortController = streamController;
    let streamAborted = false;
    updateSendBtn();
    setStreamingMode(true);

    // Everything below runs inside try/finally so streaming state (send
    // button, mode capsule) is always restored, even on setup failures.
    try {
      // ── Deep research: clarification phase ──
      // Armed from the + menu; one-shot (cleared the moment it is consumed).
      // The clarify card takes over the assistant shell that held the typing
      // indicator, and the report streams into the same bubble below the
      // collapsed 研究简报 — one assistant message, like ChatGPT's flow.
      if (state.deepResearch?.armed) {
        state.deepResearch.armed = false;
        renderResearchToggle();
        const clarifyQuestions = await fetchClarifyQuestions(
          userText,
          conv,
          streamController.signal
        );
        if (streamController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (clarifyQuestions.length > 0) {
          const resolved = await showClarifyCardAwait(
            asstDiv,
            clarifyQuestions,
            streamController.signal
          );
          if (!resolved) throw new DOMException('Aborted', 'AbortError');
          const depth = resolved.preset || state.deepResearch.preset || 'deep';
          researchParams = {
            depth,
            // Only answered pairs travel to the server; blank answers stay local
            // for the brief's display.
            clarifications: resolved.skipped
              ? []
              : clarifyQuestions
                  .map((q, i) => ({ question: q, answer: resolved.answers[i] || '' }))
                  .filter((pair) => pair.answer),
          };
          clarifyRecord = {
            questions: clarifyQuestions,
            answers: resolved.answers,
            skipped: resolved.skipped === true,
            preset: depth,
          };
          renderClarifySummary(asstDiv, clarifyRecord);
        }
      }

      // No model meta row — process timeline header carries duration (reference UI)
      // A run-log write must not kill the turn: storage trouble here used to
      // surface as "请求失败" before any request was even made.
      try {
        await window.HLabsStorage.saveRun({
          id: singleRunId,
          conversationId: conv.id,
          modelId: selectedModel,
          status: 'generating',
          startedAt: singleStartedAt,
          createdAt: singleStartedAt,
        });
      } catch (runErr) {
        console.error('saveRun (generating) failed', runErr);
      }
      const msgsForAPI = serializeMessagesForApi(conv.messages, userMsg, selectedModel);
      // Support multiple images — strip data-URL prefix for API
      const imageList = (userMsg.images || [])
        .filter((img) => typeof img.base64 === 'string' && img.base64.length > 0)
        .map((img) => {
          const b64 = img.base64 || '';
          return {
            data: b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64,
            mimeType: img.mimeType || (b64.match(/^data:([^;]+);/) || [])[1] || 'image/jpeg',
          };
        });

      // KB context: top-k chunks by default, whole documents in 全文 mode. Docs
      // mounted on this conversation plus the ones bound to its project
      // (folder). Stale doc ids are pruned lazily here (deleted docs vanish
      // from kbDocs) — only the conversation's own mounts are written back;
      // project bindings belong to the project record.
      let kbRetrieved = null;
      const availableDocIds = state.kbDocs.map((doc) => doc.id);
      const projectDocIds = projectForConversation(conv)?.kbDocIds || [];
      const convDocIds = (conv.mountedDocIds || []).filter((id) => availableDocIds.includes(id));
      if (convDocIds.length !== (conv.mountedDocIds || []).length) {
        conv.mountedDocIds = convDocIds;
        markDirty(conv);
      }
      const mountedDocIds = projectRules.effectiveDocIds
        ? projectRules.effectiveDocIds(convDocIds, projectDocIds, availableDocIds)
        : convDocIds;
      if (mountedDocIds.length && userText.trim()) {
        try {
          const kbMode = conv.kbContextMode === 'full' ? 'full' : 'retrieve';
          const retrieval = await retrieveForSend(userText, mountedDocIds, {
            mode: kbMode,
            // Reserve part of the context for the conversation itself: a whole
            // document that consumes the entire window leaves the model no room
            // to read the question or answer it.
            budgetChars: Math.floor(serverBudgetChars(selectedModel) * 0.5),
          });
          if (retrieval.blocks.length) {
            kbRetrieved = retrieval.blocks;
            kbRefs = retrieval.refs;
          }
          // Documents that "full text" mode left out entirely (the server's
          // block caps or the budget) must be named: a turn that silently holds
          // half the mounted documents is the misleading state that mode exists
          // to avoid.
          if (retrieval.omittedDocs && retrieval.omittedDocs.length) {
            showToast(t('app.kbFullOmitted', { n: retrieval.omittedDocs.length }));
          }
        } catch {
          // Retrieval must never block the send.
        }
      }

      const requestBody = {
        messages: msgsForAPI,
        images: imageList.length ? imageList : undefined,
        thinkingDepth: state.thinkingDepth,
        model: selectedModel,
        personalization: effectivePersonalization(projectForConversation(conv)),
        attachments: userMsg.attachments,
        retrieved: kbRetrieved || undefined,
        // 联网搜索：开关与触发方式来自设置面板；密钥可留空（服务器 .env 兜底）。
        // 关闭时不带密钥，避免无用凭据出现在不会检索的请求里。
        searchEnabled: Boolean(state.webSearch.enabled) || Boolean(researchParams),
        forceSearch: Boolean(state.webSearch.enabled && state.webSearch.mode === 'always'),
        searchApiKey:
          state.webSearch.enabled || researchParams
            ? state.webSearch.apiKey || undefined
            : undefined,
        // 深度研究：+ 菜单武装后的一次性请求；服务端要求联网可用。
        deepResearch: researchParams ? true : undefined,
        researchDepth: researchParams?.depth,
        clarifications:
          researchParams && researchParams.clarifications.length
            ? researchParams.clarifications
            : undefined,
        // 工具调用：关着就不带这个键（旧服务端/旧行为零影响）；开着才请服务端
        // advertised 内置工具并跑工具循环。maxToolRounds 由服务端夹上限。
        toolSettings: state.toolsEnabled ? { toolsEnabled: true } : undefined,
        // 让服务端按该模型的上下文窗口裁剪提示词；缺省时服务端自查 models.dev 目录。
        contextWindow: contextWindowFor(selectedModel) || undefined,
        // 该模型能否直接读图。能则由服务端把图片原样交给它（原生多模态），
        // 否则才回退到"先用视觉模型描述、再把描述当文本注入"。
        //
        // 此前前端从不发送这个字段，服务端 `body.supportsVision === true` 恒为
        // false，于是把模型标成"输入类型：图片"也永远走降级路径：多花一次模型
        // 调用、多一段延迟，还要承担描述损失。
        supportsVision:
          state.modelList.find((m) => m.id === selectedModel)?.inputTypes?.includes('image') ===
          true,
        ...getModelProviderConfig(selectedModel),
      };

      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(requestBody),
        signal: streamController.signal,
      });

      if (!res.ok) {
        // Read the body: the server answers 4xx/5xx with `{ error: "..." }`
        // carrying the actual reason (invalid provider config, upstream rejected
        // the model, …). Discarding it left the user with a bare "HTTP 400".
        let detail = '';
        try {
          const raw = await res.text();
          try {
            const parsed = JSON.parse(raw);
            detail = String(parsed?.error || parsed?.message || '').trim();
          } catch {
            detail = raw.trim().slice(0, 300);
          }
        } catch {
          // Body already consumed/unreadable — fall back to the status alone.
        }
        throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
      }

      // Transition: remove typing indicator, insert three stable sub-containers
      const contentDiv = asstDiv.querySelector('.message-content');
      const typingIndicator = contentDiv.querySelector('.typing-indicator');
      if (typingIndicator) typingIndicator.remove();

      // Unified process timeline + independent response container prevent layout jumping
      const runningLabel = researchParams ? t('app.researchRunning') : t('app.thinkingNow');
      const processTimeline = createProcessTimelineElement(runningLabel);
      processTimeline.classList.add('is-running');
      const processDiv = processTimeline.querySelector('.process-timeline-body');
      const responseDiv = document.createElement('div');
      contentDiv.appendChild(responseDiv);
      if (kbRefs?.length) {
        kbRefsEl = buildKbRefsElement(kbRefs);
        contentDiv.insertBefore(kbRefsEl, responseDiv);
      }
      streamRenderer = createThrottledMarkdownRenderer(() => responseDiv);

      function ensureProcessTimeline() {
        if (!processTimeline.isConnected) contentDiv.insertBefore(processTimeline, responseDiv);
      }

      let currentEvent = '';
      let searchBar = null; // search process indicator element
      let thinkingEl = null; // reasoning step inside the timeline

      function setSearchBar(html) {
        ensureProcessTimeline();
        if (!searchBar) {
          searchBar = document.createElement('div');
          searchBar.className = 'process-bar process-step process-status';
          processDiv.appendChild(searchBar);
        } else if (!processDiv.contains(searchBar)) {
          processDiv.appendChild(searchBar);
        }
        searchBar.innerHTML = html;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error(t('app.noReadableStream'));
      const decoder = new TextDecoder();
      let buf = '';

      function flushLines(lines) {
        for (const ln of lines) {
          const s = ln.trim();
          if (s.startsWith('event: ')) {
            currentEvent = s.slice(7).trim();
          } else if (s.startsWith('data:')) {
            try {
              const d = JSON.parse(s.slice(5).trimStart());
              switch (currentEvent) {
                case 'image_description': {
                  // Store and show image description inline
                  if (d.full) {
                    visionFullDesc = d.full;
                    ensureProcessTimeline();
                    const desc = document.createElement('div');
                    desc.className = 'process-step process-vision';
                    desc.textContent = d.full.length > 150 ? d.full.slice(0, 150) + '…' : d.full;
                    appendProcessStep(processDiv, desc);
                    scrollBottom();
                  } else if (d.error) {
                    ensureProcessTimeline();
                    const info = document.createElement('div');
                    info.className = 'process-step process-error';
                    info.textContent = t('app.imgAnalysisFailed');
                    appendProcessStep(processDiv, info);
                    scrollBottom();
                  }
                  break;
                }
                case 'search_planning': {
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'search_thought': {
                  const token = String(d.token || '');
                  const text = String(d.text || '').trim();
                  if (token) {
                    searchPlanThought += token;
                  } else if (text && !/规划步骤异常|推理失败|fetch failed/i.test(text)) {
                    if (d.phase === 'refine') {
                      if (!searchPlanThought.includes(text)) {
                        searchPlanThought = searchPlanThought
                          ? `${searchPlanThought}\n\n${text}`
                          : text;
                      }
                    } else {
                      searchPlanThought = text;
                    }
                  } else {
                    break;
                  }
                  if (/规划步骤异常|推理失败|fetch failed/i.test(searchPlanThought)) break;
                  ensureProcessTimeline();
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (!thinkingEl) thinkingEl = addProcessThought(processDiv, '');
                  const inner = thinkingEl.querySelector('.process-step-inner') || thinkingEl;
                  let textEl = inner.querySelector(':scope > .process-step-text');
                  if (!textEl || inner.querySelector('ul')) {
                    inner.innerHTML = '<div class="process-step-text"></div>';
                    textEl = inner.querySelector('.process-step-text');
                  }
                  textEl.textContent = searchPlanThought;
                  if (processDiv.firstChild !== thinkingEl) {
                    processDiv.insertBefore(thinkingEl, processDiv.firstChild);
                  }
                  scrollBottom();
                  break;
                }
                case 'search_plan': {
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'search_progress': {
                  if (d.totalResults) {
                    searchResultCount = Math.max(searchResultCount, Number(d.totalResults) || 0);
                    if (d.results && d.results.length) {
                      searchSources = d.results.map((r, i) => ({
                        url: r.url,
                        title: r.title,
                        content: r.content || '',
                        publishedDate: r.publishedDate,
                        index: i + 1,
                      }));
                      updateProcessSearch(processDiv, searchSources, searchResultCount);
                    }
                    if (searchBar) {
                      searchBar.remove();
                      searchBar = null;
                    }
                  } else if (d.error) {
                    setSearchBar(
                      `<span class="process-dot is-error"></span><span>${escapeHtml(d.error)}</span>`
                    );
                  }
                  scrollBottom();
                  break;
                }
                case 'tool_call': {
                  // 时间线由搜索类事件懒插入；工具可能先于任何搜索事件到达，
                  // 不 ensure 的话 appendProcessStep 会写进一个游离节点。
                  ensureProcessTimeline();
                  // 工具调用对用户可见：一个静默执行工具的回合与一个凭空编造
                  // 的回合在时间线上无法区分。名称与查询词都转义后渲染。
                  const query = String(d.arguments || '');
                  let label = d.name || 'tool';
                  try {
                    const parsed = JSON.parse(query);
                    if (parsed && typeof parsed === 'object' && typeof parsed.query === 'string') {
                      label = `${d.name} · ${parsed.query}`;
                    }
                  } catch {
                    /* 参数不是 JSON（非法调用）时只显示工具名 */
                  }
                  const step = document.createElement('div');
                  step.className = 'process-step process-tool';
                  step.innerHTML =
                    '<div class="process-step-inner"><span class="process-dot"></span>' +
                    `<span class="process-step-text">${escapeHtml(t('app.toolCall', { name: label }))}</span></div>`;
                  appendProcessStep(processDiv, step);
                  scrollBottom();
                  break;
                }
                case 'tool_result': {
                  ensureProcessTimeline();
                  // 结果只汇报成败与简短预览：工具输出本身是不可信数据，进上下文
                  // 前已由服务端包边界，UI 不做二次渲染（也不该原样展示网页内容）。
                  const ok = d.ok !== false;
                  const step = document.createElement('div');
                  step.className = 'process-step process-tool';
                  step.innerHTML =
                    '<div class="process-step-inner">' +
                    `<span class="process-dot${ok ? '' : ' is-error'}"></span>` +
                    `<span class="process-step-text">${escapeHtml(
                      t(ok ? 'app.toolDone' : 'app.toolFailed')
                    )}</span></div>`;
                  appendProcessStep(processDiv, step);
                  scrollBottom();
                  break;
                }
                case 'search_reading': {
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  break;
                }
                case 'search_analysis': {
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({
                      title: source.title,
                      url: source.url,
                      content: source.content || source.snippet || '',
                      publishedDate: source.publishedDate,
                      index: index + 1,
                    }));
                    updateProcessSearch(
                      processDiv,
                      searchSources,
                      searchResultCount || searchSources.length
                    );
                    streamRenderer.setSources?.(searchSources);
                  }
                  if (d.token) {
                    searchAnalysisText += d.token;
                    updateProcessAnalysis(processDiv, searchAnalysisText);
                  } else if (d.analysis) {
                    searchAnalysisText = d.analysis;
                    updateProcessAnalysis(processDiv, searchAnalysisText);
                  }
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'search_evaluating': {
                  break;
                }
                case 'search_organizing': {
                  searchResultCount = Number(d.totalResults) || searchResultCount;
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({
                      title: source.title,
                      url: source.url,
                      content: source.content || source.snippet || '',
                      publishedDate: source.publishedDate,
                      index: index + 1,
                    }));
                    streamRenderer.setSources?.(searchSources);
                  }
                  if (searchResultCount > 0 || (searchSources && searchSources.length)) {
                    updateProcessSearch(processDiv, searchSources || [], searchResultCount);
                  }
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'research_outline': {
                  // Deep research only: the outline the report will follow,
                  // shown as its own timeline step while synthesis starts.
                  if (Array.isArray(d.outline) && d.outline.length) {
                    researchOutline = d.outline.map((item) => String(item));
                    ensureProcessTimeline();
                    addProcessOutline(processDiv, researchOutline);
                  }
                  scrollBottom();
                  break;
                }
                case 'thinking': {
                  // Search-process narrative only; never show final-model rumination
                  // (especially leaked system-prompt / "do I have search?" text).
                  if (searchResultCount > 0 || searchSources?.length || searchPlanThought) break;
                  if (state.thinkingDepth === 'none') break;
                  // 服务端重跑本轮前会先撤回上一次尝试的思考（空回答重试）。不清理的话
                  // 时间线里会连着两轮的思考，却只对应一个回答。
                  if (d.reset) {
                    thinkingContent = '';
                    thinkingLeaked = false;
                    if (thinkingTextEl) thinkingTextEl.textContent = '';
                    thinkingWriter.flush('');
                  }
                  if (thinkingLeaked) break;
                  if (!d.token) break;
                  thinkingContent += d.token;
                  // 思考逐 token 到达后，泄漏判定必须连已渲染的部分一起撤掉：命中时
                  // 只 break 会把前面几个 token 的半截文字留在时间线上，而那正是这段
                  // 判断（模型自述"无法联网搜索"）不允许出现的内容。
                  if (isLeakedSearchMetaThought(thinkingContent)) {
                    thinkingLeaked = true;
                    thinkingContent = '';
                    if (thinkingTextEl) thinkingTextEl.textContent = '';
                    thinkingWriter.flush('');
                    break;
                  }
                  ensureProcessTimeline();
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  if (!thinkingEl) thinkingEl = addProcessThought(processDiv, '');
                  const inner = thinkingEl.querySelector('.process-step-inner') || thinkingEl;
                  let textEl = inner.querySelector(':scope > .process-step-text');
                  if (!textEl || inner.querySelector('ul')) {
                    inner.innerHTML = '<div class="process-step-text"></div>';
                    textEl = inner.querySelector('.process-step-text');
                  }
                  // 每 token 刷新会强制布局，故按帧节流；writer 在写入时重新解析
                  // 目标元素，重建后的新 textEl 不会再被旧帧漏写（见 utils 注释）。
                  thinkingTextEl = textEl;
                  thinkingWriter.render(thinkingContent);
                  scrollBottom();
                  break;
                }
                case 'delta': {
                  fullContent += d.token || '';
                  // Throttle rendering: at most one update per animation frame
                  // Remember truncation on the stored message too, so reloading the
                  // conversation does not silently present a clipped answer as complete.
                  if (!streamCompleted && !streamFailed) {
                    streamRenderer.update(fullContent, { sources: searchSources });
                    scrollBottom();
                  }
                  break;
                }
                case 'done': {
                  // The server always follows an `error` event with a `done`
                  // (src/routes/chat.ts), so reaching here does not mean the turn
                  // succeeded: a failed one must not be announced as complete,
                  // must not set `streamCompleted` (that is what marks the run
                  // row 'completed'), and must not have its timeline labelled
                  // 「思考完成」and folded away.
                  const failed = streamFailed;
                  if (!failed) streamCompleted = true;
                  // The server's own final text wins over what we accumulated
                  // from deltas: server-side post-processing (reasoning fallback,
                  // trimming) exists only there, and this is the value that gets
                  // flushed to the bubble, copied, and persisted.
                  if (
                    typeof d.fullResponse === 'string' &&
                    d.fullResponse &&
                    d.fullResponse !== fullContent
                  ) {
                    fullContent = d.fullResponse;
                  }
                  // The upstream stopped at its output cap: the answer is
                  // complete-looking but clipped. Surface it instead of letting
                  // the user assume the model simply finished.
                  if (d.truncated === true) answerTruncated = true;
                  // Sanitized, not stored raw: the value goes into IndexedDB and
                  // is read back by the renderer on every reload.
                  answerUsage = window.HLabsUtils.sanitizeUsage(d.usage);
                  // The window the server actually budgeted against. Preferred
                  // over our own configured value: if the server had to fall
                  // back, its number is the one the trim used.
                  if (Number.isFinite(d.contextWindow) && d.contextWindow > 0) {
                    answerContextWindow = Number(d.contextWindow);
                  }
                  if (d.searchDegraded === true) searchDegraded = true;
                  if (d.toolDegraded) {
                    // 开了工具调用却整轮没用上：原因必须出现在这一轮的时间线里，
                    // 否则用户只会看到"工具好像没生效"。
                    ensureProcessTimeline();
                    const note = document.createElement('div');
                    note.className = 'process-step process-tool';
                    note.innerHTML =
                      '<div class="process-step-inner"><span class="process-dot is-error"></span>' +
                      `<span class="process-step-text">${escapeHtml(String(d.toolDegraded))}</span></div>`;
                    appendProcessStep(processDiv, note);
                  }
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({
                      title: source.title,
                      url: source.url,
                      content: source.content || source.snippet || '',
                      publishedDate: source.publishedDate,
                      index: index + 1,
                    }));
                  }
                  if (typeof d.searchResultCount === 'number' && d.searchResultCount > 0) {
                    searchResultCount = d.searchResultCount;
                  }
                  if (d.searchAnalysis) searchAnalysisText = d.searchAnalysis;
                  if (d.searchPlanThought) searchPlanThought = d.searchPlanThought;
                  // Deep-research metadata: the outline (already shown live by
                  // the research_outline handler — keep them in sync) and the
                  // rounds actually executed, both persisted for reload replay.
                  if (Array.isArray(d.researchOutline) && d.researchOutline.length) {
                    researchOutline = d.researchOutline.map((item) => String(item));
                    ensureProcessTimeline();
                    addProcessOutline(processDiv, researchOutline);
                  }
                  if (Number.isFinite(d.researchRounds) && d.researchRounds > 0) {
                    researchRounds = Number(d.researchRounds);
                  }
                  // The server's final budget trim: 「检索依据」must not present
                  // documents as cited that the model never saw.
                  if (
                    d.trimmedRetrieved &&
                    (Number(d.trimmedRetrieved.truncated) > 0 ||
                      Number(d.trimmedRetrieved.dropped) > 0)
                  ) {
                    trimmedRetrieved = {
                      truncated: Number(d.trimmedRetrieved.truncated) || 0,
                      dropped: Number(d.trimmedRetrieved.dropped) || 0,
                    };
                    if (kbRefsEl?.parentNode) {
                      const rebuilt = buildKbRefsElement(kbRefs, trimmedRetrieved);
                      kbRefsEl.replaceWith(rebuilt);
                      kbRefsEl = rebuilt;
                    }
                  }

                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }

                  // Rebuild search narrative only
                  if (searchPlanThought && thinkingEl) {
                    const inner = thinkingEl.querySelector('.process-step-inner') || thinkingEl;
                    fillProcessTextContent(inner, searchPlanThought);
                    if (processDiv.firstChild !== thinkingEl) {
                      processDiv.insertBefore(thinkingEl, processDiv.firstChild);
                    }
                  }
                  if (searchSources?.length || searchResultCount) {
                    updateProcessSearch(
                      processDiv,
                      searchSources || [],
                      searchResultCount || searchSources?.length || 0
                    );
                  }
                  if (searchAnalysisText) updateProcessAnalysis(processDiv, searchAnalysisText);

                  streamRenderer.flush(fullContent, { sources: searchSources });
                  if (!failed) announce(t('ui.responseComplete'));
                  const responseEl = responseDiv;
                  // A completed stream with no visible text — e.g. new clients
                  // paired with a server whose empty-answer recovery is absent,
                  // or an upstream that emitted only reasoning — must never be
                  // shown as a silent blank reply. When the turn also failed,
                  // quote the server's own sentence: 「没有返回内容」 alone
                  // names no cause and no fix.
                  if (!fullContent.trim()) {
                    const emptyNote = document.createElement('div');
                    emptyNote.className = 'response-empty-note';
                    emptyNote.style.color = 'var(--danger)';
                    emptyNote.textContent = streamErrorText
                      ? `${t('app.emptyResponse')} — ${streamErrorText}`
                      : t('app.emptyResponse');
                    responseDiv.appendChild(emptyNote);
                  }
                  bindCitationClicks(responseEl, searchSources);
                  if (
                    searchSources?.length &&
                    responseEl &&
                    !responseEl.querySelector('.view-search-results-btn')
                  ) {
                    const viewBtn = document.createElement('button');
                    viewBtn.type = 'button';
                    viewBtn.className = 'view-search-results-btn';
                    viewBtn.textContent = t('app.viewResults');
                    viewBtn.addEventListener('click', () => openSearchResultsDrawer(searchSources));
                    responseEl.appendChild(viewBtn);
                  }

                  if (
                    answerTruncated &&
                    responseEl &&
                    !responseEl.querySelector('.truncated-note')
                  ) {
                    const truncNote = document.createElement('div');
                    truncNote.className = 'truncated-note';
                    truncNote.style.cssText =
                      'margin-top:8px;font-size:12px;color:var(--text-muted)';
                    truncNote.textContent = t('app.answerTruncated');
                    responseEl.appendChild(truncNote);
                  }
                  if (processTimeline.isConnected) {
                    // 收尾 flush：最后一个 token 到达后往往已没有下一帧，
                    // 不补写就会停在倒数第二次渲染上（表现为"思考只流了一部分"）。
                    thinkingWriter.flush(thinkingContent);
                    processTimeline.classList.remove('is-running');
                    // The failed case keeps the label the `error` handler set:
                    // 「思考完成」on a turn that died is a claim the turn did not earn.
                    if (!failed) {
                      const hasSearchUi = Boolean(
                        searchResultCount || searchSources?.length || searchPlanThought
                      );
                      const researchMeta =
                        researchRounds > 0 || researchOutline.length
                          ? {
                              rounds: researchRounds,
                              sources: searchResultCount || searchSources?.length || 0,
                            }
                          : null;
                      setProcessTimelineLabel(
                        processTimeline,
                        completedProcessLabel(
                          hasSearchUi || Boolean(thinkingContent),
                          hasSearchUi,
                          Date.now() - singleStartedAt,
                          researchMeta
                        )
                      );
                      processTimeline.open = hasSearchUi || Boolean(thinkingContent);
                    }
                  }
                  appendUsageNote(
                    responseEl,
                    answerUsage,
                    selectedModel,
                    answerContextWindow || contextWindowFor(selectedModel)
                  );
                  const doneActions = asstDiv.querySelector('.message-actions');
                  if (doneActions) doneActions.style.display = '';
                  scrollBottom();
                  break;
                }
                case 'error': {
                  streamFailed = true;
                  // Render what we actually received before tearing down the
                  // throttled painter. `cancel()` only stops the pending frame —
                  // it does not repaint — so a bubble mid-token would keep the
                  // caret and an unclosed fence. flush() cancels and paints the
                  // final markdown in one step.
                  streamRenderer.flush(fullContent, { sources: searchSources });
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  if (processTimeline.isConnected) {
                    // 中断也要把已收到的思考落盘，避免停在半截。
                    thinkingWriter.flush(thinkingContent);
                    processTimeline.classList.remove('is-running');
                    setProcessTimelineLabel(
                      processTimeline,
                      completedProcessLabel(
                        Boolean(thinkingContent),
                        searchResultCount > 0 || Boolean(searchSources?.length),
                        Date.now() - singleStartedAt
                      ) || t('app.processIncomplete')
                    );
                  }
                  const raw = String(d.message || t('app.unknownError'));
                  const friendly =
                    /fetch failed|network|ECONNREFUSED|ENOTFOUND|Failed to fetch/i.test(raw)
                      ? t('app.modelConnFailed')
                      : raw;
                  streamErrorText = friendly;
                  const err = document.createElement('div');
                  err.style.color = 'var(--danger)';
                  err.textContent = friendly;
                  responseDiv.appendChild(err);
                  // Keep whatever the model already produced. The stream is dead
                  // but the partial answer is real content the user can still
                  // read and copy; only the error line above marks the failure.
                  if (fullContent || thinkingContent) {
                    persistAssistantTurn('failed', fullContent || t('app.stoppedContent'));
                  }
                  break;
                }
              }
            } catch {
              /* skip bad JSON */
            }
            currentEvent = '';
          }
        }
      }

      // Idle watchdog: `reader.read()` never settles on a half-open connection
      // (sleep/wake, VPN drop, proxy timeout), which left `state.isStreaming`
      // true forever — the send button stuck showing "stop" with no way out but
      // a reload. The server emits a heartbeat comment every 15s, so silence
      // past this threshold means the link is dead, not that the model is busy.
      const STREAM_IDLE_TIMEOUT_MS = 90_000;
      let idleTimer = null;
      const disarmIdleWatchdog = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
      };
      const armIdleWatchdog = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (streamCompleted || streamFailed) return;
          streamFailed = true;
          try {
            streamController.abort();
          } catch {
            // Already aborted.
          }
        }, STREAM_IDLE_TIMEOUT_MS);
      };
      armIdleWatchdog();

      while (true) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          disarmIdleWatchdog();
          throw err;
        }
        // Any byte — including a heartbeat comment line — proves the link lives.
        armIdleWatchdog();
        const { done, value } = chunk;
        if (done) {
          disarmIdleWatchdog();
          buf += decoder.decode();
          if (buf.trim()) flushLines(buf.split('\n'));
          break;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        flushLines(lines);
      }
      disarmIdleWatchdog();

      // Decide from the explicit flags the event handlers maintain, not from
      // control flow. The old sequence was:
      //   `if (streamFailed) return;`       → skipped persistence entirely
      //   `if (!streamCompleted) throw ...` → threw on a clean-but-flagless end
      // so a turn whose `done` event had already been handled still ended in the
      // catch block, which replaced the visible answer with an error string.
      // Remember truncation on the stored message too, so reloading the
      // conversation does not silently present a clipped answer as complete.
      if (!streamCompleted && !streamFailed) {
        // The stream ended without a terminal event. Abnormal, but whatever text
        // is already on screen is real, so keep it rather than discard it.
        streamFailed = true;
      }

      // Wire copy/retry BEFORE any early return below.
      //
      // The `error` event sets streamFailed and the server always follows it with
      // a `done`, and `case 'done'` reveals `.message-actions`. Binding after the
      // `if (streamFailed) return;` below therefore produced a Retry/Copy row that
      // was visible, focusable and completely inert on every upstream failure
      // (401/429/400/5xx/empty answer) — the only way out was a page reload.
      asstDiv.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(fullContent).then(() => showToast(t('app.copied')));
      });
      // The plain copy above is the answer text alone. This one exports the
      // whole turn — sources, usage, thinking — as Markdown, which is the form
      // that survives being pasted into a document.
      //
      // Reads the run's own stored message at click time rather than capturing
      // it here: on the success path that message is written further down, and
      // on a failed or stopped turn there is none, so the on-screen text is the
      // honest fallback. Bound before the early return so the button is live in
      // every one of those cases.
      asstDiv.querySelector('.md-btn')?.addEventListener('click', () => {
        const stored = (conv.messages || []).find((m) => m.runId === singleRunId);
        const payload = stored || { role: 'assistant', content: fullContent };
        navigator.clipboard
          .writeText(messageToMarkdown(payload))
          .then(() => showToast(t('app.copiedMarkdown')));
      });
      asstDiv.querySelector('.retry-btn').addEventListener('click', () => {
        retryConversation(conv);
      });

      if (streamFailed) {
        // The `error` event handler persists the partial answer itself; this
        // covers the flagless-end case above.
        if (!assistantPersisted && (fullContent || thinkingContent)) {
          persistAssistantTurn('failed', fullContent || t('app.stoppedContent'));
        }
        return;
      }
      const asstMsg = {
        id: uid(),
        role: 'assistant',
        content: fullContent,
        modelId: selectedModel,
        runId: singleRunId,
        status: 'completed',
        durationMs: Date.now() - singleStartedAt,
      };
      if (searchSources?.length) asstMsg.searchSources = searchSources;
      if (searchResultCount) asstMsg.searchResultCount = searchResultCount;
      if (searchAnalysisText) asstMsg.searchAnalysis = searchAnalysisText;
      if (searchPlanThought) asstMsg.searchPlanThought = searchPlanThought;
      // Deep-research metadata: the clarify brief replays as the collapsed card
      // above the timeline; outline/rounds feed the timeline rebuild.
      if (clarifyRecord) asstMsg.researchClarify = clarifyRecord;
      if (researchOutline.length) asstMsg.researchOutline = researchOutline;
      if (researchRounds) asstMsg.researchRounds = researchRounds;
      // Persist only search-process narrative in thinking when search ran
      if (searchPlanThought || searchSources?.length) {
        asstMsg.thinking = searchPlanThought || '';
      } else if (thinkingContent && !isLeakedSearchMetaThought(thinkingContent)) {
        asstMsg.thinking = thinkingContent;
      }
      if (visionFullDesc) asstMsg.visionDescription = visionFullDesc;
      if (visionFullDesc) userMsg.imageDescription = visionFullDesc;
      if (kbRefs?.length) asstMsg.kbRefs = kbRefs;
      // Travels with the message so a reloaded conversation still shows the
      // trim note in 「检索依据」 (rendered by buildKbRefsElement on reload).
      if (trimmedRetrieved) asstMsg.kbTrimmed = trimmedRetrieved;
      if (answerUsage) {
        asstMsg.usage = answerUsage;
        recordUsage(selectedModel, answerUsage);
      }
      // Same anchor as the failure paths: a question sent after Stop must stay
      // after this turn's answer.
      conv.messages.splice(
        assistantInsertIndex(conv.messages, userMsg, userAnchorIndex),
        0,
        asstMsg
      );
      assistantPersisted = true;
      markDirty(conv);
      persist();
    } catch (err) {
      // Same reasoning as the 'error' event branch: repaint the final text
      // before dropping the throttled painter, so the bubble matches what gets
      // persisted instead of staying in the interim plain-text form.
      if (streamRenderer) streamRenderer.flush(fullContent, { sources: searchSources });
      if (err.name === 'AbortError' || streamController.signal.aborted) {
        streamAborted = true;
        // 用户手动停止时同样补一次收尾渲染（含断流导致的提前退出）。
        if (thinkingContent) thinkingWriter.flush(thinkingContent);
        // Persist partial response if we received any tokens
        if (fullContent || thinkingContent) {
          persistAssistantTurn('stopped', fullContent || t('app.stoppedContent'));
        } else {
          // Remove empty assistant shell typing state on full cancel
          const contentDiv = asstDiv.querySelector('.message-content');
          if (contentDiv) {
            contentDiv.innerHTML =
              '<div style="color:var(--text-muted);font-size:13px">' +
              t('app.stoppedGenerating') +
              '</div>';
          }
        }
        showToast(t('app.stoppedGenerating'));
      } else {
        const friendlyMsg = friendlyError(err);
        showToast(friendlyMsg);
        // A transport drop is not a reason to delete the answer the user is
        // reading. Keep the streamed text, append the failure marker, and persist
        // the partial content; fall back to an error-only message when the stream
        // died before producing anything.
        const errContentDiv = asstDiv.querySelector('.message-content');
        if (fullContent) {
          if (errContentDiv) {
            const errLine = document.createElement('div');
            errLine.style.color = 'var(--danger)';
            errLine.textContent = `${t('app.errorPrefix')}${friendlyMsg}`;
            errContentDiv.appendChild(errLine);
          }
          persistAssistantTurn('failed', fullContent);
        } else {
          if (errContentDiv) {
            errContentDiv.innerHTML = `<div style="color:var(--danger)">${t('app.errorPrefix')}${escapeHtml(friendlyMsg)}</div>`;
          }
          persistAssistantTurn('failed', `${t('app.errorPrefix')}${friendlyMsg}`);
        }
        scrollBottom();
      }
    } finally {
      const singleEndedAt = Date.now();
      const singleStatus = streamCompleted
        ? 'completed'
        : streamAborted || streamController.signal.aborted
          ? 'stopped'
          : 'failed';
      // Must not throw before the cleanup below: a failed run-log write used to
      // strand the UI in the streaming state (send button stuck on 停止).
      try {
        await window.HLabsStorage.saveRun({
          id: singleRunId,
          conversationId: conv.id,
          modelId: selectedModel,
          status: singleStatus,
          startedAt: singleStartedAt,
          endedAt: singleEndedAt,
          durationMs: singleEndedAt - singleStartedAt,
          createdAt: singleStartedAt,
        });
      } catch (runErr) {
        console.error('saveRun (final) failed', runErr);
      }
      // Only clear streaming flags if we still own the controller (no newer stream).
      if (state.abortController === streamController) {
        state.isStreaming = false;
        state.abortController = null;
        updateSendBtn();
        setStreamingMode(false);
      }
      renderHistory();
      scrollBottom();
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  APP MODE (chat only)
  // ═══════════════════════════════════════════════════════════════════
  async function setAppMode() {
    // Chat-oriented defaults only. 代码模式在独立的 /harness/ 分支内。
    state.thinkingDepth = localStorage.getItem('hlabs_thinking_chat') || 'max';
    state.thinkingDepth = normalizeDepthForModel(state.model, state.thinkingDepth);
    state.appMode = 'chat';
    localStorage.setItem('hlabs_thinking_chat', state.thinkingDepth);
    dom.inputContent.setAttribute('placeholder', t('app.inputPlaceholder'));
    closeComposerMenus();
    updateChipStates();
    renderHistory();
    renderMessages();
    applyLayout(getConv() ? 'chat' : 'welcome');
    updateSendBtn();
  }

  // ═══════════════════════════════════════════════════════════════════
  //  INIT
  // ═══════════════════════════════════════════════════════════════════
  async function init() {
    dom.inputContent.setAttribute('contenteditable', 'false');
    dom.inputContent.setAttribute('aria-disabled', 'true');
    dom.inputContent.setAttribute('placeholder', t('app.loadingLocal'));
    // 历史列表先置 loading，避免空白被误判为“无数据”
    state.historyLoading = true;
    state.historyError = null;
    renderHistory();
    // 监听 blocked 事件，给出可操作提示
    document.addEventListener('hlabs:storage-blocked', () => {
      state.historyLoading = false;
      state.historyError = t('app.upgradeBlockedByTabs');
      renderHistory();
      showToast('请关闭其他标签页后刷新');
    });
    // 代码模式入口是否可用：/api/health 的 codeModeEnabled 写入全局标记，
    // 由 mode-capsule.js 消费（与联网搜索状态共用同一次探测，不重复请求）。
    // 探测失败保持 null：入口按「未知」处理，不因一次探测失败而封掉。
    void probeHealth().then((data) => {
      window.__hlabsCodeModeEnabled = data ? data.codeModeEnabled !== false : null;
      document.dispatchEvent(
        new CustomEvent('hlabs:code-mode-available', {
          detail: { enabled: window.__hlabsCodeModeEnabled },
        })
      );
    });
    let storageState;
    try {
      storageState = await window.HLabsStorage.init();
    } catch (e) {
      // Distinguish the three IndexedDB failures that need DIFFERENT advice.
      // A VersionError means the on-disk database is newer than this build:
      // reloading cannot help, and retrying forever will not either — the user
      // has to open the newer app. Telling them "retry" there is actively
      // misleading, and this path previously surfaced the raw exception text.
      const msg = e?.message || String(e);
      const isBlocked = /blocked by another tab/i.test(msg);
      const isVersionError = e?.name === 'VersionError' || /VersionError/i.test(msg);
      state.historyLoading = false;
      state.historyError = isBlocked
        ? t('app.upgradeBlockedHint')
        : isVersionError
          ? t('app.dbVersionTooNew')
          : msg || t('app.initFailedRetry');
      renderHistory();
      throw e;
    }
    // 首屏分阶段：先取轻量 headers 立即渲染历史，再并行拉设置与 active 全量
    const headersPromise = window.HLabsStorage.listConversationHeaders
      ? window.HLabsStorage.listConversationHeaders(null, HISTORY_PAGE_SIZE, 0)
      : window.HLabsStorage.listConversations(null, HISTORY_PAGE_SIZE, 0);
    const settingsPromise = window.HLabsStorage.getSettings
      ? window.HLabsStorage.getSettings(
          [
            'personalization',
            'profile',
            'memoryEnabled',
            'modelSettings',
            'webSearch',
            'usageStats',
            'customPrices',
            'promptLibrary',
            'deepResearch',
          ],
          {
            personalization: { tone: 'default', customInstructions: '' },
            profile: { nickname: '', occupation: '', details: '' },
            memoryEnabled: true,
            modelSettings: { disabledModels: [], customProviders: [] },
            // null（而非默认值）以便识别旧版 localStorage 开关并迁移。
            webSearch: null,
            // 本机累计的 token 用量（device-local，不参与同步）。
            usageStats: {},
            // 手动填写单价，目录不可达或本地模型时的兜底。
            customPrices: {},
            // 提示词库：随设置同步，见 adoptSettings 的归一化说明。
            promptLibrary: { prompts: [] },
            // 深度研究档位偏好（armed 不持久化）。
            deepResearch: null,
          }
        )
      : Promise.all([
          window.HLabsStorage.getSetting('personalization', {
            tone: 'default',
            customInstructions: '',
          }),
          window.HLabsStorage.getSetting('profile', { nickname: '', occupation: '', details: '' }),
          window.HLabsStorage.getSetting('memoryEnabled', true),
          window.HLabsStorage.getSetting('modelSettings', {
            disabledModels: [],
            customProviders: [],
          }),
          window.HLabsStorage.getSetting('webSearch', null),
          window.HLabsStorage.getSetting('usageStats', {}),
          window.HLabsStorage.getSetting('customPrices', {}),
          window.HLabsStorage.getSetting('promptLibrary', { prompts: [] }),
        ]).then(
          ([
            personalization,
            profile,
            memoryEnabled,
            modelSettings,
            webSearch,
            usageStats,
            customPrices,
            promptLibrary,
          ]) => ({
            personalization,
            profile,
            memoryEnabled,
            modelSettings,
            webSearch,
            usageStats,
            customPrices,
            promptLibrary,
          })
        );
    const memoriesPromise = window.HLabsStorage.listMemories();
    const kbDocsPromise = window.HLabsStorage.listKbDocs
      ? window.HLabsStorage.listKbDocs()
      : Promise.resolve([]);
    const kbEmbeddingPromise = window.HLabsStorage.getSetting('kb.embedding', null).catch(
      () => null
    );

    let headers = [];
    let headerLoadError = null;
    try {
      headers = await headersPromise;
      state.historyHasMore = headers.length === HISTORY_PAGE_SIZE;
      try {
        const total = window.HLabsStorage.countConversations
          ? await window.HLabsStorage.countConversations()
          : null;
        if (total != null && total > headers.length)
          state.historyTotalHint = t('app.historyLoadedOf', { n: headers.length, total });
        else state.historyTotalHint = null;
      } catch {
        state.historyTotalHint = null;
      }
    } catch (e) {
      console.warn('listConversationHeaders failed, fallback to listConversations', e);
      headerLoadError = e;
      try {
        const fallback = await window.HLabsStorage.listConversations(null, HISTORY_PAGE_SIZE, 0);
        // 降级时 headers 仍需映射为轻量结构，避免后续渲染假设
        headers = fallback.map((c) => ({
          id: c.id,
          title: c.title,
          updatedAt: c.updatedAt,
          createdAt: c.createdAt,
          projectId: c.projectId,
          messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
          messages: c.messages,
        }));
        state.historyHasMore = fallback.length === HISTORY_PAGE_SIZE;
        headerLoadError = null;
      } catch (e2) {
        console.warn('fallback listConversations also failed', e2);
        headers = [];
        headerLoadError = e2;
      }
    }
    state.historyLoading = false;
    if (headerLoadError) {
      state.historyError = headerLoadError.message || '历史加载失败';
      state.conversations = [];
    } else {
      state.historyError = null;
      state.conversations = headers;
    }
    invalidateConvIndex();
    renderHistory();
    // 后台补全 active 全量与设置，不阻塞首屏
    const [settings, memories, activeFull, kbDocs, kbEmbedding] = await Promise.all([
      settingsPromise,
      memoriesPromise,
      storageState.activeConversationId
        ? window.HLabsStorage.getConversation(storageState.activeConversationId).catch(() => null)
        : Promise.resolve(null),
      kbDocsPromise,
      kbEmbeddingPromise,
    ]);
    if (activeFull) {
      const idx = state.conversations.findIndex((c) => c.id === activeFull.id);
      if (idx >= 0) state.conversations[idx] = activeFull;
      else state.conversations.unshift(activeFull);
      invalidateConvIndex();
      renderHistory();
    }
    invalidateConvIndex();
    // Projects (= folders): init() already returns the persisted rows and the
    // last active folder. The previous code hard-coded the default here, so a
    // user's folder choice could never survive a reload.
    state.projects = Array.isArray(storageState.projects) ? storageState.projects : [];
    state.activeProjectId =
      storageState.activeProjectId &&
      state.projects.some((project) => project.id === storageState.activeProjectId)
        ? storageState.activeProjectId
        : DEFAULT_PROJECT_ID;
    renderProjectBar();
    adoptSettings(settings);
    state.memories = memories;
    state.kbDocs = Array.isArray(kbDocs) ? kbDocs : [];
    // Crash recovery: docs stuck in 'indexing' can never resume — flip them to
    // 'error' (storage-side) so they can be deleted or re-indexed instead of
    // permanently blocking the picker.
    if (window.HLabsStorage.normalizeInterruptedKbDocs) {
      const fixed = await window.HLabsStorage.normalizeInterruptedKbDocs().catch(() => 0);
      if (fixed > 0) {
        state.kbDocs = state.kbDocs.map((d) =>
          d.status === 'indexing' ? { ...d, status: 'error', error: 'indexing interrupted' } : d
        );
        refreshKnowledgeUi();
      }
    }
    state.kbEmbedding = kbEmbedding && kbEmbedding.providerId ? kbEmbedding : null;
    // Sidebar badge for the project-scoped knowledge base.
    window.HLabsKbUi.updateKbCount();
    // KB documents are known only now, so the context-mode pill can finally
    // decide whether this conversation has anything to switch between.
    renderKbModeToggle();
    state.appMode = 'chat';
    state.activeId = storageState.activeConversationId;
    state.storageReady = true;
    state.persistentStorage = storageState.persistentStorage ?? null;
    // 跨版本（网页版 ⇄ 桌面版）Chat 数据同步：共享存储拉取/推送。
    try {
      window.HLabsSync?.start?.();
    } catch (err) {
      console.warn('[HLabsSync] start failed', err);
    }
    if (storageState.migration?.migrated) {
      showToast(`${window.HLabsUtils.t('app.migrated', { n: storageState.migration.count })}`);
    }
    await loadModels();
    void enrichConfiguredModels();
    void loadModelPrices();
    document.dispatchEvent(new CustomEvent('hlabs:model-change'));
    dom.inputContent.setAttribute('contenteditable', 'true');
    dom.inputContent.removeAttribute('aria-disabled');
    dom.inputContent.setAttribute('placeholder', t('app.inputPlaceholder'));
    // Chat defaults first, then route may restore Work and override appMode.
    await setAppMode();
    await handleRoute();
    // If route restored Work after setAppMode, keep top bar in sync.
    updateTopBar();

    // Refresh view when switching back from work mode
    document.addEventListener('app:refresh-view', () => {
      if (state.appMode === 'chat') {
        applyLayout(getConv() ? 'chat' : 'welcome');
        renderMessages();
        renderHistory();
        scrollBottom(true);
      }
    });

    document
      .getElementById('search-results-close')
      ?.addEventListener('click', closeSearchResultsDrawer);
    document
      .getElementById('search-results-backdrop')
      ?.addEventListener('click', closeSearchResultsDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSearchResultsDrawer();
    });

    window.addEventListener('popstate', handleRoute);

    // Restore last active conversation if at root path
    if (location.pathname === '/' && state.activeId) {
      const conv = state.conversations.find((c) => c.id === state.activeId);
      if (conv) {
        navigateTo('/c/' + state.activeId);
      }
    }

    initChipStates();

    // Sidebar: restore collapsed state
    if (localStorage.getItem('hlabs_sidebar_collapsed') === '1') {
      dom.sidebar.classList.add('collapsed');
    }
    // Enable transitions after initial state is locked (prevents flash on load)
    requestAnimationFrame(() => {
      dom.sidebar.classList.add('animated');
    });
    // 移动端侧栏遮罩：侧栏可见即显示，点遮罩/Escape 收回（桌面端 hidden 无副作用）
    const sidebarScrim = document.getElementById('sidebar-scrim');
    const syncSidebarScrim = () => {
      if (!sidebarScrim) return;
      const open = !dom.sidebar.classList.contains('collapsed');
      const mobile = window.matchMedia('(max-width: 768px)').matches;
      sidebarScrim.hidden = !mobile || !open;
      sidebarScrim.classList.toggle('is-visible', mobile && open);
    };
    sidebarScrim?.addEventListener('click', () => {
      dom.sidebar.classList.add('collapsed');
      localStorage.setItem('hlabs_sidebar_collapsed', '1');
      syncSidebarScrim();
      updateNavPosition();
    });
    window.addEventListener('resize', syncSidebarScrim);
    dom.sidebarToggle.addEventListener('click', () => {
      dom.sidebar.classList.toggle('collapsed');
      localStorage.setItem(
        'hlabs_sidebar_collapsed',
        dom.sidebar.classList.contains('collapsed') ? '1' : '0'
      );
      syncSidebarScrim();
      updateNavPosition();
    });
    syncSidebarScrim();

    // Update floating nav position based on sidebar state
    function updateNavPosition() {
      const nav = document.querySelector('.nav-float');
      if (!nav) return;
      const collapsed = dom.sidebar.classList.contains('collapsed');
      nav.style.left = collapsed ? '16px' : '300px';
      nav.style.display = collapsed ? 'flex' : 'none';
    }
    // Run on init
    updateNavPosition();

    // New chat
    dom.newChatBtn.addEventListener('click', () => void startNewSession());

    // Knowledge base: switches the main area to the library page (same route the
    // sidebar entry and the settings jumps use).
    dom.kbTrigger?.addEventListener('click', () => {
      navigateTo('/library');
    });

    // Project (= folder) switcher. The trailing "__new__" entry turns the select
    // into a create affordance without a second control.
    if (dom.projectSelect) {
      dom.projectSelect.addEventListener('change', () => {
        const value = dom.projectSelect.value;
        if (value === '__new__') {
          // Revert immediately: the select must never sit on the action entry
          // while the create runs (or after it is cancelled).
          dom.projectSelect.value = state.activeProjectId;
          void createProject();
          return;
        }
        void switchProject(value);
      });
    }
    if (dom.projectSettingsBtn) {
      dom.projectSettingsBtn.addEventListener('click', () => openSettingsModal('projects'));
    }

    // Welcome-screen mode segmented control — delegates to the top mode
    // capsule so all locking / DeepSeek-Harness logic stays in one place.
    document.addEventListener('click', (e) => {
      const item = e.target.closest?.('.welcome-mode-item');
      if (!item) return;
      document
        .querySelector(`#mode-capsule .mode-capsule-item[data-mode="${item.dataset.mode}"]`)
        ?.click();
    });

    // 首启向导：预设供应商卡片 → 打开模型设置并预填
    document.addEventListener('click', (e) => {
      const presetItem = e.target.closest?.('.setup-preset-item');
      if (!presetItem) return;
      startSetupWithPreset(presetItem.dataset.preset);
    });

    // Floating nav buttons
    document.getElementById('nav-toggle')?.addEventListener('click', () => {
      dom.sidebar.classList.toggle('collapsed');
      localStorage.setItem(
        'hlabs_sidebar_collapsed',
        dom.sidebar.classList.contains('collapsed') ? '1' : '0'
      );
      syncSidebarScrim();
      updateNavPosition();
    });
    document
      .getElementById('nav-new-chat')
      ?.addEventListener('click', () => void startNewSession());

    // Search modal
    const searchModal = document.getElementById('search-modal');
    const searchModalInput = document.getElementById('search-modal-input');
    const searchModalResults = document.getElementById('search-modal-results');
    const searchModalClose = document.querySelector('.search-modal-close');

    // The markup declares role="dialog" aria-modal="true". That is only honest if
    // the modal actually holds focus: the settings modal traps Tab, makes the
    // background inert and restores focus on close, while the search modal did
    // none of it — Tab walked straight out into the page behind, and Escape did
    // nothing. `var` (not const/let) so the listener added below is safe to
    // install before the helpers are initialised further down.
    var searchModalReturnFocus = null;

    function openSearchModal() {
      if (!searchModal) return;
      searchModalReturnFocus = document.activeElement;
      searchModal.style.display = 'flex';
      setModalBackgroundInert(searchModal, true);
      searchModalInput.value = '';
      searchModalInput.focus();
      renderSearchResults('');
    }

    function closeSearchModal() {
      if (!searchModal) return;
      searchModal.style.display = 'none';
      setModalBackgroundInert(searchModal, false);
      // Return focus where the user left it; without this, closing drops focus
      // to <body> and the next Tab restarts from the top of the page.
      if (searchModalReturnFocus && document.contains(searchModalReturnFocus)) {
        searchModalReturnFocus.focus();
      }
      searchModalReturnFocus = null;
    }

    function messageText(m) {
      if (!m) return '';
      return typeof m.content === 'string' ? m.content : '';
    }
    function snippetAround(text, q) {
      const lower = text.toLowerCase();
      const i = lower.indexOf(q);
      if (i < 0) return text.replace(/\n/g, ' ').trim().slice(0, 60);
      const start = Math.max(0, i - 20);
      return (start > 0 ? '…' : '') + text.slice(start, start + 80).replace(/\n/g, ' ');
    }
    // 搜索防抖的异步代次，避免旧的慢查询覆盖新的快查询
    let searchSeq = 0;
    // 正在跑的那次正文扫描。`searchSeq` 只丢弃过期结果，不回滚扫描本身 —— 一个
    // 没有命中的词要走满 MAX_SEARCH_SCANNED_ROWS（50k 行，实测 24k 行 ≈1s）并且
    // 阻塞主线程，于是每次按键都会在还没结束的扫描上再叠一次。用 signal 真正停掉。
    let searchScanAbort = null;
    /**
     * Query parsing lives in /js/search-query.js so its edge cases (empty
     * `folder:`, unterminated quotes, a second directive) are unit-tested.
     */
    const searchQuery = window.HLabsSearchQuery || {
      parse: (raw) => ({ term: String(raw || '').trim(), folderTerm: '' }),
      folderMatches: () => true,
    };

    /** Conversations whose folder matches the `folder:` term (empty = all). */
    function projectScopeIds(folderTerm) {
      if (!folderTerm) return null;
      const ids = state.projects
        .filter((project) => searchQuery.folderMatches(projectLabel(project), folderTerm))
        .map((project) => project.id);
      // An unknown folder must return nothing rather than silently searching
      // everything — a filter that quietly does nothing is worse than no filter.
      return ids.length ? new Set(ids) : new Set(['__no_such_folder__']);
    }

    /**
     * Cross-conversation search: titles from the loaded headers, message bodies
     * from the storage-side index (`searchMessages`).
     *
     * The old implementation scanned only the conversations already in memory and
     * then pulled up to 20 full records to look inside — so anything past the
     * first page, and anything beyond those 20, was invisible. The index makes
     * the whole corpus searchable without reading image payloads.
     */
    function renderSearchResults(query) {
      if (!searchModalResults) return;
      const { term, folderTerm } = searchQuery.parse(query);
      const q = term.toLowerCase();
      const scope = projectScopeIds(folderTerm);
      const seq = ++searchSeq;

      const inScope = (conversation) =>
        !scope || scope.has(conversation.projectId || DEFAULT_PROJECT_ID);

      // Titles come from the loaded headers (instant); message bodies arrive from
      // the storage index below.
      const titleHits = state.conversations
        .filter(inScope)
        .filter((c) => (q ? (c.title || '').toLowerCase().includes(q) : true))
        .map((c) => ({
          c,
          titleHit: Boolean(q),
          contentHit: '',
          updated: c.updatedAt || c.createdAt || 0,
        }));

      const renderList = (list, searching) => {
        if (list.length === 0) {
          searchModalResults.innerHTML = `<div class="search-empty">${
            searching ? t('app.noSearchResults') : t('app.searchHistoryHint')
          }</div>`;
          return;
        }
        searchModalResults.innerHTML = list
          .map(({ c, contentHit }) => {
            const preview = contentHit
              ? snippetAround(contentHit, q)
              : messageText((c.messages || [])[0])
                  .replace(/\n/g, ' ')
                  .trim()
                  .slice(0, 60);
            const time = c.updatedAt || c.createdAt ? formatTime(c.updatedAt || c.createdAt) : '';
            const isActive = c.id === state.activeId;
            const projectId = c.projectId || DEFAULT_PROJECT_ID;
            const folder = state.projects.find((project) => project.id === projectId);
            const folderBadge =
              state.projects.length > 1 && folder
                ? `<span class="search-result-folder">${escapeHtml(projectLabel(folder))}</span>`
                : '';
            return `<div class="search-result-item${isActive ? ' active' : ''}" data-id="${escapeAttr(c.id)}" data-project="${escapeAttr(projectId)}" role="button" tabindex="0" aria-label="${window.HLabsUtils.t('app.openConv', { title: escapeAttr(c.title) })}">
		          <div class="search-result-icon">
		            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
		              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
		            </svg>
		          </div>
		          <div class="search-result-info">
		            <div class="search-result-title">${escapeHtml(c.title)}${folderBadge}</div>
		            <div class="search-result-preview">${escapeHtml(preview)}</div>
		          </div>
		          <div class="search-result-time">${time}</div>
		        </div>`;
          })
          .join('');
      };

      if (!q) {
        // No term: list recent conversations. `state.conversations` only holds
        // the folder currently open in the sidebar, so a `folder:` scope has to
        // ask storage — otherwise `folder:其它` would always look empty.
        if (scope && scope.size === 1) {
          window.HLabsStorage.listConversationHeaders([...scope][0], 20, 0)
            .then((headers) => {
              if (seq !== searchSeq) return;
              renderList(
                headers.map((c) => ({
                  c,
                  titleHit: false,
                  contentHit: '',
                  updated: c.updatedAt || c.createdAt || 0,
                })),
                false
              );
            })
            .catch(() => {
              /* leave the previous list in place; the term path still works */
            });
          return;
        }
        const recent = state.conversations
          .slice()
          .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
          .slice(0, 20)
          .map((c) => ({
            c,
            titleHit: false,
            contentHit: '',
            updated: c.updatedAt || c.createdAt || 0,
          }));
        renderList(recent, false);
        return;
      }

      // Message-body hits arrive asynchronously from the index.
      const byId = new Map(titleHits.map((hit) => [hit.c.id, hit]));
      renderList([...byId.values()], true);
      if (!window.HLabsStorage?.searchMessages) return;

      const projectId = scope && scope.size === 1 ? [...scope][0] : null;
      searchScanAbort?.abort();
      searchScanAbort = typeof AbortController === 'function' ? new AbortController() : null;
      window.HLabsStorage.searchMessages(q, {
        projectId,
        limit: 40,
        perConversation: 2,
        signal: searchScanAbort?.signal,
      })
        .then((matches) => {
          if (seq !== searchSeq) return;
          const bodyHits = [];
          for (const match of matches) {
            const header = state.conversations.find((c) => c.id === match.conversationId) ||
              // Not on the loaded page (another folder, or past the history page
              // size): the index row carries enough to render it, and handleRoute
              // loads the full record by id when it is opened.
              {
                id: match.conversationId,
                projectId: match.projectId,
                title: match.title || t('store.newConversationTitle'),
                updatedAt: match.updatedAt,
              };
            if (!inScope(header)) continue;
            const existing = byId.get(match.conversationId);
            const hitText = match.hits?.[0]?.text || '';
            if (existing) {
              if (!existing.contentHit) existing.contentHit = hitText;
              continue;
            }
            const entry = {
              c: header,
              titleHit: false,
              contentHit: hitText,
              updated: match.updatedAt || header.updatedAt || 0,
            };
            byId.set(match.conversationId, entry);
            bodyHits.push(entry);
          }
          renderList([...byId.values()], true);
        })
        .catch((err) => {
          if (seq !== searchSeq) return;
          console.warn('message search failed', err);
        });
    }

    /**
     * Open a search hit, switching folders first when the hit lives elsewhere.
     *
     * Without the switch the user lands in a conversation the (folder-filtered)
     * sidebar does not list, and the next "new chat" would go to the wrong
     * folder — the hit would look like it came from nowhere.
     */
    async function openSearchHit(id, projectId) {
      if (id) {
        if (projectId && projectId !== state.activeProjectId) {
          state.activeProjectId = projectId;
          await window.HLabsStorage.setSetting('activeProjectId', projectId).catch(() => {});
          renderProjectBar();
          await refreshHistory();
        }
        switchConv(id);
      }
      closeSearchModal();
    }

    if (!searchModalResults._delegated) {
      searchModalResults._delegated = true;
      searchModalResults.addEventListener('click', (e) => {
        const el = e.target.closest('.search-result-item');
        if (!el?.dataset.id) return;
        void openSearchHit(el.dataset.id, el.dataset.project);
      });
      searchModalResults.addEventListener('keydown', (e) => {
        const items = [...searchModalResults.querySelectorAll('.search-result-item')];
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const dir = e.key === 'ArrowDown' ? 1 : -1;
          const next =
            idx === -1
              ? dir > 0
                ? 0
                : items.length - 1
              : (idx + dir + items.length) % items.length;
          items[next].focus();
        } else if ((e.key === 'Enter' || e.key === ' ') && idx !== -1) {
          e.preventDefault();
          void openSearchHit(items[idx].dataset.id, items[idx].dataset.project);
        }
      });
    }

    // Search trigger → open modal
    dom.searchTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      openSearchModal();
    });

    // Modal input → real-time filter
    let searchDebounce = null;
    searchModalInput.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => renderSearchResults(searchModalInput.value), 150);
    });

    // Close: X button
    searchModalClose.addEventListener('click', closeSearchModal);

    // Close: overlay click
    searchModal.addEventListener('click', (e) => {
      if (e.target === searchModal) closeSearchModal();
    });

    // Close: Escape — listens on the overlay, not just the input, so it also
    // works when focus has moved to the close button or a result row.
    searchModal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeSearchModal();
      }
    });

    // Contain Tab inside the dialog while it is open (role="dialog" aria-modal
    // promises this; without it Tab escapes into the still-visible page).
    searchModal.addEventListener('keydown', (e) => {
      if (searchModal.style.display === 'none') return;
      trapFocus(e, searchModal);
    });

    // Settings button (popover handled separately)
    dom.settingsBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSettingsModal();
    };
    window.addEventListener('hashchange', () => {
      if (location.hash !== '#settings') return;
      openSettingsModal();
      history.replaceState(null, '', location.pathname + location.search);
    });

    // Input keydown
    let composerIsComposing = false;
    function normalizeComposerEmpty() {
      const el = dom.inputContent;
      if (!el) return;
      if (!el.textContent.replace(/\u200B/g, '').trim()) el.innerHTML = '';
    }
    dom.inputContent.addEventListener('input', () => {
      normalizeComposerEmpty();
      updateSendBtn();
      updateSlashMenu();
      updateMentionMenu();
    });
    dom.inputContent.addEventListener('compositionstart', () => {
      composerIsComposing = true;
    });
    dom.inputContent.addEventListener('compositionend', () => {
      composerIsComposing = false;
    });
    dom.inputContent.addEventListener('blur', () => {
      composerIsComposing = false;
    });
    dom.inputContent.addEventListener('keydown', (e) => {
      // The `/` and `@` completion menus get first refusal on navigation keys.
      // Checked before the Enter-send branch so picking an item with Enter never
      // sends the half-typed `/command` or `@mention` instead. The IME guard is
      // shared with that branch: a CJK composition must never be read as a
      // selection.
      const composing = e.isComposing || composerIsComposing || e.keyCode === 229;
      if (!composing && e.key === 'Escape') {
        // One Escape closes whichever menu is open; both is the common case
        // right after switching triggers.
        const slashOpen = slashMenuElement() && !slashMenuElement().hidden;
        const mentionOpen = mentionMenuElement() && !mentionMenuElement().hidden;
        if (slashOpen || mentionOpen) {
          e.preventDefault();
          closeSlashMenu();
          closeMentionMenu();
          return;
        }
      }
      const menus = [
        {
          menu: slashMenuElement(),
          state: slashMenuState,
          move: moveSlashSelection,
          choose: chooseSlashItem,
        },
        {
          menu: mentionMenuElement(),
          state: mentionMenuState,
          move: moveMentionSelection,
          choose: chooseMentionItem,
        },
      ].filter((entry) => entry.menu && !entry.menu.hidden);
      if (!composing && menus.length) {
        const target = menus[menus.length - 1];
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          target.move(1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          target.move(-1);
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && target.state.items.length) {
          e.preventDefault();
          target.choose(target.state.active);
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        if (e.isComposing || composerIsComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (isActiveStreamLocked()) return; // 当前会话流式中 Enter 忽略
        if (!dom.sendBtn.disabled) doSend();
      }
    });

    // Send
    dom.sendBtn.addEventListener('click', () => {
      if (isActiveStreamLocked()) {
        stopStreaming();
        return;
      }
      doSend();
    });

    // Knowledge-base context mode (only visible when this conversation has docs).
    document.getElementById('kb-mode-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleKbContextMode();
    });
    renderKbModeToggle();

    // The plus opens the two-item menu again: attachments + deep research.
    // The old direct file-picker shortcut came back when the menu was left
    // with one row; the deep-research armed toggle needs the menu back.
    dom.toolsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openToolsMenu();
    });
    dom.toolsMenu?.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = e.target.closest('button');
      if (!item || item.disabled) return;
      if (item.id === 'tools-menu-attach') {
        closeComposerMenus();
        dom.fileInput.click();
        return;
      }
      if (item.id === 'tools-menu-research') {
        closeComposerMenus();
        toggleDeepResearchArmed();
      }
    });
    // Clicking the armed pill disarms it — a one-click undo, same as ChatGPT.
    dom.researchModeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDeepResearchArmed();
    });
    dom.searchToggleBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleWebSearchFromComposer();
    });
    renderSearchToggle();
    dom.fileInput.addEventListener('change', async (e) => {
      await handleFiles(e.target.files);
      e.target.value = '';
    });

    // Drag-drop
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer.files.length) {
        const files = Array.from(e.dataTransfer.files);
        void handleFiles(files);
      }
    });

    // Paste image / paste as plain text
    dom.inputContent.addEventListener('paste', (e) => {
      const clipboard = e.clipboardData;
      if (!clipboard) return;
      for (const item of clipboard.items) {
        if (item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) handleFiles([file]);
          return;
        }
      }
      // 富文本剪贴板会携带来源页的内联样式(如背景色),contenteditable
      // 默认原样嵌入;统一降级为纯文本,按行插入与 Shift+Enter 的 <br> 一致
      const text = clipboard.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      lines.forEach((line, i) => {
        if (i > 0) document.execCommand('insertLineBreak');
        if (line) document.execCommand('insertText', false, line);
      });
    });

    // Code button delegation (copy + download via Map ids)
    dom.messages.addEventListener('click', (e) => {
      const btn = e.target.closest('.code-btn');
      if (!btn) return;
      const code = codeBlocks.get(btn.dataset.codeId);
      if (code == null) return;
      if (btn.classList.contains('copy-code-btn')) {
        navigator.clipboard.writeText(code).then(() => showToast(t('app.codeCopied')));
      } else if (btn.classList.contains('download-code-btn')) {
        const lang = btn.dataset.lang || 'code';
        const blob = new Blob([code], { type: 'text/plain' });
        const url = trackObjectUrl(URL.createObjectURL(blob));
        const a = document.createElement('a');
        a.href = url;
        a.download = `code.${lang === 'code' ? 'txt' : lang}`;
        a.click();
        releaseObjectUrl(url);
      }
    });

    // Ctrl+K / Cmd+K → open search modal
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        openSearchModal();
      }
    });

    // Close popovers on outside click
    document.addEventListener('click', (e) => {
      if (e.target.closest?.('#settings-btn')) {
        openSettingsModal();
        return;
      }
      if (
        !e.target.closest?.('.composer-menu') &&
        !e.target.closest?.('#model-control-btn') &&
        !e.target.closest?.('#depth-control-btn') &&
        !e.target.closest?.('#tools-btn')
      )
        closeComposerMenus();
    });

    // Scroll tracking
    initScrollTracking();
    const flushOnHide = () => {
      // 同步刷盘，避免 50ms debounce 内刷新丢尾条。
      // (旧实现还在这里把最近 5 条会话 JSON 写进 sessionStorage 作"兜底备份"，
      //  但那个键全仓从未被读取——纯写入、零收益，且每次切标签页都要在主线程
      //  序列化含 base64 图片的会话数据。已删除。)
      persist({ immediate: true });
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushOnHide();
    });
    window.addEventListener('pagehide', () => {
      releaseAllObjectUrls();
      flushOnHide();
    });
    window.addEventListener('beforeunload', () => {
      // beforeunload 是刷新前最后可同步时机，立即刷盘
      try {
        persist({ immediate: true });
      } catch {
        /* ignore: best-effort, failure is non-fatal */
      }
    });

    // 主题偏好存在 localStorage（hlabs_theme），首帧由 theme-boot.js 解析。
    // 旧 build 曾在这里 removeItem('hlabs_theme')（V1 只有浅色）；深色模式
    // 落地后不再清除，改成把设置面板里的三态控件接上。
    initSettingsPopover();
    initThemeChoice();
    if (location.hash === '#settings') {
      openSettingsModal();
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  // ─── Model and thinking menus (separate buttons) ─────────────────

  function openModeMenu(view, triggerBtn) {
    if (!dom.modeControlMenu || !triggerBtn) return;
    const alreadyOpen = !dom.modeControlMenu.hidden && dom.modeControlMenu.dataset.view === view;
    closeComposerMenus();
    if (alreadyOpen) return;
    renderModeControlMenu(view);
    dom.modeControlMenu.hidden = false;
    triggerBtn.setAttribute('aria-expanded', 'true');
    // Position menu centered above the trigger button
    const wrapper = dom.modeControlMenu.closest('.input-wrapper');
    if (wrapper) {
      const wrapperRect = wrapper.getBoundingClientRect();
      const btnRect = triggerBtn.getBoundingClientRect();
      const menuWidth = dom.modeControlMenu.offsetWidth || 240;
      const btnCenter = btnRect.left + btnRect.width / 2;
      const menuLeft = btnCenter - menuWidth / 2;
      dom.modeControlMenu.style.right = 'auto';
      dom.modeControlMenu.style.left = Math.max(8, menuLeft - wrapperRect.left) + 'px';
    }
  }

  function initModelSelector() {
    if (!dom.modeControlMenu || dom.modeControlMenu.dataset.ready === '1') return;
    dom.modeControlMenu.dataset.ready = '1';

    if (dom.modeControlBtn) {
      dom.modeControlBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openModeMenu('model', dom.modeControlBtn);
      });
    }
    if (dom.depthControlBtn) {
      dom.depthControlBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openModeMenu('depth', dom.depthControlBtn);
      });
    }

    dom.modeControlMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const opt = e.target.closest('button');
      if (!opt) return;
      if (opt.dataset.action === 'open-settings') {
        closeComposerMenus();
        openSettingsModal('models');
        return;
      }
      if (opt.dataset.section) {
        renderModeControlMenu(opt.dataset.section);
        return;
      }
      if (opt.dataset.depth) {
        if (!allowedDepths().includes(opt.dataset.depth)) return;
        state.thinkingDepth = opt.dataset.depth;
        localStorage.setItem(`hlabs_thinking_${state.appMode}`, state.thinkingDepth);
        updateChipStates();
        closeComposerMenus();
        return;
      }
      const model = opt.dataset.model;
      const meta = state.modelList.find((item) => item.id === model);
      if (meta?.available === false) {
        showToast(t('app.noApiKey'));
        return;
      }
      if (model && model !== state.model) {
        state.model = model;
        state.thinkingDepth = normalizeDepthForModel(model, state.thinkingDepth);
        localStorage.setItem('hlabs_model', model);
        localStorage.setItem(`hlabs_thinking_${state.appMode}`, state.thinkingDepth);
        updateModelDependentUI();
      }
      closeComposerMenus();
    });
    updateChipStates();
  }

  // The model catalog is entirely client-side: user-configured custom providers.
  function loadModels() {
    state._baseModelList = [];
    state.modelList = [];
    applyModelSettings();
    const firstAvail = state.modelList.find((m) => m.available !== false) || null;
    // Restore the user's last-selected model across refreshes when it still exists.
    const saved = localStorage.getItem('hlabs_model');
    const savedAvail = state.modelList.find((m) => m.id === saved && m.available !== false) || null;
    state.model = savedAvail ? savedAvail.id : firstAvail ? firstAvail.id : null;
    if (state.model) localStorage.setItem('hlabs_model', state.model);
    initModelSelector();
    updateModelDependentUI();
    return Promise.resolve();
  }

  // Apply localStorage modelSettings to modelList: drop disabled, add custom provider models
  function applyModelSettings() {
    if (!Array.isArray(state.modelList)) return;
    const settings = getModelSettings();
    state.modelList = state.modelList.filter((m) => !settings.disabledModels.includes(m.id));
    if (Array.isArray(settings.customProviders)) {
      for (const provider of settings.customProviders) {
        if (settings.disabledModels.includes(provider.id)) continue;
        if (!Array.isArray(provider.models)) continue;
        for (const m of provider.models) {
          if (settings.disabledModels.includes(m.id)) continue;
          state.modelList.push({
            id: m.id,
            displayName: m.displayName || m.id,
            provider: provider.name,
            category: 'Chat',
            contextLength: m.contextLength || '64K',
            price: t('app.priceCustom'),
            capabilities: [t('app.conversations')],
            // Catalog `thinking: false` is the only hard off. Otherwise the
            // backend drops reasoning_effort when a provider rejects it, and
            // thinkingLevels (when present) replaces the generic depth menu.
            thinking: m.thinking !== false,
            icon: '🔌',
            available: true,
            custom: true,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
            apiFormat: provider.apiFormat,
            ...(Array.isArray(m.inputTypes) ? { inputTypes: m.inputTypes } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
            ...(Array.isArray(m.thinkingLevels) && m.thinkingLevels.length
              ? { thinkingLevels: m.thinkingLevels }
              : {}),
          });
        }
      }
    }
  }

  // Translate static markup baked into index.html (data-i18n attributes).
  window.HLabsUtils.applyStaticI18n(document);

  init().catch((error) => {
    console.error(error);
    state.storageReady = false;
    state.historyLoading = false;
    const msg = error?.message || t('app.indexeddbFailed');
    const isBlocked = /blocked by another tab/i.test(msg);
    state.historyError = isBlocked ? t('app.upgradeBlockedHint') : msg;
    renderHistory();
    dom.inputContent.setAttribute('contenteditable', 'false');
    dom.inputContent.setAttribute('placeholder', t('app.storageInitFailed'));
    const retryBtn = isBlocked
      ? `<button type="button" id="storage-retry-btn" style="margin-top:12px;padding:8px 14px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);cursor:pointer">${t('app.retryShort')}</button>`
      : '';
    const hint = isBlocked
      ? '<p style="color:var(--text-muted);margin-top:8px;font-size:13px">提示：关闭所有 ' +
        location.host +
        ' 标签，仅保留一个后刷新</p>'
      : `<p style="color:var(--text-muted);margin-top:8px;font-size:13px">${t('app.storageRetryHint')}</p>`;
    dom.messages.innerHTML = `<div class="welcome"><h1>${t('app.cannotLoad')}</h1><p style="color:var(--text-muted);margin-top:8px">${escapeHtml(msg)}</p>${hint}${retryBtn}</div>`;
    document
      .getElementById('storage-retry-btn')
      ?.addEventListener('click', () => location.reload());
    showToast(isBlocked ? t('app.closeOtherTabsThenRetry') : t('app.initFailedRetry'));
  });
})();

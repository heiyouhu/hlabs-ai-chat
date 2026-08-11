/* ─── HLabs Chat Application ─── */
(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════════════
  //  STATE
  // ═══════════════════════════════════════════════════════════════════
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
    activeRuns: new Map(),
    personalization: { tone: 'default', customInstructions: '' },
    profile: { nickname: '', occupation: '', details: '' },
    memories: [],
    memoryEnabled: true,
    appMode: 'chat',
    modelSettings: { disabledModels: [], customProviders: [] },
    agentSettings: { permissionMode: 'ask' },
    selectedProviderId: null,
  };

  // Expose state and toast for the agent mode module
  window.__appState = state;
  window.__toast = (msg) => showToast(msg);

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
    newChatBtn: $('#new-chat-btn'),
    settingsBtn: $('#settings-btn'),
    messages: $('#messages'),
    messagesContainer: $('#messages-container'),
    inputContent: $('#input-content'),
    sendBtn: $('#send-btn'),
    toolsBtn: $('#tools-btn'),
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
  let codeBlockSeq = 0;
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
    codeBlockSeq = 0;
  }

  function trackObjectUrl(url) {
    objectUrls.add(url);
    return url;
  }

  function releaseObjectUrl(url) {
    if (!url) return;
    objectUrls.delete(url);
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }

  function releaseAllObjectUrls() {
    for (const url of [...objectUrls]) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    objectUrls.clear();
  }

  // ═══════════════════════════════════════════════════════════════════
  //  UTILITIES
  // ═══════════════════════════════════════════════════════════════════
  function uid() {
    // UUID v4 format
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

	  function truncate(text, max = 40) {
	    return text.replace(/\n/g, ' ').trim().slice(0, max) + (text.length > max ? '…' : '');
	  }

	  function generateTitle(text) {
	    if (!text || text === '(图片分析)') return '图片消息';
	    // Strip common question prefixes
	    let t = text.replace(/^(如何|怎么|怎样|为什么|什么是|有没有|帮我|请|推荐|介绍|解释|用).{0,6}[:：]?/, '').trim();
	    // If nothing meaningful left, use original
	    if (t.length < 2) t = text;
	    // Take up to 20 chars
	    return t.length > 20 ? t.slice(0, 20) + '…' : t;
	  }

  function escapeHtml(text) {
    const d = document.createElement('div');
    d.textContent = text;
    return d.innerHTML;
  }

  /** Escape text for use inside an HTML attribute value (quotes included). */
  function escapeAttr(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[ch]);
  }

  /** Remote access: attach the bearer token when one is configured. */
  function authHeaders() {
    const token = (localStorage.getItem('hlabs_agent_remote_token') || '').trim();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function timeOfDayGreeting() {
    const h = new Date().getHours();
    if (h < 5) return '夜深了，把剩下的交给 HLabs，先去休息';
    if (h < 11) return '早上好呀，交给我，你去冲杯咖啡';
    if (h < 14) return '中午好，把繁琐的留给 HLabs，安心去吃饭';
    if (h < 18) return '下午好呀，交给我，你去摸会儿鱼';
    if (h < 22) return '晚上好，HLabs 帮你把活儿收个尾';
    return '夜深了，把剩下的交给 HLabs，先去休息';
  }

  function safeExternalUrl(value, allowDataImage = false) {
    if (!value || typeof value !== 'string') return '';
    try {
      const url = new URL(value, location.origin);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
      if (allowDataImage && url.protocol === 'data:' && /^data:image\//i.test(value)) {
        return value;
      }
    } catch { /* invalid URL */ }
    return '';
  }

  // DOMPurify is vendored locally (vendor/purify.min.js). If it somehow fails
  // to load, fall back to plain-text escaping — never a hand-rolled sanitizer.
  function sanitizeMarkdownHtml(html) {
    if (window.DOMPurify) {
      return window.DOMPurify.sanitize(html, {
        USE_PROFILES: { html: true },
        ADD_TAGS: ['button'],
        ADD_ATTR: ['target', 'rel', 'data-code-id', 'data-lang', 'checked', 'disabled', 'start'],
      });
    }
    return escapeHtml(html);
  }

  function safeCodeLanguage(lang) {
    return String(lang || '').replace(/[^a-zA-Z0-9+#._-]/g, '').slice(0, 40);
  }

  // ═══════════════════════════════════════════════════════════════════
  //  MODE CAPSULE & LABEL
  // ═══════════════════════════════════════════════════════════════════

  /**
   * The Chat/Work capsule is only offered on welcome screens. Once a
   * conversation or agent task exists, it is replaced by a static mode label —
   * switching modes mid-conversation is done by starting a new session.
   */
  function workModeTopLabel() {
    if (state.appMode === 'code') return 'Code';
    const sub = window.__agent?.state?.workSubMode || 'agent';
    const clusterOn = !!window.__agent?.state?.clusterEnabled;
    if (sub === 'goal') return 'Work · Goal';
    if (sub === 'plan') return 'Work · Plan';
    return clusterOn ? 'Work · 集群' : 'Work · Agent';
  }

  function isAgentShellMode() {
    return state.appMode === 'work' || state.appMode === 'code';
  }

  function modeTopLabel() {
    if (state.appMode === 'code') return 'Code';
    if (state.appMode === 'work') return workModeTopLabel();
    return 'Chat';
  }

  function updateTopBar() {
    const capsule = document.getElementById('mode-capsule');
    const label = document.getElementById('mode-label');
    if (!capsule || !label) return;

    const inShell = isAgentShellMode();
    const conversationActive = inShell
      ? (window.__agent?.messages?.() || []).length > 0
      : state.mode === 'chat';

    if (conversationActive || state.isStreaming) {
      capsule.style.display = 'none';
      // Agent studio topbar replaces the floating mode label in Work/Code
      if (inShell) {
        label.style.display = 'none';
      } else {
        label.style.display = '';
        label.style.zIndex = '500';
        label.textContent = modeTopLabel();
      }
    } else {
      capsule.style.display = '';
      label.style.display = 'none';
    }
    window.__agent?.syncChrome?.();
  }

  /** Show/hide the mode capsule and top-center label based on streaming state. */
  function setStreamingMode(active) {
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
    state.mode = mode;
    updateTopBar();
  }

  function navigateTo(path) {
    history.pushState(null, '', path);
    handleRoute();
  }

  function handleRoute() {
    // Switching conversations mid-stream would orphan the active SSE request
    // (stale writes + wasted tokens) — abort it before changing context.
    if (state.isStreaming) stopStreaming();
    const path = location.pathname;
    const match = path.match(/^\/c\/([a-f0-9-]+)$/);

    if (match) {
      const id = match[1];
      const conv = state.conversations.find((c) => c.id === id);
      if (conv) {
        state.activeId = id;
        persist();
        // Restore Work/Code conversations into the agent UI
        if ((conv.appMode === 'work' || conv.appMode === 'code') && window.__agent) {
          state.appMode = conv.appMode;
          if (conv.appMode === 'code') {
            window.__agent.state.workSubMode = 'code';
            window.__agent.state.clusterEnabled = false;
          } else {
            if (conv.workSubMode) {
              window.__agent.state.workSubMode = conv.workSubMode;
            }
            if (typeof conv.clusterEnabled === 'boolean') {
              window.__agent.state.clusterEnabled = conv.clusterEnabled;
            } else {
              conv.clusterEnabled = !!window.__agent.state.clusterEnabled;
            }
          }
          window.__agent.setMessages(
            (conv.messages || []).filter((m) => m && m.role !== 'system')
          );
          window.__agent.switchMode?.(conv.appMode);
          window.__agent.renderWorkView?.();
          renderHistory();
          updateTopBar();
          scrollBottom(true);
          return;
        }
        state.appMode = 'chat';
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
          <h1>会话不存在</h1>
          <p style="color:var(--text-muted);margin-top:8px">该对话已被删除或链接无效</p>
        </div>`;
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
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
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
    let scrollTimer = null;
    dom.messagesContainer.addEventListener('scroll', () => {
      const el = dom.messagesContainer;
      const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      if (!isAtBottom && !state.isStreaming) {
        state.userScrolledUp = true;
      }
      if (isAtBottom) {
        state.userScrolledUp = false;
      }
      // Reset timer: after 3s of inactivity, resume auto-scroll
      if (state.isStreaming && state.userScrolledUp) {
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          state.userScrolledUp = false;
          scrollBottom(true);
        }, 3000);
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  MARKDOWN RENDER
  // ═══════════════════════════════════════════════════════════════════
  function renderMarkdown(text) {
    if (!text) return '';
    if (typeof marked !== 'undefined') {
      marked.setOptions({
        breaks: true,
        gfm: true,
      });
      const template = document.createElement('template');
      template.innerHTML = marked.parse(text);

      // Marked 15 no longer calls the legacy `highlight` option. Decorate
      // fenced blocks after parsing so highlighting and code actions remain
      // available across CDN upgrades.
      for (const codeEl of template.content.querySelectorAll('pre > code')) {
        const pre = codeEl.parentElement;
        if (!pre) continue;
        const code = codeEl.textContent || '';
        const languageClass = [...codeEl.classList].find((name) => name.startsWith('language-'));
        const safeLang = safeCodeLanguage(languageClass?.slice('language-'.length));
        const id = 'cb' + (++codeBlockSeq);
        rememberCodeBlock(id, code);

        if (typeof hljs !== 'undefined') {
          try {
            codeEl.innerHTML = hljs.highlight(code, { language: safeLang || 'plaintext' }).value;
          } catch {
            codeEl.textContent = code;
          }
        }
        codeEl.classList.add('hljs');

        const header = document.createElement('div');
        header.className = 'code-header';
        const langLabel = document.createElement('span');
        langLabel.className = 'code-lang';
        langLabel.textContent = safeLang || 'code';
        const actions = document.createElement('span');
        actions.className = 'code-actions';
        const copyButton = document.createElement('button');
        copyButton.className = 'code-btn copy-code-btn';
        copyButton.dataset.codeId = id;
        copyButton.title = '复制代码';
        copyButton.type = 'button';
        copyButton.textContent = '复制';
        const downloadButton = document.createElement('button');
        downloadButton.className = 'code-btn download-code-btn';
        downloadButton.dataset.codeId = id;
        downloadButton.dataset.lang = safeLang || 'code';
        downloadButton.title = '下载代码';
        downloadButton.type = 'button';
        downloadButton.textContent = '下载';
        actions.append(copyButton, downloadButton);
        header.append(langLabel, actions);
        pre.before(header);
      }

      return sanitizeMarkdownHtml(template.innerHTML);
    }
    return '<p>' + escapeHtml(text).replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';
  }

  // Throttle streaming markdown so long replies do not re-parse every token.
  function createThrottledMarkdownRenderer(getElement) {
    let pending = false;
    let frame = 0;
    let latest = '';
    let withCaret = false;

    function cancel() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      pending = false;
    }

    function renderNow(text, final = false) {
      const el = getElement();
      if (!el) return;
      el.innerHTML = renderMarkdown(text);
    }

    function update(text, opts = {}) {
      latest = text;
      withCaret = opts.caret !== false;
      if (pending) return;
      pending = true;
      frame = requestAnimationFrame(() => {
        pending = false;
        frame = 0;
        renderNow(withCaret ? latest + '▌' : latest);
      });
    }

    function flush(text) {
      cancel();
      if (text !== undefined) latest = text;
      renderNow(latest, true);
    }

    return { update, flush, cancel };
  }

  // ═══════════════════════════════════════════════════════════════════
  //  CONVERSATIONS
  // ═══════════════════════════════════════════════════════════════════
  function getConv() {
    return state.conversations.find((c) => c.id === state.activeId) || null;
  }

  let persistQueue = Promise.resolve();
  let persistTimer = null;
  function persist() {
    if (!state.storageReady || !window.HLabsStorage) return Promise.resolve();

    // Debounce: coalesce rapid persist calls into one
    if (persistTimer) clearTimeout(persistTimer);
    return new Promise((resolve) => {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        let conversations;
        try {
          conversations = state.conversations.map((conversation) => structuredClone(conversation));
        } catch (err) {
          console.error('persist: structuredClone failed', err);
          showToast('本地数据保存失败');
          resolve();
          return;
        }
        const activeId = state.activeId;
        const activeProjectId = state.activeProjectId;
        persistQueue = persistQueue.then(async () => {
          await Promise.all(conversations.map((conversation) => window.HLabsStorage.saveConversation(conversation)));
          await window.HLabsStorage.setSetting('activeConversationId', activeId);
          await window.HLabsStorage.setSetting('activeProjectId', activeProjectId);
        }).catch((error) => {
          console.error(error);
          showToast('本地数据保存失败');
        });
        resolve(persistQueue);
      }, 50); // 50ms debounce
    });
  }

  function newConv() {
    const now = Date.now();
    const c = {
      id: uid(),
      projectId: state.activeProjectId,
      title: '新对话',
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    state.conversations.unshift(c);
    state.activeId = c.id;
    persist();
    return c;
  }

  function switchConv(id) {
    state.activeId = id;
    persist();
    navigateTo('/c/' + id);
  }
  window.__switchConv = switchConv;

  async function startNewSession() {
    // In Work/Code mode, "new" resets the agent task back to its welcome view
    if (state.appMode === 'work' || state.appMode === 'code') {
      window.__agent?.newTask?.();
      state.activeId = null;
      await window.HLabsStorage.setSetting('activeConversationId', null);
      if (location.pathname !== '/') history.pushState(null, '', '/');
      renderHistory();
      updateTopBar();
      updateSendBtn();
      return;
    }
    state.activeId = null;
    await window.HLabsStorage.setSetting('activeConversationId', null);
    if (location.pathname !== '/') history.pushState(null, '', '/');
    applyLayout('welcome');
    renderHistory();
    renderMessages();
    updateSendBtn();
  }

  async function deleteConv(id) {
    // Deleting the active conversation mid-stream orphans the SSE request.
    if (state.isStreaming) stopStreaming();
    const wasActive = state.activeId === id;
    await persistQueue;
    await window.HLabsStorage.deleteConversation(id);
    state.conversations = state.conversations.filter((c) => c.id !== id);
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
    if (!conv || conv.messages.length < 2) return;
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
    conv.messages = conv.messages.slice(0, idx + 1);
    persist();
    renderMessages();
    doSend(undefined, { reuseLastUser: true });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  RENDER
  // ═══════════════════════════════════════════════════════════════════
  function groupConversationsByDate(convs) {
    const now = Date.now();
    const oneDay = 86400000;
    const today = [], yesterday = [], last7Days = [], earlier = [];
    for (const c of convs) {
      const ts = c.createdAt || 0;
      const age = now - ts;
      if (age < oneDay) today.push(c);
      else if (age < 2 * oneDay) yesterday.push(c);
      else if (age < 7 * oneDay) last7Days.push(c);
      else earlier.push(c);
    }
    return [
      { label: '今天', items: today },
      { label: '昨天', items: yesterday },
      { label: '7 天内', items: last7Days },
      { label: '更早', items: earlier },
    ];
  }

  function renderHistory() {
    dom.historyList.innerHTML = '';

    if (state.conversations.length === 0) return;

    const sectionLabel = document.createElement('div');
    sectionLabel.className = 'history-group-label';
    sectionLabel.textContent = '对话';
    dom.historyList.appendChild(sectionLabel);

    const groups = groupConversationsByDate(state.conversations);
    for (const group of groups) {
      if (group.items.length === 0) continue;
      const groupDiv = document.createElement('div');
      groupDiv.className = 'history-group';
      const label = document.createElement('div');
      label.className = 'history-group-date';
      label.textContent = group.label;
      groupDiv.appendChild(label);

      for (const conv of [...group.items].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))) {
        const el = document.createElement('div');
        el.className = 'history-item' + (conv.id === state.activeId ? ' active' : '');
        el.dataset.id = conv.id;
        el.innerHTML = `
          <span class="history-title">${escapeHtml(conv.title)}</span>
          <span class="history-actions">
            <button class="history-action-btn rename-btn" title="重命名">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
            </button>
            <button class="history-action-btn danger delete-btn" title="删除">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
              </svg>
            </button>
          </span>`;
        const titleSpan = el.querySelector('.history-title');
        titleSpan.addEventListener('click', () => { switchConv(conv.id); });
        titleSpan.addEventListener('dblclick', (e) => { e.stopPropagation(); startRename(conv, titleSpan); });
        el.querySelector('.rename-btn').addEventListener('click', (e) => { e.stopPropagation(); startRename(conv, titleSpan); });
        el.querySelector('.delete-btn').addEventListener('click', (e) => { e.stopPropagation(); deleteConv(conv.id); });
        groupDiv.appendChild(el);
      }
      dom.historyList.appendChild(groupDiv);
    }
  }

  function startRename(c, titleSpan) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'history-search';
    input.value = c.title;
    input.style.margin = '0';
    input.style.padding = '4px 8px';
    input.style.fontSize = '13px';
    titleSpan.replaceWith(input);
    input.focus();
    input.select();
    const finishRename = () => {
      const newTitle = input.value.trim() || c.title;
      c.title = newTitle;
      persist();
      renderHistory();
    };
    input.addEventListener('blur', finishRename);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
      if (ev.key === 'Escape') { renderHistory(); }
    });
  }

  function renderMessages() {
    clearCodeBlocks();
    const conv = getConv();
    dom.messages.innerHTML = '';

    if (!conv || conv.messages.length === 0) {
      dom.messages.innerHTML = `
        <div class="welcome">
          <div class="welcome-logo"><img src="/assets/logo.png" alt="HLabs" /></div>
          <h1>有什么我可以帮助你的？</h1>
        </div>
      `;
      return;
    }

    for (const msg of conv.messages) {
      appendMsg(msg);
    }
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
          status.textContent = img.unavailable || !src ? '图片不可用' : '图片已上传';
          p.appendChild(status);
          inner.appendChild(p);
        }
      }
      if (msg.attachments?.length) {
        const files = document.createElement('div');
        files.className = 'message-file-list';
        files.innerHTML = msg.attachments.map((file) => `<span>▤ ${escapeHtml(file.name)}${file.truncated ? ' · 已截断' : ''}</span>`).join('');
        inner.appendChild(files);
      }
      if (msg.content) {
        const t = document.createElement('div');
        t.textContent = msg.content;
        inner.appendChild(t);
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
            <button class="action-btn copy-btn" title="复制">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
              </svg>
              <span class="action-label">复制</span>
            </button>
            <button class="action-btn retry-btn" title="重新生成">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
              </svg>
              <span class="action-label">重新生成</span>
            </button>
          </div>
        </div>
      `;
      const contentDiv = div.querySelector('.message-content');

      if (msg.modelId) {
        const meta = document.createElement('div');
        meta.className = 'single-run-meta';
        meta.innerHTML = `<strong>${escapeHtml(modelName(msg.modelId))}</strong><span>${escapeHtml(runStatusLabels[msg.status || 'completed'])}</span><span>${escapeHtml(formatDuration(msg.durationMs))}</span>`;
        div.querySelector('.message-body').prepend(meta);
      }

      // Unified thinking + web-search process timeline
      if (msg.thinking || msg.searchSources?.length) {
        const timeline = createProcessTimelineElement(
          completedProcessLabel(Boolean(msg.thinking), Boolean(msg.searchSources?.length), msg.durationMs)
        );
        const timelineBody = timeline.querySelector('.process-timeline-body');
        if (msg.thinking) addProcessThought(timelineBody, msg.thinking);
        if (msg.searchSources?.length) {
          updateProcessSearch(
            timelineBody,
            msg.searchSources,
            msg.searchResultCount || msg.searchSources.length
          );
        }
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
	            <span class="thinking-label">图片分析</span>
	            <span class="thinking-toggle">▼</span>
	          </summary>
	          <div class="thinking-content">${escapeHtml(msg.visionDescription)}</div>`;
        contentDiv.appendChild(details);
      }

      if (msg.content) {
        const md = document.createElement('div');
        md.innerHTML = renderMarkdown(msg.content);
        contentDiv.appendChild(md);
      }

      // Actions
      div.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(msg.content).then(() => showToast('已复制'));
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
  async function handleFiles(files) {
    if (!files) return;
    const textExtensions = /\.(txt|md|markdown|json|csv|js|mjs|cjs|ts|tsx|jsx|html|css|py|java|go|rs|sh|ya?ml|toml|xml|sql)$/i;
    for (const f of Array.from(files)) {
      if (f.type.startsWith('image/')) {
        if (state.attachments.length >= 4) { showToast('最多上传 4 张图片'); continue; }
        if (f.size > 4 * 1024 * 1024) { showToast('单张图片不能超过 4 MB'); continue; }
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(f);
        });
        state.attachments.push({ base64, name: f.name, mimeType: f.type });
        continue;
      }
      if (!textExtensions.test(f.name)) { showToast(`不支持 ${f.name} 的文件格式`); continue; }
      if (state.textAttachments.length >= 5) { showToast('最多上传 5 个文本或代码文件'); continue; }
      if (f.size > 1024 * 1024) { showToast(`${f.name} 不能超过 1 MB`); continue; }
      const raw = await f.text();
      const currentTotal = state.textAttachments.reduce((sum, item) => sum + item.content.length, 0);
      const remaining = Math.max(0, 60_000 - currentTotal);
      if (!remaining) { showToast('附件文本总量已达到上限'); continue; }
      const content = raw.slice(0, Math.min(20_000, remaining));
      const truncated = content.length < raw.length;
      state.textAttachments.push({ name: f.name, mimeType: f.type || 'text/plain', content, truncated });
      if (truncated) showToast(`${f.name} 内容较长，已截断`);
    }
    renderAttachments();
    updateSendBtn();
  }

  function renderAttachments() {
    dom.attachmentPreview.innerHTML = '';
    if (!state.attachments.length && !state.textAttachments.length) { dom.attachmentPreview.style.display = 'none'; return; }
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
      removeButton.title = '移除图片';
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
      label.innerHTML = `<strong>${escapeHtml(att.name)}</strong>${att.truncated ? '<small>已截断</small>' : ''}`;
      const removeButton = document.createElement('button');
      removeButton.className = 'attachment-remove';
      removeButton.type = 'button';
      removeButton.title = '移除文件';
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
  //  INPUT
  // ═══════════════════════════════════════════════════════════════════
  function updateSendBtn() {
    const hasText = dom.inputContent.textContent.trim().length > 0;
    const hasImg = state.attachments.length > 0 || state.textAttachments.length > 0;
    if (state.isStreaming) {
      // Stop button while streaming
      dom.sendBtn.disabled = false;
      dom.sendBtn.classList.add('is-stop');
      dom.sendBtn.title = '停止生成';
    } else {
      dom.sendBtn.classList.remove('is-stop');
      dom.sendBtn.title = '发送';
      dom.sendBtn.disabled = !(hasText || hasImg);
    }
  }

  function stopStreaming() {
    for (const controller of state.activeRuns.values()) controller.abort();
    state.activeRuns.clear();
    if (state.abortController) {
      state.abortController.abort();
      // Keep reference until the owning stream's finally runs so status can read aborted.
      // Do not null here if a new stream might start; finally clears only matching controller.
    }
    // Also stop agent if in work mode
    window.__agent?.stop();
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
    if (dom.modeControlMenu && !dom.modeControlMenu.hidden) {
      renderModeControlMenu(dom.modeControlMenu.dataset.view || 'root');
    }
  }

  function depthLabel(value) {
    return ({ none: '关闭', high: '高', max: '最高' })[value] || '高';
  }

  function modelDisplayLabel(modelId) {
    return state.modelList.find((model) => model.id === modelId)?.displayName || '模型';
  }

  function allowedDepths(modelId = state.model) {
    return ['none', 'high', 'max'];
  }

  function normalizeDepthForModel(modelId, depth) {
    if (allowedDepths(modelId).includes(depth)) return depth;
    return 'high';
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

  function closeComposerMenus() {
    if (dom.modeControlMenu) {
      dom.modeControlMenu.hidden = true;
      dom.modeControlMenu.classList.remove('submenu-active');
    }
    dom.modeControlBtn?.setAttribute('aria-expanded', 'false');
    dom.depthControlBtn?.setAttribute('aria-expanded', 'false');
  }

  function renderModeControlMenu(view = 'root') {
    if (!dom.modeControlMenu) return;
    dom.modeControlMenu.dataset.view = view;
    dom.modeControlMenu.classList.toggle('submenu-active', view !== 'root');

    if (view === 'root') {
      // Root view: two rows to pick model or depth
      dom.modeControlMenu.innerHTML = `
        <div class="mode-menu-primary">
          <button type="button" class="mode-menu-row" data-section="model"><span>模型</span><span class="mode-menu-value">${escapeHtml(modelDisplayLabel(state.model))}</span><span class="mode-menu-chevron">›</span></button>
          <button type="button" class="mode-menu-row" data-section="depth"><span>推理强度</span><span class="mode-menu-value">${escapeHtml(depthLabel(state.thinkingDepth))}</span><span class="mode-menu-chevron">›</span></button>
        </div>`;
      return;
    }

    // Flat list: model or depth
    const items = view === 'model'
	  ? state.modelList.filter((m) => m.available !== false).map((model) => `<button type="button" role="menuitemradio" aria-checked="${model.id === state.model}" data-model="${escapeAttr(model.id)}"><span>${escapeHtml(model.displayName)}</span><span class="menu-check">${model.id === state.model ? '✓' : ''}</span></button>`).join('')
      : allowedDepths().map((depth) => `<button type="button" role="menuitemradio" aria-checked="${depth === state.thinkingDepth}" data-depth="${depth}"><span>${depthLabel(depth)}</span><span class="menu-check">${depth === state.thinkingDepth ? '✓' : ''}</span></button>`).join('');
    dom.modeControlMenu.innerHTML = items;
  }

  const tones = [
    ['default', '默认', '预设风格和语调'],
    ['professional', '专业可靠', '精雕细琢'],
    ['friendly', '亲和友善', '温和健谈'],
    ['candid', '直言不讳', '直率乐观'],
    ['imaginative', '天马行空', '趣味幻想'],
    ['efficient', '高效务实', '简练直白'],
    ['roast', '吐槽达人', '犀利毒舌'],
  ];

  // ─── Settings modal ────────────────────────────────────────────────────
  function initSettingsPopover() {
    if (document.getElementById('settings-modal')) return;
    const modal = document.createElement('div');
    modal.id = 'settings-modal';
    modal.className = 'settings-modal';
    modal.innerHTML = `
      <div class="settings-dialog" role="dialog" aria-modal="true" aria-label="设置">
        <aside class="settings-nav">
          <div class="settings-nav-title">设置</div>
          <button class="active" data-panel="personalization">个性化</button>
          <button data-panel="memory">资料与记忆</button>
          <button data-panel="models">模型设置</button>
          <button data-panel="data">数据与关于</button>
        </aside>
        <main class="settings-main">
          <button class="settings-close" type="button" aria-label="关闭">×</button>
          <section class="settings-panel active" data-panel="personalization">
            <h2>个性化</h2><p>这些偏好会应用到之后的所有回答。</p>
            <div class="profile-fields">
              <label class="settings-field"><span>昵称</span><input id="profile-nickname" maxlength="80" placeholder="HLabs 应该怎么称呼你？"></label>
              <label class="settings-field"><span>职业</span><input id="profile-occupation" maxlength="120" placeholder="例如：室内设计师"></label>
              <label class="settings-field profile-details"><span>你的详情</span><textarea id="profile-details" maxlength="2000" placeholder="需要记住的兴趣、价值观或偏好"></textarea></label>
            </div>
            <h3>语调</h3><div class="tone-list">${tones.map(([id, name, hint]) => `
              <button class="tone-option" data-tone="${id}"><span><strong>${name}</strong><small>${hint}</small></span><b>✓</b></button>`).join('')}</div>
            <label class="settings-field"><span>自定义指令</span><textarea id="custom-instructions" maxlength="10000" placeholder="例如：回答时先给结论，再解释原因。"></textarea><small id="instructions-count">0 / 10000</small></label>
            <div class="settings-footer"><button id="personalization-reset" class="secondary">恢复默认</button><button id="personalization-save" class="primary">保存</button></div>
          </section>
          <section class="settings-panel" data-panel="memory">
            <h2>记忆</h2><p>HLabs 会根据对话判断是否保存长期有用的个人信息。</p>
            <div class="memory-toggle-row"><div><strong>启用记忆</strong><small>根据聊天记录，为你提供更符合偏好的回答</small></div><label class="switch"><input id="memory-enabled" type="checkbox"><span></span></label></div>
            <div class="memory-heading"><div><h3>已保存的记忆</h3><small>你可以随时删除不希望保留的内容</small></div><button id="memory-clear" class="secondary">全部删除</button></div>
            <div id="memory-list" class="memory-list"></div>
          </section>
          <section class="settings-panel" data-panel="models">
            <h2>模型设置</h2><p>管理自定义模型供应商，配置后可在聊天时选择使用。</p>
            <div class="models-layout">
              <aside class="provider-list" id="provider-list"></aside>
              <div class="provider-detail" id="provider-detail"></div>
            </div>
            <label class="settings-field" style="margin-top:14px"><span>远程访问令牌（可选）</span><input id="agent-remote-token" type="password" autocomplete="off" placeholder="非本机访问 Work Agent 时需要"></label>
          </section>
          <section class="settings-panel" data-panel="data">
            <h2>数据与关于</h2><p>HLabs V1.6.0 · 本地运行</p>
            <div class="settings-row settings-storage"><span>存储占用</span><span id="settings-storage-value">计算中…</span></div>
            <p class="settings-note">JSON 备份包含会话、个性化资料和记忆，不包含 API Key。</p>
            <div class="settings-data-actions"><button id="settings-export">导出 JSON</button><button id="settings-import">导入 JSON</button><button id="settings-clear" class="danger">清空数据</button></div>
          </section>
          <input id="settings-import-file" type="file" accept="application/json,.json" hidden />
        </main>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('.settings-close').addEventListener('click', closeSettingsModal);
    modal.querySelectorAll('.settings-nav button').forEach((button) => button.addEventListener('click', () => {
      modal.querySelectorAll('[data-panel]').forEach((element) => element.classList.toggle('active', element.dataset.panel === button.dataset.panel));
      if (button.dataset.panel === 'memory') renderMemories();
      if (button.dataset.panel === 'models') renderModelSettings();
      if (button.dataset.panel === 'data') refreshStorageEstimate();
    }));
    modal.querySelectorAll('.tone-option').forEach((button) => button.addEventListener('click', () => {
      modal.querySelectorAll('.tone-option').forEach((option) => option.classList.toggle('active', option === button));
    }));
    const remoteTokenInput = modal.querySelector('#agent-remote-token');
    remoteTokenInput.value = localStorage.getItem('hlabs_agent_remote_token') || '';
    remoteTokenInput.addEventListener('input', () => {
      localStorage.setItem('hlabs_agent_remote_token', remoteTokenInput.value.trim());
    });
    const instructions = modal.querySelector('#custom-instructions');
    const counter = modal.querySelector('#instructions-count');
    instructions.addEventListener('input', () => { counter.textContent = `${instructions.value.length} / 10000`; });
    modal.querySelector('#personalization-save').addEventListener('click', async () => {
      state.personalization = {
        tone: modal.querySelector('.tone-option.active')?.dataset.tone || 'default',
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
      showToast('个性化设置已保存');
    });
    modal.querySelector('#personalization-reset').addEventListener('click', async () => {
      state.personalization = { tone: 'default', customInstructions: '' };
      await window.HLabsStorage.setSetting('personalization', state.personalization);
      syncPersonalizationForm();
      showToast('已恢复默认设置');
    });
    modal.querySelector('#memory-enabled').addEventListener('change', async (event) => {
      state.memoryEnabled = event.target.checked;
      await window.HLabsStorage.setSetting('memoryEnabled', state.memoryEnabled);
    });
    modal.querySelector('#memory-clear').addEventListener('click', async () => {
      if (!state.memories.length || !confirm('删除全部已保存记忆？')) return;
      await Promise.all(state.memories.map((memory) => window.HLabsStorage.deleteMemory(memory.id)));
      state.memories = [];
      renderMemories();
    });
    modal.querySelector('#settings-export').addEventListener('click', async () => {
      const payload = await window.HLabsStorage.exportAll();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = trackObjectUrl(URL.createObjectURL(blob));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `hlabs-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      releaseObjectUrl(url);
      showToast('数据已导出');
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
          const ok = confirm(`将覆盖 ${conflicts} 个同 id 会话，是否继续导入？`);
          if (!ok) {
            showToast('已取消导入');
            return;
          }
        }
        const result = await window.HLabsStorage.importAll(payload, {
          allowOverwrite: conflicts > 0,
        });
        const note = result?.conflicts ? `（已覆盖 ${result.conflicts} 个同 id 会话）` : '';
        showToast(`导入完成${note}，正在重新加载`);
        setTimeout(() => location.reload(), 500);
      } catch (error) {
        showToast('导入失败: ' + error.message);
      } finally {
        importFile.value = '';
      }
    });
    modal.querySelector('#settings-clear').addEventListener('click', async () => {
      if (!confirm('清空所有会话、记忆、个性化设置和运行记录？此操作不可撤销。')) return;
      await window.HLabsStorage.clearAll();
      showToast('本地数据已清空');
      setTimeout(() => location.assign('/'), 300);
    });
  }

  function syncPersonalizationForm() {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    modal.querySelectorAll('.tone-option').forEach((option) => option.classList.toggle('active', option.dataset.tone === state.personalization.tone));
    const textarea = modal.querySelector('#custom-instructions');
    textarea.value = state.personalization.customInstructions || '';
    modal.querySelector('#instructions-count').textContent = `${textarea.value.length} / 10000`;
    modal.querySelector('#profile-nickname').value = state.profile.nickname || '';
    modal.querySelector('#profile-occupation').value = state.profile.occupation || '';
    modal.querySelector('#profile-details').value = state.profile.details || '';
    modal.querySelector('#memory-enabled').checked = state.memoryEnabled;
  }

  function openSettingsModal(panel = 'personalization') {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    modal.classList.add('open');
    modal.querySelectorAll('[data-panel]').forEach((element) => element.classList.toggle('active', element.dataset.panel === panel));
    syncPersonalizationForm();
    if (panel === 'memory') renderMemories();
    if (panel === 'models') renderModelSettings();
    if (panel === 'data') refreshStorageEstimate();
  }

  function closeSettingsModal() {
    document.getElementById('settings-modal')?.classList.remove('open');
  }

  /** Returns { baseUrl, apiKey } for a custom model, or {} when unconfigured. */
  function getModelProviderConfig(modelId) {
    const model = state.modelList.find((m) => m.id === modelId);
    if (model?.baseUrl) {
      return { baseUrl: model.baseUrl, apiKey: model.apiKey || undefined };
    }
    return {};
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

  /** Sync agent state after settings are loaded from storage. */
  function syncAgentSettings() {
    if (!window.__agent?.state || !state.agentSettings) return;
    const permLabels = { ask: '变更前确认', auto: '自动编辑', full: '完全访问' };
    if (state.agentSettings.permissionMode) {
      window.__agent.state.permissionMode = state.agentSettings.permissionMode;
      const label = document.getElementById('permission-label');
      const permBtn = document.getElementById('permission-btn');
      if (label) {
        label.textContent = permLabels[state.agentSettings.permissionMode] || permLabels.ask;
      }
      if (permBtn) {
        permBtn.classList.toggle('is-full-access', state.agentSettings.permissionMode === 'full');
      }
      document.querySelectorAll('#permission-menu [data-permission]').forEach((el) => {
        el.classList.toggle('is-selected', el.dataset.permission === state.agentSettings.permissionMode);
      });
    }
    if (typeof state.agentSettings.clusterEnabled === 'boolean') {
      window.__agent.state.clusterEnabled = state.agentSettings.clusterEnabled;
    }
    if (state.agentSettings.workSubMode) {
      window.__agent.state.workSubMode = state.agentSettings.workSubMode;
    }
    // Reflect work-mode pill (Agent / 集群 only)
    const clusterOn = !!window.__agent.state.clusterEnabled;
    const modeKey = clusterOn ? 'cluster' : 'agent';
    const modeLabels = { agent: 'Agent', cluster: '集群' };
    const modeLabel = document.getElementById('workmode-label');
    const modeBtn = document.getElementById('workmode-btn');
    if (modeLabel) modeLabel.textContent = modeLabels[modeKey] || 'Agent';
    if (modeBtn) modeBtn.classList.toggle('is-cluster', modeKey === 'cluster');
    document.querySelectorAll('#workmode-menu [data-workmode]').forEach((el) => {
      el.classList.toggle('is-selected', el.dataset.workmode === modeKey);
    });
  }

  /** Rebuild state.modelList from base models + custom providers. */
  function rebuildModelList() {
    const base = Array.isArray(state._baseModelList) ? state._baseModelList : [];
    state.modelList = [...base];
    try { applyModelSettings(); } catch (e) { console.error('applyModelSettings failed', e); }

    // Always auto-select the first available model
    const firstAvail = state.modelList.find((m) => m.available !== false) || null;
    state.model = firstAvail ? firstAvail.id : null;
    if (state.model) localStorage.setItem('hlabs_model', state.model);

    updateModelDependentUI();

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

  const CUBE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';

  function renderModelSettings() {
    const list = document.getElementById('provider-list');
    const detail = document.getElementById('provider-detail');
    if (!list || !detail) return;

    const settings = getModelSettings();
    if (!state.selectedProviderId || (!settings.customProviders.find(p => p.id === state.selectedProviderId) && settings.customProviders.length > 0)) {
      state.selectedProviderId = settings.customProviders[0]?.id || null;
    }

    // Build provider list
    const customHtml = settings.customProviders.map((p) => {
      const enabled = !settings.disabledModels.includes(p.id);
      return `<button class="provider-item${state.selectedProviderId === p.id ? ' active' : ''}" data-provider="${escapeAttr(p.id)}" type="button">
        <span class="provider-item-icon">${CUBE_SVG}</span>
        <span class="provider-item-name">${escapeHtml(p.name)}</span>
        <span class="provider-item-status${enabled ? ' is-on' : ''}"></span>
      </button>`;
    }).join('');

	    list.innerHTML = `
	      ${customHtml}
	      <button class="add-provider-btn" data-action="add-provider" type="button">+ 添加供应商</button>
	    `;
	
	    // Bind provider selection
	    list.querySelectorAll('.provider-item').forEach((btn) => {
	      btn.addEventListener('click', () => {
	        state.selectedProviderId = btn.dataset.provider;
	        renderModelSettings();
	      });
	    });
	    list.querySelector('[data-action="add-provider"]')?.addEventListener('click', () => handleModelAction('add-provider', {}));
	
	    // Render detail for selected provider
	    const selectedCustom = settings.customProviders.find((p) => p.id === state.selectedProviderId);
	
	    if (selectedCustom) {
	      detail.innerHTML = renderCustomDetail(selectedCustom, settings);
	    } else {
	      detail.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--text-muted);font-size:13px">从左侧选择一个供应商</div>';
    }

    // Bind detail events
    detail.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => handleModelAction(btn.dataset.action, btn.dataset, detail));
    });
    detail.querySelectorAll('.detail-field-eye').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = btn.previousElementSibling;
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
      });
    });
  }

  function renderBuiltInDetail(m, settings) {
    const enabled = !settings.disabledModels.includes(m.id);
    const meta = [m.contextLength, m.price, m.provider].filter(Boolean).join(' · ');
    return `
      <div class="provider-detail-header">
        <div class="provider-detail-name">${escapeHtml(m.displayName || m.id)}</div>
        <span class="provider-toggle-btn${enabled ? ' active' : ''}" data-action="toggle-model" data-model="${escapeAttr(m.id)}">${enabled ? '已启用' : '禁用'}</span>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">信息</div>
        <div style="font-size:13px;color:var(--text-secondary)">${escapeHtml(meta)}</div>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">供应商</div>
        <div style="font-size:13px;color:var(--text-secondary)">${escapeHtml(m.provider || '—')}</div>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">能力</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${(m.capabilities || []).map((c) => `<span style="font-size:12px;padding:3px 8px;background:var(--bg-tertiary);border-radius:6px;color:var(--text-secondary)">${escapeHtml(c)}</span>`).join('')}</div>
      </div>
    `;
  }

  function renderCustomDetail(p, settings) {
    const models = Array.isArray(p.models) ? p.models : [];
	    const modelsHtml = models.map((m) => `
	      <div class="model-list-item">
	        <span class="model-list-item-name">${escapeHtml(m.displayName || m.id)}</span>
	        <span class="model-list-item-badge">${escapeHtml(m.contextLength || '200K')}</span>
	        <div class="model-list-item-actions">
	          <button class="model-list-item-icon" data-action="test-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="测试连接">
	            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
	          </button>
	          <button class="model-list-item-icon" data-action="edit-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="编辑模型设置">
	            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
	          </button>
	          <button class="model-list-item-icon danger" data-action="delete-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="删除模型">
	            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/></svg>
	          </button>
	        </div>
	      </div>`).join('');

    return `
      <div class="provider-detail-header">
        <div class="provider-detail-name">${escapeHtml(p.name)}</div>
        <span class="provider-toggle-btn${!settings.disabledModels.includes(p.id) ? ' active' : ''}" data-action="toggle-provider" data-provider="${escapeAttr(p.id)}">${!settings.disabledModels.includes(p.id) ? '已启用' : '禁用'}</span>
        <button class="provider-delete-btn" data-action="delete-provider" data-provider="${escapeAttr(p.id)}" type="button" title="删除供应商">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">显示名称</div>
        <input class="detail-field-input" type="text" data-field="providerName" value="${escapeAttr(p.name)}" placeholder="供应商显示名称" maxlength="40" />
      </div>
      <div class="detail-field">
        <div class="detail-field-label">Base URL</div>
        <input class="detail-field-input" type="text" data-field="baseUrl" value="${escapeAttr(p.baseUrl || '')}" placeholder="https://api.example.com/v1" />
      </div>
      <div class="detail-field">
        <div class="detail-field-label">API 格式</div>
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
          <button class="detail-field-eye" type="button" title="显示/隐藏">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
        </div>
      </div>
      <div class="detail-field" style="margin-bottom:0">
        <div class="detail-field-label">模型列表</div>
      </div>
      <div class="model-list">
        ${modelsHtml || '<div style="font-size:13px;color:var(--text-muted);padding:8px 0">暂无模型</div>'}
      </div>
      <button class="add-model-btn" data-action="add-model" data-provider="${escapeAttr(p.id)}" type="button">+ 添加模型</button>
      <div class="provider-actions">
        <button class="provider-toggle-btn" data-action="test-connection" data-provider="${escapeAttr(p.id)}" type="button">测试连接</button>
        <button class="provider-toggle-btn active" data-action="save-provider" data-provider="${escapeAttr(p.id)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">保存配置</button>
        <button class="provider-toggle-btn${!settings.disabledModels.includes(p.id) ? ' active' : ''}" data-action="toggle-provider" data-provider="${escapeAttr(p.id)}">${!settings.disabledModels.includes(p.id) ? '已启用' : '禁用'}</button>
      </div>
    `;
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
	      settings.customProviders.push({ id, name: '新供应商', baseUrl: '', apiKey: '', apiFormat: 'chat-completions', models: [] });
	      state.selectedProviderId = id;
	      saveModelSettings().then(() => renderModelSettings());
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
	      saveModelSettings().then(() => { showToast('配置已保存'); renderModelSettings(); });
    } else if (action === 'test-connection') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov || !prov.baseUrl) { showToast('请先填写 Base URL'); return; }
      if (!prov.apiKey) { showToast('请先填写 API Key'); return; }
      showToast('测试中…');
      fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ baseUrl: prov.baseUrl, apiKey: prov.apiKey, apiFormat: prov.apiFormat }),
      }).then((r) => r.json()).then((d) => {
        showToast(d.success ? '连接成功 ✓' : '连接失败: ' + (d.error || '未知错误'));
      }).catch(() => showToast('连接失败: 网络错误'));
    } else if (action === 'test-model') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov || !prov.baseUrl) { showToast('请先填写 Base URL'); return; }
      if (!prov.apiKey) { showToast('请先填写 API Key'); return; }
      showToast('测试中…');
      fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ baseUrl: prov.baseUrl, apiKey: prov.apiKey, apiFormat: prov.apiFormat, model: dataset.model }),
      }).then((r) => r.json()).then((d) => {
        showToast(d.success ? '连接成功 ✓' : '连接失败: ' + (d.error || '未知错误'));
      }).catch(() => showToast('连接失败: 网络错误'));
    } else if (action === 'edit-model') {
      const pid = dataset.provider;
      const mid = dataset.model;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      const model = (prov.models || []).find((m) => m.id === mid);
      if (!model) return;
      detail.innerHTML = `
        <div class="provider-detail-header">
          <div class="provider-detail-name" style="font-size:17px">编辑模型</div>
        </div>
        <div class="detail-field">
          <div class="detail-field-label">模型 ID</div>
          <input class="detail-field-input" type="text" value="${escapeAttr(model.id)}" disabled style="opacity:0.6" />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">模型显示名称</div>
          <input class="detail-field-input" id="edit-model-display" type="text" value="${escapeAttr(model.displayName || model.id)}" maxlength="100" autofocus />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">上下文窗口</div>
          <input class="detail-field-input" id="edit-model-ctx" type="text" value="${escapeAttr(model.contextLength || '200000')}" maxlength="20" />
        </div>
        <div class="provider-actions" style="margin-top:20px">
          <button class="provider-toggle-btn" data-action="cancel-edit-model" type="button">取消</button>
          <button class="provider-toggle-btn active" data-action="confirm-edit-model" data-provider="${escapeAttr(pid)}" data-model="${escapeAttr(mid)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">保存</button>
        </div>
      `;
      detail.querySelector('[data-action="cancel-edit-model"]')?.addEventListener('click', () => renderModelSettings());
      detail.querySelector('[data-action="confirm-edit-model"]')?.addEventListener('click', () => {
        const prov2 = settings.customProviders.find((p) => p.id === pid);
        if (!prov2) return;
        const model2 = (prov2.models || []).find((m) => m.id === mid);
        if (!model2) return;
        model2.displayName = document.getElementById('edit-model-display')?.value.trim() || model2.id;
        model2.contextLength = document.getElementById('edit-model-ctx')?.value.trim() || '200000';
        saveModelSettings().then(() => renderModelSettings());
      });
	    } else if (action === 'add-model') {
	      const pid = dataset.provider;
	      const prov = settings.customProviders.find((p) => p.id === pid);
	      if (!prov) return;
	      detail.innerHTML = `
	        <div class="provider-detail-header">
	          <div class="provider-detail-name" style="font-size:17px">添加模型</div>
	        </div>
	        <div class="detail-field">
	          <div class="detail-field-label">模型 ID</div>
	          <input class="detail-field-input" id="add-model-id" type="text" placeholder="模型 ID" maxlength="100" autofocus />
	        </div>
	        <div class="detail-field">
	          <div class="detail-field-label">模型显示名称</div>
	          <input class="detail-field-input" id="add-model-display" type="text" placeholder="显示名称（可选）" maxlength="100" />
	        </div>
	        <div class="detail-field">
	          <div class="detail-field-label">上下文窗口</div>
	          <input class="detail-field-input" id="add-model-ctx" type="text" value="200000" placeholder="例如：128000" maxlength="20" />
	        </div>
	        <div class="provider-actions" style="margin-top:20px">
	          <button class="provider-toggle-btn" data-action="cancel-add-model" type="button">取消</button>
	          <button class="provider-toggle-btn active" data-action="confirm-add-model" data-provider="${escapeAttr(pid)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">保存</button>
	        </div>
	      `;
	      detail.querySelector('[data-action="cancel-add-model"]')?.addEventListener('click', () => renderModelSettings());
	      detail.querySelector('[data-action="confirm-add-model"]')?.addEventListener('click', () => {
	        const name = document.getElementById('add-model-id')?.value.trim();
	        if (!name) { showToast('请输入模型 ID'); return; }
	        const prov2 = settings.customProviders.find((p) => p.id === pid);
	        if (!prov2) return;
	        if (!Array.isArray(prov2.models)) prov2.models = [];
	        if (prov2.models.some((m) => m.id === name)) { showToast('该模型已存在'); return; }
	        const displayName = document.getElementById('add-model-display')?.value.trim() || name;
	        const ctx = document.getElementById('add-model-ctx')?.value.trim() || '200000';
	        prov2.models.push({ id: name, displayName, contextLength: ctx });
	        saveModelSettings().then(() => renderModelSettings());
	      });
    } else if (action === 'delete-model') {
      const prov = settings.customProviders.find((p) => p.id === dataset.provider);
      if (!prov) return;
      prov.models = (prov.models || []).filter((m) => m.id !== dataset.model);
      const idx = settings.disabledModels.indexOf(dataset.model);
      if (idx >= 0) settings.disabledModels.splice(idx, 1);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'delete-provider') {
      if (!confirm('删除该供应商及其所有模型？')) return;
      settings.customProviders = settings.customProviders.filter((p) => p.id !== dataset.provider);
      state.selectedProviderId = null;
      saveModelSettings().then(() => renderModelSettings());
    }
  }

  function openAddProviderDialog() {
    const detail = document.getElementById('provider-detail');
    if (!detail) return;
    detail.innerHTML = `
      <div class="provider-detail-header">
        <div class="provider-detail-title">添加自定义供应商</div>
      </div>
      <div class="provider-detail-grid">
        <label class="settings-field">
          <span>显示名称</span>
          <input type="text" data-field="name" placeholder="例如：My OpenAI" maxlength="40" />
        </label>
        <label class="settings-field">
          <span>Base URL</span>
          <input type="text" data-field="baseUrl" placeholder="https://api.example.com/v1" />
        </label>
        <label class="settings-field">
          <span>API 格式</span>
          <select data-field="apiFormat">
            <option value="chat-completions" selected>Chat Completions (/chat/completions)</option>
            <option value="anthropic-messages">Anthropic Messages (/v1/messages)</option>
            <option value="responses">Responses (/responses)</option>
          </select>
        </label>
        <label class="settings-field">
          <span>API Key</span>
          <input type="password" data-field="apiKey" placeholder="sk-..." autocomplete="off" />
        </label>
      </div>
      <div class="provider-detail-section">
        <div class="settings-footer">
          <button class="secondary" data-action="cancel-provider" type="button">取消</button>
          <button class="primary" data-action="commit-add-provider" type="button">保存</button>
        </div>
      </div>
    `;
    detail.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => handleModelSettingsAction(btn.dataset.action, btn.dataset));
    });
  }

  function readableBytes(bytes) {
    if (!bytes) return '0 KB';
    const units = ['B', 'KB', 'MB', 'GB'];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / (1024 ** index)).toFixed(index ? 1 : 0)} ${units[index]}`;
  }

  async function refreshStorageEstimate() {
    const element = document.getElementById('settings-storage-value');
    if (!element) return;
    try {
      const estimate = await window.HLabsStorage.storageEstimate();
      element.textContent = estimate.quota
        ? `${readableBytes(estimate.usage)} / ${readableBytes(estimate.quota)}`
        : readableBytes(estimate.usage);
    } catch {
      element.textContent = '不可用';
    }
  }

  function toggleSettingsPopover() {
    openSettingsModal();
  }

  function renderMemories() {
    const list = document.getElementById('memory-list');
    if (!list) return;
    list.innerHTML = '';
    if (!state.memories.length) {
      list.innerHTML = '<div class="knowledge-empty">还没有保存的记忆</div>';
      return;
    }
    state.memories.forEach((memory) => {
      const row = document.createElement('div');
      row.className = 'memory-row';
      const text = document.createElement('span');
      text.textContent = memory.content;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '删除';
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
          existingMemories: state.memories.map((memory) => memory.content),
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      });
      if (!response.ok) return;
      const decision = await response.json();
      if (!state.memoryEnabled) return;
      if (decision.shouldRemember !== true || typeof decision.memory !== 'string') return;
      const saved = await window.HLabsStorage.saveMemory(decision.memory, conversationId);
      if (!saved) return;
      state.memories = await window.HLabsStorage.listMemories();
      showToast('已记住这项偏好');
      renderMemories();
    } catch {
      // Memory is optional and must never interrupt the chat flow.
    }
  }

  function effectivePersonalization() {
    const context = [];
    if (state.profile.nickname) context.push(`用户昵称：${state.profile.nickname}`);
    if (state.profile.occupation) context.push(`用户职业：${state.profile.occupation}`);
    if (state.profile.details) context.push(`用户详情：${state.profile.details}`);
    if (state.memoryEnabled && state.memories.length) {
      context.push('已保存记忆：\n' + state.memories.slice(0, 30).map((memory) => `- ${memory.content}`).join('\n'));
    }
    const custom = [state.personalization.customInstructions, context.join('\n')].filter(Boolean).join('\n\n').slice(0, 10_000);
    return { tone: state.personalization.tone, customInstructions: custom || undefined };
  }

  // ═══════════════════════════════════════════════════════════════════
  //  SEND (the main function)
  // ═══════════════════════════════════════════════════════════════════
  function imageDataUrl(image) {
    const value = image?.base64 || '';
    if (value.startsWith('data:')) return value;
    return `data:${image?.mimeType || 'image/jpeg'};base64,${value}`;
  }

  function serializeMessagesForApi(messages, currentUser, model) {
    return messages.map((message) => {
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

  const runStatusLabels = {
    queued: '等待中',
    generating: '生成中',
    completed: '完成',
    failed: '失败',
    stopped: '已停止',
  };

  function modelName(modelId) {
    return state.modelList.find((model) => model.id === modelId)?.displayName || modelId;
  }

  function formatDuration(durationMs) {
    if (!Number.isFinite(durationMs)) return '';
    return durationMs < 1000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1000).toFixed(1)} s`;
  }

  function formatProcessDuration(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return '';
    const seconds = Math.max(1, Math.round(durationMs / 1000));
    if (seconds < 60) return `${seconds} 秒`;
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分钟`;
  }

  function completedProcessLabel(hasThinking, hasSearch, durationMs) {
    const duration = formatProcessDuration(durationMs);
    const prefix = hasThinking ? '已思考' : hasSearch ? '已完成联网搜索' : '处理完成';
    return duration ? `${prefix}（用时 ${duration}）` : prefix;
  }

	  function createProcessTimelineElement(label = '处理中…') {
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

  /** Append element before the thinking step if it exists. */
  function appendBeforeThought(body, el) {
    const thought = body.querySelector('.process-thought');
    if (thought) body.insertBefore(el, thought);
    else body.appendChild(el);
  }

  function addProcessThought(body, text) {
    if (!body) return null;
    let step = body.querySelector('.process-thought');
    if (!step) {
      step = document.createElement('div');
      step.className = 'process-step process-thought';
      step.innerHTML = '<div class="process-step-text"></div>';
      body.prepend(step);
    }
    const content = step.querySelector('.process-step-text');
    if (content) content.textContent = text || '';
    return step;
  }

  function updateProcessSearch(body, sources = [], totalResults = 0) {
    if (!body) return;
    body.querySelectorAll('.process-search-count, .process-browse').forEach((element) => element.remove());
    const safeSources = (Array.isArray(sources) ? sources : [])
      .map((source) => ({ title: String(source?.title || '网页来源'), url: safeExternalUrl(source?.url) }))
      .filter((source) => source.url);
    const count = Math.max(Number(totalResults) || 0, safeSources.length);
    if (!count) return;

    const countStep = document.createElement('div');
    countStep.className = 'process-step process-search-count';
    countStep.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" />
      </svg>
      <span>搜索到 ${count} 个网页</span>`;
    appendBeforeThought(body, countStep);

    if (!safeSources.length) return;
    const browseStep = document.createElement('div');
    browseStep.className = 'process-step process-browse';
    browseStep.innerHTML = `
      <div class="process-browse-heading">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8" />
        </svg>
        <span>浏览 ${safeSources.length} 个页面</span>
      </div>
      <div class="process-source-links"></div>`;
    const links = browseStep.querySelector('.process-source-links');
    for (const source of safeSources) {
      const link = document.createElement('a');
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `${source.title} ↗`;
      links.appendChild(link);
    }
	    appendBeforeThought(body, browseStep);
  }

  function findCompareGrid(compareGroupId) {
    return [...dom.messages.querySelectorAll('.compare-grid')]
      .find((element) => element.dataset.compareGroupId === compareGroupId) || null;
  }

  function createCompareCard(modelId, compareGroupId, compareIndex = 0) {
    let grid = findCompareGrid(compareGroupId);
    if (!grid) {
      grid = document.createElement('div');
      grid.className = 'compare-grid';
      grid.dataset.compareGroupId = compareGroupId;
      dom.messages.appendChild(grid);
    }
    const card = document.createElement('article');
    card.className = 'compare-card';
    card.dataset.modelId = modelId;
    card.dataset.compareIndex = String(compareIndex);
    card.innerHTML = `
      <header class="compare-card-header">
        <strong>${escapeHtml(modelName(modelId))}</strong>
        <span class="run-status" data-status="queued">${runStatusLabels.queued}</span>
        <span class="run-duration"></span>
      </header>
      <div class="compare-card-process"></div>
      <div class="compare-card-content markdown-body"><div class="typing-indicator"><span class="typing-text">等待中</span><span></span><span></span><span></span></div></div>
      <footer class="compare-card-actions">
        <button type="button" class="compare-stop-btn">停止</button>
        <button type="button" class="compare-retry-btn" hidden>重试</button>
        <button type="button" class="compare-copy-btn" hidden>复制</button>
      </footer>`;
    grid.appendChild(card);
    [...grid.children]
      .sort((a, b) => Number(a.dataset.compareIndex) - Number(b.dataset.compareIndex))
      .forEach((element) => grid.appendChild(element));
    return card;
  }

  function updateCompareCard(card, status, durationMs) {
    const statusElement = card.querySelector('.run-status');
    statusElement.dataset.status = status;
    statusElement.textContent = runStatusLabels[status] || status;
    card.querySelector('.run-duration').textContent = formatDuration(durationMs);
    card.querySelector('.compare-stop-btn').hidden = status !== 'queued' && status !== 'generating';
    card.querySelector('.compare-retry-btn').hidden = status === 'queued' || status === 'generating';
    card.querySelector('.compare-copy-btn').hidden = status !== 'completed';
  }

  function appendCompareMessage(msg) {
    const card = createCompareCard(msg.modelId, msg.compareGroupId, msg.compareIndex);
    const content = card.querySelector('.compare-card-content');
    content.innerHTML = renderMarkdown(msg.content || (msg.status === 'stopped' ? '已停止生成' : ''));
    updateCompareCard(card, msg.status || 'completed', msg.durationMs);
    card.querySelector('.compare-copy-btn').addEventListener('click', () => {
      navigator.clipboard.writeText(msg.content || '').then(() => showToast('已复制'));
    });
    card.querySelector('.compare-retry-btn').addEventListener('click', () => retryCompareMessage(msg, card));
  }

  async function parseCompareStream(response, onEvent) {
    if (!response.body) throw new Error('响应流不可用');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = '';
    const flush = (lines) => {
      for (const line of lines) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        if (line.startsWith('data:')) {
          let data;
          try { data = JSON.parse(line.slice(5).trim()); } catch { eventName = ''; continue; }
          onEvent(eventName, data);
          eventName = '';
        }
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      flush(lines);
    }
    buffer += decoder.decode();
    if (buffer) flush(buffer.split('\n'));
  }

  async function runCompareModel(conv, userMsg, modelId, compareGroupId, existingCard = null, compareIndex = 0) {
    const runId = uid();
    const startedAt = Date.now();
    const card = existingCard || createCompareCard(modelId, compareGroupId, compareIndex);
    const controller = new AbortController();
    state.activeRuns.set(runId, controller);
    updateCompareCard(card, 'generating');
    card.querySelector('.typing-text').textContent = '生成中';
    card.querySelector('.compare-stop-btn').onclick = () => controller.abort();
    const contentElement = card.querySelector('.compare-card-content');
    const processElement = card.querySelector('.compare-card-process');
    const streamRenderer = createThrottledMarkdownRenderer(() => contentElement);
    let content = '';
    let thinking = '';
    let searchSources = null;
    let visionDescription = '';
    let completed = false;
    let status = 'generating';
    let error = '';

    await window.HLabsStorage.saveRun({
      id: runId, conversationId: conv.id, modelId, compareGroupId,
      status, startedAt, createdAt: startedAt,
    });

    try {
      const imageList = (userMsg.images || []).filter((image) => image.base64).map((image) => {
        const base64 = image.base64 || '';
        return {
          data: base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64,
          mimeType: image.mimeType || (base64.match(/^data:([^;]+);/) || [])[1] || 'image/jpeg',
        };
      });
      const messages = serializeMessagesForApi(
        conv.messages.filter((message) =>
          message.compareGroupId !== compareGroupId &&
          (!message.compareGroupId || message.modelId === modelId)
        ),
        userMsg,
        modelId
      );
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
	        body: JSON.stringify({
	          messages,
	          images: imageList.length ? imageList : undefined,
	          thinkingDepth: state.thinkingDepth,
	          model: modelId,
	          personalization: state.personalization,
	          ...getModelProviderConfig(modelId),
	        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await parseCompareStream(response, (event, data) => {
        if (event === 'delta') {
          content += data.token || '';
          streamRenderer.update(content);
        } else if (event === 'thinking') {
          thinking += data.token || '';
          processElement.textContent = '正在推理…';
        } else if (event === 'image_description') {
          visionDescription = data.full || data.summary || '';
          processElement.textContent = data.error ? '图片分析失败，继续回答' : '图片分析完成';
        } else if (event.startsWith('search_')) {
          processElement.textContent = event === 'search_organizing' ? '正在整理搜索结果…' : '正在联网搜索…';
          if (event === 'search_plan' && Array.isArray(data.results)) searchSources = data.results;
        } else if (event === 'done') {
          completed = true;
        } else if (event === 'error') {
          throw new Error(data.message || '模型请求失败');
        }
        scrollBottom();
      });
      if (!completed) throw new Error('响应在完成前中断');
      status = 'completed';
    } catch (caught) {
      if (caught.name === 'AbortError') status = 'stopped';
      else {
        status = 'failed';
        error = caught.message || '模型请求失败';
      }
    }

    const endedAt = Date.now();
    const durationMs = endedAt - startedAt;
    state.activeRuns.delete(runId);
    streamRenderer.cancel();
    contentElement.innerHTML = content
      ? renderMarkdown(content)
      : `<div class="compare-empty">${escapeHtml(status === 'stopped' ? '已停止生成' : error)}</div>`;
    processElement.textContent = '';
    updateCompareCard(card, status, durationMs);
    const assistant = {
      id: uid(), role: 'assistant', content, modelId, runId, compareGroupId,
      compareIndex,
      status, durationMs, thinking: thinking || undefined,
      searchSources: searchSources || undefined,
      visionDescription: visionDescription || undefined,
    };
    conv.messages.push(assistant);
    if (visionDescription && !userMsg.imageDescription) userMsg.imageDescription = visionDescription;
    await window.HLabsStorage.saveRun({
      id: runId, conversationId: conv.id, modelId, compareGroupId, status,
      startedAt, endedAt, durationMs, error: error || undefined, createdAt: startedAt,
    });
    await persist();
    card.querySelector('.compare-copy-btn').onclick = () => navigator.clipboard.writeText(content).then(() => showToast('已复制'));
    card.querySelector('.compare-retry-btn').onclick = () => retryCompareMessage(assistant, card);
    return assistant;
  }

  async function retryCompareMessage(message, card) {
    if (state.isStreaming) return;
    const conv = getConv();
    if (!conv) return;
    const index = conv.messages.indexOf(message);
    const userMsg = [...conv.messages.slice(0, index)].reverse().find((item) => item.role === 'user');
    if (!userMsg) return;
    conv.messages = conv.messages.filter((item) => item !== message);
    card.querySelector('.compare-card-content').innerHTML = '<div class="typing-indicator"><span class="typing-text">等待中</span><span></span><span></span><span></span></div>';
    state.isStreaming = true;
    updateSendBtn();
    try {
      await runCompareModel(conv, userMsg, message.modelId, message.compareGroupId, card, message.compareIndex);
    } finally {
      state.isStreaming = false;
      updateSendBtn();
    }
  }

  /**
   * Convert a raw Error into a user-friendly Chinese message.
   * "Failed to fetch" / "TypeError: fetch failed" become something readable.
   */
  function friendlyError(err) {
    if (!err) return '请求失败';
    const msg = (err.message || String(err)).toLowerCase();
    if (msg.includes('failed to fetch') || msg.includes('fetch failed') || msg.includes('networkerror') || msg.includes('network error')) {
      return '网络请求失败，请检查模型供应商配置是否正确';
    }
    if (msg.includes('abort') || msg.includes('aborted')) {
      return '请求已取消';
    }
    if (msg.includes('401') || msg.includes('unauthorized')) {
      return 'API Key 无效或未授权';
    }
    if (msg.includes('402') || msg.includes('payment required')) {
      return 'API 需要付费或额度不足';
    }
    if (msg.includes('429') || msg.includes('rate limit')) {
      return '请求过于频繁，请稍后重试';
    }
    if (msg.includes('500') || msg.includes('internal server error')) {
      return '服务端内部错误';
    }
    return err.message || '请求失败，请检查模型配置';
  }
  window.__friendlyError = friendlyError;

  async function doSend(text, options = {}) {
    // Streaming lock: never start a second concurrent request mid-stream.
    if (state.isStreaming && !options.force) return;
    // Work / Code mode: delegate to agent module (Code uses Pi backend)
    if (state.appMode === 'work' || state.appMode === 'code') {
      const userText = text || dom.inputContent.textContent.trim();
      if (!userText) return;
      dom.inputContent.textContent = '';
      updateSendBtn();

      const shellMode = state.appMode;
      // Persist conversation so it survives page refresh
      let conv = getConv();
      if (!conv) {
        conv = newConv();
        // Stamp markers BEFORE navigateTo so handleRoute restores the right mode.
        conv.appMode = shellMode;
        conv.workSubMode =
          shellMode === 'code' ? 'code' : (window.__agent?.state?.workSubMode || 'agent');
        conv.clusterEnabled =
          shellMode === 'code' ? false : !!window.__agent?.state?.clusterEnabled;
        navigateTo('/c/' + conv.id);
      }
      conv.appMode = shellMode;
      conv.workSubMode =
        shellMode === 'code' ? 'code' : (window.__agent?.state?.workSubMode || 'agent');
      conv.clusterEnabled =
        shellMode === 'code' ? false : !!window.__agent?.state?.clusterEnabled;
      conv.messages.push({ role: 'user', content: userText });
      persist();
      renderHistory();
      updateTopBar();

      const agent = window.__agent;
      if (agent) {
        agent.setMessages([...agent.messages(), { role: 'user', content: userText }]);
        agent.renderWorkMessages?.();
        agent.sendMessage(agent.messages());
      } else {
        const event = new CustomEvent('app:before-send', {
          detail: { text: userText },
          cancelable: true,
        });
        document.dispatchEvent(event);
      }
      return;
    }

    const reuseLastUser = options.reuseLastUser === true;
    let userText = text || dom.inputContent.textContent.trim();
    if (!reuseLastUser && !userText && !state.attachments.length && !state.textAttachments.length) return;

    // If in welcome mode, create first conversation and navigate
    let conv;
    if (state.mode === 'welcome') {
      conv = newConv();
      navigateTo('/c/' + conv.id);
    } else {
      conv = ensureConv();
    }

    if (!conv) return;

    let userMsg;
    if (reuseLastUser) {
      const idx = lastUserIdx(conv.messages);
      if (idx < 0) return;
      userMsg = conv.messages[idx];
      userText = userMsg.content === '(图片分析)' ? '' : userMsg.content;
    } else {
      userMsg = {
        role: 'user',
        content: userText || '(图片分析)',
        images: state.attachments.length
          ? state.attachments.map((a) => ({ base64: a.base64, name: a.name, mimeType: a.mimeType }))
          : undefined,
        attachments: state.textAttachments.length ? state.textAttachments.map((item) => ({ ...item })) : undefined,
      };
      conv.messages.push(userMsg);
      void rememberFromUserMessage(userText, conv.id);
    }

	    if (!reuseLastUser && conv.title === '新对话') {
	      conv.title = '…';
	      persist();
	      renderHistory();
	      // Model-generated title, using the active model's own provider
	      fetch('/api/title', {
	        method: 'POST',
	        headers: { 'Content-Type': 'application/json', ...authHeaders() },
	        body: JSON.stringify({
	          message: userText || '(图片分析)',
	          model: getModel() || undefined,
	          ...getModelProviderConfig(getModel()),
	        }),
      }).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }).then((d) => {
	        if (d.title && d.title.length > 1) conv.title = d.title;
	        else conv.title = generateTitle(userText || '图片消息');
	        persist();
	        renderHistory();
	      }).catch(() => {
	        conv.title = generateTitle(userText || '图片消息');
	        persist();
	        renderHistory();
	      });
	    } else {
	      persist();
	      renderHistory();
	    }
	    renderMessages();

    dom.inputContent.textContent = '';
    state.attachments = [];
    state.textAttachments = [];
    renderAttachments();
    updateSendBtn();
    scrollBottom();

    // Create assistant message shell with typing indicator (single element, no remove+add jump)
    const asstDiv = document.createElement('div');
    asstDiv.className = 'message message-assistant';
    asstDiv.innerHTML = `
      <div class="message-avatar"><img src="/assets/logo.png" alt="HLabs" width="28" height="28" /></div>
      <div class="message-body">
        <div class="message-content markdown-body">
	          <div class="typing-indicator"><span class="typing-text">思考中</span><span></span><span></span><span></span></div>
	        </div>
		        <div class="message-actions" style="display:none">
          <button class="action-btn copy-btn" title="复制">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
          <button class="action-btn retry-btn" title="重新生成">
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
    let visionFullDesc = '';
    let streamFailed = false;
    let streamCompleted = false;
    let streamRenderer = null;
    let searchResultCount = 0;

state.isStreaming = true;
		    const streamController = new AbortController();
		    state.abortController = streamController;
		    let streamAborted = false;
		    updateSendBtn();
		    setStreamingMode(true);

		    // Everything below runs inside try/finally so streaming state (send
		    // button, mode capsule) is always restored, even on setup failures.
		    try {
      asstDiv.querySelector('.message-body').insertAdjacentHTML('afterbegin', `
        <div class="single-run-meta"><strong>${escapeHtml(modelName(selectedModel))}</strong><span>生成中</span><span class="single-run-duration"></span></div>`);
      await window.HLabsStorage.saveRun({
        id: singleRunId, conversationId: conv.id, modelId: selectedModel,
        status: 'generating', startedAt: singleStartedAt, createdAt: singleStartedAt,
      });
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

      const requestBody = {
        messages: msgsForAPI,
        images: imageList.length ? imageList : undefined,
        thinkingDepth: state.thinkingDepth,
        model: selectedModel,
        personalization: effectivePersonalization(),
        attachments: userMsg.attachments,
        ...getModelProviderConfig(selectedModel),
      };

const res = await fetch('/api/chat', {
		        method: 'POST',
		        headers: { 'Content-Type': 'application/json', ...authHeaders() },
		        body: JSON.stringify(requestBody),
		        signal: streamController.signal,
		      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      // Transition: remove typing indicator, insert three stable sub-containers
      const contentDiv = asstDiv.querySelector('.message-content');
      const typingIndicator = contentDiv.querySelector('.typing-indicator');
      if (typingIndicator) typingIndicator.remove();

      // Unified process timeline + independent response container prevent layout jumping
      const processTimeline = createProcessTimelineElement('思考与联网处理中…');
      processTimeline.classList.add('is-running');
      const processDiv = processTimeline.querySelector('.process-timeline-body');
      const responseDiv = document.createElement('div');
      contentDiv.appendChild(responseDiv);
      streamRenderer = createThrottledMarkdownRenderer(() => responseDiv);

      function ensureProcessTimeline() {
        if (!processTimeline.isConnected) contentDiv.insertBefore(processTimeline, responseDiv);
      }

      let currentEvent = '';
      let searchBar = null;       // search process indicator element
      let thinkingEl = null;      // reasoning step inside the timeline

      function setSearchBar(html) {
        ensureProcessTimeline();
        if (!searchBar) {
          searchBar = document.createElement('div');
          searchBar.className = 'process-bar process-step process-status';
          appendBeforeThought(processDiv, searchBar);
        }
        searchBar.innerHTML = html;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error('响应没有可读取的数据流');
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
                    appendBeforeThought(processDiv, desc);
                    scrollBottom();
                  } else if (d.error) {
                    ensureProcessTimeline();
                    const info = document.createElement('div');
                    info.className = 'process-step process-error';
                    info.textContent = '[图片分析失败]';
                    appendBeforeThought(processDiv, info);
                    scrollBottom();
                  }
                  break;
                }
                case 'search_planning': {
                  setProcessTimelineLabel(processTimeline, '正在思考并准备联网…');
                  setSearchBar('<span class="process-dot"></span><span>分析问题，准备联网搜索…</span>');
                  scrollBottom();
                  break;
                }
                case 'search_plan': {
                  const queries = d.queries || [];
                  const roundHint = d.round != null ? ` (第${d.round + 1}轮)` : '';
                  setSearchBar(`<span class="process-dot"></span><span>正在搜索 ${queries.length || 1} 个关键词${roundHint}…</span>`);
                  scrollBottom();
                  break;
                }
                case 'search_progress': {
                  if (d.totalResults) {
                    searchResultCount = Math.max(searchResultCount, Number(d.totalResults) || 0);
                    setSearchBar(`<span class="process-dot"></span><span>搜索到 ${searchResultCount} 个网页</span>`);
                    if (d.results && d.results.length) {
                      searchSources = d.results.map((r, i) => ({ url: r.url, title: r.title, index: i + 1 }));
                      updateProcessSearch(processDiv, searchSources, searchResultCount);
                    }
                  } else if (d.totalQueries) {
                    setSearchBar(`<span class="process-dot"></span><span>正在搜索 ${d.totalQueries} 个关键词…</span>`);
                  } else if (d.error) {
                    setSearchBar(`<span class="process-dot is-error"></span><span>${escapeHtml(d.error)}</span>`);
                  }
                  scrollBottom();
                  break;
                }
                case 'search_reading': {
                  setSearchBar(`<span class="process-dot"></span><span>正在浏览 ${d.totalResults || searchResultCount || 0} 个页面，提取关键信息…</span>`);
                  scrollBottom();
                  break;
                }
                case 'search_analysis': {
                  setSearchBar('<span class="process-dot"></span><span>正在整理页面中的关键信息…</span>');
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({ ...source, index: index + 1 }));
                    updateProcessSearch(processDiv, searchSources, searchResultCount || searchSources.length);
                  }
                  scrollBottom();
                  break;
                }
                case 'search_evaluating': {
                  if (d.done) {
                    setSearchBar('<span class="process-status-check">✓</span><span>已获得足够信息</span>');
                  } else if (d.needsMore) {
                    setSearchBar('<span class="process-dot"></span><span>继续搜索缺失信息…</span>');
                  } else {
                    setSearchBar('<span class="process-dot"></span><span>正在评估信息是否充足…</span>');
                  }
                  scrollBottom();
                  break;
                }
                case 'search_organizing': {
                  searchResultCount = Number(d.totalResults) || searchResultCount;
                  setSearchBar(`<span class="process-status-check">✓</span><span>搜索到 ${searchResultCount} 个网页</span>`);
                  updateProcessSearch(processDiv, searchSources || [], searchResultCount);
                  scrollBottom();
                  break;
                }
                case 'thinking': {
                  // Don't accumulate or show thinking when depth is none
                  if (state.thinkingDepth === 'none') break;
                  thinkingContent += (d.token || '');
                  ensureProcessTimeline();
                  setProcessTimelineLabel(processTimeline, '正在思考…');
                  if (!thinkingEl) {
                    thinkingEl = addProcessThought(processDiv, '');
                  }
                  const tc = thinkingEl.querySelector('.process-step-text');
                  tc.textContent = thinkingContent;
                  scrollBottom();
                  break;
                }
                case 'delta': {
                  fullContent += (d.token || '');
                  // Throttle rendering: at most one update per animation frame
                  if (!streamCompleted && !streamFailed) {
                    streamRenderer.update(fullContent);
                    scrollBottom();
                  }
                  break;
                }
                case 'done': {
                  // Final render + show actions
                  streamCompleted = true;
                  streamRenderer.flush(fullContent);
                  if (processTimeline.isConnected) {
                    processTimeline.classList.remove('is-running');
                    setProcessTimelineLabel(
                      processTimeline,
                      completedProcessLabel(Boolean(thinkingContent), searchResultCount > 0, Date.now() - singleStartedAt)
                    );
                  }
                  const doneActions = asstDiv.querySelector('.message-actions');
                  if (doneActions) doneActions.style.display = '';
                  scrollBottom();
                  break;
                }
                case 'error': {
                  streamFailed = true;
                  streamRenderer.cancel();
                  if (processTimeline.isConnected) {
                    processTimeline.classList.remove('is-running');
                    setProcessTimelineLabel(processTimeline, '处理未完成');
                  }
                  const err = document.createElement('div');
                  err.style.color = 'var(--danger)';
                  err.textContent = '错误: ' + (d.message || '未知错误');
                  responseDiv.appendChild(err);
                  break;
                }
              }
            } catch { /* skip bad JSON */ }
            currentEvent = '';
          }
        }
      }

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buf += decoder.decode();
          if (buf.trim()) flushLines(buf.split('\n'));
          break;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        flushLines(lines);
      }

      if (streamFailed) return;
      if (!streamCompleted) throw new Error('响应在完成前中断');

      // Save assistant message
      const asstMsg = {
        id: uid(), role: 'assistant', content: fullContent,
        modelId: selectedModel, runId: singleRunId, status: 'completed',
        durationMs: Date.now() - singleStartedAt,
      };
      if (searchSources) asstMsg.searchSources = searchSources;
      if (searchResultCount) asstMsg.searchResultCount = searchResultCount;
      if (thinkingContent) asstMsg.thinking = thinkingContent;
      if (visionFullDesc) asstMsg.visionDescription = visionFullDesc;
      if (visionFullDesc) userMsg.imageDescription = visionFullDesc;
      conv.messages.push(asstMsg);
      persist();

      // Wire copy/retry
      asstDiv.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(fullContent).then(() => showToast('已复制'));
      });
      asstDiv.querySelector('.retry-btn').addEventListener('click', () => {
        retryConversation(conv);
      });

} catch (err) {
      if (streamRenderer) streamRenderer.cancel();
      if (err.name === 'AbortError' || streamController.signal.aborted) {
        streamAborted = true;
        // Persist partial response if we received any tokens
        if (fullContent || thinkingContent) {
          const asstMsg = {
            id: uid(), role: 'assistant', content: fullContent || '(已停止)',
            modelId: selectedModel, runId: singleRunId, status: 'stopped',
            durationMs: Date.now() - singleStartedAt,
          };
          if (searchSources) asstMsg.searchSources = searchSources;
          if (searchResultCount) asstMsg.searchResultCount = searchResultCount;
          if (thinkingContent) asstMsg.thinking = thinkingContent;
          if (visionFullDesc) asstMsg.visionDescription = visionFullDesc;
          if (visionFullDesc) userMsg.imageDescription = visionFullDesc;
          conv.messages.push(asstMsg);
          persist();
        } else {
          // Remove empty assistant shell typing state on full cancel
          const contentDiv = asstDiv.querySelector('.message-content');
          if (contentDiv) {
            contentDiv.innerHTML = '<div style="color:var(--text-muted);font-size:13px">已停止生成</div>';
          }
        }
        showToast('已停止生成');
      } else {
        const friendlyMsg = friendlyError(err);
        showToast(friendlyMsg);
        const errContentDiv = asstDiv.querySelector('.message-content');
        if (errContentDiv) {
          errContentDiv.innerHTML = `<div style="color:var(--danger)">错误: ${escapeHtml(friendlyMsg)}</div>`;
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
      await window.HLabsStorage.saveRun({
        id: singleRunId, conversationId: conv.id, modelId: selectedModel,
        status: singleStatus, startedAt: singleStartedAt, endedAt: singleEndedAt,
        durationMs: singleEndedAt - singleStartedAt, createdAt: singleStartedAt,
      });
      const liveMeta = asstDiv.querySelector('.single-run-meta');
      if (liveMeta) liveMeta.innerHTML = `<strong>${escapeHtml(modelName(selectedModel))}</strong><span>${runStatusLabels[singleStatus]}</span><span>${formatDuration(singleEndedAt - singleStartedAt)}</span>`;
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
    // Chat-oriented defaults only. Do NOT clobber an already-restored Work mode
    // (handleRoute may have set appMode='work' before/after this runs).
    state.thinkingDepth = localStorage.getItem(
      state.appMode === 'work' || state.appMode === 'code'
        ? 'hlabs_thinking_work'
        : 'hlabs_thinking_chat'
    ) || localStorage.getItem('hlabs_thinking_chat') || 'max';
    state.thinkingDepth = normalizeDepthForModel(state.model, state.thinkingDepth);
    if (state.appMode !== 'work' && state.appMode !== 'code') {
      state.appMode = 'chat';
      localStorage.setItem('hlabs_thinking_chat', state.thinkingDepth);
      dom.inputContent.setAttribute('placeholder', '输入消息… (Shift+Enter 换行)');
      closeComposerMenus();
      updateChipStates();
      renderHistory();
      renderMessages();
      applyLayout(getConv() ? 'chat' : 'welcome');
      updateSendBtn();
    } else {
      updateChipStates();
      updateSendBtn();
      updateTopBar();
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  INIT
  // ═══════════════════════════════════════════════════════════════════
	  async function init() {
	    dom.inputContent.setAttribute('contenteditable', 'false');
	    dom.inputContent.setAttribute('aria-disabled', 'true');
	    dom.inputContent.setAttribute('placeholder', '正在加载本地数据…');
		    const storageState = await window.HLabsStorage.init();
		    state.conversations = await window.HLabsStorage.listConversations();
		    state.activeProjectId = window.HLabsStorage.DEFAULT_PROJECT_ID;
    state.personalization = await window.HLabsStorage.getSetting('personalization', { tone: 'default', customInstructions: '' });
    state.profile = await window.HLabsStorage.getSetting('profile', { nickname: '', occupation: '', details: '' });
    state.memoryEnabled = await window.HLabsStorage.getSetting('memoryEnabled', true);
    state.modelSettings = await window.HLabsStorage.getSetting('modelSettings', { disabledModels: [], customProviders: [] });
    state.agentSettings = await window.HLabsStorage.getSetting('agentSettings', { permissionMode: 'ask' });
    syncAgentSettings();
    state.memories = await window.HLabsStorage.listMemories();
    state.appMode = 'chat';
	    state.activeId = storageState.activeConversationId;
	    state.storageReady = true;
	    if (storageState.migration?.migrated) {
	      showToast(`已迁移 ${storageState.migration.count} 个本地会话`);
	    }
	    await loadModels();
	    document.dispatchEvent(new CustomEvent('hlabs:model-change'));
	    dom.inputContent.setAttribute('contenteditable', 'true');
	    dom.inputContent.removeAttribute('aria-disabled');
	    dom.inputContent.setAttribute('placeholder', '输入消息… (Shift+Enter 换行)');
    // Chat defaults first, then route may restore Work and override appMode.
    await setAppMode();
    handleRoute();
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
	    dom.sidebarToggle.addEventListener('click', () => {
	      dom.sidebar.classList.toggle('collapsed');
	      localStorage.setItem('hlabs_sidebar_collapsed',
	        dom.sidebar.classList.contains('collapsed') ? '1' : '0');
	      updateNavPosition();
	    });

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

	    // Floating nav buttons
	    document.getElementById('nav-toggle')?.addEventListener('click', () => {
	      dom.sidebar.classList.toggle('collapsed');
	      localStorage.setItem('hlabs_sidebar_collapsed',
	        dom.sidebar.classList.contains('collapsed') ? '1' : '0');
	      updateNavPosition();
	    });
	    document.getElementById('nav-new-chat')?.addEventListener('click', () => void startNewSession());

		    // Search modal
		    const searchModal = document.getElementById('search-modal');
		    const searchModalInput = document.getElementById('search-modal-input');
		    const searchModalResults = document.getElementById('search-modal-results');
		    const searchModalClose = document.querySelector('.search-modal-close');

		    function openSearchModal() {
		      if (!searchModal) return;
		      searchModal.style.display = 'flex';
		      searchModalInput.value = '';
		      searchModalInput.focus();
		      renderSearchResults('');
		    }

		    function closeSearchModal() {
		      if (!searchModal) return;
		      searchModal.style.display = 'none';
		    }

		    function renderSearchResults(query) {
		      if (!searchModalResults) return;
		      const q = query.toLowerCase().trim();
		      const convs = state.conversations.filter((c) => {
		        if (!q) return true;
		        const titleMatch = (c.title || '').toLowerCase().includes(q);
		        const firstMsg = c.messages[0]?.content || '';
		        const contentMatch = firstMsg.toLowerCase().includes(q);
		        return titleMatch || contentMatch;
		      });

		      if (convs.length === 0) {
		        searchModalResults.innerHTML = `<div class="search-empty">${q ? '未找到相关对话' : '输入关键词搜索历史对话'}</div>`;
		        return;
		      }

		      searchModalResults.innerHTML = convs.map((c) => {
		        const firstMsg = c.messages[0]?.content || '';
		        const preview = firstMsg.replace(/\n/g, ' ').trim().slice(0, 60);
		        const time = c.createdAt ? formatTime(c.createdAt) : '';
		        const isActive = c.id === state.activeId;
                return `<div class="search-result-item${isActive ? ' active' : ''}" data-id="${escapeAttr(c.id)}">
		          <div class="search-result-icon">
		            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
		              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
		            </svg>
		          </div>
		          <div class="search-result-info">
		            <div class="search-result-title">${escapeHtml(c.title)}</div>
		            <div class="search-result-preview">${escapeHtml(preview)}</div>
		          </div>
		          <div class="search-result-time">${time}</div>
		        </div>`;
		      }).join('');

		      // Click handler via delegation
		      searchModalResults.querySelectorAll('.search-result-item').forEach((el) => {
		        el.addEventListener('click', () => {
		          const id = el.dataset.id;
		          if (id) switchConv(id);
		          closeSearchModal();
		        });
		      });
		    }

		    function formatTime(ts) {
		      const d = new Date(ts);
		      const now = new Date();
		      const diff = now - d;
		      const oneDay = 86400000;
		      if (diff < oneDay) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
		      if (diff < 2 * oneDay) return '昨天';
		      if (diff < 7 * oneDay) return d.toLocaleDateString('zh-CN', { weekday: 'short' });
		      return d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
		    }

		    // Search trigger → open modal
		    dom.searchTrigger.addEventListener('click', (e) => {
		      e.stopPropagation();
		      openSearchModal();
		    });

		    // Modal input → real-time filter
		    searchModalInput.addEventListener('input', () => {
		      renderSearchResults(searchModalInput.value);
		    });

		    // Close: X button
		    searchModalClose.addEventListener('click', closeSearchModal);

		    // Close: overlay click
		    searchModal.addEventListener('click', (e) => {
		      if (e.target === searchModal) closeSearchModal();
		    });

		    // Close: Escape
		    searchModalInput.addEventListener('keydown', (e) => {
		      if (e.key === 'Escape') closeSearchModal();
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
    dom.inputContent.addEventListener('input', updateSendBtn);
    dom.inputContent.addEventListener('compositionstart', () => { composerIsComposing = true; });
    dom.inputContent.addEventListener('compositionend', () => { composerIsComposing = false; });
    dom.inputContent.addEventListener('blur', () => { composerIsComposing = false; });
    dom.inputContent.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        if (e.isComposing || composerIsComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (state.isStreaming) return; // 流式中 Enter 忽略，不发起第二个并发请求
        if (!dom.sendBtn.disabled) doSend();
      }
    });

    // Send
    dom.sendBtn.addEventListener('click', () => {
      if (state.isStreaming) {
        stopStreaming();
        return;
      }
      doSend();
    });

    // The plus button opens file picker in Chat mode, or popover menu in Work/Code.
    dom.toolsBtn.addEventListener('click', (e) => {
      if (state.appMode === 'work' || state.appMode === 'code') {
        e.stopPropagation();
        const permMenu = document.getElementById('permission-menu');
        const modeMenu = document.getElementById('workmode-menu');
        if (permMenu) permMenu.style.display = 'none';
        if (modeMenu) modeMenu.style.display = 'none';
        document.getElementById('permission-btn')?.setAttribute('aria-expanded', 'false');
        document.getElementById('workmode-btn')?.setAttribute('aria-expanded', 'false');
        const popover = document.getElementById('tools-popover');
        if (popover) {
          popover.style.display = popover.style.display !== 'none' ? 'none' : '';
        }
      } else {
        dom.fileInput.click();
      }
    });
    dom.fileInput.addEventListener('change', async (e) => { await handleFiles(e.target.files); e.target.value = ''; });

    // Drag-drop
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer.files.length) {
        const files = Array.from(e.dataTransfer.files);
        void handleFiles(files);
      }
    });

    // Paste image
    dom.inputContent.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) handleFiles([file]);
          break;
        }
      }
    });

    // Code button delegation (copy + download via Map ids)
    dom.messages.addEventListener('click', (e) => {
      const btn = e.target.closest('.code-btn');
      if (!btn) return;
      const code = codeBlocks.get(btn.dataset.codeId);
      if (code == null) return;
      if (btn.classList.contains('copy-code-btn')) {
        navigator.clipboard.writeText(code).then(() => showToast('代码已复制'));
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
	        const modal = document.getElementById('search-modal');
	        if (modal) {
	          modal.style.display = 'flex';
	          const input = document.getElementById('search-modal-input');
	          if (input) { input.value = ''; input.focus(); }
	          const results = document.getElementById('search-modal-results');
	          if (results) results.innerHTML = '<div class="search-empty">输入关键词搜索历史对话</div>';
	        }
        renderHistory();
      }
    });

    // Close popovers on outside click
    document.addEventListener('click', (e) => {
      if (e.target.closest?.('#settings-btn')) {
        openSettingsModal();
        return;
      }
	      if (!e.target.closest?.('.composer-menu') && !e.target.closest?.('#model-control-btn') && !e.target.closest?.('#depth-control-btn')) closeComposerMenus();
      const popover = document.getElementById('settings-popover');
      if (popover && popover.classList.contains('open')
          && !popover.contains(e.target)
          && !dom.settingsBtn.contains(e.target)) {
        popover.classList.remove('open');
      }
    });

    // Scroll tracking
    initScrollTracking();
    window.addEventListener('pagehide', releaseAllObjectUrls);


    // V1 is light-only; clear stale preferences from earlier builds.
    localStorage.removeItem('hlabs_theme');
    initSettingsPopover();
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
      if (opt.dataset.section) {
        renderModeControlMenu(opt.dataset.section);
        return;
      }
      if (opt.dataset.back) {
        renderModeControlMenu('root');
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
        showToast('该模型尚未配置对应 API Key');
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
            price: '自定义',
            capabilities: ['对话'],
            // Thinking depth is available for every model: the backend drops
            // reasoning_effort automatically when a provider rejects it.
            thinking: true,
            icon: '🔌',
            available: true,
            custom: true,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
            apiFormat: provider.apiFormat,
          });
        }
      }
    }
  }

  /**
   * Save work mode messages to the conversation store so they survive page refresh.
   * Called by app-agent.js after each agent response completes.
   */
  window.__saveWorkConv = function (msgs) {
    const conv = getConv();
    if (!conv || (state.appMode !== 'work' && state.appMode !== 'code')) return;
    // Persist the full multi-turn Work/Code history (user + assistant + tool),
    // stripping only system prompts. Do NOT collapse to the last user message.
    const next = [];
    for (const m of msgs || []) {
      if (!m || m.role === 'system') continue;
      next.push(m);
    }
    // Fallback: if agent state somehow has no user turns, keep prior users.
    if (!next.some((m) => m.role === 'user') && Array.isArray(conv.messages)) {
      for (const m of conv.messages) {
        if (m.role === 'user') next.unshift(m);
      }
    }
    conv.messages = next;
    conv.appMode = state.appMode;
    conv.workSubMode =
      state.appMode === 'code' ? 'code' : (window.__agent?.state?.workSubMode || 'agent');
    conv.clusterEnabled =
      state.appMode === 'code' ? false : !!window.__agent?.state?.clusterEnabled;
    // Prefer first user prompt as title when still default
    if (!conv.title || conv.title === '新对话') {
      const firstUser = next.find((m) => m.role === 'user' && m.content);
      if (firstUser) {
        const t = String(firstUser.content).replace(/\s+/g, ' ').trim();
        conv.title = t.length > 40 ? t.slice(0, 39) + '…' : t;
      }
    }
    persist();
    renderHistory();
    updateTopBar();
    window.__agent?.syncChrome?.();
  };

  init().catch((error) => {
    console.error(error);
    state.storageReady = false;
    dom.inputContent.setAttribute('contenteditable', 'false');
    dom.inputContent.setAttribute('placeholder', '本地存储初始化失败');
    dom.messages.innerHTML = `<div class="welcome"><h1>无法加载本地数据</h1><p style="color:var(--text-muted);margin-top:8px">${escapeHtml(error.message || 'IndexedDB 初始化失败')}</p></div>`;
  });
})();

/* ─── HLabs Work Agent Mode ─── */
(function () {
  'use strict';

  // ─── State ───
  const agentState = {
    taskId: null,
    /** Secret from agent_start; required on /decision */
    decisionToken: null,
    stepCount: 0,
    isRunning: false,
    messages: [],
    abortController: null,
    permissionMode: 'ask',
    workSubMode: 'agent', // 'agent' | 'goal' | 'plan'
    /** false = solo Agent (no spawn); true = Agent 集群 (spawn_agent enabled) */
    clusterEnabled: false,
    userScrolledUp: false,
    /** true when the user collapsed the roster sidebar (hides until re-opened) */
    sidebarCollapsed: false,
    /** agentId selected in the roster; its live detail shows below the list */
    selectedAgentId: null,
    /** @type {Map<string, {agentId:string, role:string, task:string, status:string, el:HTMLElement|null, toolCallId?:string}>} */
    subagents: new Map(),
    approvalQueue: [],
    approvalBusy: false,
    /** Wall-clock for "已工作 X 分 Y 秒" */
    runStartedAt: 0,
    runElapsedMs: 0,
    elapsedTimer: null,
    /** Git panel — default collapsed pill like reference UI */
    gitPanelOpen: false,
    gitFilesOpen: false,
    gitSummary: null,
    gitBranches: null,
    gitRefreshing: false,
  };

  const THINK_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a7 7 0 0 0-4 12.7c.5.4 1 1 1 2v.3h6v-.3c0-1 .5-1.6 1-2A7 7 0 0 0 12 2z"/><path d="M9 18h6M10 22h4"/></svg>';

  let gitRefreshTimer = null;

  const PERMISSION_MODES = ['ask', 'auto', 'full'];
  const PERMISSION_LABELS = {
    ask: '变更前确认',
    auto: '自动编辑',
    full: '完全访问',
  };
  // Work-mode pill only switches Agent ↔ 集群; Goal/Plan stay in the + menu.
  const WORKMODE_KEYS = ['agent', 'cluster'];
  const WORKMODE_LABELS = {
    agent: 'Agent',
    cluster: '集群',
  };

  function persistAgentSettings( partial ) {
    if (!window.__appState) return;
    window.__appState.agentSettings = {
      ...(window.__appState.agentSettings || {}),
      ...partial,
    };
    if (window.HLabsStorage) {
      window.HLabsStorage.setSetting('agentSettings', {
        ...(window.__appState.agentSettings || {}),
      }).catch(() => {});
    }
  }

  function closeComposerDropdowns(exceptId) {
    for (const id of ['permission-menu', 'workmode-menu', 'tools-popover']) {
      if (exceptId && id === exceptId) continue;
      const el = document.getElementById(id);
      if (el) el.style.display = 'none';
    }
    const permBtn = document.getElementById('permission-btn');
    const modeBtn = document.getElementById('workmode-btn');
    if (permBtn && exceptId !== 'permission-menu') permBtn.setAttribute('aria-expanded', 'false');
    if (modeBtn && exceptId !== 'workmode-menu') modeBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleMenu(menuId, btnId) {
    const menu = document.getElementById(menuId);
    const btn = document.getElementById(btnId);
    if (!menu || !btn) return;
    const open = menu.style.display !== 'none';
    closeComposerDropdowns(open ? null : menuId);
    menu.style.display = open ? 'none' : '';
    btn.setAttribute('aria-expanded', open ? 'false' : 'true');
  }

  // ─── Permission dropdown ───
  function initPermissionBtn() {
    const btn = document.getElementById('permission-btn');
    const label = document.getElementById('permission-label');
    const menu = document.getElementById('permission-menu');
    if (!btn || !label || !menu) return;

    const savedMode = window.__appState?.agentSettings?.permissionMode;
    if (savedMode && PERMISSION_MODES.includes(savedMode)) {
      agentState.permissionMode = savedMode;
    }
    syncPermissionUI();

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (agentState.isRunning) return;
      toggleMenu('permission-menu', 'permission-btn');
    });

    menu.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = e.target.closest('[data-permission]');
      if (!item || agentState.isRunning) return;
      const mode = item.dataset.permission;
      if (!PERMISSION_MODES.includes(mode)) return;
      agentState.permissionMode = mode;
      syncPermissionUI();
      closeComposerDropdowns();
      persistAgentSettings({ permissionMode: mode });
    });
  }

  function syncPermissionUI() {
    const label = document.getElementById('permission-label');
    const btn = document.getElementById('permission-btn');
    const menu = document.getElementById('permission-menu');
    const mode = agentState.permissionMode;
    if (label) {
      label.textContent = PERMISSION_LABELS[mode] || PERMISSION_LABELS.ask;
    }
    if (btn) {
      btn.classList.toggle('is-full-access', mode === 'full');
    }
    if (menu) {
      menu.querySelectorAll('[data-permission]').forEach((el) => {
        el.classList.toggle('is-selected', el.dataset.permission === mode);
      });
    }
  }

  function showPermissionBtn(show) {
    const wrap = document.getElementById('permission-wrap');
    if (wrap) wrap.style.display = show ? '' : 'none';
    if (!show) closeComposerDropdowns();
  }

  // ─── Work mode dropdown: Agent / 集群 only ───
  function currentWorkModeKey() {
    // Goal/Plan are independent sub-modes selected via + menu; pill shows Agent/集群.
    return agentState.clusterEnabled ? 'cluster' : 'agent';
  }

  function applyWorkModeKey(key) {
    // From + menu: goal / plan (not in WORKMODE_KEYS of the pill)
    if (key === 'goal' || key === 'plan') {
      agentState.workSubMode = key;
      syncWorkModeUI();
      if (window.__appState?.appMode === 'work') renderWorkView();
      window.__updateTopBar?.();
      persistAgentSettings({
        clusterEnabled: agentState.clusterEnabled,
        workSubMode: agentState.workSubMode,
      });
      return;
    }
    if (!WORKMODE_KEYS.includes(key)) return;
    if (key === 'agent') {
      agentState.workSubMode = 'agent';
      agentState.clusterEnabled = false;
    } else if (key === 'cluster') {
      agentState.workSubMode = 'agent';
      agentState.clusterEnabled = true;
    }
    syncWorkModeUI();
    if (window.__appState?.appMode === 'work') {
      renderWorkView();
    }
    syncSwarmSidebarVisibility();
    window.__updateTopBar?.();
    persistAgentSettings({
      clusterEnabled: agentState.clusterEnabled,
      workSubMode: agentState.workSubMode,
    });
  }

  function initClusterBtn() {
    // Kept name for init() compatibility; now drives the unified work-mode menu.
    const btn = document.getElementById('workmode-btn');
    const label = document.getElementById('workmode-label');
    const menu = document.getElementById('workmode-menu');
    if (!btn || !label || !menu) return;

    const savedCluster = window.__appState?.agentSettings?.clusterEnabled;
    if (typeof savedCluster === 'boolean') agentState.clusterEnabled = savedCluster;
    const savedSub = window.__appState?.agentSettings?.workSubMode;
    if (savedSub === 'agent' || savedSub === 'goal' || savedSub === 'plan') {
      agentState.workSubMode = savedSub;
    }
    syncWorkModeUI();

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (agentState.isRunning) return;
      toggleMenu('workmode-menu', 'workmode-btn');
    });

    menu.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = e.target.closest('[data-workmode]');
      if (!item || agentState.isRunning) return;
      applyWorkModeKey(item.dataset.workmode);
      closeComposerDropdowns();
    });
  }

  function syncWorkModeUI() {
    const key = currentWorkModeKey();
    const label = document.getElementById('workmode-label');
    const btn = document.getElementById('workmode-btn');
    const menu = document.getElementById('workmode-menu');
    if (label) label.textContent = WORKMODE_LABELS[key] || 'Agent';
    if (btn) {
      btn.classList.toggle('is-cluster', key === 'cluster');
      btn.title = `工作模式：${WORKMODE_LABELS[key] || 'Agent'}`;
    }
    if (menu) {
      menu.querySelectorAll('[data-workmode]').forEach((el) => {
        el.classList.toggle('is-selected', el.dataset.workmode === key);
      });
    }
  }

  // Legacy name used by switchAppMode
  function syncClusterBtn() {
    syncWorkModeUI();
  }

  function showClusterBtn(show) {
    const wrap = document.getElementById('workmode-wrap');
    if (wrap) wrap.style.display = show ? '' : 'none';
    if (!show) closeComposerDropdowns();
  }

  // ─── Mode Capsule ───
  let capsuleItems = null;

  function initCapsule() {
    capsuleItems = document.querySelectorAll('.mode-capsule-item');
    if (!capsuleItems.length) return;

   capsuleItems.forEach((item) => {
     item.addEventListener('click', () => {
       const appState = window.__appState;
       // Self-heal: if the streaming flag is stuck but nothing is actually
       // running (no abort controller, no compare runs, no agent task),
       // clear it instead of wedging mode switching forever.
       if (
         appState?.isStreaming &&
         !agentState.isRunning &&
         !appState.abortController &&
         !(appState.activeRuns && appState.activeRuns.size > 0)
       ) {
         appState.isStreaming = false;
         setCapsuleLocked(false);
       }
       // Lock switching when a task/stream is active
       if (agentState.isRunning || appState?.isStreaming) {
         return;
       }
       // Defense-in-depth: also respect the .locked CSS class
       const capsule = document.getElementById('mode-capsule');
       if (capsule?.classList.contains('locked')) {
         return;
       }
       const mode = item.dataset.mode;
       if (mode === (appState?.appMode || 'chat')) return;
       switchAppMode(mode);
     });
   });
  }

  /** Update capsule locked state visually */
  function setCapsuleLocked(locked) {
    const capsule = document.getElementById('mode-capsule');
    if (capsule) capsule.classList.toggle('locked', locked);
  }

  function updateCapsule(mode) {
    capsuleItems?.forEach((item) => {
      item.classList.toggle('active', item.dataset.mode === mode);
    });
  }

  // ─── + Tools Popover (input area "+" expands menu) ───
  function initToolsPopover() {
    const popover = document.getElementById('tools-popover');
    const toolsBtn = document.getElementById('tools-btn');
    if (!popover || !toolsBtn) return;

    // Item click: file / goal / plan only (Agent lives in work-mode menu)
    popover.addEventListener('click', (e) => {
      const item = e.target.closest('.tools-popover-item');
      if (!item) return;
      e.stopPropagation();

      const action = item.dataset.action;
      if (action === 'file') {
        const fileInput = document.getElementById('file-input');
        if (fileInput) fileInput.click();
      } else if (action === 'goal' || action === 'plan') {
        applyWorkModeKey(action);
      }
      popover.style.display = 'none';
    });

    // Close composer dropdowns on outside click
    document.addEventListener('click', (e) => {
      const t = e.target;
      if (
        t.closest?.('#permission-wrap') ||
        t.closest?.('#workmode-wrap') ||
        t.closest?.('#tools-popover') ||
        t.closest?.('#tools-btn')
      ) {
        return;
      }
      closeComposerDropdowns();
    });
  }

  function isShellMode(mode) {
    return mode === 'work' || mode === 'code';
  }

  function isCodeMode() {
    return window.__appState?.appMode === 'code';
  }

  // ─── Switch App Mode ───
  function switchAppMode(mode) {
    if (agentState.isRunning) {
      return;
    }

    const mainArea = document.getElementById('main-area');
    if (!mainArea) return;

    // Update global state FIRST
    if (window.__appState) {
      window.__appState.appMode = mode;
    }

    if (isShellMode(mode)) {
      mainArea.classList.remove('welcome-layout', 'chat-layout', 'work-welcome');
      mainArea.classList.add('work-layout');
      updateCapsule(mode);
      showPermissionBtn(true);
      // Code is a top-level mode: no Agent/集群 pill, no swarm, no goal/plan.
      showClusterBtn(mode === 'work');
      showProjectDirBtn(true);
      if (mode === 'code') {
        agentState.clusterEnabled = false;
        agentState.workSubMode = 'code';
        showSwarmSidebar(false);
      }
      syncSwarmSidebarVisibility();
      syncToolsPopoverForMode(mode);
      syncAgentPlaceholder(mode);
      renderWorkView();
      syncAgentChrome();
      scheduleGitRefresh(0);
    } else {
      mainArea.classList.remove(
        'work-layout',
        'work-welcome',
        'has-swarm-sidebar',
        'has-agent-topbar',
        'has-git-panel'
      );
      hideAgentChrome();
      const popover = document.getElementById('tools-popover');
      if (popover) popover.style.display = 'none';
      updateCapsule('chat');
      showPermissionBtn(false);
      showClusterBtn(false);
      showProjectDirBtn(false);
      showSwarmSidebar(false);
      syncToolsPopoverForMode('chat');
      syncAgentPlaceholder('chat');
      const conv = window.__appState?.activeId;
      mainArea.classList.add(conv ? 'chat-layout' : 'welcome-layout');
      renderChatView();
    }

    document.dispatchEvent(new CustomEvent('hlabs:mode-change', {
      detail: { mode },
    }));
  }

  /** Hide Goal/Plan entries when not in Work mode. */
  function syncToolsPopoverForMode(mode) {
    const popover = document.getElementById('tools-popover');
    if (!popover) return;
    popover.querySelectorAll('[data-action="goal"], [data-action="plan"]').forEach((el) => {
      el.style.display = mode === 'work' ? '' : 'none';
    });
  }

  // ─── Render Work View ───
  function renderWorkView() {
    const messagesEl = document.getElementById('messages');
    const container = document.getElementById('messages-container');
    const mainArea = document.getElementById('main-area');
    if (!messagesEl) return;

    if (agentState.messages.length === 0) {
      mainArea?.classList.add('work-welcome');
      const welcomeContent = getWelcomeHTML(agentState.workSubMode);
      messagesEl.innerHTML = welcomeContent;
    } else {
      mainArea?.classList.remove('work-welcome');
      renderWorkMessages();
    }
    positionProjectDirBtn();
    syncAgentChrome();
    window.__updateTopBar?.();
    if (container) container.scrollTop = container.scrollHeight;
    updateScrollBottomBtn();
  }

  function syncAgentPlaceholder(mode) {
    const input = document.getElementById('input-content');
    if (!input) return;
    if (mode === 'work' || mode === 'code') {
      input.setAttribute('placeholder', '提出后续修改要求');
    } else {
      input.setAttribute('placeholder', '输入消息… (Shift+Enter 换行)');
    }
  }

  function getWelcomeHTML(_mode) {
    if (isCodeMode()) {
      const svg =
        '<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';
      return `<div class="welcome">
      <div class="welcome-logo">${svg}</div>
      <h1>Code Agent</h1>
      <p class="welcome-sub">Pi 驱动 · 读写编辑 · Shell · Skills</p>
    </div>`;
    }
    const svg = '<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"></rect><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"></path></svg>';
    return `<div class="welcome">
      <div class="welcome-logo">${svg}</div>
      <h1>有什么可以帮你？</h1>
    </div>`;
  }

  function renderChatView() {
    const msgs = document.getElementById('messages');
    if (!msgs) return;
    msgs.innerHTML = '';
    const event = new CustomEvent('app:refresh-view');
    document.dispatchEvent(event);
  }

  // ─── Render Work Messages (document stream) ───
  function renderWorkMessages() {
    const messagesEl = document.getElementById('messages');
    if (!messagesEl) return;

    // When messages exist, remove welcome-centered layout so messages-container
    // fills available space and input area stays at the bottom.
    const mainArea = document.getElementById('main-area');
    mainArea?.classList.remove('work-welcome');

    // Build tool result lookup map
    const toolResultMap = {};
    agentState.messages.forEach((msg) => {
      if (msg.role === 'tool' && msg.tool_call_id) {
        toolResultMap[msg.tool_call_id] = msg;
      }
    });

    let firstAssistant = true;
    const parts = agentState.messages.map((msg, msgIndex) => {
      if (msg.role === 'user') {
        return `<div class="message message-user"><div class="message-content">${escapeHtml(msg.content || '')}</div></div>`;
      }
      if (msg.role === 'assistant') {
        const toolCalls = msg.tool_calls || [];
        const text = msg.content || '';
        const reasoning = msg.reasoning || '';
        let prefix = '';
        if (firstAssistant) {
          firstAssistant = false;
          const elapsedLabel = formatElapsed(getDisplayedElapsedMs());
          if (elapsedLabel) {
            prefix = `<div class="work-elapsed" id="work-elapsed"><span>${escapeHtml(elapsedLabel)}</span><span class="work-elapsed-chevron">∨</span></div>`;
          }
        }
        let html = `${prefix}<div class="message message-assistant" data-msg-index="${msgIndex}">
          <div class="message-body">
            <div class="message-content markdown-body">`;
        if (reasoning) {
          const dur = formatThinkingDuration(msg.reasoningMs);
          html += thinkingBlockHTML(reasoning, dur, false);
        }
        if (text) {
          html += sanitizeHtml(marked.parse(text));
        }
        if (toolCalls.length > 0) {
          html += `<div class="tool-timeline">`;
          toolCalls.forEach((tc) => {
            const callId = tc.id || tc.toolCallId;
            const tr = toolResultMap[callId];
            const resultText = tr ? tr.content || '' : '';
            const statusHint = tr?.status || '';
            const isRejected =
              statusHint === 'rejected' ||
              resultText === '用户拒绝了此工具调用' ||
              resultText === '用户拒绝了此操作';
            const isError =
              statusHint === 'error' ||
              resultText.startsWith('错误:') ||
              resultText.startsWith('执行失败:');
            const lineState = !tr ? 'running' : isRejected ? 'rejected' : isError ? 'error' : 'done';
            const toolName = tc.function?.name || tc.name || '';
            html += toolLineHTML(
              callId,
              toolName,
              toolArgsPretty(tc.function?.arguments),
              resultText,
              lineState
            );
            if (toolName === 'spawn_agent') {
              html += renderSpawnSummaryHTML(resultText, lineState);
            }
          });
          html += `</div>`;
        }
        html += `</div>
            <div class="message-actions">
              <button class="action-btn copy-btn" type="button" title="复制">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
            </div>
          </div>
        </div>`;
        return html;
      }
      if (msg.role === 'tool') {
        return '';
      }
      return '';
    });

    messagesEl.innerHTML = parts.join('');

    const container = document.getElementById('messages-container');
    if (container && !agentState.userScrolledUp) {
      container.scrollTop = container.scrollHeight;
    }
    updateScrollBottomBtn();
    syncAgentSessionTitle();
  }

  function getDisplayedElapsedMs() {
    if (agentState.isRunning && agentState.runStartedAt) {
      return Date.now() - agentState.runStartedAt;
    }
    return agentState.runElapsedMs || 0;
  }

  function formatElapsed(ms) {
    if (!ms || ms < 1000) return '';
    const totalSec = Math.floor(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    if (min <= 0) return `已工作 ${sec} 秒`;
    return `已工作 ${min} 分 ${sec} 秒`;
  }

  function formatThinkingDuration(ms) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return '';
    const sec = Math.max(1, Math.round(ms / 1000));
    if (sec < 60) return `持续了${sec}秒`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem ? `持续了${min}分${rem}秒` : `持续了${min}分钟`;
  }

  function thinkingBlockHTML(reasoningText, durationLabel, open) {
    const dur = durationLabel
      ? `<span class="thinking-duration">${escapeHtml(durationLabel)}</span>`
      : '';
    return `<details class="thinking-block"${open ? ' open' : ''}>
      <summary>
        ${THINK_ICON}
        <span class="thinking-label">思考过程</span>
        ${dur}
        <span class="thinking-toggle">∨</span>
      </summary>
      <div class="thinking-content">${escapeHtml(reasoningText || '')}</div>
    </details>`;
  }

  function startElapsedTimer() {
    stopElapsedTimer();
    agentState.runStartedAt = Date.now();
    agentState.runElapsedMs = 0;
    agentState.elapsedTimer = setInterval(() => {
      const el = document.getElementById('work-elapsed');
      const label = formatElapsed(getDisplayedElapsedMs());
      if (el && label) {
        const span = el.querySelector('span');
        if (span) span.textContent = label;
      }
    }, 1000);
  }

  function stopElapsedTimer() {
    if (agentState.elapsedTimer) {
      clearInterval(agentState.elapsedTimer);
      agentState.elapsedTimer = null;
    }
    if (agentState.runStartedAt) {
      agentState.runElapsedMs = Date.now() - agentState.runStartedAt;
      agentState.runStartedAt = 0;
    }
  }

  function ensureElapsedBanner() {
    const messagesEl = document.getElementById('messages');
    if (!messagesEl) return;
    let el = document.getElementById('work-elapsed');
    const label = formatElapsed(getDisplayedElapsedMs());
    if (!label) return;
    if (!el) {
      el = document.createElement('div');
      el.id = 'work-elapsed';
      el.className = 'work-elapsed';
      el.innerHTML = `<span></span><span class="work-elapsed-chevron">∨</span>`;
      const firstAssistant = messagesEl.querySelector('.message-assistant');
      if (firstAssistant) messagesEl.insertBefore(el, firstAssistant);
      else messagesEl.appendChild(el);
    }
    const span = el.querySelector('span');
    if (span) span.textContent = label;
  }
  
  // ─── Tool line rendering (compact collapsible row) ───
  const TOOL_RESULT_DISPLAY_LIMIT = 4000;

  function toolArgsPretty(rawArgs) {
    if (rawArgs == null) return '';
    if (typeof rawArgs === 'string') {
      try { return JSON.stringify(JSON.parse(rawArgs), null, 2); } catch { return rawArgs; }
    }
    try { return JSON.stringify(rawArgs, null, 2); } catch { return String(rawArgs); }
  }

  function toolResultPretty(resultText) {
    const text = String(resultText || '');
    try {
      return JSON.stringify(JSON.parse(text), null, 2).slice(0, TOOL_RESULT_DISPLAY_LIMIT);
    } catch {
      return text.slice(0, TOOL_RESULT_DISPLAY_LIMIT);
    }
  }

  function toolLineStatusText(state) {
    if (state === 'running') return '执行中…';
    if (state === 'error') return '失败';
    if (state === 'rejected') return '已拒绝';
    return '完成';
  }

  /** One tool call as a single collapsed line; expand for args + result. */
  function toolLineHTML(callId, name, argsPretty, resultText, state) {
    const isSpawn = name === 'spawn_agent';
    const extraClass =
      (isSpawn ? ' tool-line-spawn' : '') +
      (state === 'running' ? ' tool-line-running'
      : state === 'error' || state === 'rejected' ? ' tool-line-error'
      : '');
    const resultDisplay = toolResultPretty(resultText);
    return `<details class="tool-line${extraClass}" id="tool-step-${escapeHtml(callId)}">
      <summary>
        <span class="tool-line-caret">›</span>
        <span class="tool-line-label">调用工具</span>
        <code class="tool-line-name">${escapeHtml(name)}</code>
        <span class="tool-line-status">${toolLineStatusText(state)}</span>
      </summary>
      <div class="tool-line-body">
        ${argsPretty ? `<div class="tool-line-section">参数</div><pre>${escapeHtml(argsPretty)}</pre>` : ''}
        <div class="tool-line-section">结果</div>
        <pre class="tool-line-result">${escapeHtml(resultDisplay || '…')}</pre>
        <div class="subagent-mount" id="subagent-mount-${escapeHtml(callId)}"></div>
      </div>
    </details>`;
  }

  function renderSpawnSummaryHTML(resultText, lineState) {
    let summary = '';
    let role = '';
    let agentId = '';
    try {
      const parsed = JSON.parse(resultText);
      summary = parsed.summary || '';
      role = parsed.role || '';
      agentId = parsed.agentId || '';
    } catch {
      summary = String(resultText || '').slice(0, 200);
    }
    if (!summary && lineState === 'running') return '';
    return `<div class="subagent-card subagent-card-static subagent-${escapeHtml(lineState || 'done')}">
      <div class="subagent-card-header">
        <span class="subagent-card-title">子代理${role ? ' · ' + escapeHtml(role) : ''}</span>
        <span class="subagent-card-status">${toolLineStatusText(lineState || 'done')}</span>
      </div>
      ${summary ? `<div class="subagent-card-summary">${escapeHtml(summary)}</div>` : ''}
      ${agentId ? `<div class="subagent-card-id">${escapeHtml(agentId)}</div>` : ''}
    </div>`;
  }

  function scrollWorkToBottom(force) {
    if (!force && agentState.userScrolledUp) return;
    const sc = document.getElementById('messages-container');
    if (sc) sc.scrollTop = sc.scrollHeight;
  }

  function initWorkScrollGuard() {
    const sc = document.getElementById('messages-container');
    if (!sc || sc.dataset.workScrollBound) return;
    sc.dataset.workScrollBound = '1';
    sc.addEventListener('scroll', () => {
      const mode = window.__appState?.appMode;
      if (mode !== 'work' && mode !== 'code') return;
      const distance = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      agentState.userScrolledUp = distance > 80;
    });
  }

  function setAgentRunning(running) {
    agentState.isRunning = running;
    document.dispatchEvent(new CustomEvent('hlabs:agent-running-change', { detail: { running } }));
  }

  // ─── Send Agent Message ───
  async function sendAgentMessage(messages) {
    if (agentState.isRunning) return;
    setAgentRunning(true);
    startElapsedTimer();
    // Task started — the project-dir button moves next to the Work capsule
    positionProjectDirBtn();
    syncAgentChrome();

    // Enable stop button
    if (window.__appState) {
      window.__appState.isStreaming = true;
   }
   const sendBtn = document.getElementById('send-btn');
    if (sendBtn) sendBtn.classList.add('is-stop');

   // Hide capsule, show mode label
    if (window.__setStreamingMode) window.__setStreamingMode(true);
    setCapsuleLocked(true);

    const messagesEl = document.getElementById('messages');
    if (!messagesEl) {
      setAgentRunning(false);
      if (window.__appState) window.__appState.isStreaming = false;
      if (window.__setStreamingMode) window.__setStreamingMode(false);
      setCapsuleLocked(false);
      if (sendBtn) sendBtn.classList.remove('is-stop');
      updateSendBtn();
      return;
    }

const controller = new AbortController();
    agentState.abortController = controller;
    agentState.taskId = null;
    agentState.decisionToken = null;
    agentState.subagents = new Map();
    agentState.selectedAgentId = null;
    agentState.userScrolledUp = false;
    agentState.approvalQueue = [];
    agentState.approvalBusy = false;
    turnReasoningMs = 0;
    liveReasoningStartedAt = 0;
    syncSwarmSidebarVisibility();
    renderSwarmSidebar();

	    try {
		      addThinkingBubble();
		      // Remove welcome layout during streaming to allow scrolling
		      const mainArea = document.getElementById('main-area');
		      if (mainArea) mainArea.classList.remove('work-welcome');
	
			      const appState = window.__appState || {};
		      // Mirror Chat mode's getModel() logic: respect state.model, auto-select first available
		      let model = appState.model;
		      if (!model && Array.isArray(appState.modelList)) {
		        const first = appState.modelList.find((m) => m.available !== false);
		        if (first) model = first.id;
		      }
		      if (!model) {
		        throw new Error('未选择模型，请先在设置中配置模型');
		      }
		      const provConfig = getProviderConfig(model, appState.modelList);
      const appMode = window.__appState?.appMode || 'chat';
      const body = {
        // Never send client-held system prompts — server injects a fresh one
        // from the current workMode/cluster flags each turn.
        messages: (messages || []).filter((m) => m && m.role !== 'system'),
        permissionMode: agentState.permissionMode,
        workMode: appMode === 'code' ? 'code' : (agentState.workSubMode || 'agent'),
        cluster: appMode === 'code' ? false : !!agentState.clusterEnabled,
        model,
      };
      if (provConfig.baseUrl) body.baseUrl = provConfig.baseUrl;
      // Always send apiKey when we have a baseUrl (may be empty for local models).
      if (provConfig.baseUrl) body.apiKey = provConfig.apiKey ?? '';
      const workspaceRoot = localStorage.getItem('hlabs_workspace_dir');
      if (workspaceRoot) body.workspaceRoot = workspaceRoot;

      if (!body.baseUrl) {
        throw new Error('未配置模型 Base URL，请先在设置中添加供应商');
      }

      // Re-endorse saved workspace before chat so allowlist stays warm after restarts.
      if (workspaceRoot) await ensureWorkspaceRegistered(workspaceRoot);

      const response = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = '';
        try {
          const errBody = await response.json();
          if (errBody && typeof errBody.error === 'string') detail = errBody.error;
        } catch {
          /* ignore */
        }
        throw new Error(detail || `Agent API error (${response.status})`);
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error('No response body');

      let { fullText, reasoningText, pendingToolCalls, agentError, agentMessages, finalReply } = await readAgentSSE(reader);

      // On agent_done: save the assistant message to state
      if (fullText !== null) {
        if (Array.isArray(agentMessages)) {
          // Legacy backend sent the full messages array — keep history, strip
          // system so the next turn always gets a fresh server-side system prompt.
          agentState.messages = agentMessages.filter((m) => m && m.role !== 'system');
        } else {
          // Slim backend: build the assistant message from the SSE delta stream.
          // Prefer the authoritative finalReply from agent_done; fall back to
          // the accumulated delta tokens when finalReply is absent or empty
          // (e.g. legacy-ish streams, or a run whose last message had no text).
          const finalText =
            typeof finalReply === 'string' && finalReply !== ''
              ? finalReply
              : fullText || '';
          // Fallback: build assistant message from SSE events
          const assistantMsg = {
            role: 'assistant',
            content: finalText,
            reasoning: reasoningText || '',
            reasoningMs: turnReasoningMs || undefined,
            tool_calls: pendingToolCalls.map((tc) => ({
              id: tc.toolCallId,
              type: 'function',
              function: { name: tc.toolName, arguments: JSON.stringify(tc.args) },
            })),
          };
          agentState.messages.push(assistantMsg);
          // Persist tool results as separate messages so renderWorkMessages can find them
          pendingToolCalls.forEach((tc) => {
            if (tc.result !== undefined || tc.error !== undefined || tc.rejected) {
              agentState.messages.push({
                role: 'tool',
                tool_call_id: tc.toolCallId,
	                content: tc.rejected ? '用户拒绝了此工具调用' : (tc.error || tc.result || ''),
              });
            }
          });
        }
        // Remove streaming message before re-render
        removeStreamingMessage();
        removeThinkingBubble();
        stopElapsedTimer();
        // Re-render everything from state
        renderWorkMessages();
        // Persist to IndexedDB so work mode conversations survive refresh
        if (window.__saveWorkConv) {
          window.__saveWorkConv(agentState.messages);
        }
        scheduleGitRefresh(300);
      } else {
        // Agent errored or was stopped — show the actual error
        // Clean up streaming DOM elements before showing error
        removeStreamingMessage();
        removeThinkingBubble();
        stopElapsedTimer();
        addErrorMessage(agentError || 'Agent 任务出错或已停止');
      }
    } catch (err) {
      // Clean up streaming DOM elements on exception too
      removeStreamingMessage();
      removeThinkingBubble();
      stopElapsedTimer();
      if (err.name !== 'AbortError') {
        addErrorMessage(window.__friendlyError ? window.__friendlyError(err) : err.message);
      }
    } finally {
      setAgentRunning(false);
      agentState.abortController = null;
      if (window.__appState) {
        window.__appState.isStreaming = false;
      }
      if (sendBtn) sendBtn.classList.remove('is-stop');
      if (window.__setStreamingMode) window.__setStreamingMode(false);
      setCapsuleLocked(false);
      updateSendBtn();
      syncAgentChrome();
      ensureElapsedBanner();
    }
  }

  // ─── SSE Stream Reader ───
  async function readAgentSSE(reader) {
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEvent = '';
    let fullText = '';
    let reasoningText = '';
    let pendingToolCalls = [];
    let agentError = '';
    let agentMessages = null;
    /** Contract 1: slim agent_done carries { taskId, stepCount, finalReply, summary? } */
    let agentFinalReply = '';

    const messagesEl = document.getElementById('messages');

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('event:')) {
          currentEvent = trimmed.slice(6).trim();
        } else if (trimmed.startsWith('data:')) {
          const jsonStr = trimmed.slice(5).trim();
          let data;
          try {
            data = JSON.parse(jsonStr);
          } catch {
            continue;
          }
          handleAgentEvent(currentEvent, data, messagesEl, fullText, pendingToolCalls);
          if (currentEvent === 'agent_delta') {
            fullText += data.token || '';
            if (data.token && messagesEl) {
              updateStreamingText(data.token, messagesEl);
            }
          }
          if (currentEvent === 'agent_thinking') {
            reasoningText += data.token || '';
            if (data.token && messagesEl) {
              updateReasoningText(data.token, messagesEl);
            }
          }
          if (currentEvent === 'tool_call') {
            pendingToolCalls.push(data);
            // Create tool timeline element in the DOM
            addToolCallToTimelineInternal(data.toolName, data.args, data.toolCallId);
          }
          if (currentEvent === 'tool_result') {
            updateToolResultInDOM(data);
            // Store result back into pendingToolCalls so renderWorkMessages preserves it
            const pendingTc = pendingToolCalls.find(tc => tc.toolCallId === data.toolCallId);
            if (pendingTc) {
              pendingTc.result = data.result;
              pendingTc.error = data.error;
              pendingTc.rejected = data.rejected || data.status === 'rejected';
              pendingTc.status = data.status;
            }
          }
          if (currentEvent === 'approval_required') {
            enqueueApproval(data);
          }
          // ── Sub-agent cluster events ──
          if (currentEvent === 'subagent_start') {
            handleSubagentStart(data);
          }
          if (currentEvent === 'subagent_delta') {
            handleSubagentDelta(data, 'text');
          }
          if (currentEvent === 'subagent_thinking') {
            handleSubagentDelta(data, 'thinking');
          }
          if (currentEvent === 'subagent_tool_call') {
            handleSubagentToolCall(data);
          }
          if (currentEvent === 'subagent_tool_result') {
            handleSubagentToolResult(data);
          }
          if (currentEvent === 'subagent_done') {
            handleSubagentDone(data);
          }
          // ── Plan mode events ──
          if (currentEvent === 'plan_proposed') {
            handlePlanProposed(data);
          }
          if (currentEvent === 'plan_approved') {
            handlePlanApproved(data);
          }
          if (currentEvent === 'plan_rejected') {
            handlePlanRejected(data);
          }
          if (currentEvent === 'step_start') {
            addPlanStepToTimeline(data);
          }
          if (currentEvent === 'step_result' || currentEvent === 'step_failed') {
            updatePlanStepInDOM(data);
          }
          // ── Goal mode events ──
          if (currentEvent === 'goal_status') {
            handleGoalStatus(data);
          }
          if (currentEvent === 'agent_done') {
            // Contract 1 (slim payload): { taskId, stepCount, finalReply, summary? }.
            // Legacy backends still send the full messages array — keep that path.
            if (Array.isArray(data?.messages)) agentMessages = data.messages;
            if (typeof data?.finalReply === 'string') agentFinalReply = data.finalReply;
          }
          if (currentEvent === 'agent_error' || currentEvent === 'agent_stopped') {
            fullText = null; // signal that no assistant message should be saved
            if (currentEvent === 'agent_error' && data?.message) {
              agentError = data.message;
            }
            removeThinkingBubble();
          }
          if (currentEvent === 'error') {
            // Plain chat-pipeline / upstream failure event (distinct from
            // agent_error). fullText=null makes sendAgentMessage render the
            // error exactly once via addErrorMessage — no inline bubble here.
            fullText = null;
            agentError = data?.message || '请求失败';
            removeThinkingBubble();
          }
          if (currentEvent === 'approval_timeout') {
            // Server auto-rejected a pending approval; settle the dialog so
            // the queue drains (overlay.__finishReject resolves the promise).
            const overlay = document.querySelector('.approval-overlay');
            if (overlay?.__finishReject) overlay.__finishReject();
            else if (overlay) overlay.remove();
            window.__toast?.('审批已超时拒绝');
          }
          currentEvent = '';
        }
      }
    }

    // Flush any remaining buffered data
    buffer += decoder.decode();
    if (buffer.trim()) {
      const tailLines = buffer.split('\n');
      for (const line of tailLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('event:')) {
          currentEvent = trimmed.slice(6).trim();
        } else if (trimmed.startsWith('data:')) {
          try {
            const data = JSON.parse(trimmed.slice(5).trim());
            if (currentEvent === 'agent_delta' && data.token) {
              fullText += data.token;
            }
            if (currentEvent === 'agent_done') {
              if (Array.isArray(data?.messages)) agentMessages = data.messages;
              if (typeof data?.finalReply === 'string') agentFinalReply = data.finalReply;
            }
            if (currentEvent === 'error' || currentEvent === 'agent_error') {
              fullText = null;
              agentError = data?.message || agentError || '请求失败';
            }
            if (currentEvent === 'approval_timeout') {
              const overlay = document.querySelector('.approval-overlay');
              if (overlay?.__finishReject) overlay.__finishReject();
              else if (overlay) overlay.remove();
              window.__toast?.('审批已超时拒绝');
            }
          } catch { /* skip malformed */ }
          currentEvent = '';
        }
      }
    }

    return { fullText, reasoningText, pendingToolCalls, agentError, agentMessages, finalReply: agentFinalReply };
  }

  // ─── Handle Agent Event (SSE) ───
  function handleAgentEvent(event, data, _messagesEl, _fullText, _pendingToolCalls) {
    switch (event) {
      case 'agent_start':
        agentState.stepCount = 0;
        if (data?.taskId) agentState.taskId = data.taskId;
        if (data?.decisionToken) agentState.decisionToken = data.decisionToken;
        ensureElapsedBanner();
        // Cluster observability: UI says 集群 but server omitted spawn_agent
        if (agentState.clusterEnabled && window.__appState?.appMode === 'work') {
          const tools = Array.isArray(data.tools) ? data.tools : [];
          if (!tools.includes('spawn_agent')) {
            window.__toast?.('集群未生效：服务端未提供 spawn_agent');
          }
        }
        break;
      case 'agent_complete':
        // One LLM call finished — close its blocks so the next step starts
        // a fresh thinking block / text block / tool timeline.
        finalizeStreamingStep();
        break;
      case 'context_compacted':
        if (data?.phase === 'end' && !data?.aborted) {
          window.__toast?.('上下文已压缩');
        }
        break;
    }
  }

  // ─── Sub-agent live cards ───
  const ROLE_TITLE_FALLBACK = {
    researcher: '调研员',
    implementer: '实现工程师',
    reviewer: '审查员',
    custom: '专员',
  };

  function showSwarmSidebar(show) {
    const sidebar = document.getElementById('swarm-sidebar');
    const main = document.getElementById('main-area');
    const openTab = document.getElementById('swarm-sidebar-open');
    if (sidebar) sidebar.classList.toggle('is-visible', !!show);
    if (main) main.classList.toggle('has-swarm-sidebar', !!show);
    // Floating re-open tab only while collapsed in Work with live sub-agents
    const inWork = window.__appState?.appMode === 'work';
    if (openTab) {
      openTab.style.display =
        !show && agentState.sidebarCollapsed && inWork && agentState.subagents.size > 0
          ? ''
          : 'none';
    }
  }

  function syncSwarmSidebarVisibility() {
    const inWork = window.__appState?.appMode === 'work';
    // Only show when sub-agents exist, not just because cluster mode is selected;
    // a manual collapse keeps it hidden until the user re-opens it.
    const show = inWork && agentState.subagents.size > 0 && !agentState.sidebarCollapsed;
    showSwarmSidebar(!!show);
    if (show) {
      renderSwarmSidebar();
      renderSubagentDetailIfSelected();
    }
  }

  function renderSwarmSidebar() {
    const list = document.getElementById('swarm-sidebar-list');
    const countEl = document.getElementById('swarm-sidebar-count');
    if (!list) return;
    const items = [...agentState.subagents.values()];
    if (countEl) countEl.textContent = String(items.length);
    if (items.length === 0) {
      list.innerHTML = '<div class="swarm-sidebar-empty">集群模式下启动的子代理会显示在这里</div>';
      return;
    }
    list.innerHTML = items
      .map((card) => {
        const statusClass =
          card.status === 'running'
            ? 'is-running'
            : card.status === 'error' || card.status === 'aborted'
              ? 'is-error'
              : 'is-done';
        const statusText =
          card.status === 'running'
            ? '执行中'
            : card.status === 'error'
              ? '失败'
              : card.status === 'aborted'
                ? '已中止'
                : '完成';
        const name = card.name || `子代理 · ${card.role || 'custom'}`;
        const title = card.title || ROLE_TITLE_FALLBACK[card.role] || ROLE_TITLE_FALLBACK.custom;
        const task = card.task || '';
        const selected = card.agentId === agentState.selectedAgentId ? ' is-selected' : '';
        return `<div class="swarm-roster-item ${statusClass}${selected}" data-agent-id="${escapeAttr(card.agentId)}" role="button" tabindex="0" title="点击查看进度">
          <div class="swarm-roster-top">
            <span class="swarm-roster-name" title="${escapeAttr(name)}">${escapeHtml(name)}</span>
            <span class="swarm-roster-status">${statusText}</span>
          </div>
          <div class="swarm-roster-title" title="${escapeAttr(title)}">${escapeHtml(title)}</div>
          ${task ? `<div class="swarm-roster-task" title="${escapeAttr(task)}">${escapeHtml(task)}</div>` : ''}
        </div>`;
      })
      .join('');
    // Click a roster item to inspect its live progress below the list
    list.querySelectorAll('.swarm-roster-item').forEach((el) => {
      el.addEventListener('click', () => {
        const agentId = el.dataset.agentId;
        if (!agentId) return;
        agentState.selectedAgentId = agentState.selectedAgentId === agentId ? null : agentId;
        renderSwarmSidebar();
        renderSubagentDetailIfSelected();
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          el.click();
        }
      });
    });
  }

  /** Live progress panel under the roster list for the selected sub-agent. */
  function renderSubagentDetailIfSelected() {
    const detail = document.getElementById('swarm-sidebar-detail');
    if (!detail) return;
    const card = agentState.selectedAgentId
      ? agentState.subagents.get(agentState.selectedAgentId)
      : null;
    if (!card) {
      detail.style.display = 'none';
      detail.innerHTML = '';
      return;
    }
    const statusText =
      card.status === 'running'
        ? '执行中…'
        : card.status === 'error'
          ? '失败'
          : card.status === 'aborted'
            ? '已中止'
            : '完成';
    const name = card.name || `子代理 · ${card.role || 'custom'}`;
    const title = card.title || ROLE_TITLE_FALLBACK[card.role] || ROLE_TITLE_FALLBACK.custom;
    const tools = (card.tools || [])
      .map((t) => {
        const stateCls = t.status === 'error' || t.status === 'rejected'
          ? 'is-error'
          : t.status === 'running'
            ? 'is-running'
            : 'is-ok';
        const stateText = t.status === 'rejected'
          ? '已拒绝'
          : t.status === 'error'
            ? '失败'
            : t.status === 'running'
              ? '执行中'
              : '完成';
        return `<div class="swarm-detail-tool ${stateCls}">
          <span class="swarm-detail-tool-name">⚙ ${escapeHtml(t.name || 'tool')}</span>
          <span class="swarm-detail-tool-status">${stateText}</span>
        </div>`;
      })
      .join('');
    detail.style.display = '';
    detail.innerHTML = `
      <div class="swarm-detail-header">
        <span class="swarm-detail-name">${escapeHtml(name)}</span>
        <span class="swarm-detail-status ${card.status === 'running' ? 'is-running' : ''}">${statusText}</span>
      </div>
      <div class="swarm-detail-title" title="${escapeAttr(title)}">${escapeHtml(title)}</div>
      ${card.task ? `<div class="swarm-detail-task">${escapeHtml(card.task)}</div>` : ''}
      ${tools ? `<div class="swarm-detail-tools">${tools}</div>` : ''}
      ${card.thinking ? `<div class="swarm-detail-section-label">思考</div><div class="swarm-detail-thinking">${escapeHtml(card.thinking)}</div>` : ''}
      <div class="swarm-detail-section-label">输出</div>
      <div class="swarm-detail-text">${escapeHtml(card.text || (card.status === 'running' ? '等待输出…' : '（无输出）'))}</div>
    `;
    detail.scrollTop = detail.scrollHeight;
  }

  /** Record tool calls on the card so the detail panel can render them. */
  function recordSubagentTool(card, toolCallId, toolName, status) {
    if (!card.tools) card.tools = [];
    const existing = card.tools.find((t) => t.id === toolCallId);
    if (existing) {
      existing.status = status;
    } else {
      card.tools.push({ id: toolCallId, name: toolName, status });
    }
  }

  /** Collapse / re-open buttons for the roster sidebar. */
  function initSwarmSidebarControls() {
    const collapseBtn = document.getElementById('swarm-sidebar-collapse');
    const openTab = document.getElementById('swarm-sidebar-open');
    if (collapseBtn) {
      collapseBtn.addEventListener('click', () => {
        agentState.sidebarCollapsed = true;
        showSwarmSidebar(false);
      });
    }
    if (openTab) {
      openTab.addEventListener('click', () => {
        agentState.sidebarCollapsed = false;
        syncSwarmSidebarVisibility();
      });
    }
  }

  function handleSubagentStart(data) {
    const agentId = data.agentId;
    if (!agentId) return;
    const card = ensureSubagentCard(agentId, {
      role: data.role || 'custom',
      name: data.name || data.agentLabel,
      title: data.title,
      task: data.task || '',
      toolCallId: data.toolCallId,
      status: 'running',
    });
    card.status = 'running';
    updateSubagentCardDOM(card);
    syncSwarmSidebarVisibility();
    renderSwarmSidebar();
    scrollWorkToBottom();
  }

  function ensureSubagentCard(agentId, init) {
    let card = agentState.subagents.get(agentId);
    if (!card) {
      card = {
        agentId,
        role: init?.role || 'custom',
        name: init?.name || '',
        title: init?.title || '',
        task: init?.task || '',
        status: init?.status || 'running',
        toolCallId: init?.toolCallId,
        text: '',
        thinking: '',
        el: null,
      };
      agentState.subagents.set(agentId, card);
    } else {
      if (init?.role) card.role = init.role;
      if (init?.name) card.name = init.name;
      if (init?.title) card.title = init.title;
      if (init?.task) card.task = init.task;
      if (init?.toolCallId) card.toolCallId = init.toolCallId;
    }
    if (!card.el) {
      const el = document.createElement('details');
      el.className = 'subagent-card subagent-running';
      el.id = `subagent-card-${agentId}`;
      el.open = false;
      const label = card.name || `子代理 · ${card.role}`;
      el.innerHTML = `
        <summary class="subagent-card-header">
          <span class="subagent-card-title">${escapeHtml(label)}</span>
          <span class="subagent-card-status">执行中…</span>
        </summary>
        <div class="subagent-card-body">
          <div class="subagent-card-task"></div>
          <div class="subagent-card-thinking" style="display:none"></div>
          <div class="subagent-card-text"></div>
          <div class="subagent-card-tools"></div>
        </div>`;
      // Prefer mounting under the spawn tool line
      const mount =
        (card.toolCallId && document.getElementById(`subagent-mount-${card.toolCallId}`)) ||
        document.querySelector(`#tool-step-${card.toolCallId} .subagent-mount`) ||
        null;
      if (mount) {
        mount.appendChild(el);
      } else {
        const contentDiv = streamingContentDiv();
        if (contentDiv) contentDiv.appendChild(el);
      }
      card.el = el;
    }
    return card;
  }

  function updateSubagentCardDOM(card) {
    if (!card.el) return;
    card.el.classList.remove('subagent-running', 'subagent-done', 'subagent-error');
    card.el.classList.add(
      card.status === 'running' ? 'subagent-running'
        : card.status === 'error' || card.status === 'aborted' ? 'subagent-error'
        : 'subagent-done'
    );
    const titleEl = card.el.querySelector('.subagent-card-title');
    if (titleEl) {
      const label = card.name || `子代理 · ${card.role || 'custom'}`;
      titleEl.textContent = label;
    }
    const statusEl = card.el.querySelector('.subagent-card-status');
    if (statusEl) {
      statusEl.textContent =
        card.status === 'running' ? '执行中…'
          : card.status === 'error' ? '失败'
          : card.status === 'aborted' ? '已中止'
          : '完成';
    }
    const taskEl = card.el.querySelector('.subagent-card-task');
    if (taskEl && card.task) {
      const title = card.title ? `${card.title} · ` : '';
      taskEl.textContent = title + card.task;
    }
    const thinkEl = card.el.querySelector('.subagent-card-thinking');
    if (thinkEl) {
      if (card.thinking) {
        thinkEl.style.display = '';
        thinkEl.textContent = card.thinking;
      }
    }
    const textEl = card.el.querySelector('.subagent-card-text');
    if (textEl && card.text) textEl.textContent = card.text;
  }

  function handleSubagentDelta(data, kind) {
    const agentId = data.agentId;
    if (!agentId) return;
    const card = ensureSubagentCard(agentId, {});
    if (kind === 'thinking') card.thinking = (card.thinking || '') + (data.token || '');
    else card.text = (card.text || '') + (data.token || '');
    updateSubagentCardDOM(card);
    renderSubagentDetailIfSelected();
    scrollWorkToBottom();
  }

  function handleSubagentToolCall(data) {
    const agentId = data.agentId;
    if (!agentId) return;
    const card = ensureSubagentCard(agentId, {});
    recordSubagentTool(card, data.toolCallId, data.toolName, 'running');
    const toolsEl = card.el?.querySelector('.subagent-card-tools');
    if (toolsEl) {
      const row = document.createElement('div');
      row.className = 'subagent-tool-row';
      row.id = `sub-tool-${data.toolCallId || ''}`;
      row.textContent = `⚙ ${data.toolName || 'tool'}`;
      toolsEl.appendChild(row);
    }
    renderSubagentDetailIfSelected();
    scrollWorkToBottom();
  }

  function handleSubagentToolResult(data) {
    const row = data.toolCallId ? document.getElementById(`sub-tool-${data.toolCallId}`) : null;
    if (row) {
      const ok = data.status === 'ok' || (!data.error && !data.rejected);
      row.classList.add(ok ? 'subagent-tool-ok' : 'subagent-tool-err');
      if (data.rejected) row.textContent += ' · 已拒绝';
      else if (data.error) row.textContent += ' · 失败';
      else row.textContent += ' · 完成';
    }
    const agentId = data.agentId;
    if (agentId) {
      const card = agentState.subagents.get(agentId);
      if (card) {
        const status = data.rejected ? 'rejected' : data.error ? 'error' : 'ok';
        recordSubagentTool(card, data.toolCallId, null, status);
        renderSubagentDetailIfSelected();
      }
    }
  }

  function handleSubagentDone(data) {
    const agentId = data.agentId;
    if (!agentId) return;
    const card = ensureSubagentCard(agentId, {
      role: data.role,
      name: data.name || data.agentLabel,
      title: data.title,
      toolCallId: data.toolCallId,
    });
    card.status = data.status === 'success' ? 'done' : data.status || 'error';
    if (data.summary) card.text = data.summary;
    if (card.el) card.el.open = false;
    updateSubagentCardDOM(card);
    renderSwarmSidebar();
    renderSubagentDetailIfSelected();
    scrollWorkToBottom();
  }

  // ─── Per-step streaming display ───
  // Each LLM call ("step") gets its own thinking block, text block, and tool
  // timeline, appended in arrival order. finalizeStreamingStep() is called on
  // every agent_complete so the next step starts fresh blocks instead of
  // appending into one ever-growing 思考过程.
  let liveTextEl = null;
  let liveReasoningEl = null;
  let liveReasoningContent = null;
  let liveTimeline = null;
  let liveReasoningStartedAt = 0;
  let _streamingTickRaf = null;
  /** Accumulated reasoning duration for the current assistant turn (ms). */
  let turnReasoningMs = 0;

  function finalizeStreamingStep() {
    if (liveReasoningEl) {
      liveReasoningEl.open = false;
      if (liveReasoningStartedAt) {
        const ms = Date.now() - liveReasoningStartedAt;
        turnReasoningMs += ms;
        const durEl = liveReasoningEl.querySelector('.thinking-duration');
        const label = formatThinkingDuration(ms);
        if (durEl && label) durEl.textContent = label;
        else if (label) {
          const summary = liveReasoningEl.querySelector('summary');
          const lab = summary?.querySelector('.thinking-label');
          if (lab) {
            const span = document.createElement('span');
            span.className = 'thinking-duration';
            span.textContent = label;
            lab.insertAdjacentElement('afterend', span);
          }
        }
      }
    }
    liveTextEl = null;
    liveReasoningEl = null;
    liveReasoningContent = null;
    liveTimeline = null;
    liveReasoningStartedAt = 0;
  }

  function streamingContentDiv() {
    const body = document.getElementById('streaming-body');
    if (!body) return null;
    return body.querySelector('.message-content') || body;
  }

  // ─── Streaming Text (rAF-throttled) ───
  function updateStreamingText(token, container) {
    ensureStreamingContainer(container);
    if (!liveTextEl) {
      const contentDiv = streamingContentDiv();
      if (!contentDiv) return;
      liveTextEl = document.createElement('div');
      liveTextEl.className = 'streaming-text-inner';
      contentDiv.appendChild(liveTextEl);
    }
    if (!liveTextEl.dataset.buffer) liveTextEl.dataset.buffer = '';
    liveTextEl.dataset.buffer += token;

    // Throttle markdown rendering to once per animation frame
    if (!_streamingTickRaf) {
      _streamingTickRaf = requestAnimationFrame(() => {
        _streamingTickRaf = null;
        if (liveTextEl && liveTextEl.dataset.buffer) {
          liveTextEl.innerHTML = sanitizeHtml(marked.parse(liveTextEl.dataset.buffer));
        }
        scrollWorkToBottom();
      });
    }
  }

  // ─── Reasoning / Thinking Process Display (collapsible, per step) ───
  function updateReasoningText(token, container) {
    ensureStreamingContainer(container);
    const contentDiv = streamingContentDiv();
    if (!contentDiv) return;
    if (!liveReasoningEl) {
      liveReasoningStartedAt = Date.now();
      const wrap = document.createElement('div');
      wrap.innerHTML = thinkingBlockHTML('', '思考中…', true);
      liveReasoningEl = wrap.firstElementChild;
      // Reasoning precedes this step's text when both stream in
      if (liveTextEl) {
        contentDiv.insertBefore(liveReasoningEl, liveTextEl);
      } else {
        contentDiv.appendChild(liveReasoningEl);
      }
      liveReasoningContent = liveReasoningEl.querySelector('.thinking-content');
    }
    if (liveReasoningContent) {
      if (!liveReasoningContent.dataset.buffer) liveReasoningContent.dataset.buffer = '';
      liveReasoningContent.dataset.buffer += token;
      liveReasoningContent.textContent = liveReasoningContent.dataset.buffer;
    }
    scrollWorkToBottom();
  }

  // ─── Ensure streaming message container exists ───
  function ensureStreamingContainer(container) {
    let msgDiv = document.getElementById('streaming-message');
    if (!msgDiv) {
      ensureElapsedBanner();
      msgDiv = document.createElement('div');
      msgDiv.className = 'message message-assistant';
      msgDiv.id = 'streaming-message';
      const body = document.createElement('div');
      body.className = 'message-body';
      body.id = 'streaming-body';
      msgDiv.appendChild(body);
      const contentWrap = document.createElement('div');
      contentWrap.className = 'message-content markdown-body';
      contentWrap.id = 'streaming-content';
      body.appendChild(contentWrap);
      container.appendChild(msgDiv);
    }
    return msgDiv;
  }

  // ─── Tool Call Timeline (internal, creates DOM element live) ───
  function addToolCallToTimelineInternal(toolName, args, toolCallId) {
    const container = document.getElementById('messages');
    if (!container) return;

    const lastMsg = ensureStreamingContainer(container);

    // One timeline per step, appended in chronological order between steps
    if (!liveTimeline) {
      liveTimeline = document.createElement('div');
      liveTimeline.className = 'tool-timeline';
      const contentDiv = streamingContentDiv();
      if (contentDiv) contentDiv.appendChild(liveTimeline);
      else lastMsg.appendChild(liveTimeline);
    }

    liveTimeline.insertAdjacentHTML(
      'beforeend',
      toolLineHTML(toolCallId, toolName, toolArgsPretty(args), '', 'running')
    );

    scrollWorkToBottom();
  }

  // ─── Update Tool Result in DOM ───
  function updateToolResultInDOM(data) {
    let line = document.getElementById(`tool-step-${data.toolCallId}`);
    if (!line) {
      // Late/out-of-order results (e.g. a rejected spawn batch that never
      // emitted tool_call): create the row so the outcome stays visible.
      addToolCallToTimelineInternal(data.toolName, data.args || {}, data.toolCallId);
      line = document.getElementById(`tool-step-${data.toolCallId}`);
    }
    if (!line) return;

    line.classList.remove('tool-line-running');
    const status = line.querySelector('.tool-line-status');
    const resultPre = line.querySelector('.tool-line-result');
    const rejected = data.rejected || data.status === 'rejected';
    const errored = !!data.error || data.status === 'error';

    if (rejected) {
      line.classList.add('tool-line-error');
      if (status) status.textContent = toolLineStatusText('rejected');
      if (resultPre) resultPre.textContent = '用户拒绝了此操作';
    } else if (errored) {
      line.classList.add('tool-line-error');
      if (status) status.textContent = toolLineStatusText('error');
      if (resultPre) resultPre.textContent = String(data.error || data.result || '').slice(0, TOOL_RESULT_DISPLAY_LIMIT);
    } else {
      if (status) status.textContent = toolLineStatusText('done');
      if (resultPre) resultPre.textContent = toolResultPretty(data.result) || '（无输出）';
    }

    scrollWorkToBottom();
  }

  // ─── Thinking Bubble ───
  function addThinkingBubble() {
    const container = document.getElementById('messages');
    if (!container || document.getElementById('thinking-bubble')) return;
    const div = document.createElement('div');
    div.className = 'message message-assistant thinking';
    div.id = 'thinking-bubble';
    div.innerHTML = '<div class="message-content markdown-body"><span class="thinking-dots"><span>.</span><span>.</span><span>.</span></span></div>';
    container.appendChild(div);
    const scrollContainer = document.getElementById('messages-container');
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  function removeThinkingBubble() {
    const el = document.getElementById('thinking-bubble');
    if (el) el.remove();
    // NOTE: streaming-message is preserved during streaming so tool steps stay visible.
    // It is explicitly removed before final re-render in sendAgentMessage.
  }

  /** Remove the live streaming message and drop refs into its (detached) DOM. */
  function removeStreamingMessage() {
    finalizeStreamingStep();
    const el = document.getElementById('streaming-message');
    if (el) el.remove();
  }

// ─── Approval Dialog (queued, limited retries) ───
  /** Standard per-tool approval dialog (ask-mode tool approvals). */
  function standardApprovalDialogHTML(data) {
    let argsDisplay = '';
    try { argsDisplay = JSON.stringify(data.args, null, 2); } catch { argsDisplay = String(data.args); }

    const fromSub = data.agentLabel || data.agentId
      ? `<div class="approval-source">来自子代理: ${escapeHtml(data.agentLabel || data.agentId)}</div>`
      : '';

    return `
        <div class="approval-dialog">
          <div class="approval-header">
            <div class="approval-icon">!</div>
            <h3>审批工具调用</h3>
          </div>
          ${fromSub}
          <div class="approval-risk tool-risk ${escapeHtml(data.risk || '')}">${escapeHtml(data.riskDescription || '')}</div>
          <div class="approval-detail">
            <label>工具</label>
            <div class="approval-code">${escapeHtml(data.toolName || '')}</div>
          </div>
          <div class="approval-detail">
            <label>参数</label>
            <div class="approval-args">
              <textarea id="approval-args-edit">${escapeHtml(argsDisplay)}</textarea>
            </div>
          </div>
          <div class="approval-actions">
            <button class="btn-reject" data-action="reject">拒绝</button>
            <button class="btn-modify" data-action="modify">修改并批准</button>
            <button class="btn-approve" data-action="approve">批准</button>
          </div>
        </div>`;
  }

  /**
   * spawn_confirm batch approval card (AUTO mode, >= 5 spawns in one turn).
   * Unlike subagent cards (which default to collapsed), this card must stay
   * fully visible — it is a modal, so nothing can be folded away. It flags the
   * swarm batch, the sub-agent count, and the elevated API cost prominently.
   */
  function spawnConfirmDialogHTML(data) {
    const rawCount = Number(data.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : null;
    const countLabel = count !== null ? `${count} 个子代理` : '多个子代理';
    const modeLabel = PERMISSION_LABELS[data.mode] || '';
    return `
        <div class="approval-dialog spawn-confirm-dialog">
          <div class="approval-header">
            <div class="approval-icon spawn-batch-icon">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>
            </div>
            <h3>${escapeHtml(data.title || '批量子代理确认')}</h3>
          </div>
          <div class="spawn-batch-banner">
            <span class="spawn-batch-badge">批量集群操作</span>
            <span class="spawn-batch-count">${escapeHtml(countLabel)}</span>
          </div>
          <div class="spawn-batch-warning">可能产生较高 API 成本，请确认后再放行</div>
          <div class="approval-risk tool-risk ${escapeHtml(data.risk || 'risky')}">${escapeHtml(data.riskDescription || '')}</div>
          <div class="approval-detail">
            <label>说明</label>
            <div class="approval-code">${escapeHtml(data.description || '')}</div>
          </div>
          ${modeLabel ? `<div class="spawn-batch-note">当前权限模式：${escapeHtml(modeLabel)}（批量启动子代理需人工确认）</div>` : ''}
          <div class="approval-actions">
            <button class="btn-reject" data-action="reject">拒绝</button>
            <button class="btn-approve" data-action="approve">批准</button>
          </div>
        </div>`;
  }

  function showApprovalDialog(data) {
    return new Promise((resolve) => {
      const existing = document.querySelector('.approval-overlay');
      if (existing) existing.remove();

      const overlay = document.createElement('div');
      overlay.className = 'approval-overlay';

      overlay.innerHTML = data.type === 'spawn_confirm'
        ? spawnConfirmDialogHTML(data)
        : standardApprovalDialogHTML(data);

      document.body.appendChild(overlay);

      const finish = (decision) => {
        overlay.remove();
        resolve(decision);
      };

      overlay.querySelector('.btn-approve').addEventListener('click', () => {
        finish({ action: 'approve', toolCallId: data.toolCallId });
      });
      overlay.querySelector('.btn-reject').addEventListener('click', () => {
        finish({ action: 'reject', toolCallId: data.toolCallId });
      });
      const modifyBtn = overlay.querySelector('.btn-modify');
      if (modifyBtn) {
        modifyBtn.addEventListener('click', () => {
          const ta = overlay.querySelector('#approval-args-edit');
          try {
            const modifiedArgs = JSON.parse(ta.value);
            finish({ action: 'approve', modifiedArgs, toolCallId: data.toolCallId });
          } catch {
            alert('参数格式错误');
          }
        });
      }
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) finish({ action: 'reject', toolCallId: data.toolCallId });
      });
      // Exposed so the server's approval_timeout event can settle this dialog
      // (otherwise the queue stays busy and later approvals never drain).
      overlay.__finishReject = () => finish({ action: 'reject', toolCallId: data.toolCallId });
    });
  }

  function enqueueApproval(data) {
    agentState.approvalQueue.push(data);
    drainApprovalQueue();
  }

  async function drainApprovalQueue() {
    if (agentState.approvalBusy) return;
    agentState.approvalBusy = true;
    try {
      while (agentState.approvalQueue.length > 0) {
        const data = agentState.approvalQueue.shift();
        await handleApprovalOnce(data);
      }
    } finally {
      agentState.approvalBusy = false;
    }
  }

  async function handleApprovalOnce(data) {
    const maxAttempts = 3;
    const decisionToken = data.decisionToken || agentState.decisionToken;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const decision = await showApprovalDialog(data);
      const payload = {
        ...decision,
        decisionToken,
      };
      try {
        const res = await fetch(`/api/agent/${data.taskId}/decision`, {
          method: 'POST',
          headers: agentHeaders(),
          body: JSON.stringify(payload),
        });
        if (res.ok) return;
        if (res.status === 404) {
          window.__toast?.('审批任务已结束');
          return;
        }
        window.__toast?.(`审批发送失败 (${res.status})，重试 ${attempt + 1}/${maxAttempts}`);
      } catch {
        window.__toast?.('审批发送失败，请检查网络连接');
      }
    }
    window.__toast?.('审批多次失败，已放弃');
  }

  // ─── Goal Mode: status update ───
  function handleGoalStatus(data) {
    const container = document.getElementById('messages');
    if (!container) return;
    let statusEl = document.getElementById('goal-status');
    if (!statusEl) {
      statusEl = document.createElement('div');
      statusEl.id = 'goal-status';
      statusEl.className = 'goal-status-bar';
      container.appendChild(statusEl);
    }
    if (data.message) {
      statusEl.textContent = data.message;
    }
    const scrollContainer = document.getElementById('messages-container');
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  // ─── Plan Mode: proposed plan display + approval ───
  let _planResolve = null; // resolve function for plan approval promise

  function handlePlanProposed(data) {
    const container = document.getElementById('messages');
    if (!container) return;

    // Remove thinking bubble if present
    removeThinkingBubble();

    // Build plan display
    const steps = data.steps || [];
    let stepsHtml = steps.map((s) =>
      `<div class="plan-step" id="plan-step-${s.step}">
        <div class="plan-step-marker">${s.step}</div>
        <div class="plan-step-body">
          <div class="plan-step-desc">${escapeHtml(s.description)}</div>
          <code class="plan-step-tool">${escapeHtml(s.tool)}</code>
        </div>
      </div>`
    ).join('');

    const html = `<div class="plan-proposal" id="plan-proposal">
      <div class="plan-proposal-header">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
        <span>执行计划</span>
        <span class="plan-step-count">${steps.length} 步</span>
      </div>
      <div class="plan-steps">${stepsHtml}</div>
      <div class="plan-actions">
        <button class="btn-reject" id="plan-reject-btn">拒绝</button>
        <button class="btn-approve" id="plan-approve-btn">批准计划</button>
      </div>
    </div>`;

    container.insertAdjacentHTML('beforeend', html);

    // Wire up approval buttons
    document.getElementById('plan-approve-btn')?.addEventListener('click', () => {
      submitPlanDecision(data.taskId, 'approve');
    });
    document.getElementById('plan-reject-btn')?.addEventListener('click', () => {
      submitPlanDecision(data.taskId, 'reject');
    });

    const scrollContainer = document.getElementById('messages-container');
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  async function submitPlanDecision(taskId, action) {
    try {
      const res = await fetch(`/api/agent/${taskId}/decision`, {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({
          action,
          decisionToken: agentState.decisionToken,
          toolCallId: 'plan_approval',
        }),
      });
      if (!res.ok) {
        addErrorMessage('审批发送失败，请重试');
      }
    } catch {
      addErrorMessage('审批发送失败，请检查网络连接');
    }
  }

  function handlePlanApproved(data) {
    const proposal = document.getElementById('plan-proposal');
    if (proposal) {
      // Replace action buttons with "approved" status
      const actions = proposal.querySelector('.plan-actions');
      if (actions) {
        actions.innerHTML = '<span class="plan-status-approved">✅ 计划已批准，开始执行…</span>';
      }
    }
  }

  function handlePlanRejected(data) {
    const proposal = document.getElementById('plan-proposal');
    if (proposal) {
      const actions = proposal.querySelector('.plan-actions');
      if (actions) {
        actions.innerHTML = '<span class="plan-status-rejected">❌ 计划已被拒绝</span>';
      }
    }
  }

  // ─── Plan Mode: execute step timeline ───
  function addPlanStepToTimeline(data) {
    const stepEl = document.getElementById(`plan-step-${data.step}`);
    if (!stepEl) return;
    stepEl.classList.add('plan-step-running');
  }

  function updatePlanStepInDOM(data) {
    const stepEl = document.getElementById(`plan-step-${data.step}`);
    if (!stepEl) return;
    stepEl.classList.remove('plan-step-running');
    if (data.error) {
      stepEl.classList.add('plan-step-failed');
      const body = stepEl.querySelector('.plan-step-body');
      if (body) {
        body.insertAdjacentHTML('beforeend', `<div class="plan-step-error">${escapeHtml(data.error)}</div>`);
      }
    } else {
      stepEl.classList.add('plan-step-done');
    }
    const scrollContainer = document.getElementById('messages-container');
    if (scrollContainer) scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  // ─── Helpers ───
  function addErrorMessage(text) {
    const container = document.getElementById('messages');
    if (!container) return;
    const div = document.createElement('div');
    div.className = 'message message-assistant';
    div.innerHTML = `<div class="message-content markdown-body" style="color:var(--danger)">${escapeHtml(text)}</div>`;
    container.appendChild(div);
  }

  function getProviderConfig(modelId, modelList) {
    if (!Array.isArray(modelList)) return {};
    const model = modelList.find((m) => m.id === modelId);
    // Match Chat mode: baseUrl alone is enough (Ollama etc. may have empty apiKey).
    if (model?.baseUrl) {
      return { baseUrl: model.baseUrl, apiKey: model.apiKey || '' };
    }
    return {};
  }

	  function sanitizeHtml(html) {
	    if (typeof DOMPurify !== 'undefined' && DOMPurify.sanitize) {
	      return DOMPurify.sanitize(html, {
	        USE_PROFILES: { html: true },
	        ADD_TAGS: ['button'],
	        ADD_ATTR: ['target', 'rel', 'data-code-id', 'data-lang', 'checked', 'disabled', 'start'],
	      });
	    }
	    return escapeHtml(html); // Safe fallback: escape instead of returning raw HTML
	  }

  function escapeHtml(str) {
    const d = document.createElement('div');
    d.textContent = str;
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

  // Remote agent access: bearer token required for non-loopback requests.
  const AGENT_TOKEN_KEY = 'hlabs_agent_remote_token';

  function agentHeaders() {
    const token = (localStorage.getItem(AGENT_TOKEN_KEY) || '').trim();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  function updateSendBtn() {
    // Sync with app.js send button state
    const sendBtn = document.getElementById('send-btn');
    if (!sendBtn) return;
    const inputEl = document.getElementById('input-content');
    const hasText = inputEl && inputEl.textContent.trim().length > 0;
   if (window.__appState?.isStreaming) {
      sendBtn.classList.add('is-stop');
      sendBtn.disabled = false;
   } else {
      sendBtn.classList.remove('is-stop');
     sendBtn.disabled = !hasText;
   }
  }

  function stopAgent() {
    const taskId = agentState.taskId;
    if (taskId) {
      fetch(`/api/agent/${encodeURIComponent(taskId)}/stop`, {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({ decisionToken: agentState.decisionToken || '' }),
      }).catch(() => {});
    }
    if (agentState.abortController) {
      agentState.abortController.abort();
      agentState.abortController = null;
    }
    agentState.approvalQueue = [];
    // Settle the in-flight approval Promise so drainApprovalQueue can exit;
    // bare remove() left approvalBusy stuck true.
    const overlay = document.querySelector('.approval-overlay');
    if (overlay?.__finishReject) overlay.__finishReject();
    else overlay?.remove();
    agentState.approvalBusy = false;
    // Restore capsule UI immediately so user gets visual feedback on stop
    if (window.__setStreamingMode) window.__setStreamingMode(false);
    setCapsuleLocked(false);
  }

  // ─── Project Directory Button ───
  const DIR_STORAGE_KEY = 'hlabs_workspace_dir';

  function basenamePath(path) {
    if (!path || typeof path !== 'string') return '';
    return path.replace(/\/+$/, '').split('/').pop() || path;
  }

  function shortLabel(text, max = 12) {
    const s = String(text || '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function displayProjectDirPath(path) {
    const btn = document.getElementById('project-dir-btn');
    const label = document.getElementById('project-dir-label');
    const topBtn = document.getElementById('agent-topbar-dir');
    const topLabel = document.getElementById('agent-topbar-dir-label');
    const base = basenamePath(path);
    const text = base ? shortLabel(base, 14) : '项目目录';
    const title = path ? '项目目录: ' + path : '项目目录 — 未设置';
    if (btn && label) {
      label.textContent = text;
      btn.title = title;
    }
    if (topBtn && topLabel) {
      topLabel.textContent = text;
      topBtn.title = title;
    }
  }

  /**
   * Project-dir button placement in Work mode:
   * - no task yet: floating above the composer's top-left corner
   * - task started: page top-left — beside the sidebar when it is expanded,
   *   or to the right of the floating nav when the sidebar is collapsed
   *   (the collapsed offset is handled in CSS via a sibling selector)
   * - hidden in Chat mode
   */
  function positionProjectDirBtn() {
    const btn = document.getElementById('project-dir-btn');
    if (!btn) return;
    const mode = window.__appState?.appMode;
    if (mode !== 'work' && mode !== 'code') {
      btn.style.display = 'none';
      return;
    }
    btn.style.display = '';
    const hasTask = agentState.messages.length > 0;
    const mainArea = document.getElementById('main-area');
    const inputWrapper = document.querySelector('.input-wrapper');
    if (hasTask && mainArea) {
      if (btn.parentElement !== mainArea) mainArea.appendChild(btn);
      btn.classList.add('at-main-top');
      btn.classList.remove('at-composer-top');
    } else if (inputWrapper) {
      if (btn.parentElement !== inputWrapper) inputWrapper.appendChild(btn);
      btn.classList.add('at-composer-top');
      btn.classList.remove('at-main-top');
    }
  }

  function showProjectDirBtn() {
    positionProjectDirBtn();
  }

  /** Manual path entry — fallback when the native picker is unavailable. */
  function openManualDirDialog() {
    const dialog = document.getElementById('project-dir-dialog');
    const input = document.getElementById('project-dir-input');
    const hint = document.getElementById('project-dir-hint');
    const cancelBtn = document.getElementById('project-dir-cancel');
    const confirmBtn = document.getElementById('project-dir-confirm');
    if (!dialog || !input) return;
    if (input._dirKeydownHandler) {
      input.removeEventListener('keydown', input._dirKeydownHandler);
    }

    input.value = localStorage.getItem(DIR_STORAGE_KEY) || '';
    hint.textContent = '';
    hint.className = 'dir-dialog-hint';
    dialog.style.display = '';
    input.focus();
    input.select();

    function close() {
      dialog.style.display = 'none';
    }

    async function onConfirm() {
      const val = input.value.trim();
      if (!val) {
        hint.textContent = '路径不能为空';
        hint.className = 'dir-dialog-hint error';
        return;
      }
      if (!val.startsWith('/')) {
        hint.textContent = '请输入绝对路径（以 / 开头）';
        hint.className = 'dir-dialog-hint error';
        return;
      }
      // Endorse the path server-side so /api/agent/chat allowlist accepts it.
      try {
        const resp = await fetch('/api/agent/register-workspace', {
          method: 'POST',
          headers: agentHeaders(),
          body: JSON.stringify({ path: val }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data?.ok) {
          hint.textContent = data?.error || '服务端拒绝该路径';
          hint.className = 'dir-dialog-hint error';
          return;
        }
        const endorsed = typeof data.path === 'string' ? data.path : val;
        localStorage.setItem(DIR_STORAGE_KEY, endorsed);
        lastRegisteredWorkspace = endorsed;
        displayProjectDirPath(endorsed);
        scheduleGitRefresh(0);
        close();
      } catch {
        hint.textContent = '注册路径失败，请重试';
        hint.className = 'dir-dialog-hint error';
      }
    }

    const onKeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onConfirm();
      } else if (e.key === 'Escape') {
        close();
      }
    };
    input._dirKeydownHandler = onKeydown;
    input.addEventListener('keydown', onKeydown);
    cancelBtn.addEventListener('click', close, { once: true });
    confirmBtn.addEventListener('click', onConfirm, { once: true });
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) close();
    }, { once: true });
  }

  function initProjectDirBtn() {
    const btn = document.getElementById('project-dir-btn');
    const label = document.getElementById('project-dir-label');
    if (!btn || !label) return;
    btn.style.display = 'none';

    function isLocked() {
      return !!((window.__appState && window.__appState.isStreaming) || agentState.isRunning);
    }

    function updateDisabledState() {
      btn.disabled = isLocked();
    }

    displayProjectDirPath(localStorage.getItem(DIR_STORAGE_KEY));

    // Click → native Finder folder picker (server-side osascript);
    // falls back to manual path entry when unavailable.
    btn.addEventListener('click', async () => {
      if (isLocked() || btn.dataset.picking === '1') return;
      btn.dataset.picking = '1';
      try {
        const response = await fetch('/api/agent/pick-directory', {
          method: 'POST',
          headers: agentHeaders(),
        });
        if (!response.ok) throw new Error('picker unavailable');
        const data = await response.json();
        if (data.ok && data.path) {
          localStorage.setItem(DIR_STORAGE_KEY, data.path);
          lastRegisteredWorkspace = data.path;
          displayProjectDirPath(data.path);
          scheduleGitRefresh(0);
          return;
        }
        if (data.cancelled) return;
        openManualDirDialog();
      } catch {
        openManualDirDialog();
      } finally {
        delete btn.dataset.picking;
        updateDisabledState();
      }
    });

    // Event-driven lock state (instead of polling every animation frame)
    document.addEventListener('hlabs:mode-change', updateDisabledState);
    document.addEventListener('hlabs:agent-running-change', updateDisabledState);
    updateDisabledState();
  }

  /** Start a fresh Work task: clear the conversation and show the welcome view. */
  function newAgentTask() {
    if (agentState.isRunning) stopAgent();
    agentState.messages = [];
    agentState.taskId = null;
    agentState.decisionToken = null;
    agentState.subagents = new Map();
    agentState.runElapsedMs = 0;
    agentState.runStartedAt = 0;
    stopElapsedTimer();
    removeStreamingMessage();
    removeThinkingBubble();
    renderWorkView();
    syncSwarmSidebarVisibility();
    renderSwarmSidebar();
    positionProjectDirBtn();
    syncAgentChrome();
  }

  // ─── Agent chrome: topbar / git panel / scroll ───
  function hideAgentChrome() {
    const topbar = document.getElementById('agent-topbar');
    const git = document.getElementById('git-panel');
    const pill = document.getElementById('git-collapsed-pill');
    const scrollBtn = document.getElementById('scroll-bottom-btn');
    if (topbar) topbar.style.display = 'none';
    if (git) git.style.display = 'none';
    if (pill) pill.style.display = 'none';
    if (scrollBtn) scrollBtn.style.display = 'none';
    const menu = document.getElementById('agent-branch-menu');
    if (menu) menu.style.display = 'none';
    document.getElementById('main-area')?.classList.remove('has-agent-topbar', 'has-git-panel');
  }

  function syncAgentChrome() {
    const mode = window.__appState?.appMode;
    const main = document.getElementById('main-area');
    const topbar = document.getElementById('agent-topbar');
    const git = document.getElementById('git-panel');
    const pill = document.getElementById('git-collapsed-pill');
    if (!main || !isShellMode(mode)) {
      hideAgentChrome();
      return;
    }
    const hasTask = agentState.messages.length > 0 || agentState.isRunning;
    main.classList.toggle('has-agent-topbar', hasTask);
    if (topbar) topbar.style.display = hasTask ? '' : 'none';

    const showExpanded = hasTask && agentState.gitPanelOpen;
    main.classList.toggle('has-git-panel', showExpanded);
    if (git) git.style.display = showExpanded ? '' : 'none';
    if (pill) {
      const s = agentState.gitSummary;
      pill.style.display =
        hasTask && !agentState.gitPanelOpen && s?.isRepo ? '' : 'none';
    }

    syncAgentSessionTitle();
    syncAgentNavButtons();
    updateScrollBottomBtn();
    renderGitPanel();
  }

  function syncAgentSessionTitle() {
    const el = document.getElementById('agent-session-title');
    if (!el) return;
    const app = window.__appState;
    const conv = app?.conversations?.find?.((c) => c.id === app.activeId);
    const title =
      (conv && conv.title && conv.title !== '新对话' && conv.title) ||
      firstUserPrompt() ||
      (isCodeMode() ? 'Code 任务' : '新任务');
    el.textContent = title;
    el.title = title;
  }

  function firstUserPrompt() {
    const u = agentState.messages.find((m) => m.role === 'user' && m.content);
    if (!u) return '';
    const t = String(u.content).replace(/\s+/g, ' ').trim();
    return t.length > 36 ? t.slice(0, 35) + '…' : t;
  }

  function listAgentConversations() {
    const app = window.__appState;
    if (!app?.conversations) return [];
    return app.conversations.filter((c) => c.appMode === 'work' || c.appMode === 'code');
  }

  function syncAgentNavButtons() {
    const back = document.getElementById('agent-nav-back');
    const forward = document.getElementById('agent-nav-forward');
    if (!back || !forward) return;
    const list = listAgentConversations();
    const activeId = window.__appState?.activeId;
    const idx = list.findIndex((c) => c.id === activeId);
    // list is newest-first; "back" = older = higher index
    back.disabled = idx < 0 || idx >= list.length - 1 || agentState.isRunning;
    forward.disabled = idx <= 0 || agentState.isRunning;
  }

  function navigateAgentHistory(delta) {
    if (agentState.isRunning) return;
    const list = listAgentConversations();
    const activeId = window.__appState?.activeId;
    const idx = list.findIndex((c) => c.id === activeId);
    if (idx < 0) return;
    const next = list[idx + delta];
    if (!next) return;
    if (typeof window.__switchConv === 'function') {
      window.__switchConv(next.id);
    } else {
      location.href = '/c/' + next.id;
    }
  }

  function updateScrollBottomBtn() {
    const btn = document.getElementById('scroll-bottom-btn');
    const container = document.getElementById('messages-container');
    const mode = window.__appState?.appMode;
    if (!btn || !container || !isShellMode(mode)) {
      if (btn) btn.style.display = 'none';
      return;
    }
    if (agentState.messages.length === 0) {
      btn.style.display = 'none';
      return;
    }
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    btn.style.display = distance > 120 ? '' : 'none';
  }

  function workspaceQuery() {
    const root = localStorage.getItem(DIR_STORAGE_KEY);
    return root ? `?workspaceRoot=${encodeURIComponent(root)}` : '';
  }

  function scheduleGitRefresh(delayMs = 400) {
    if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
    gitRefreshTimer = setTimeout(() => {
      gitRefreshTimer = null;
      refreshGitSummary();
    }, delayMs);
  }

  let lastRegisteredWorkspace = '';

  async function ensureWorkspaceRegistered(root) {
    if (!root || root === lastRegisteredWorkspace) return;
    try {
      const resp = await fetch('/api/agent/register-workspace', {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({ path: root }),
      });
      if (resp.ok) lastRegisteredWorkspace = root;
    } catch {
      /* non-fatal */
    }
  }

  async function refreshGitSummary() {
    const mode = window.__appState?.appMode;
    if (!isShellMode(mode) || agentState.gitRefreshing) return;
    const root = localStorage.getItem(DIR_STORAGE_KEY);
    agentState.gitRefreshing = true;
    try {
      if (root) await ensureWorkspaceRegistered(root);

      const q = workspaceQuery();
      const [sumRes, brRes] = await Promise.all([
        fetch('/api/agent/git/summary' + q, { headers: agentHeaders() }),
        fetch('/api/agent/git/branches' + q, { headers: agentHeaders() }),
      ]);
      if (sumRes.ok) {
        agentState.gitSummary = await sumRes.json();
      } else {
        const err = await sumRes.json().catch(() => ({}));
        agentState.gitSummary = {
          isRepo: false,
          branch: null,
          insertions: 0,
          deletions: 0,
          files: [],
          clean: true,
          error: err.error || '无法获取 Git 状态',
        };
      }
      if (brRes.ok) agentState.gitBranches = await brRes.json();
    } catch {
      agentState.gitSummary = {
        isRepo: false,
        branch: null,
        insertions: 0,
        deletions: 0,
        files: [],
        clean: true,
        error: '无法获取 Git 状态',
      };
    } finally {
      agentState.gitRefreshing = false;
      renderGitPanel();
      syncBranchPill();
    }
  }

  function syncBranchPill() {
    const branch =
      agentState.gitSummary?.branch ||
      agentState.gitBranches?.current ||
      null;
    const label = document.getElementById('agent-branch-label');
    const panelBranch = document.getElementById('git-panel-branch');
    const branchBtn = document.getElementById('agent-branch-btn');
    if (!branch) {
      // No fake branch name — hide pill until real data arrives
      if (label) label.textContent = agentState.gitSummary && !agentState.gitSummary.isRepo ? '非仓库' : '';
      if (panelBranch) panelBranch.textContent = agentState.gitSummary && !agentState.gitSummary.isRepo ? '非仓库' : '';
      if (branchBtn) branchBtn.style.display = agentState.gitSummary ? '' : 'none';
      return;
    }
    if (branchBtn) branchBtn.style.display = '';
    if (label) label.textContent = shortLabel(branch, 16);
    if (panelBranch) panelBranch.textContent = branch;
  }

  function formatDiffStatHTML(summary) {
    if (!summary || !summary.isRepo) return '';
    const ins = Number(summary.insertions) || 0;
    const del = Number(summary.deletions) || 0;
    // Only render numbers that came from real git numstat — skip both-zero noise
    if (ins === 0 && del === 0) return '';
    return `<span class="git-ins">+${ins}</span><span class="git-del">-${del}</span>`;
  }

  function renderGitPanel() {
    const summary = agentState.gitSummary;
    const statHtml = formatDiffStatHTML(summary);
    const panelStat = document.getElementById('git-diff-stat');
    const pillStat = document.getElementById('git-pill-stat');
    if (panelStat) panelStat.innerHTML = statHtml;
    if (pillStat) pillStat.innerHTML = statHtml;
    syncBranchPill();

    // Collapsed pill: show whenever we have a real repo under an active task
    const pill = document.getElementById('git-collapsed-pill');
    const mode = window.__appState?.appMode;
    const hasTask = agentState.messages.length > 0 || agentState.isRunning;
    if (pill && isShellMode(mode)) {
      const show = hasTask && !agentState.gitPanelOpen && !!summary?.isRepo;
      pill.style.display = show ? '' : 'none';
      const labelSpan = pill.querySelector('span:not(.git-diff-stat)');
      if (labelSpan) {
        if (statHtml) labelSpan.textContent = '更改';
        else if (summary?.changedCount > 0) labelSpan.textContent = `更改 ${summary.changedCount}`;
        else labelSpan.textContent = '更改';
      }
    }

    const hint = document.getElementById('git-panel-hint');
    const filesEl = document.getElementById('git-panel-files');

    if (hint) {
      if (!summary) {
        hint.textContent = agentState.gitRefreshing ? '加载中…' : '';
        hint.className = 'git-panel-hint';
      } else if (summary.error) {
        hint.textContent = summary.error;
        hint.className = 'git-panel-hint is-error';
      } else if (!summary.isRepo) {
        hint.textContent = '当前目录不是 Git 仓库';
        hint.className = 'git-panel-hint';
      } else if (summary.clean) {
        const track =
          summary.ahead || summary.behind
            ? ` · 领先 ${summary.ahead || 0} / 落后 ${summary.behind || 0}`
            : '';
        hint.textContent = '工作区干净' + track;
        hint.className = 'git-panel-hint';
      } else {
        const n = summary.changedCount || summary.files?.length || 0;
        const track =
          summary.ahead || summary.behind
            ? ` · ↑${summary.ahead || 0} ↓${summary.behind || 0}`
            : '';
        hint.textContent = `${n} 个变更文件` + track;
        hint.className = 'git-panel-hint';
      }
    }

    if (filesEl) {
      if (!agentState.gitFilesOpen || !summary?.files?.length) {
        filesEl.style.display = 'none';
        filesEl.innerHTML = '';
      } else {
        filesEl.style.display = '';
        filesEl.innerHTML = summary.files
          .slice(0, 80)
          .map((f) => {
            const st = f.untracked ? '?' : f.status || 'M';
            return `<div class="git-file-item" title="${escapeAttr(f.path)}">
              <span class="git-file-status">${escapeHtml(st)}</span>
              <span class="git-file-path">${escapeHtml(f.path)}</span>
            </div>`;
          })
          .join('');
      }
    }
  }

  function renderBranchMenu() {
    const menu = document.getElementById('agent-branch-menu');
    if (!menu) return;
    const branches = agentState.gitBranches?.branches || [];
    const current = agentState.gitBranches?.current || agentState.gitSummary?.branch;
    if (!branches.length) {
      menu.innerHTML = `<div class="composer-dropdown-item" style="pointer-events:none;opacity:.6">
        <span class="composer-dropdown-text"><span class="composer-dropdown-title">无分支</span></span>
      </div>`;
      return;
    }
    menu.innerHTML = branches
      .map((b) => {
        const cur = b === current ? ' is-current' : '';
        return `<button type="button" class="composer-dropdown-item${cur}" data-branch="${escapeAttr(b)}" role="menuitem">
          <span class="composer-dropdown-text"><span class="composer-dropdown-title">${escapeHtml(b)}</span></span>
          ${b === current ? '<span class="composer-dropdown-check" aria-hidden="true">✓</span>' : ''}
        </button>`;
      })
      .join('');
  }

  async function checkoutSelectedBranch(branch) {
    if (!branch || agentState.isRunning || window.__appState?.isStreaming) return;
    const root = localStorage.getItem(DIR_STORAGE_KEY);
    if (!root) {
      window.__toast?.('请先选择项目目录');
      return;
    }
    try {
      const res = await fetch('/api/agent/git/checkout', {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({ workspaceRoot: root, branch, confirm: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        window.__toast?.(data.error || '切换分支失败');
        return;
      }
      window.__toast?.('已切换到 ' + branch);
      scheduleGitRefresh(0);
    } catch {
      window.__toast?.('切换分支失败');
    }
  }

  function openGitCommitDialog() {
    if (agentState.isRunning || window.__appState?.isStreaming) {
      window.__toast?.('Agent 运行中，请结束后再提交');
      return;
    }
    // UI-only gate: server requires confirm:true + loopback, not permissionMode.
    if (agentState.permissionMode !== 'full') {
      window.__toast?.('提交/推送建议将权限设为「完全访问」后再操作');
      return;
    }
    const dialog = document.getElementById('git-commit-dialog');
    const input = document.getElementById('git-commit-message');
    const hint = document.getElementById('git-commit-hint');
    const push = document.getElementById('git-commit-push');
    if (!dialog || !input) return;
    input.value = '';
    if (push) push.checked = false;
    if (hint) {
      hint.textContent = '将 stage 全部变更并提交（.env / 密钥等会自动排除）';
      hint.className = 'dir-dialog-hint';
    }
    dialog.style.display = '';
    input.focus();
  }

  function closeGitCommitDialog() {
    const dialog = document.getElementById('git-commit-dialog');
    if (dialog) dialog.style.display = 'none';
  }

  async function confirmGitCommit() {
    if (agentState.isRunning || window.__appState?.isStreaming) {
      window.__toast?.('Agent 运行中，请结束后再提交');
      return;
    }
    const input = document.getElementById('git-commit-message');
    const hint = document.getElementById('git-commit-hint');
    const push = document.getElementById('git-commit-push');
    const confirmBtn = document.getElementById('git-commit-confirm');
    const msg = (input?.value || '').trim();
    if (!msg) {
      if (hint) {
        hint.textContent = '请填写提交信息';
        hint.className = 'dir-dialog-hint error';
      }
      return;
    }
    const root = localStorage.getItem(DIR_STORAGE_KEY);
    if (!root) {
      if (hint) {
        hint.textContent = '未设置项目目录';
        hint.className = 'dir-dialog-hint error';
      }
      return;
    }
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const res = await fetch('/api/agent/git/commit', {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({
          workspaceRoot: root,
          message: msg,
          push: !!push?.checked,
          confirm: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        if (hint) {
          hint.textContent = data.error || '提交失败';
          hint.className = 'dir-dialog-hint error';
        }
        return;
      }
      closeGitCommitDialog();
      window.__toast?.(
        data.warning
          ? data.warning
          : data.pushed
            ? '已提交并推送'
            : '已提交'
      );
      scheduleGitRefresh(200);
    } catch {
      if (hint) {
        hint.textContent = '提交失败，请重试';
        hint.className = 'dir-dialog-hint error';
      }
    } finally {
      if (confirmBtn) confirmBtn.disabled = false;
    }
  }

  function initAgentChrome() {
    document.getElementById('agent-sidebar-toggle')?.addEventListener('click', () => {
      document.getElementById('nav-toggle')?.click();
    });
    document.getElementById('agent-nav-back')?.addEventListener('click', () => navigateAgentHistory(1));
    document.getElementById('agent-nav-forward')?.addEventListener('click', () => navigateAgentHistory(-1));
    document.getElementById('agent-nav-new')?.addEventListener('click', () => {
      if (agentState.isRunning) return;
      newAgentTask();
      if (window.__appState) {
        // Clear active conv so next send creates a new one
        window.__appState.activeId = null;
      }
      history.pushState(null, '', '/');
    });

    document.getElementById('agent-topbar-dir')?.addEventListener('click', () => {
      document.getElementById('project-dir-btn')?.click();
    });

    const branchBtn = document.getElementById('agent-branch-btn');
    const branchMenu = document.getElementById('agent-branch-menu');
    branchBtn?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!branchMenu) return;
      const open = branchMenu.style.display !== 'none';
      if (open) {
        branchMenu.style.display = 'none';
        branchBtn.setAttribute('aria-expanded', 'false');
        return;
      }
      await refreshGitSummary();
      renderBranchMenu();
      branchMenu.style.display = '';
      branchBtn.setAttribute('aria-expanded', 'true');
    });
    branchMenu?.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = e.target.closest?.('[data-branch]');
      if (!item) return;
      branchMenu.style.display = 'none';
      branchBtn?.setAttribute('aria-expanded', 'false');
      checkoutSelectedBranch(item.dataset.branch);
    });

    document.getElementById('git-collapsed-pill')?.addEventListener('click', () => {
      agentState.gitPanelOpen = true;
      syncAgentChrome();
      scheduleGitRefresh(0);
    });
    document.getElementById('git-panel-collapse')?.addEventListener('click', () => {
      agentState.gitPanelOpen = false;
      agentState.gitFilesOpen = false;
      syncAgentChrome();
    });
    document.getElementById('git-panel-refresh')?.addEventListener('click', () => scheduleGitRefresh(0));
    document.getElementById('git-changes-row')?.addEventListener('click', () => {
      agentState.gitFilesOpen = !agentState.gitFilesOpen;
      renderGitPanel();
    });
    document.getElementById('git-commit-btn')?.addEventListener('click', openGitCommitDialog);
    document.getElementById('git-commit-cancel')?.addEventListener('click', closeGitCommitDialog);
    document.getElementById('git-commit-confirm')?.addEventListener('click', confirmGitCommit);
    document.getElementById('git-commit-dialog')?.addEventListener('click', (e) => {
      if (e.target?.id === 'git-commit-dialog') closeGitCommitDialog();
    });

    document.getElementById('scroll-bottom-btn')?.addEventListener('click', () => {
      agentState.userScrolledUp = false;
      const container = document.getElementById('messages-container');
      if (container) container.scrollTop = container.scrollHeight;
      updateScrollBottomBtn();
    });

    const container = document.getElementById('messages-container');
    container?.addEventListener('scroll', () => updateScrollBottomBtn(), { passive: true });

    document.addEventListener('click', (e) => {
      if (e.target.closest?.('#agent-topbar-branch-wrap') || e.target.closest?.('.agent-topbar-branch-wrap')) return;
      if (branchMenu) branchMenu.style.display = 'none';
      branchBtn?.setAttribute('aria-expanded', 'false');
    });

    document.addEventListener('hlabs:mode-change', () => {
      syncAgentChrome();
      if (isShellMode(window.__appState?.appMode)) scheduleGitRefresh(0);
    });
  }

  /**
   * Delegated clicks for work-mode message actions.
   * Inline onclick attributes are blocked by the page CSP (script-src without
   * 'unsafe-inline'), so all buttons rendered via innerHTML are handled here.
   */
  function initMessageActions() {
    const messagesEl = document.getElementById('messages');
    if (!messagesEl) return;
    messagesEl.addEventListener('click', (e) => {
      const mode = window.__appState?.appMode;
      if (mode !== 'work' && mode !== 'code') return;
      const copy = e.target.closest?.('.copy-btn');
      if (copy) {
        const msgEl = copy.closest('[data-msg-index]');
        const idx = msgEl ? Number(msgEl.dataset.msgIndex) : -1;
        const msg = agentState.messages[idx];
        const textToCopy = (msg && (msg.content || msg.reasoning)) || '';
        navigator.clipboard.writeText(textToCopy).then(() => window.__toast?.('已复制'));
      }
    });
  }

  // ─── Init ───
  function init() {
    initCapsule();
    initToolsPopover();
    initPermissionBtn();
    initClusterBtn();
    initProjectDirBtn();
    initMessageActions();
    initWorkScrollGuard();
    initSwarmSidebarControls();
    initAgentChrome();
    syncSwarmSidebarVisibility();

    window.__agent = {
      state: agentState,
      switchMode: switchAppMode,
      sendMessage: sendAgentMessage,
      stop: stopAgent,
      newTask: newAgentTask,
      messages: () => agentState.messages,
      setMessages: (msgs) => { agentState.messages = msgs; },
      renderWorkMessages: renderWorkMessages,
      renderWorkView: renderWorkView,
      syncChrome: syncAgentChrome,
      refreshGit: () => scheduleGitRefresh(0),
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  })();

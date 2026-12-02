/**
 * Code mode overlay: hosts the embedded DeepSeek Harness Web GUI in a
 * full-viewport iframe above the live Chat/Work app. Status is polled from
 * GET /api/dsh/status; recovery goes through POST /api/dsh/restart.
 *
 * The overlay is non-destructive: opening it never changes the underlying
 * app mode, and background agent runs keep streaming underneath. There is no
 * top bar — the harness fills the whole viewport, and a single small
 * floating exit button sits in the top-right corner.
 *
 * Anti-flash design:
 * - the overlay is built at page load and the iframe is prewarmed in the
 *   background as soon as the harness reports ready, so the first open is
 *   already rendered (no white loading window);
 * - opening before a URL is known shows a neutral backdrop instead of a
 *   spinner that would flash for a single frame while the first status
 *   round-trip resolves;
 * - the harness home is seeded with the light theme by the server, so the
 *   iframe background and the embedded UI share one color.
 */
(function () {
  'use strict';

  // i18n registration for the dsh (DeepSeek Harness) overlay.
  Object.assign(window.HLabsI18N['zh-CN'], {
    'dsh.pendingStartingTitle': '正在启动 DeepSeek Harness…',
    'dsh.pendingStartingText': '首次启动可能需要几秒',
    'dsh.retry': '重试',
    'dsh.exitCodeMode': '退出 HLabs Harness',
    'dsh.exitLabel': '退出',
    'dsh.restartingTitle': '正在重启 DeepSeek Harness…',
    'dsh.codeModeDisabledTitle': 'HLabs Harness 未启用',
    'dsh.codeModeDisabledText': '请设置 HLABS_CODE_MODE_ENABLED=true 并重启 HLabs',
    'dsh.startupFailedTitle': 'DeepSeek Harness 启动失败',
    'dsh.unknownError': '未知错误',
    'dsh.restartingOverlayTitle': 'DeepSeek Harness 正在重启…',
  });
  Object.assign(window.HLabsI18N.en, {
    'dsh.pendingStartingTitle': 'Starting DeepSeek Harness…',
    'dsh.pendingStartingText': 'First launch may take a few seconds',
    'dsh.retry': 'Retry',
    'dsh.exitCodeMode': 'Exit HLabs Harness',
    'dsh.exitLabel': 'Exit',
    'dsh.restartingTitle': 'Restarting DeepSeek Harness…',
    'dsh.codeModeDisabledTitle': 'HLabs Harness is not enabled',
    'dsh.codeModeDisabledText': 'Set HLABS_CODE_MODE_ENABLED=true and restart HLabs',
    'dsh.startupFailedTitle': 'DeepSeek Harness failed to start',
    'dsh.unknownError': 'Unknown error',
    'dsh.restartingOverlayTitle': 'DeepSeek Harness is restarting…',
  });

  const POLL_INTERVAL_MS = 1_000;
  /** Prewarm gives up after this many probes; the overlay's own poll takes over on open. */
  const PREWARM_MAX_ATTEMPTS = 20;

  /** Bearer header for remote deployments (no-op on plain loopback). */
  function authHeaders() {
    return window.HLabsUtils?.authHeaders?.() ?? {};
  }

  let overlay = null;
  let frame = null;
  let pendingBox = null;
  let pendingTitle = null;
  let pendingText = null;
  let errorBox = null;
  let retryBtn = null;
  let openFlag = false;
  let pollTimer = null;
  let lastUrl = null;
  let appliedUrl = null;
  let prewarmDone = false;

  function text(el, value) {
    el.textContent = value;
    return el;
  }

  function buildOverlay() {
    if (overlay) return;

    overlay = document.createElement('div');
    overlay.id = 'dsh-overlay';
    overlay.setAttribute('hidden', '');
    overlay.innerHTML =
      '<div class="dsh-body">' +
      '  <iframe id="dsh-frame" class="dsh-frame dsh-frame-hidden" title="DeepSeek Harness" allow="clipboard-read; clipboard-write" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"></iframe>' +
      '  <div id="dsh-pending" class="dsh-pending" hidden>' +
      '    <div class="dsh-pending-card">' +
      '      <div class="dsh-spinner"></div>' +
      '      <div id="dsh-pending-title" class="dsh-pending-title">' +
      t('dsh.pendingStartingTitle') +
      '</div>' +
      '      <div id="dsh-pending-text">' +
      t('dsh.pendingStartingText') +
      '</div>' +
      '      <div id="dsh-error-box" class="dsh-error-box" style="display:none"></div>' +
      '      <button id="dsh-retry" class="dsh-retry" type="button" style="display:none">' +
      t('dsh.retry') +
      '</button>' +
      '    </div>' +
      '  </div>' +
      '</div>' +
      '<button id="dsh-exit" class="dsh-exit" type="button" aria-label="' +
      t('dsh.exitCodeMode') +
      '" title="' +
      t('dsh.exitCodeMode') +
      '">' +
      '  <span class="dsh-exit-x" aria-hidden="true">×</span><span class="dsh-exit-label">' +
      t('dsh.exitLabel') +
      '</span>' +
      '</button>';
    document.body.appendChild(overlay);

    frame = overlay.querySelector('#dsh-frame');
    pendingBox = overlay.querySelector('#dsh-pending');
    pendingTitle = overlay.querySelector('#dsh-pending-title');
    pendingText = overlay.querySelector('#dsh-pending-text');
    errorBox = overlay.querySelector('#dsh-error-box');
    retryBtn = overlay.querySelector('#dsh-retry');
    overlay.querySelector('#dsh-exit').addEventListener('click', close);
    retryBtn.addEventListener('click', async () => {
      retryBtn.disabled = true;
      text(pendingTitle, t('dsh.restartingTitle'));
      text(pendingText, '');
      errorBox.style.display = 'none';
      try {
        await fetch('/api/dsh/restart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ confirm: true }),
        });
      } catch {
        // The status poll below reports whatever happened; nothing to add here.
      } finally {
        retryBtn.disabled = false;
        poll();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && openFlag) close();
    });
  }

  function showPending(state) {
    frame.classList.add('dsh-frame-hidden');
    pendingBox.hidden = false;
    const spinner = pendingBox.querySelector('.dsh-spinner');
    if (spinner) spinner.style.display = state === 'error' || state === 'disabled' ? 'none' : '';
    retryBtn.style.display = state === 'error' ? '' : 'none';
  }

  /**
   * Point the iframe at the harness URL. `appliedUrl` tracks OUR last
   * assignment, never `frame.src`: the browser canonicalizes `frame.src`
   * (e.g. adds a trailing slash), so comparing against it would differ on
   * every poll and reload the whole UI once per second — an endless
   * "loading plugins" flash. A reload happens only when the harness URL
   * genuinely changes (e.g. the child restarted on a new port).
   */
  function showFrame() {
    const proxied = '/harness/';
    if (appliedUrl !== proxied) {
      appliedUrl = proxied;
      frame.src = proxied;
    }
    frame.classList.remove('dsh-frame-hidden');
    pendingBox.hidden = true;
    errorBox.style.display = 'none';
    retryBtn.style.display = 'none';
  }

  function applyStatus(status) {
    if (!status) return;
    if (status.state === 'ready' && status.url) {
      lastUrl = status.url;
      showFrame(status.url);
      return;
    }
    if (status.state === 'disabled') {
      showPending('disabled');
      text(pendingTitle, t('dsh.codeModeDisabledTitle'));
      text(pendingText, t('dsh.codeModeDisabledText'));
      errorBox.style.display = 'none';
      return;
    }
    if (status.state === 'error') {
      showPending('error');
      text(pendingTitle, t('dsh.startupFailedTitle'));
      text(pendingText, status.error || t('dsh.unknownError'));
      errorBox.style.display = status.logTail ? '' : 'none';
      text(errorBox, status.logTail || '');
      return;
    }
    // starting (or transient): keep waiting unless a URL already arrived once
    if (!lastUrl) {
      showPending('starting');
      text(pendingTitle, t('dsh.pendingStartingTitle'));
      text(pendingText, t('dsh.pendingStartingText'));
    } else {
      // A previously ready server is restarting; the last frame stays visible
      // and usable rather than being covered by a spinner.
      text(pendingTitle, t('dsh.restartingOverlayTitle'));
      text(pendingText, '');
    }
  }

  async function poll() {
    if (!openFlag) return;
    try {
      const response = await fetch('/api/dsh/status', {
        cache: 'no-store',
        headers: authHeaders(),
      });
      if (response.ok) {
        const status = await response.json();
        applyStatus(status);
      }
    } catch {
      // Transient fetch failure: keep the current visuals, retry next tick.
    }
    // close() may have run while the first fetch was in flight — bail before
    // arming the interval, or it would leak as a forever-empty poller.
    if (!openFlag) return;
    if (!pollTimer) {
      pollTimer = setInterval(async () => {
        if (!openFlag) return;
        try {
          const response = await fetch('/api/dsh/status', {
            cache: 'no-store',
            headers: authHeaders(),
          });
          if (response.ok) applyStatus(await response.json());
        } catch {
          // transient
        }
      }, POLL_INTERVAL_MS);
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  /**
   * Background readiness probe: records that the harness is ready, so the first
   * open paints without waiting for `/api/dsh/status` — but it does NOT load the
   * UI.
   *
   * Loading it eagerly put a full Harness Web GUI (its scripts, plugin boot, RPC
   * and WebSocket) inside a hidden iframe on this origin for every chat-page
   * load, and this build's overlay has no callers — that cost bought nothing.
   * `open()` is what loads the iframe.
   */
  function prewarm() {
    let attempt = 0;
    const probe = async () => {
      if (prewarmDone) return;
      try {
        const response = await fetch('/api/dsh/status', {
          cache: 'no-store',
          headers: authHeaders(),
        });
        if (response.ok) {
          const status = await response.json();
          if (status.state === 'ready' && status.url) {
            prewarmDone = true;
            lastUrl = status.url;
            return;
          }
          if (status.state === 'disabled') {
            prewarmDone = true;
            return;
          }
        }
      } catch {
        // transient
      }
      // starting/error/transient: keep probing (slowly) within a bounded
      // budget — the overlay's own 1s poll takes over whenever it is opened,
      // so an unbounded background loop is pure waste.
      attempt += 1;
      if (attempt >= PREWARM_MAX_ATTEMPTS) return;
      setTimeout(probe, attempt < 6 ? 1_000 : 5_000);
    };
    // Let the page settle before spending cycles on the hidden app.
    setTimeout(probe, 2_500);
  }

  function open(opts) {
    buildOverlay();
    const animate = !!(opts && opts.animate);
    openFlag = true;
    overlay.hidden = false;
    // 触发重排以保证 CSS 过渡（hidden→visible 的 clip-path 需两帧）
    void overlay.offsetWidth;
    document.body.classList.add('dsh-overlay-open');
    if (animate) {
      overlay.classList.remove('is-open');
      overlay.classList.add('is-entering');
      // 下一帧切到 is-open 可触发扫光
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          overlay.classList.remove('is-entering');
          overlay.classList.add('is-open');
        });
      });
      // 入场结束后清理 entering，保留 open 态
      setTimeout(() => overlay.classList.remove('is-entering'), 700);
    } else {
      overlay.classList.add('is-open');
      overlay.classList.remove('is-entering');
    }
    if (lastUrl) {
      showFrame('/harness/');
    } else {
      frame.classList.add('dsh-frame-hidden');
      pendingBox.hidden = true;
    }
    // Lazy boot: was not auto-started at HLabs boot; first open triggers it
    fetch('/api/dsh/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ confirm: true }),
    }).catch(() => {});
    poll();
    document.dispatchEvent(new CustomEvent('dsh:opened'));
  }

  function close() {
    if (!overlay || !openFlag) return;
    // 强动效收束：先跑线性收束再隐藏，避免瞬切
    const doHide = () => {
      openFlag = false;
      stopPolling();
      overlay.hidden = true;
      overlay.classList.remove('is-open', 'is-entering');
      document.body.classList.remove('dsh-overlay-open');
      document.dispatchEvent(new CustomEvent('dsh:closed'));
    };
    // 若处于动画入场中，立即切换为收束（线性）
    overlay.classList.remove('is-entering');
    // 触发收束过渡：is-open → 无类（回退到 hidden 样式的 clip-path）
    overlay.classList.remove('is-open');
    // hidden 的样式含 clip-path inset(8%)，需等待过渡结束再设 hidden
    // 用 340ms 与 CSS 420ms 略短，避免感知延迟
    setTimeout(doHide, 340);
  }

  buildOverlay();
  prewarm();

  window.__dsh = { open, close, isOpen: () => openFlag };
})();

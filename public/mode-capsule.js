/* ─── HLabs Mode Capsule (chat ⇄ code) ───
 * Work 模式已移除;代码模式 = 动画后跳转同源分支 /harness/。
 * 本模块负责模式胶囊的指示器、拖拽/轻扫手感、进入代码的过渡动效，
 * 以及 Code 入口的可用性(/api/health 的 codeModeEnabled)。
 */
(function () {
  'use strict';

  const MODES = ['chat', 'code'];
  let capsuleItems = null;
  let codeTransitionLock = false;
  // 服务端 codeModeEnabled=false 时 Code 入口不可用:此时 /harness/ 只会循环
  // 自刷"正在启动…",没有任何返回入口。拉取失败则保持可用(一次抖动不锁门)。
  let codeModeDisabled = false;

  function t(key) {
    return window.HLabsI18N && window.HLabsUtils ? window.HLabsUtils.t(key) : key;
  }

  function applyCodeModeAvailability() {
    document.querySelectorAll('[data-mode="code"]').forEach((item) => {
      item.classList.toggle('is-disabled', codeModeDisabled);
      item.setAttribute('aria-disabled', codeModeDisabled ? 'true' : 'false');
      if (codeModeDisabled) item.title = t('ui.modeCodeDisabled');
      else item.removeAttribute('title');
    });
  }

  function applyCodeModeFlag(enabled) {
    if (enabled !== false) return;
    codeModeDisabled = true;
    applyCodeModeAvailability();
  }

  // app 侧已经在带鉴权头探测 /api/health（联网搜索状态与这里共用同一次请求），
  // 落地后广播过来；远程部署下这里自发的请求没有令牌、必然 401，所以以广播为准，
  // 只有在广播始终没来（老页面/异常）时才退回自取。
  document.addEventListener('hlabs:code-mode-available', (event) => {
    applyCodeModeFlag(event.detail?.enabled);
  });

  function refreshCodeModeAvailability() {
    if (typeof window.__hlabsCodeModeEnabled === 'boolean') {
      applyCodeModeFlag(window.__hlabsCodeModeEnabled);
      return;
    }
    fetch('/api/health', { headers: { Accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : null))
      .then((health) => {
        applyCodeModeFlag(health ? health.codeModeEnabled : null);
      })
      .catch(() => {
        void 0;
      });
  }

  function canSwitchMode() {
    // 卡死自愈经 app 的受控接口（正规 UI 同步），不再直改 appState 裸字段。
    if (window.__appApi?.clearStuckStream?.()) setCapsuleLocked(false);
    const capsule = document.getElementById('mode-capsule');
    if (capsule?.classList.contains('locked')) return false;
    return true;
  }

  function attemptModeSwitch(mode) {
    if (!mode || !MODES.includes(mode)) return;
    if (!canSwitchMode()) return;
    if (mode === 'code') {
      if (codeModeDisabled) {
        // 指示器可能已被拖到 Code 段:回弹到当前模式再说明原因。
        updateCapsule(window.__appState?.appMode || 'chat');
        window.__toast?.(t('ui.modeCodeDisabled'));
        return;
      }
      if (codeTransitionLock) return;
      if (window.__dsh?.isOpen?.()) return;
      animateToCode();
      return;
    }
    if (mode === (window.__appState?.appMode || 'chat')) return;
    // chat 是常驻模式:回弹指示器并通知 app 刷新视图
    updateCapsule('chat');
    if (window.__appApi) window.__appApi.applyChatMode();
    document.dispatchEvent(new CustomEvent('hlabs:mode-change', { detail: { mode: 'chat' } }));
    document.dispatchEvent(new CustomEvent('app:refresh-view'));
  }

  // 跨文档 View Transitions(与 pageswap/pagereveal 同批落地,Chrome 126+):
  // 同源整页导航由浏览器快照接管,做连续的线性过渡,无中间白屏。
  const VT_SUPPORTED =
    ('onpagereveal' in window || 'onpagereveal' in document) &&
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('view-transition-name', 'a');

  function markModeDirection(dir) {
    try {
      sessionStorage.setItem('hlabs-mode-dir', dir);
      document.documentElement.setAttribute('data-vt-dir', dir);
    } catch {
      void 0;
    }
  }

  function animateToCode() {
    if (codeTransitionLock) return;
    codeTransitionLock = true;
    // 锁死保险:后续任一步骤抛错导致导航未发生时,900ms 内强制解锁,
    // 胶囊绝不因异常而永久无响应
    setTimeout(() => {
      codeTransitionLock = false;
    }, 900);
    const mainArea = document.getElementById('main-area');
    // 1) 胶囊弹簧到 code
    document.querySelectorAll('.mode-capsule-item, .welcome-mode-item').forEach((item) => {
      const on = item.dataset.mode === 'code';
      item.classList.toggle('active', on);
      item.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const capInner = document.querySelector('.mode-capsule-inner');
    // VT 接管离场时指示器必须瞬时吸附:整页快照定格在导航起点,弹簧半途会被拍进去
    if (capInner) positionCapsuleIndicator(capInner, { spring: !VT_SUPPORTED });
    document
      .querySelectorAll('.welcome-modes')
      .forEach((el) => positionCapsuleIndicator(el, { spring: !VT_SUPPORTED }));
    setCapsuleLocked(true);
    // 锁只覆盖过渡窗口:导航被取消,或整页快照被 bfcache 冻结后恢复时,
    // 没有任何代码会来解锁——超时自愈,胶囊绝不永久失效。
    setTimeout(() => setCapsuleLocked(false), 900);
    // 视觉脉冲
    if (capInner) {
      capInner.classList.add('is-code-pulse');
      setTimeout(() => capInner.classList.remove('is-code-pulse'), 700);
    }
    document.querySelectorAll('.welcome-modes').forEach((el) => {
      el.classList.add('is-code-pulse');
      setTimeout(() => el.classList.remove('is-code-pulse'), 700);
    });

    // 2) 前进方向标记:入场的 /harness/ 文档首帧前经 mode-bridge.js 恢复,
    //    由 mode-transition.css 选定升入动画;VT 支持时整页交给过渡接管,
    //    手动离场动画仅作旧浏览器兜底。
    markModeDirection('forward');
    if (VT_SUPPORTED) {
      // 主区轻微上浮:导航等待期唯一的连续反馈,快照定格在"起步"姿态
      if (mainArea) mainArea.classList.add('is-engaging-code');
    } else {
      if (mainArea) mainArea.classList.add('is-switching-to-code');
      document.body.classList.add('is-code-transitioning');
    }

    // 3) 吸附+脉冲先可见 ~140ms 再导航进入 /harness(优先同源分支);
    //    兜底路径放宽到 240ms,让手动离场动画真正可见。
    setTimeout(
      () => {
        codeTransitionLock = false;
        location.href = '/harness/';
      },
      VT_SUPPORTED ? 140 : 240
    );
    // 兜底清理(导航未发生时)
    setTimeout(() => {
      if (mainArea) mainArea.classList.remove('is-engaging-code', 'is-switching-to-code');
      document.body.classList.remove('is-code-transitioning');
    }, 900);
  }

  function positionCapsuleIndicator(container, opts) {
    if (!container) return;
    const isWelcome = container.classList.contains('welcome-modes');
    const indicatorSel = isWelcome ? '.welcome-modes-indicator' : '.mode-capsule-indicator';
    const itemSel = isWelcome ? '.welcome-mode-item' : '.mode-capsule-item';
    const indicator = container.querySelector(indicatorSel);
    const items = [...container.querySelectorAll(itemSel)];
    if (!indicator || !items.length) return;
    const active = items.find((el) => el.classList.contains('active')) || items[0];
    if (!active) return;
    const useSpring = opts && opts.spring;
    if (useSpring) {
      container.classList.add('is-spring');
      // force reflow so the spring transition applies
      void indicator.offsetWidth;
    }
    indicator.style.left = active.offsetLeft + 'px';
    indicator.style.width = active.offsetWidth + 'px';
    indicator.style.transform = 'translateX(0)';
    container.classList.add('has-indicator');
    if (useSpring) {
      clearTimeout(container._springTimer);
      container._springTimer = setTimeout(() => container.classList.remove('is-spring'), 560);
    }
  }

  /**
   * The capsule node and ResizeObserver from the most recent attach. Kept in the
   * module scope so a re-render onto a fresh node can disconnect the stale
   * observer (see the note in attachSwipeCapsule).
   */
  let lastObservedCapsule = null;
  let lastCapsuleObserver = null;

  function attachSwipeCapsule(container) {
    if (!container || container._swipeAttached) return;
    const isWelcome = container.classList.contains('welcome-modes');
    const indicatorSel = isWelcome ? '.welcome-modes-indicator' : '.mode-capsule-indicator';
    const itemSel = isWelcome ? '.welcome-mode-item' : '.mode-capsule-item';
    const indicator = container.querySelector(indicatorSel);
    let items = [...container.querySelectorAll(itemSel)];
    if (!indicator || !items.length) return;
    container._swipeAttached = true;
    container.classList.add('has-indicator');
    requestAnimationFrame(() => positionCapsuleIndicator(container));

    let startX = 0;
    let startLeft = 0;
    let startWidth = 0;
    let activeIdx = 0;
    let itemRects = [];
    let dragging = false;
    let didDrag = false;
    let pointerId = null;
    let startTime = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocity = 0; // px/ms
    const DRAG_THRESHOLD = 6;
    const RUBBER = 0.32; // 牵引阻尼:越拖越重
    const FLICK_VELOCITY = 0.42; // px/ms ≈ 420 px/s 触发换段
    const TRACTION_STRETCH = 0.06; // 拖得越快指示器略拉伸

    function getActiveIndex() {
      const list = [...container.querySelectorAll(itemSel)];
      const idx = list.findIndex((el) => el.classList.contains('active'));
      return idx >= 0 ? idx : 0;
    }

    function refreshRects() {
      const list = [...container.querySelectorAll(itemSel)];
      items = list;
      itemRects = list.map((el) => ({
        el,
        left: el.offsetLeft,
        width: el.offsetWidth,
        center: el.offsetLeft + el.offsetWidth / 2,
      }));
    }

    function rubberClamp(value, min, max) {
      if (value < min) {
        const over = value - min;
        return min + over * RUBBER;
      }
      if (value > max) {
        const over = value - max;
        return max + over * RUBBER;
      }
      return value;
    }

    function calcBestIndex(centerX) {
      let best = activeIdx;
      let bestDist = Infinity;
      for (let i = 0; i < itemRects.length; i++) {
        const d = Math.abs(itemRects[i].center - centerX);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      return best;
    }

    function updateHover(centerX) {
      const best = calcBestIndex(centerX);
      items.forEach((el, i) => el.classList.toggle('drag-hover', dragging && i === best));
      return best;
    }

    container.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (!canSwitchMode()) return;
      // Don't capture / preventDefault here — preserve native click for tap
      refreshRects();
      activeIdx = getActiveIndex();
      if (activeIdx < 0 || !itemRects[activeIdx]) return;
      startX = e.clientX;
      lastX = e.clientX;
      startTime = performance.now();
      lastTime = startTime;
      velocity = 0;
      startLeft = itemRects[activeIdx].left;
      startWidth = itemRects[activeIdx].width;
      dragging = false;
      didDrag = false;
      pointerId = e.pointerId;
      container.classList.remove('is-spring');
    });

    container.addEventListener('pointermove', (e) => {
      if (pointerId == null) return;
      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      const dx = e.clientX - lastX;
      // 指数平滑速度,保留牵引感
      velocity = velocity * 0.6 + (dx / dt) * 0.4;
      lastX = e.clientX;
      lastTime = now;

      const delta = e.clientX - startX;
      if (!dragging && Math.abs(delta) > DRAG_THRESHOLD) {
        dragging = true;
        didDrag = true;
        container.classList.add('is-dragging');
        indicator.style.transition = 'none';
        try {
          container.setPointerCapture(pointerId);
        } catch {
          void 0;
        }
        e.preventDefault();
      }
      if (!dragging) return;
      const maxLeft = Math.max(...itemRects.map((r) => r.left));
      let newLeft = rubberClamp(startLeft + delta, 0, maxLeft);
      // 牵引拉伸:速度越快指示器越扁宽一点,回弹更肉
      const stretch = Math.min(Math.abs(velocity) * 8, startWidth * TRACTION_STRETCH);
      const w = startWidth + stretch;
      // 让指示器中心尽量跟手,宽度变化时修正 left 使中心对齐
      const centeredLeft = newLeft - stretch / 2;
      const clampedLeft = rubberClamp(centeredLeft, -8, maxLeft + 8);
      indicator.style.left = clampedLeft + 'px';
      indicator.style.width = w + 'px';
      const center = clampedLeft + w / 2;
      updateHover(center);
    });

    const endDrag = (e) => {
      if (pointerId == null) return;
      const wasDragging = dragging;
      const delta = e.clientX - startX;
      // 纯点击:不拦截,让原生 click 触发 attemptModeSwitch
      if (!wasDragging) {
        try {
          if (container.hasPointerCapture(pointerId)) container.releasePointerCapture(pointerId);
        } catch {
          void 0;
        }
        pointerId = null;
        dragging = false;
        didDrag = false;
        return;
      }
      // 计算最终速度(抬手瞬间)
      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      const tailDx = e.clientX - lastX;
      const tailVel = tailDx / dt;
      velocity = velocity * 0.5 + tailVel * 0.5;

      indicator.style.transition = '';
      container.classList.remove('is-dragging');
      items.forEach((el) => el.classList.remove('drag-hover'));

      const maxLeft = Math.max(...itemRects.map((r) => r.left));
      const newLeft = rubberClamp(startLeft + delta, 0, maxLeft);
      let targetIdx = calcBestIndex(newLeft + startWidth / 2);

      // 轻扫惯性:高速轻扫直接切到相邻段(牵引感)
      if (items.length > 1 && Math.abs(velocity) > FLICK_VELOCITY && Math.abs(delta) > 8) {
        if (velocity > 0) targetIdx = Math.min(activeIdx + 1, items.length - 1);
        else targetIdx = Math.max(activeIdx - 1, 0);
      }

      if (Math.abs(delta) > 10 || Math.abs(velocity) > FLICK_VELOCITY) {
        const mode = items[targetIdx]?.dataset.mode;
        if (mode && targetIdx !== activeIdx) {
          // 先做回弹动画再切,让牵引可见
          container.classList.add('is-spring');
          const targetLeft = itemRects[targetIdx]?.left ?? newLeft;
          const targetW = itemRects[targetIdx]?.width ?? startWidth;
          indicator.style.left = targetLeft + 'px';
          indicator.style.width = targetW + 'px';
          clearTimeout(container._springTimer);
          container._springTimer = setTimeout(() => {
            container.classList.remove('is-spring');
            attemptModeSwitch(mode);
          }, 60);
        } else {
          // 边界回弹
          container.classList.add('is-spring');
          positionCapsuleIndicator(container, { spring: true });
        }
      } else {
        container.classList.add('is-spring');
        positionCapsuleIndicator(container, { spring: true });
      }
      if (didDrag) {
        const suppress = (ev) => {
          ev.stopImmediatePropagation();
          ev.preventDefault();
        };
        container.addEventListener('click', suppress, { capture: true, once: true });
      }
      try {
        if (container.hasPointerCapture(pointerId)) container.releasePointerCapture(pointerId);
      } catch {
        void 0;
      }
      pointerId = null;
      dragging = false;
      setTimeout(() => {
        didDrag = false;
      }, 0);
    };

    container.addEventListener('pointerup', endDrag);
    container.addEventListener('pointercancel', endDrag);
    container.addEventListener('lostpointercapture', () => {
      if (pointerId != null) {
        indicator.style.transition = '';
        container.classList.remove('is-dragging');
        container.classList.add('is-spring');
        items.forEach((el) => el.classList.remove('drag-hover'));
        positionCapsuleIndicator(container, { spring: true });
        pointerId = null;
        dragging = false;
      }
    });

    // Re-attaching to a FRESH node (app.js replaces the whole welcome subtree
    // with innerHTML on some renders) used to leave the previous node's observer
    // alive: a ResizeObserver holds a strong reference to what it observes, so
    // the discarded subtree could never be collected and every full welcome
    // re-render stranded another one. The handle therefore lives in the module
    // scope — this function returns early for an already-attached node, so a
    // per-node lookup could never find anything to disconnect.
    if (lastCapsuleObserver && lastObservedCapsule && !lastObservedCapsule.isConnected) {
      lastCapsuleObserver.disconnect();
      lastCapsuleObserver = null;
      lastObservedCapsule = null;
    }

    const ro = new ResizeObserver(() => {
      if (!dragging) positionCapsuleIndicator(container);
    });
    container._capsuleResizeObserver = ro;
    lastObservedCapsule = container;
    lastCapsuleObserver = ro;
    ro.observe(container);
    items.forEach((el) => ro.observe(el));
  }

  function initCapsule() {
    capsuleItems = document.querySelectorAll('.mode-capsule-item');
    if (!capsuleItems.length) return;

    const capsule = document.getElementById('mode-capsule');
    const capsuleList = capsule?.querySelector('.mode-capsule-inner');
    if (capsuleList) {
      capsuleList.setAttribute('role', 'tablist');
      capsuleList.setAttribute('aria-label', t('ui.modeSwitchLabel'));
      attachSwipeCapsule(capsuleList);
      // Initial position after paint
      requestAnimationFrame(() => positionCapsuleIndicator(capsuleList));
      window.addEventListener('resize', () => positionCapsuleIndicator(capsuleList));
    }
    capsuleItems.forEach((item) => {
      item.setAttribute('role', 'tab');
      item.setAttribute('tabindex', '0');
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          item.click();
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const items = [...capsuleItems];
          const dir = e.key === 'ArrowRight' ? 1 : -1;
          const next = items[(items.indexOf(item) + dir + items.length) % items.length];
          next?.focus();
          const mode = next?.dataset.mode;
          if (mode) attemptModeSwitch(mode);
        }
      });
      item.addEventListener('click', () => {
        if (item.closest('.is-dragging')) return;
        attemptModeSwitch(item.dataset.mode);
      });
    });
    document.querySelectorAll('.welcome-modes').forEach((el) => attachSwipeCapsule(el));
    applyCodeModeAvailability();
    refreshCodeModeAvailability();
  }

  /** Update capsule locked state visually */
  function setCapsuleLocked(locked) {
    const capsule = document.getElementById('mode-capsule');
    if (capsule) capsule.classList.toggle('locked', locked);
    document
      .querySelectorAll('.welcome-modes')
      .forEach((el) => el.classList.toggle('locked', locked));
  }

  // 浏览器后退回到本页时文档从 bfcache 恢复:锁定类随快照一起回来,而
  // clearStuckStream 那条解锁路径在正常往返后不可达——不清锁胶囊整组失效。
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) setCapsuleLocked(false);
  });

  function updateCapsule(mode) {
    document.querySelectorAll('.mode-capsule-item, .welcome-mode-item').forEach((item) => {
      const on = item.dataset.mode === mode;
      item.classList.toggle('active', on);
      item.setAttribute('aria-selected', on ? 'true' : 'false');
      item.classList.remove('drag-hover');
    });
    const capInner = document.querySelector('.mode-capsule-inner');
    if (capInner) positionCapsuleIndicator(capInner, { spring: true });
    document
      .querySelectorAll('.welcome-modes')
      .forEach((el) => positionCapsuleIndicator(el, { spring: true }));
  }

  /** app.js 在动态注入欢迎屏后调用,重新绑定胶囊 */
  function attachAllCapsules() {
    const capInner = document.querySelector('.mode-capsule-inner');
    if (capInner) {
      attachSwipeCapsule(capInner);
      positionCapsuleIndicator(capInner, { spring: true });
    }
    document.querySelectorAll('.welcome-modes').forEach((el) => {
      attachSwipeCapsule(el);
      positionCapsuleIndicator(el);
    });
    // 欢迎屏是 innerHTML 重绘的,禁用标记随旧节点一起丢了,重新落上。
    applyCodeModeAvailability();
  }

  window.__capsule = { updateCapsule, attachAllCapsules, setCapsuleLocked };
  window.__agentCapsuleAttach = attachAllCapsules;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCapsule);
  } else {
    initCapsule();
  }
})();

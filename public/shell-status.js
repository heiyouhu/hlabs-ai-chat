/* HLabs desktop shell status surface.
 *
 * The Electron preload exposes `window.hlabsDesktop` (getInfo/getState/
 * restartServer/openLogs/openDataDir/quit/onState), and the main process
 * broadcasts `hlabs:state` on every server lifecycle change. Nothing in the web
 * UI ever consumed any of it — so when the local server died mid-session the
 * window kept showing a working-looking page whose every request failed, with no
 * explanation and no way to recover except ⌘⌥R (a shortcut nobody knows).
 *
 * This file is a no-op in a browser (`window.hlabsDesktop` is undefined), so the
 * web build stays a plain web app. It is loaded last so the overlay styles win.
 */
(function () {
  'use strict';

  var shell = window.hlabsDesktop;
  if (!shell || typeof shell.onState !== 'function') return;

  var OVERLAY_ID = 'hlabs-shell-overlay';
  var overlay = null;
  var lastState = null;
  var portAction = null;

  // `window.HLabsI18N` is only the dictionary; the translate function lives on
  // `window.HLabsUtils` (see public/js/i18n.js). Reading the wrong one meant
  // every label here silently fell back to its Chinese default, so the English
  // dictionary entries for `shell.*` were unreachable.
  function t(key, fallback) {
    try {
      var value = window.HLabsUtils && window.HLabsUtils.t ? window.HLabsUtils.t(key) : '';
      return value && value !== key ? value : fallback;
    } catch {
      return fallback;
    }
  }

  function button(label, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.style.cssText = [
      'padding:7px 14px',
      'border:1px solid #cbd5e1',
      'border-radius:8px',
      'background:#fff',
      'color:#0f172a',
      'font-size:13px',
      'cursor:pointer',
    ].join(';');
    btn.addEventListener('click', onClick);
    return btn;
  }

  function build() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-live', 'assertive');
    overlay.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483000',
      'display:none',
      'align-items:center',
      'justify-content:center',
      'background:rgba(15,23,42,0.45)',
      'backdrop-filter:blur(6px)',
      'font-family:system-ui,-apple-system,sans-serif',
    ].join(';');

    var card = document.createElement('div');
    card.style.cssText = [
      'max-width:460px',
      'margin:24px',
      'padding:22px 24px',
      'border-radius:14px',
      'background:#fff',
      'box-shadow:0 18px 50px rgba(15,23,42,0.28)',
      'color:#0f172a',
    ].join(';');

    var title = document.createElement('div');
    title.id = 'hlabs-shell-title';
    title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px';
    title.textContent = t('shell.serverDownTitle', '本地服务已停止');

    var body = document.createElement('div');
    body.id = 'hlabs-shell-body';
    body.style.cssText = 'font-size:13px;line-height:1.6;color:#475569';

    var actions = document.createElement('div');
    actions.id = 'hlabs-shell-actions';
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:16px';

    var restart = button(t('shell.restart', '重启服务'), function () {
      restart.disabled = true;
      restart.textContent = t('shell.restarting', '正在重启…');
      shell
        .restartServer()
        .then(function (result) {
          // A successful restart flips the state to ready and hides the overlay
          // via the broadcast; only surface an explicit failure here.
          if (result && result.ok === false) {
            throw new Error((result && result.error) || 'restart failed');
          }
        })
        .catch(function (err) {
          restart.disabled = false;
          restart.textContent = t('shell.restart', '重启服务');
          body.textContent =
            t('shell.restartFailed', '重启失败：') +
            (err && err.message ? err.message : String(err));
        });
    });

    actions.appendChild(restart);
    actions.appendChild(
      button(t('shell.openLogs', '打开日志'), function () {
        void shell.openLogs();
      })
    );
    actions.appendChild(
      button(t('shell.openData', '打开数据目录'), function () {
        void shell.openDataDir();
      })
    );

    card.appendChild(title);
    card.appendChild(body);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    return overlay;
  }

  function show(status) {
    var el = build();
    var body = el.querySelector('#hlabs-shell-body');
    var detail = status && status.error ? String(status.error) : '';
    body.textContent =
      t(
        'shell.serverDownBody',
        '应用窗口仍在，但负责对话的本地服务没有在运行。你的数据没有被删除——重启服务即可继续。'
      ) + (detail ? '\n\n' + detail : '');
    el.style.display = 'flex';
  }

  function hide() {
    if (overlay) overlay.style.display = 'none';
  }

  function apply(status) {
    if (!status || typeof status !== 'object') return;
    var next = status.state;
    // 'error' is terminal for the restart budget: the server gave up. Show the
    // recovery surface. 'stopped' only happens during shutdown, so ignore it.
    if (next === 'error') {
      if (lastState !== 'error') show(status);
    } else {
      hide();
    }
    lastState = next;
  }

  /**
   * The port determines the browser origin, and IndexedDB is partitioned by
   * origin. When the preferred port is taken the manager falls back to another
   * one — and the conversation list then looks EMPTY, because the data lives
   * under a different origin. The shell already reported this in its logs and
   * nowhere else. Show it, with the one action that actually helps.
   */
  function showPortNotice(info) {
    if (!info || info.portChanged !== true) return;
    var el = build();
    var body = el.querySelector('#hlabs-shell-body');
    var title = el.querySelector('#hlabs-shell-title');
    var actions = el.querySelector('#hlabs-shell-actions');
    title.textContent = t('shell.portChangedTitle', '本地服务使用了不同的端口');
    body.textContent =
      t(
        'shell.portChangedBody',
        '首选端口被占用，本次改用了其他端口。会话记录按端口隔离保存，所以列表看起来是空的——数据没有丢。'
      ) +
      (info.preferredPort
        ? '\n\n' + t('shell.preferredPort', '首选端口：') + info.preferredPort
        : '');
    el.style.display = 'flex';

    // `preferredPort` is the port the shell will try first, so this action also
    // exists on a first run — it used to need a preference file that only this
    // action can create, which left a fresh install with no way back to the
    // default port.
    if (!Number.isInteger(info.preferredPort) || typeof shell.setPreferredPort !== 'function') {
      return;
    }
    if (portAction) return;
    portAction = button(t('shell.usePreferredPort', '改用首选端口'), function () {
      portAction.disabled = true;
      portAction.textContent = t('shell.restarting', '正在重启…');
      shell.setPreferredPort(info.preferredPort).then(
        function (result) {
          if (result && result.ok === false) throw new Error((result && result.error) || 'failed');
          if (followServer(result && result.server)) return;
          // Still on this origin: the preferred port was taken again, so leave
          // the action usable instead of stuck on "restarting…".
          portAction.disabled = false;
          portAction.textContent = t('shell.usePreferredPort', '改用首选端口');
        },
        function (err) {
          portAction.disabled = false;
          portAction.textContent = t('shell.usePreferredPort', '改用首选端口');
          body.textContent =
            t('shell.restartFailed', '重启失败：') +
            (err && err.message ? err.message : String(err));
        }
      );
    });
    actions.insertBefore(portAction, actions.firstChild);
  }

  /**
   * A restart can land on another origin, and this page then belongs to a server
   * that is gone. Reloading the CURRENT origin — what this used to do — asks for
   * the port the restart just released, so the window ended up on a Chromium
   * error page. The shell re-navigates the window itself when the origin moves
   * (main.ts follows `status.baseUrl`); following the returned port here too is
   * the renderer's own guarantee, and both go to the same URL so they cannot
   * fight. Returns true when this page is being replaced.
   */
  function followServer(server) {
    var port = server && Number(server.port);
    if (!Number.isInteger(port) || port <= 0) return false;
    if (String(port) === location.port) return false;
    location.replace('http://127.0.0.1:' + port + '/');
    return true;
  }

  shell.onState(apply);
  // The window can be opened after the server already failed (or recovered
  // while a reload was in flight), so read the current state once at startup.
  Promise.resolve(shell.getState())
    .then(apply)
    .catch(function () {
      /* the shell will broadcast anyway */
    });
  // Port drift is a startup fact, not a lifecycle event, so it is not part of
  // `hlabs:state`; getInfo() is where the shell exposes it.
  Promise.resolve(shell.getInfo())
    .then(showPortNotice)
    .catch(function () {
      /* informational only */
    });
})();

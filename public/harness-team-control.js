/* ─── HLabs harness controls (harness 文档内的团队开关) ───
 *
 * 这个脚本由 HLabs 的 /harness 代理注入到 harness 首页的 </body> 之前
 * (见 src/app.ts —— 与那个「‹ 对话」退出按钮同一处注入,而不用 iframe 外层
 * 的覆盖层:退出按钮用的 z-index 是 9999,覆盖层里任何按钮都会被它压住)。
 *
 * 它只做一件事:在「‹ 对话」左边渲染一个「团队」胶囊,读 /api/dsh/status 的
 * agentTeam / agentTeamAvailable 显示状态,点击后 POST /api/dsh/team —— 服务端
 * 写 .env 并原地重启 harness。状态永远以服务端返回为准,不做乐观猜测:一个
 * 谎报「已开启」的开关比没有开关更糟。
 *
 * 为什么不用内联 onclick:HLabs 的全局 CSP 只允许 'self' 脚本,内联事件处理器
 * 会被拦截 —— 与退出按钮同一个约束,所以同样是独立文件 + addEventListener。
 */
(function () {
  'use strict';

  var BTN_ID = 'hlabs-harness-team';
  var POLL_MS = 4000;
  var busy = false;

  function text(s, zh, en) {
    return /^zh/i.test(s) ? zh : en;
  }

  /** Locale from the document, so the pill matches the harness UI. */
  function pick(zh, en) {
    var lang = document.documentElement.lang || navigator.language || 'zh';
    return text(lang, zh, en);
  }

  function render(status) {
    var btn = document.getElementById(BTN_ID);
    if (!btn) return;
    var ready = status && status.state === 'ready';
    var available = !status || status.agentTeamAvailable !== false;
    var on = !!(status && status.agentTeam);
    var actionable = ready && available && !busy;

    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.dataset.busy = busy ? '1' : '0';
    btn.dataset.unavailable = actionable ? '' : '1';
    btn.disabled = !actionable;
    btn.textContent = busy
      ? pick('团队 · 切换中…', 'Team · switching…')
      : !ready
        ? pick('团队 · 待 Harness 就绪', 'Team · waiting for harness')
        : !available
          ? pick('团队 · Harness 不含组件', 'Team · no team packages')
          : on
            ? pick('团队 · 已开', 'Team · on')
            : pick('团队 · 已关', 'Team · off');
    btn.title = on
      ? pick('点击关闭 Code 模式团队', 'Click to turn the Code-mode team off')
      : pick(
          '点击开启 Code 模式团队（会重启 Harness，约 2 秒）',
          'Click to turn the Code-mode team on (restarts the harness, ~2s)'
        );
  }

  function toast(message) {
    var box = document.getElementById('hlabs-harness-toast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'hlabs-harness-toast';
      document.body.appendChild(box);
    }
    box.textContent = message;
    box.setAttribute('data-visible', '1');
    clearTimeout(box._t);
    box._t = setTimeout(function () {
      box.setAttribute('data-visible', '0');
    }, 2600);
  }

  function fetchStatus() {
    return fetch('/api/dsh/status', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (status) {
        render(status);
        return status;
      })
      .catch(function () {
        // Transient: keep the last painted state.
        return null;
      });
  }

  function toggle() {
    var btn = document.getElementById(BTN_ID);
    if (!btn || busy || btn.disabled) return;
    var next = btn.getAttribute('aria-pressed') !== 'true';
    busy = true;
    render(null);
    btn.textContent = pick('团队 · 切换中…', 'Team · switching…');
    fetch('/api/dsh/team', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ enabled: next }),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (payload) {
            busy = false;
            render(payload && payload.status);
            if (!res.ok) {
              toast(
                pick('切换失败：', 'Switch failed: ') + ((payload && payload.error) || res.status)
              );
              return;
            }
            toast(
              next
                ? pick('团队已开启，正在重启 Harness…', 'Team enabled — restarting the harness…')
                : pick('团队已关闭，正在重启 Harness…', 'Team disabled — restarting the harness…')
            );
          });
      })
      .catch(function (err) {
        busy = false;
        toast(pick('切换失败：', 'Switch failed: ') + ((err && err.message) || ''));
        void fetchStatus();
      });
  }

  function mount() {
    if (document.getElementById(BTN_ID)) return;
    var exit = document.getElementById('hlabs-harness-exit');
    if (!exit || !exit.parentNode) {
      // The exit button is injected in the same step; if it is missing the
      // document is not ours to extend.
      return;
    }
    var btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = pick('团队', 'Team');
    btn.addEventListener('click', toggle);
    exit.parentNode.insertBefore(btn, exit);
    void fetchStatus();
    setInterval(fetchStatus, POLL_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();

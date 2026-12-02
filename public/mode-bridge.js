/* ─── HLabs Mode Bridge (chat ⇄ code 过渡方向握手) ───
 * 两侧页面共用的 head 阻塞脚本(chat 页 CSP 禁内联脚本,故必须外部文件):
 * 1) 首帧前恢复导航方向标记 sessionStorage['hlabs-mode-dir'] → <html data-vt-dir>,
 *    供 mode-transition.css 选定入场动画,随后清除标记避免影响刷新;
 * 2) 事件委托 harness 注入的退出按钮(CSP 禁内联 onclick,导航在此发起)。
 */
(function () {
  'use strict';

  // 只在顶层文档运行:chat 页的预热 iframe 指向同源 /harness/,同样会加载本脚本,
  // 且与其共享 sessionStorage——若不排除,iframe 会在整页导航发起前消费掉方向标记
  if (window.top !== window) return;

  try {
    var dir = sessionStorage.getItem('hlabs-mode-dir');
    if (dir) {
      sessionStorage.removeItem('hlabs-mode-dir');
      document.documentElement.setAttribute('data-vt-dir', dir);
    }
  } catch {
    void 0;
  }

  document.addEventListener(
    'click',
    function (ev) {
      var target = ev.target;
      var btn = target && target.closest ? target.closest('#hlabs-harness-exit') : null;
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();
      try {
        sessionStorage.setItem('hlabs-mode-dir', 'backward');
        document.documentElement.setAttribute('data-vt-dir', 'backward');
      } catch {
        void 0;
      }
      location.href = '/';
    },
    true
  );
})();

/* HLabs Markdown rendering — extracted from app.js (WP3 渐进拆分).
 * app.js 闭包成员（t/escapeHtml/rememberCodeBlock/dom）经 init() 桥接为模块级 let
 * 绑定，迁移的函数体保持逐字不变。加载顺序：i18n.js → hlabs-utils.js → markdown-render.js
 * → app.js。跨模块约定：app.js 侧保留同名薄委托调用；代码块缓存仍由 app.js 持有，
 * 本模块只通过桥接的 rememberCodeBlock 写入，复制/下载按钮的查表因此零改动。 */
(function () {
  'use strict';

  let t;
  let escapeHtml;
  /** Writes into app.js's bounded code-block cache (keyed by data-code-id). */
  let rememberCodeBlock;
  let dom;

  function init(bridge) {
    ({ t, escapeHtml, rememberCodeBlock, dom } = bridge);
  }

  /** Counter behind the per-block code id (see the note in renderMarkdown). */
  let codeBlockSeq = 0;

  function renderMarkdown(text, options = {}) {
    if (!text) return '';
    const sources = options.sources;
    let html = '';
    if (typeof marked !== 'undefined') {
      window.HLabsUtils.configureMarked();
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
        const safeLang = window.HLabsUtils.safeCodeLanguage(
          languageClass?.slice('language-'.length)
        );
        let h = 2166136261;
        for (let i = 0; i < code.length; i++) h = Math.imul(h ^ code.charCodeAt(i), 16777619);
        // A per-block suffix, not just the content hash: two blocks with the
        // same source share a hash, and the lazy highlight below looks the block
        // up by id — so the second identical block was never highlighted (the
        // lookup kept finding the first, already-highlighted one).
        const id = `cb${(h >>> 0).toString(36)}-${(codeBlockSeq += 1)}`;
        rememberCodeBlock(id, code);

        codeEl.classList.add('hljs');
        codeEl.setAttribute('data-code-id', id);
        pre.setAttribute('data-code-id', id);
        // 懒高亮：对已挂载的真实 DOM 高亮，而非 detached 的 template 节点
        if (typeof hljs !== 'undefined') {
          const highlightLater = () => {
            // Look inside the message list first: a bare `document.querySelector`
            // here ran once per code block per render and re-scanned a list that
            // grows into thousands of nodes. Fall back to the document for
            // blocks rendered elsewhere (e.g. the search drawer).
            const selector = `pre[data-code-id="${id}"] code[data-code-id="${id}"]`;
            const live = dom.messages?.querySelector(selector) || document.querySelector(selector);
            if (!live || live.dataset.hljsDone) return;
            live.dataset.hljsDone = '1';
            try {
              live.innerHTML = hljs.highlight(code, { language: safeLang || 'plaintext' }).value;
            } catch {
              live.textContent = code;
            }
          };
          if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(highlightLater, { timeout: 800 });
          } else {
            setTimeout(highlightLater, 0);
          }
        }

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
        copyButton.title = t('app.copyCode');
        copyButton.type = 'button';
        copyButton.textContent = t('app.copy');
        const downloadButton = document.createElement('button');
        downloadButton.className = 'code-btn download-code-btn';
        downloadButton.dataset.codeId = id;
        downloadButton.dataset.lang = safeLang || 'code';
        downloadButton.title = t('app.downloadCode');
        downloadButton.type = 'button';
        downloadButton.textContent = t('app.download');
        actions.append(copyButton, downloadButton);
        header.append(langLabel, actions);
        pre.before(header);
      }

      html = window.HLabsUtils.sanitizeMarkdownHtml(template.innerHTML);
    } else {
      html = '<p>' + escapeHtml(text).replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';
    }
    if (sources?.length) {
      html = window.HLabsUtils.sanitizeMarkdownHtml(
        window.HLabsUtils.injectCitationChips(html, sources)
      );
    }
    // 外链默认新窗口打开：本地应用避免点击后整页跳走、丢失会话上下文
    const linkWrap = document.createElement('template');
    linkWrap.innerHTML = html;
    for (const anchor of linkWrap.content.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href') || '';
      if (/^(https?:|mailto:)/i.test(href) && !anchor.hasAttribute('target')) {
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener noreferrer');
      }
    }
    return linkWrap.innerHTML;
  }

  /**
   * Close an odd fenced block so a half-written ``` does not swallow the rest
   * of the reply into a code block for this frame. The stored text is untouched;
   * the next frame re-closes against the new tail.
   */
  function stabilizeStreamingMarkdown(text) {
    if (!text) return '';
    const fences = text.match(/^```/gm);
    if (fences && fences.length % 2 === 1) return text + '\n```';
    return text;
  }

  // Throttle streaming markdown so long replies do not re-parse every token.
  // The interim paint is still markdown: a plain-text frame showed raw `**` /
  // `###` for the whole reply and only looked right after flush().
  function createThrottledMarkdownRenderer(getElement) {
    let pending = false;
    let frame = 0;
    let latest = '';
    let withCaret = false;
    let citeSources = null;

    function cancel() {
      if (frame) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
        else clearTimeout(frame);
      }
      frame = 0;
      pending = false;
    }

    function paint(text, caret) {
      const el = getElement();
      if (!el) return;
      el.innerHTML = renderMarkdown(caret ? stabilizeStreamingMarkdown(text) : text, {
        sources: citeSources,
      });
      if (!caret) return;
      const mark = document.createElement('span');
      mark.className = 'stream-caret';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '▌';
      // Keep the caret in the last block so it sits on the line being written,
      // not on a new row under a heading or paragraph.
      const last = el.lastElementChild;
      if (last && !/^(PRE|TABLE|UL|OL|HR)$/.test(last.tagName)) last.appendChild(mark);
      else el.appendChild(mark);
    }

    function update(text, opts = {}) {
      latest = text;
      withCaret = opts.caret !== false;
      if (opts.sources) citeSources = opts.sources;
      if (pending) return;
      pending = true;
      const schedule =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : (fn) => setTimeout(fn, 16);
      frame = schedule(() => {
        pending = false;
        frame = 0;
        paint(latest, withCaret);
      });
    }

    function flush(text, opts = {}) {
      cancel();
      if (text !== undefined) latest = text;
      if (opts.sources) citeSources = opts.sources;
      paint(latest, false);
    }

    function setSources(sources) {
      citeSources = sources;
    }

    return { update, flush, cancel, setSources };
  }

  window.HLabsMarkdownRender = {
    init,
    renderMarkdown,
    createThrottledMarkdownRenderer,
  };
})();

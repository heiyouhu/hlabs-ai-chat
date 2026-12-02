/* HLabs shared frontend utilities.
 *
 * This file is intentionally dependency-free (DOM/DOMPurify/localStorage are
 * accessed lazily) and is loaded before storage.js / app.js / mode-capsule.js.
 * Keeping pure helpers here lets the three large frontend files share one
 * implementation and shrinks the per-file surface as we continue modularizing.
 */
(function () {
  'use strict';

  // i18n dictionary registration for util.* keys (zh-CN default + en).
  // Defensive init so a single-file test harness (no i18n.js) does not crash.
  window.HLabsI18N = window.HLabsI18N || { 'zh-CN': {}, en: {} };
  Object.assign(window.HLabsI18N['zh-CN'], {
    'util.yesterday': '昨天',
    'util.sourceCount': '来源 {{n}}',
    'util.imageMessage': '图片消息',
    'util.greetingLate': '夜深了，把剩下的交给 HLabs，先去休息',
    'util.greetingMorning': '早上好呀，交给我，你去冲杯咖啡',
    'util.greetingNoon': '中午好，把繁琐的留给 HLabs，安心去吃饭',
    'util.greetingAfternoon': '下午好呀，交给我，你去摸会儿鱼',
    'util.greetingEvening': '晚上好，HLabs 帮你把活儿收个尾',
    'util.durationSeconds': '{{s}} 秒',
    'util.durationMinutesSeconds': '{{m}} 分 {{s}} 秒',
    'util.durationMinutes': '{{m}} 分钟',
    'util.justNow': '刚刚',
    'util.minutesAgo': '{{n}} 分钟前',
    'util.hoursAgo': '{{n}} 小时前',
    'util.daysAgo': '{{n}} 天前',
    'util.requestRejected': '请求内容未被服务端接受，请检查消息长度或数量',
  });
  Object.assign(window.HLabsI18N.en, {
    'util.yesterday': 'Yesterday',
    'util.sourceCount': 'Source {{n}}',
    'util.imageMessage': 'Image message',
    'util.greetingLate': 'Late night — leave the rest to HLabs and get some rest',
    'util.greetingMorning': 'Good morning! Leave it to me while you grab a coffee',
    'util.greetingNoon': 'Good noon — leave the busywork to HLabs and enjoy your meal',
    'util.greetingAfternoon': 'Good afternoon! Leave it to me while you take a break',
    'util.greetingEvening': 'Good evening — HLabs will help you wrap things up',
    'util.durationSeconds': '{{s}} s',
    'util.durationMinutesSeconds': '{{m}} min {{s}} s',
    'util.durationMinutes': '{{m}} min',
    'util.justNow': 'just now',
    'util.minutesAgo': '{{n}} min ago',
    'util.hoursAgo': '{{n}} h ago',
    'util.daysAgo': '{{n}} d ago',
    'util.requestRejected': 'The server rejected this request — check the message length or count',
  });

  function uid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function truncate(text, max = 40) {
    // Measure the newline-replaced string — a title containing newlines used
    // to get a spurious ellipsis because length was checked on the original.
    const flat = String(text ?? '')
      .replace(/\n/g, ' ')
      .trim();
    return flat.slice(0, max) + (flat.length > max ? '…' : '');
  }

  function generateTitle(text) {
    if (!text || text === '(图片分析)') return window.HLabsUtils.t('util.imageMessage');
    // Strip common question prefixes. Only the prefix word itself (plus one
    // optional separator) is removed — a greedy `.{0,6}` here used to swallow
    // real subject characters (“推荐几款好用的编辑器” → “辑器”). “用” is
    // deliberately absent: it falsely strips “用户…”-style openers.
    let t = text.replace(
      /^(为什么|什么是|怎么样|怎样|如何|有没有|帮我|推荐|介绍|解释|请问)(一下)?[:：,，、。\s]?/,
      ''
    );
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
    return String(text).replace(
      /[&<>"']/g,
      (ch) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[ch]
    );
  }

  /** Remote access: attach the bearer token when one is configured. */
  function authHeaders() {
    const token = (localStorage.getItem('hlabs_agent_remote_token') || '').trim();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  /** Hard cap on composer text before it enters a request / IndexedDB. */
  const MAX_COMPOSER_CHARS = 100_000;

  /**
   * Read a contenteditable composer as plain text while preserving line
   * breaks: `textContent` drops the `<br>`s Shift+Enter inserts, silently
   * flattening multi-line messages into one line. A DOM walk is used instead
   * of `innerText` because the latter only reflects layout breaks for
   * attached elements — the same helper must work in tests and detached
   * contexts.
   */
  function readComposerText(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    // Block-level children (divs from pasted HTML) become newlines too.
    clone.querySelectorAll('div, p').forEach((block) => {
      block.prepend('\n');
      block.append('\n');
    });
    const text = clone.textContent || '';
    return text
      .replace(/\u00a0/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Configure marked identically for every renderer (chat and Work mode used
   * to diverge depending on which module happened to render first).
   */
  function configureMarked() {
    if (typeof marked === 'undefined' || typeof marked.setOptions !== 'function') return;
    marked.setOptions({ breaks: true, gfm: true });
  }

  function timeOfDayGreeting() {
    const h = new Date().getHours();
    if (h < 5) return window.HLabsUtils.t('util.greetingLate');
    if (h < 11) return window.HLabsUtils.t('util.greetingMorning');
    if (h < 14) return window.HLabsUtils.t('util.greetingNoon');
    if (h < 18) return window.HLabsUtils.t('util.greetingAfternoon');
    if (h < 22) return window.HLabsUtils.t('util.greetingEvening');
    return window.HLabsUtils.t('util.greetingLate');
  }

  function safeExternalUrl(value, allowDataImage = false) {
    if (!value || typeof value !== 'string') return '';
    try {
      const url = new URL(value, location.origin);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
      // Only raster data:image types pass — svg+xml can carry <script>/event
      // handlers and executes when navigated to or embedded outside <img>.
      if (
        allowDataImage &&
        url.protocol === 'data:' &&
        /^data:image\/(png|jpe?g|gif|webp|avif|bmp);/i.test(value)
      ) {
        return value;
      }
    } catch {
      /* invalid URL */
    }
    return '';
  }

  // DOMPurify is vendored locally (vendor/purify.min.js). If it somehow fails
  // to load, fall back to plain-text escaping — never a hand-rolled sanitizer.
  function sanitizeMarkdownHtml(html) {
    if (window.DOMPurify) {
      const purify = window.DOMPurify;
      // Default DOMPurify keeps data: URIs on src/href. data:text/html in an
      // <img> is inert today, but any future consumer (object/embed/navigation)
      // would turn it into a sink — whitelist data: URIs to raster images only.
      if (!purify.__hlabsDataUriHooked) {
        purify.addHook('afterSanitizeAttributes', (node) => {
          if (typeof node.getAttribute !== 'function') return;
          for (const attr of ['src', 'href', 'xlink:href', 'formaction', 'action', 'data']) {
            const value = node.getAttribute(attr);
            if (
              typeof value === 'string' &&
              /^data:/i.test(value) &&
              !/^data:image\/(png|jpe?g|gif|webp|avif|bmp);/i.test(value)
            ) {
              node.removeAttribute(attr);
            }
          }
        });
        purify.__hlabsDataUriHooked = true;
      }
      return purify.sanitize(html, {
        USE_PROFILES: { html: true },
        ADD_TAGS: ['button'],
        ADD_ATTR: [
          'target',
          'rel',
          'data-code-id',
          'data-lang',
          'data-cite',
          'data-url',
          'checked',
          'disabled',
          'start',
          'loading',
          'referrerpolicy',
        ],
      });
    }
    return escapeHtml(html);
  }

  /** Replace [n] citation markers with circular chips that open the sources drawer. */
  function injectCitationChips(html, sources) {
    const list = Array.isArray(sources) ? sources : [];
    if (!list.length || !html) return html;
    // 只替换普通文本里的 [n]：先吞掉 <pre> 代码块与 <code> 行内代码，避免误改数组下标、链接语法
    return html.replace(
      /<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|\[(\d{1,2})\]/g,
      (match, numStr) => {
        if (numStr == null) return match;
        const n = Number(numStr);
        if (!Number.isFinite(n) || n < 1 || n > list.length) return match;
        const src = list[n - 1];
        const href = safeExternalUrl(src?.url);
        if (!href) return match;
        const title = escapeAttr(
          String(src.title || window.HLabsUtils.t('util.sourceCount', { n }))
        );
        return `<button type="button" class="cite-chip" data-cite="${n}" data-url="${escapeAttr(href)}" title="${title}">${n}</button>`;
      }
    );
  }

  function hostFromUrl(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  }

  function siteLabelFromHost(host) {
    if (!host) return '';
    const parts = host.split('.');
    if (parts.length >= 3 && ['com', 'co', 'org', 'net', 'gov'].includes(parts[parts.length - 2])) {
      return parts[parts.length - 3];
    }
    return parts[0] || host;
  }

  function formatSourceDate(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      const m = String(value).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      if (!m) return '';
      return `${m[1]}/${String(m[2]).padStart(2, '0')}/${String(m[3]).padStart(2, '0')}`;
    }
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}/${mo}/${day}`;
  }

  /**
   * Throttled "streaming thought" writer for the process timeline.
   *
   * The failure this replaces: the rAF callback used to close over the text
   * element resolved at schedule time. Streaming replaces that element whenever
   * the thought surface is rebuilt (bullet list ↔ single paragraph), so a
   * pending frame wrote the whole accumulated reasoning into a detached node
   * while the visible node kept only the latest token — the thinking block then
   * looked like it had "stopped flowing" after a fraction of the reasoning.
   *
   * Contract:
   *  - `render(text)` always writes the FULL accumulated text to whatever
   *    element `target()` returns *at write time* (never a stale node);
   *  - writes are throttled to one per animation frame, and the newest text
   *    always wins;
   *  - `flush(text)` paints the final text synchronously and drops any pending
   *    frame, so the last tokens — which arrive with no frame left to run
   *    before the stream ends — are always visible.
   */
  function createThrottledTextWriter(options = {}) {
    const target = typeof options.target === 'function' ? options.target : () => null;
    // `typeof` guards (not bare references): a callback-less test sandbox has
    // requestAnimationFrame/clearTimeout undefined, and touching them directly
    // would throw a ReferenceError before any fallback could apply.
    const schedule =
      typeof options.schedule === 'function'
        ? options.schedule
        : typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : typeof setTimeout === 'function'
            ? (fn) => setTimeout(fn, 16)
            : () => null;
    const cancel =
      typeof options.cancel === 'function'
        ? options.cancel
        : typeof cancelAnimationFrame === 'function'
          ? cancelAnimationFrame
          : typeof clearTimeout === 'function'
            ? clearTimeout
            : () => undefined;
    let frame = null;
    let pendingText = '';

    function write(text) {
      const el = target();
      if (el) el.textContent = text;
    }

    function render(text) {
      // Remember the newest text rather than the text passed when the frame was
      // queued: a throttled frame must not paint a staler string than the one
      // the caller has already accumulated.
      pendingText = text;
      if (frame !== null) return;
      frame = schedule(() => {
        frame = null;
        write(pendingText);
      });
    }

    function flush(text) {
      pendingText = text;
      if (frame !== null) {
        cancel(frame);
        frame = null;
      }
      write(text);
    }

    return { render, flush, cancel: flush };
  }

  /** Split free text into bullet-friendly lines for the process timeline. */
  function textToProcessBullets(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    const lines = raw
      .split(/\n+/)
      .map((line) => line.replace(/^[\s]*([-*•]|\d+[.)、])\s*/, '').trim())
      .filter((line) => line.length > 0);
    if (lines.length <= 1) {
      // Long single paragraph → keep as one bullet
      return raw.length > 0 ? [raw] : [];
    }
    return lines;
  }

  function safeCodeLanguage(lang) {
    return String(lang || '')
      .replace(/[^a-zA-Z0-9+#._-]/g, '')
      .slice(0, 40);
  }

  /**
   * Reasoning that is really rumination about whether the assistant can search
   * at all, rather than a thought worth showing.
   *
   * Deliberately narrow. An earlier version also matched the bare words 系统提示
   * and 知识截止 — but the app puts BOTH in front of the model every turn (see
   * `SHARED_SYSTEM_RULES`), so any model that restates its instructions in its
   * own words (「需要注意系统提示说的…」「以及知识截止时间」) tripped the gate and
   * the whole thought block was discarded — the user-visible symptom was that
   * 思考 stopped appearing at all, even at 思考深度=最高. What is actually worth
   * hiding is a self-claim that search is unavailable.
   *
   * @param {string} text
   * @returns {boolean} true when the text is search-plumbing rumination
   */
  function isLeakedSearchMetaThought(text) {
    return /没有搜索工具|没有提供任何检索|不具备(?:联网|搜索|检索)|无法.{0,4}(?:联网|搜索|检索)|不能(?:联网|搜索|检索)/.test(
      String(text || '')
    );
  }

  /**
   * Build the optional metadata fields for a persisted assistant turn.
   *
   * Extracted from doSend so the "what do we keep from a turn that failed
   * halfway" rules are unit-testable: the stream paths themselves have no
   * automated coverage, and dropping the partial answer on an error was exactly
   * the kind of regression that shipped unnoticed.
   *
   * Rules:
   * - search narrative wins over raw reasoning (the UI shows the former);
   * - when search ran, raw reasoning is never stored as thinking — it is the
   *   model's commentary about the search, not user-facing thought;
   * - otherwise thinking is stored only when `isLeakedThought` rejects it;
   * - empty/absent values are omitted rather than stored as empty fields.
   *
   * @param {object} turn
   * @param {(text: string) => boolean} [isLeakedThought] leak gate (defaults to none)
   * @returns {object} fields to merge into the stored message
   */
  function assistantMessageFields(turn, isLeakedThought) {
    const state = turn || {};
    const leaked = typeof isLeakedThought === 'function' ? isLeakedThought : () => false;
    const fields = {};

    const sources = Array.isArray(state.searchSources) ? state.searchSources : [];
    if (sources.length) fields.searchSources = sources;
    if (state.searchResultCount) fields.searchResultCount = state.searchResultCount;
    if (state.searchAnalysis) fields.searchAnalysis = state.searchAnalysis;

    const planThought = String(state.searchPlanThought || '');
    const thinking = String(state.thinkingContent || '');
    if (planThought) {
      fields.searchPlanThought = planThought;
      fields.thinking = planThought;
    } else if (sources.length) {
      fields.thinking = '';
    } else if (thinking && !leaked(thinking)) {
      fields.thinking = thinking;
    }

    // Token usage travels with the turn so a reloaded conversation still shows
    // what it cost. Sanitized here (not at the call site) because it is written
    // verbatim into IndexedDB and read back by the renderer.
    const usage = sanitizeUsage(state.usage);
    if (usage) fields.usage = usage;

    // The window this turn was budgeted against, so the reloaded turn can still
    // show "12k / 96k" instead of falling back to the model's configured size
    // (which is not necessarily what the server actually trimmed to).
    const window_ = Number(state.contextWindow);
    if (Number.isFinite(window_) && window_ > 0) fields.contextWindow = Math.floor(window_);

    if (state.truncated === true) fields.truncated = true;
    if (state.searchDegraded === true) fields.searchDegraded = true;
    if (state.visionDescription) fields.visionDescription = state.visionDescription;
    const kbRefs = Array.isArray(state.kbRefs) ? state.kbRefs : [];
    if (kbRefs.length) fields.kbRefs = kbRefs;

    // Deep-research metadata: clarify Q&A (the collapsed 研究简报 card), the
    // outline the report followed and the rounds executed. All optional — a
    // plain search turn carries none of them.
    if (state.researchClarify && typeof state.researchClarify === 'object') {
      fields.researchClarify = state.researchClarify;
    }
    const outline = Array.isArray(state.researchOutline)
      ? state.researchOutline.map((item) => String(item)).filter(Boolean)
      : [];
    if (outline.length) fields.researchOutline = outline;
    const rounds = Number(state.researchRounds);
    if (Number.isFinite(rounds) && rounds > 0) fields.researchRounds = Math.floor(rounds);

    return fields;
  }

  /**
   * Where a turn's assistant message belongs in its conversation.
   *
   * `persistAssistantTurn` used to push unconditionally. Stop flips
   * `isStreaming` false before the aborted fetch settles, so the user can send
   * the next question while the old turn is still unwinding — the old partial
   * answer then landed *after* the new question and was persisted in that order.
   * The answer goes directly after its own user turn instead.
   *
   * The reference is the primary anchor; `anchorIndex` covers the case where the
   * array was replaced by a fresh read from storage (same positions, different
   * objects). Both missing means append, which is the old behaviour.
   *
   * @param {Array<object>} messages the conversation's messages, oldest first
   * @param {object} [anchor] this turn's user message
   * @param {number} [anchorIndex] its index at send time
   * @returns {number} index to insert at
   */
  function assistantInsertIndex(messages, anchor, anchorIndex) {
    const list = Array.isArray(messages) ? messages : [];
    if (anchor != null) {
      const found = list.indexOf(anchor);
      if (found >= 0) return found + 1;
    }
    const index = Number(anchorIndex);
    if (Number.isInteger(index) && index >= 0) return Math.min(index + 1, list.length);
    return list.length;
  }

  /** Non-negative integer from anything, or undefined. */
  function countOf(value) {
    if (typeof value === 'number') {
      return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const num = Number(value);
      return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
    }
    return undefined;
  }

  /**
   * Keep only the usable parts of an upstream usage report.
   *
   * Returns null when nothing survives, so a turn whose provider does not report
   * usage stores no field at all rather than a row of zeroes that the panel
   * would then sum into a misleading total.
   */
  function sanitizeUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const prompt = countOf(raw.prompt_tokens);
    const completion = countOf(raw.completion_tokens);
    const total = countOf(raw.total_tokens);
    if (prompt === undefined && completion === undefined && total === undefined) return null;
    const usage = {};
    if (prompt !== undefined) usage.prompt_tokens = prompt;
    if (completion !== undefined) usage.completion_tokens = completion;
    // Derive the total when the provider omitted it; never invent the parts,
    // which are what a price is actually applied to.
    const derivedTotal = total ?? (prompt ?? 0) + (completion ?? 0);
    if (derivedTotal > 0) usage.total_tokens = derivedTotal;
    return Object.keys(usage).length ? usage : null;
  }

  /** 1234 -> "1,234". Locale-independent so tests and screenshots agree. */
  function formatCount(value) {
    const num = Math.max(0, Math.floor(Number(value) || 0));
    return String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /**
   * Estimated cost in USD for one turn.
   *
   * `price` is USD per million tokens (models.dev's unit). Returns null when the
   * price is unknown: showing "$0.00" for an unpriced model would read as "this
   * was free", which is a different and wrong claim.
   */
  function estimateCost(usage, price) {
    if (!usage || !price) return null;
    const input = Number(price.input);
    const output = Number(price.output);
    if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
    const prompt = countOf(usage.prompt_tokens);
    const completion = countOf(usage.completion_tokens);
    if (prompt === undefined && completion === undefined) return null;
    return ((prompt || 0) / 1e6) * input + ((completion || 0) / 1e6) * output;
  }

  /** Money formatting that stays readable for sub-cent amounts. */
  function formatCost(amount) {
    if (!Number.isFinite(amount)) return '';
    if (amount === 0) return '$0';
    if (amount < 0.01) return `$${amount.toFixed(4)}`;
    if (amount < 1) return `$${amount.toFixed(3)}`;
    return `$${amount.toFixed(2)}`;
  }

  function readableBytes(bytes) {
    if (!bytes) return '0 KB';
    const units = ['B', 'KB', 'MB', 'GB'];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
  }

  /**
   * Parse a model's configured context length into tokens.
   *
   * The model settings panel stores this as free text — a preset writes "64K",
   * the editor writes "200000" — because providers publish it in both forms.
   * Returns null for anything unparseable so the caller can omit the field
   * instead of sending a wrong window (a fabricated 1 would trim every request
   * down to its system prompt).
   */
  function parseContextLength(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const rounded = Math.floor(value);
      return rounded > 0 ? rounded : null;
    }
    if (typeof value !== 'string') return null;
    const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKmM])?\s*$/.exec(value);
    if (!match) return null;
    const base = Number(match[1]);
    if (!Number.isFinite(base) || base <= 0) return null;
    const unit = (match[2] || '').toLowerCase();
    const multiplier = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1;
    const tokens = Math.floor(base * multiplier);
    return tokens > 0 ? tokens : null;
  }

  /**
   * Display form for a context window: 1_000_000 → "1M", 128_000 → "128K".
   *
   * Badge only — the stored value keeps its exact digits so the budget math
   * never rounds. Only clean multiples abbreviate; 123_456 stays "123456".
   */
  function formatContextBadge(value) {
    const tokens = parseContextLength(value);
    if (tokens === null) return '';
    if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
    if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}K`;
    return String(tokens);
  }

  /**
   * Character budget for a window, mirroring src/utils/token-budget.ts.
   *
   * Kept in sync deliberately (a test asserts both produce the same numbers):
   * the server enforces the budget, and the client shows the user how full the
   * context is. Two different formulas would make that readout a lie.
   */
  const CHARS_PER_TOKEN = 2;
  const RESERVED_OUTPUT_TOKENS = 8192;
  const DEFAULT_CONTEXT_BUDGET_CHARS = 80000;
  const MAX_CONTEXT_BUDGET_CHARS = 400000;

  function budgetCharsForWindow(contextWindow) {
    if (
      typeof contextWindow !== 'number' ||
      !Number.isFinite(contextWindow) ||
      contextWindow <= 0
    ) {
      return DEFAULT_CONTEXT_BUDGET_CHARS;
    }
    // Reserve room for the answer, but never more than half a small window: a
    // reservation that swallows the whole window leaves no prompt budget. There
    // is deliberately no floor — a KNOWN window is never exceeded, so a 4k
    // window must not be handed a 24k-character budget (see
    // src/utils/token-budget.ts, which this mirrors).
    const reserved = Math.min(Math.max(0, RESERVED_OUTPUT_TOKENS), Math.floor(contextWindow / 2));
    const usable = Math.min(
      Math.max(contextWindow - reserved, 0),
      MAX_CONTEXT_BUDGET_CHARS / CHARS_PER_TOKEN
    );
    const chars = Math.floor(usable * CHARS_PER_TOKEN);
    return Math.min(chars, MAX_CONTEXT_BUDGET_CHARS);
  }

  /** Messages one /api/chat request may carry, mirroring server MAX_MESSAGES. */
  const MAX_API_MESSAGES = 100;

  /**
   * Tail window of a conversation for the API request.
   *
   * The server rejects any request over MAX_MESSAGES (src/utils/validation.ts)
   * with a 400, and the client sent the whole history every turn — so a
   * conversation past 100 messages could never send another one. Only the
   * request is windowed; the local record keeps every message. A leading system
   * message survives on top of the window, since it is the one entry the server
   * may have placed there on purpose.
   *
   * @param {Array<object>} messages full local history, oldest first
   * @param {number} [max] window size (defaults to MAX_API_MESSAGES)
   * @returns {Array<object>} the messages to send, oldest first
   */
  function apiMessageWindow(messages, max = MAX_API_MESSAGES) {
    const list = Array.isArray(messages) ? messages : [];
    const limit = Math.floor(Number(max));
    if (!Number.isFinite(limit) || limit <= 0 || list.length <= limit) return list.slice();
    const head = list[0]?.role === 'system' ? list[0] : null;
    const keep = head ? Math.max(0, limit - 1) : limit;
    const tail = keep > 0 ? list.slice(-keep) : [];
    return head ? [head, ...tail] : tail;
  }

  /**
   * Which cache entries an LRU with a document cap AND a byte cap should drop.
   *
   * Extracted so the eviction policy is testable without a DOM: the knowledge
   * base cache holds every chunk's text plus its Float32Array embedding, and a
   * document-count cap alone does not bound memory (20 large PDFs is potentially
   * hundreds of megabytes on a machine that is also running the model client).
   *
   * `entries` must be ordered oldest-first (a Map's insertion order is recency
   * order after delete+set). The newest entry is never evicted: dropping it
   * would make the current turn re-read from IndexedDB and re-embed on every
   * render, which is worse than one oversized entry.
   *
   * @param {Array<{id: string, bytes: number}>} entries oldest-first
   * @param {{maxEntries: number, maxBytes: number, newestId?: string}} limits
   * @returns {string[]} ids to evict, oldest-first
   */
  function planCacheEviction(entries, limits) {
    const list = Array.isArray(entries) ? entries : [];
    const maxEntries = Number(limits && limits.maxEntries) || 0;
    const maxBytes = Number(limits && limits.maxBytes) || 0;
    const newestId = limits && limits.newestId;
    const evicted = [];

    let total = 0;
    for (const entry of list) total += Number(entry && entry.bytes) || 0;
    let remaining = list.length;

    for (const entry of list) {
      if (remaining <= maxEntries && total <= maxBytes) break;
      if (!entry || entry.id === newestId) continue;
      evicted.push(entry.id);
      total -= Number(entry.bytes) || 0;
      remaining -= 1;
    }
    return evicted;
  }

  function formatProcessDuration(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return '';
    const seconds = Math.max(1, Math.round(durationMs / 1000));
    if (seconds < 60) return window.HLabsUtils.t('util.durationSeconds', { s: seconds });
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder
      ? window.HLabsUtils.t('util.durationMinutesSeconds', { m: minutes, s: remainder })
      : window.HLabsUtils.t('util.durationMinutes', { m: minutes });
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const diff = now - d;
    const oneDay = 86400000;
    const locale = window.HLabsUtils.effectiveLanguage?.() === 'en' ? 'en-US' : 'zh-CN';
    if (diff < oneDay) return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
    if (diff < 2 * oneDay) return window.HLabsUtils.t('util.yesterday');
    if (diff < 7 * oneDay) return d.toLocaleDateString(locale, { weekday: 'short' });
    return d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  }

  /**
   * Coarse "how long ago" label for the knowledge library's 最近活动 column.
   *
   * Deliberately coarse — the exact minute a document was last indexed is not a
   * fact anyone acts on, and a table full of timestamps reads as noise. Older
   * than a month falls back to a date, because "47 天前" stops being useful.
   * Returns '' for a missing/invalid timestamp so the caller can omit the cell
   * rather than print "Invalid Date".
   */
  function relativeTime(ts, now = Date.now()) {
    const then = Number(ts);
    if (!Number.isFinite(then) || then <= 0) return '';
    const diff = Math.max(0, Number(now) - then);
    const minute = 60_000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < minute) return t('util.justNow');
    if (diff < hour) return t('util.minutesAgo', { n: Math.floor(diff / minute) });
    if (diff < day) return t('util.hoursAgo', { n: Math.floor(diff / hour) });
    if (diff < 30 * day) return t('util.daysAgo', { n: Math.floor(diff / day) });
    const locale = window.HLabsUtils.effectiveLanguage?.() === 'en' ? 'en-US' : 'zh-CN';
    return new Date(then).toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  /** Composer order. Catalog efforts outside this list are dropped, not shown. */
  const THINKING_DEPTH_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  /** What the menu shows until a catalog lookup says otherwise. */
  const DEFAULT_THINKING_DEPTHS = ['none', 'high', 'max'];

  /**
   * Depths the composer may offer for this model.
   *
   * A catalog `thinkingLevels` list wins (always keeping Off). `thinking: false`
   * is off-only. Anything else — including a model we have not looked up yet —
   * keeps the historical off / high / max menu, so a slow catalog fetch cannot
   * blank the control.
   */
  function thinkingDepthsFor(model) {
    if (model && model.thinking === false) return ['none'];
    const listed = model && Array.isArray(model.thinkingLevels) ? model.thinkingLevels : null;
    if (!listed || listed.length === 0) return DEFAULT_THINKING_DEPTHS.slice();
    const allowed = new Set(listed);
    const ordered = THINKING_DEPTH_ORDER.filter((depth) => depth !== 'none' && allowed.has(depth));
    if (ordered.length === 0) return DEFAULT_THINKING_DEPTHS.slice();
    return ['none', ...ordered];
  }

  /**
   * Snap a stored depth onto a level this model actually accepts. An illegal
   * `max` on a low/medium/high model becomes the highest level it does accept,
   * not a silent fallback to high when high is not in the list.
   */
  function normalizeThinkingDepth(model, depth) {
    const allowed = thinkingDepthsFor(model);
    if (allowed.includes(depth)) return depth;
    const prefer = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'];
    return prefer.find((level) => allowed.includes(level)) || allowed[0] || 'none';
  }

  window.HLabsUtils = Object.assign(window.HLabsUtils || {}, {
    uid,
    truncate,
    generateTitle,
    escapeHtml,
    escapeAttr,
    authHeaders,
    MAX_COMPOSER_CHARS,
    readComposerText,
    configureMarked,
    timeOfDayGreeting,
    safeExternalUrl,
    sanitizeMarkdownHtml,
    injectCitationChips,
    hostFromUrl,
    siteLabelFromHost,
    formatSourceDate,
    textToProcessBullets,
    createThrottledTextWriter,
    safeCodeLanguage,
    isLeakedSearchMetaThought,
    assistantMessageFields,
    assistantInsertIndex,
    apiMessageWindow,
    MAX_API_MESSAGES,
    sanitizeUsage,
    formatCount,
    estimateCost,
    formatCost,
    readableBytes,
    planCacheEviction,
    formatProcessDuration,
    formatTime,
    relativeTime,
    parseContextLength,
    thinkingDepthsFor,
    normalizeThinkingDepth,
    formatContextBadge,
    budgetCharsForWindow,
    CHARS_PER_TOKEN,
    RESERVED_OUTPUT_TOKENS,
    DEFAULT_CONTEXT_BUDGET_CHARS,
    MAX_CONTEXT_BUDGET_CHARS,
  });
})();

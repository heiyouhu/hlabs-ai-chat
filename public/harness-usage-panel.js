/* ─── HLabs Code-mode usage & cost panel (harness 设置对话框内的分区) ───
 *
 * 这个脚本由 HLabs 的 /harness 代理注入到 harness 文档的 </body> 之前(见
 * src/services/harness-proxy.ts —— 与「‹ 对话」退出按钮、团队开关同一处
 * 注入)。它在 harness 自己的设置对话框里追加一个「用量与成本」分区:导航栏
 * 多出一行,内容区是一个用量仪表盘 —— 时间范围 tab(7/30/90 天/全部)、
 * 四张统计卡(总费用/tokens/会话/缓存命中率)、手写 SVG 每日费用面积图、
 * 按模型的横向条形分解与明细表,数据来自 HLabs 的 GET /api/dsh/usage
 * (服务端读 harness 落盘的投影缓存,见 services/code-usage.ts)。
 *
 * 为什么是 DOM 注入而不是 harness 的 slot 插件:设置分区由 harness 内部的
 * cordis slot 账本注册(ctx.slots.register),外部脚本拿不到那个上下文;写一个
 * 真正的 vendored 插件则要把 HLabs 的代码.compile 进 harness 的客户端包,
 * 以后每次重新 vendor 都要跟着碎。注入的节点已实测:切换分区(React 重渲染)
 * 后存活,类名复制兄弟按钮即可与原生行视觉一致。
 *
 * 三个不变量:
 * 1. 只在顶层文档运行 —— chat 页会同源预热 /harness/ 的 iframe,且共享
 *    sessionStorage,不排除就会在预热帧里提前挂载(与 mode-bridge.js 同因)。
 * 2. 我们的分区激活时,harness 自己渲染的那个分区子节点被 display:none 掉;
 *    React 换孩子(切换分区、语言切换)后由 MutationObserver 重新应用 ——
 *    所以面板永远不依赖 harness 重渲染它。
 * 3. 颜色不写死:挂载时把对话框的计算样式(背景/文字色)复制成面板的内联
 *    样式,harness 换浅色/深色主题都不用改这个文件。
 *
 * CSP:harness 分支只放行 'self' 脚本,所以和退出按钮一样是独立文件 +
 * addEventListener,没有内联事件处理器。
 */
(function () {
  'use strict';

  if (window.top !== window) return;

  var NAV_ID = 'hlabs-harness-usage-nav';
  var PANEL_ID = 'hlabs-harness-usage-panel';
  var TOKEN_KEY = 'hlabs_agent_remote_token';
  var RANGE_KEY = 'hlabs-usage-days'; // sessionStorage: '7' | '30' | '90' | 'all'

  var state = {
    active: false,
    navCell: null,
    panel: null,
    options: null,
    activeClass: '',
    inactiveClass: '',
    sectionObserver: null,
    loading: false,
    /** Selected range tab: null = full history. */
    days: readRange(),
  };

  function readRange() {
    try {
      var raw = sessionStorage.getItem(RANGE_KEY);
      if (raw === '7' || raw === '30' || raw === '90') return Number(raw);
    } catch {
      // sessionStorage unavailable (privacy mode): default to full history.
    }
    return null;
  }

  function writeRange(days) {
    try {
      sessionStorage.setItem(RANGE_KEY, days === null ? 'all' : String(days));
    } catch {
      // Preference just won't survive the tab; harmless.
    }
  }

  function pick(zh, en) {
    var lang = document.documentElement.lang || navigator.language || 'zh';
    return /^zh/i.test(lang) ? zh : en;
  }

  /** 1234 -> "1,234". Locale-independent, same rule as HLabsUtils.formatCount. */
  function formatCount(value) {
    var num = Math.max(0, Math.floor(Number(value) || 0));
    return String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** Money formatting that stays readable for sub-cent amounts (mirrors HLabsUtils). */
  function formatCost(amount) {
    if (!Number.isFinite(amount)) return '';
    if (amount === 0) return '$0';
    if (amount < 0.01) return '$' + amount.toFixed(4);
    if (amount < 1) return '$' + amount.toFixed(3);
    return '$' + amount.toFixed(2);
  }

  function authHeaders() {
    var headers = {};
    try {
      var token = (localStorage.getItem(TOKEN_KEY) || '').trim();
      if (token) headers.Authorization = 'Bearer ' + token;
    } catch {
      // localStorage unavailable (private mode): loopback needs no bearer anyway.
    }
    return headers;
  }

  // ─── 对话框结构定位 ───

  /**
   * The settings dialog is [nav(title, list)] + [content(header, options)].
   * Located by structure (role + element order), never by class name: the
   * harness ships CSS-module-hashed classes that change per build.
   */
  function dialogParts(dialog) {
    var nav = dialog.querySelector('nav');
    if (!nav) return null;
    var navList = null;
    var children = nav.children;
    for (var i = children.length - 1; i >= 0; i--) {
      if (children[i].querySelector('button')) {
        navList = children[i];
        break;
      }
    }
    if (!navList) return null;
    var content = nav.nextElementSibling;
    var options = content ? content.lastElementChild : null;
    if (!options) return null;
    return { navList: navList, options: options };
  }

  function realActiveCell(navList) {
    var cells = navList.querySelectorAll('button');
    for (var i = 0; i < cells.length; i++) {
      if (cells[i].getAttribute('aria-current') === 'true') return cells[i];
    }
    return null;
  }

  /** "rgb(15, 17, 21)" -> "rgba(15, 17, 21, 0.12)"; unparseable -> fallback. */
  function withAlpha(color, alpha, fallback) {
    var match = /^rgba?\(([^)]+)\)$/.exec(String(color || ''));
    if (!match) return fallback;
    var parts = match[1].split(',').map(function (p) {
      return parseFloat(p);
    });
    if (
      parts.length < 3 ||
      parts.slice(0, 3).some(function (n) {
        return !Number.isFinite(n);
      })
    ) {
      return fallback;
    }
    return 'rgba(' + parts[0] + ', ' + parts[1] + ', ' + parts[2] + ', ' + alpha + ')';
  }

  /** Copy the dialog's computed colors so the panel follows its theme. */
  function applyTheme(dialog, panel) {
    try {
      var cs = getComputedStyle(dialog);
      panel.style.color = cs.color || '#0f1115';
      panel.style.setProperty(
        '--hlabs-usage-border',
        withAlpha(cs.color, 0.14, 'rgba(15, 17, 21, 0.14)')
      );
      panel.style.setProperty(
        '--hlabs-usage-border-soft',
        withAlpha(cs.color, 0.08, 'rgba(15, 17, 21, 0.08)')
      );
      panel.style.setProperty(
        '--hlabs-usage-faint',
        withAlpha(cs.color, 0.55, 'rgba(15, 17, 21, 0.55)')
      );
    } catch {
      // Keep the stylesheet's fallbacks.
    }
  }

  // ─── 分区显隐 ───

  /**
   * Show our panel and hide the harness's own section child (it renders
   * exactly one managed child here). Re-run on every React swap of that child
   * — see the observer in watchSection().
   */
  function applySectionVisibility() {
    var options = state.options;
    var panel = state.panel;
    if (!options || !panel) return;
    for (var i = 0; i < options.children.length; i++) {
      var child = options.children[i];
      if (child === panel) continue;
      child.style.display = state.active ? 'none' : '';
    }
    panel.setAttribute('data-visible', state.active ? '1' : '0');
  }

  function activate() {
    if (state.active || !state.navCell) return;
    state.active = true;
    var real = realActiveCell(state.navCell.parentNode);
    if (real && real !== state.navCell) {
      real.className = state.inactiveClass;
      real.removeAttribute('aria-current');
    }
    state.navCell.className = state.activeClass;
    state.navCell.setAttribute('aria-current', 'true');
    applySectionVisibility();
    void loadUsage();
  }

  function deactivate() {
    if (!state.active) return;
    state.active = false;
    if (state.navCell) {
      state.navCell.className = state.inactiveClass;
      state.navCell.removeAttribute('aria-current');
    }
    applySectionVisibility();
  }

  // ─── 数据与渲染 ───

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function hintPanel(text) {
    var panel = state.panel;
    if (!panel) return;
    panel.textContent = '';
    panel.appendChild(el('div', 'hlabs-usage-hint', text));
  }

  // ─── 仪表盘渲染（复刻目标：统计卡 + 范围 tab + 费用趋势图 + 模型分解） ───

  /** Axis/tooltip cost labels, one tier shorter than formatCost. */
  function axisCost(amount) {
    if (!Number.isFinite(amount)) return '—';
    if (amount === 0) return '$0';
    if (amount >= 100) return '$' + Math.round(amount);
    if (amount >= 1) return '$' + amount.toFixed(1);
    if (amount >= 0.01) return '$' + amount.toFixed(2);
    return formatCost(amount);
  }

  /** Title row + range tabs (7天 / 30天 / 90天 / 全部), wired to reload. */
  function renderHeader(panel) {
    var header = el('div', 'hlabs-usage-head');
    header.appendChild(el('div', 'hlabs-usage-title', pick('用量与成本', 'Usage & Cost')));

    var tabs = el('div', 'hlabs-usage-tabs');
    tabs.setAttribute('role', 'tablist');
    [
      { days: 7, label: pick('7 天', '7d') },
      { days: 30, label: pick('30 天', '30d') },
      { days: 90, label: pick('90 天', '90d') },
      { days: null, label: pick('全部', 'All') },
    ].forEach(function (opt) {
      var on = state.days === opt.days;
      var tab = el('button', 'hlabs-usage-tab' + (on ? ' hlabs-usage-tab-on' : ''), opt.label);
      tab.type = 'button';
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.addEventListener('click', function () {
        if (state.days === opt.days) return;
        state.days = opt.days;
        writeRange(opt.days);
        void loadUsage();
      });
      tabs.appendChild(tab);
    });
    header.appendChild(tabs);
    panel.appendChild(header);
  }

  /** Four headline numbers: cost · tokens · sessions · cache hit rate. */
  function renderCards(panel, totals) {
    var input =
      (totals.uncachedInputTokens || 0) +
      (totals.cacheReadTokens || 0) +
      (totals.cacheWriteTokens || 0);
    var allTokens = input + (totals.outputTokens || 0);
    var cacheDenom = (totals.uncachedInputTokens || 0) + (totals.cacheReadTokens || 0);
    var hitRate =
      cacheDenom > 0 ? Math.round(((totals.cacheReadTokens || 0) / cacheDenom) * 100) + '%' : '—';
    var cost =
      totals.estimatedCostUsd === null || totals.estimatedCostUsd === undefined
        ? pick('费用未知', 'unknown')
        : formatCost(totals.estimatedCostUsd);

    var grid = el('div', 'hlabs-usage-cards');
    [
      { label: pick('总费用', 'Total cost'), value: cost, sub: pick('估算', 'estimated') },
      {
        label: pick('总 Tokens', 'Total tokens'),
        value: formatCount(allTokens),
        sub:
          pick('输入 ', 'in ') +
          formatCount(input) +
          pick(' · 输出 ', ' · out ') +
          formatCount(totals.outputTokens || 0),
      },
      {
        label: pick('会话数', 'Sessions'),
        value: formatCount(totals.sessions || 0),
        sub: formatCount(totals.turns || 0) + ' turns',
      },
      {
        label: pick('缓存命中率', 'Cache hit'),
        value: hitRate,
        sub: pick('读取 / (读取 + 未命中)', 'read / (read + uncached)'),
      },
    ].forEach(function (card) {
      var box = el('div', 'hlabs-usage-card');
      box.appendChild(el('div', 'hlabs-usage-card-label', card.label));
      box.appendChild(el('div', 'hlabs-usage-card-value', card.value));
      box.appendChild(el('div', 'hlabs-usage-card-sub', card.sub));
      grid.appendChild(box);
    });
    panel.appendChild(grid);
  }

  /** Day list for the x-axis: bounded range fills its whole window; 'all' fills first..today. */
  function chartDays(series, days) {
    var byDate = {};
    series.forEach(function (d) {
      byDate[d.date] = d;
    });
    var dates = series.map(function (d) {
      return d.date;
    });
    var start = dates.length ? dates[0] : null;
    var end = dates.length ? dates[dates.length - 1] : null;
    if (days) {
      // The server buckets by local days too; derive the window start by the
      // same rule (today - (days-1)) instead of trusting today's date client-side.
      var d = new Date();
      d.setDate(d.getDate() - (days - 1));
      start =
        d.getFullYear() +
        '-' +
        String(d.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(d.getDate()).padStart(2, '0');
      var now = new Date();
      end =
        now.getFullYear() +
        '-' +
        String(now.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(now.getDate()).padStart(2, '0');
    }
    if (!start || !end) return [];
    var out = [];
    var cur = new Date(start + 'T12:00:00');
    var last = new Date(end + 'T12:00:00');
    var guard = 0;
    while (cur <= last && guard++ < 800) {
      var key =
        cur.getFullYear() +
        '-' +
        String(cur.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(cur.getDate()).padStart(2, '0');
      out.push(
        byDate[key] || { date: key, costUsd: 0, inputTokens: 0, outputTokens: 0, sessions: 0 }
      );
      cur.setDate(cur.getDate() + 1);
    }
    return out;
  }

  /**
   * Daily cost trend: a hand-rolled SVG area chart (no chart library — CSP is
   * script-src 'self' and public/ has no build step). Monochrome line/area in
   * currentColor so it follows the dialog's theme automatically; only the
   * hover tooltip needs JS positioning.
   */
  function renderChart(panel, series, days) {
    var daysList = chartDays(series, days);
    if (!daysList.length) return;

    var W = 640;
    var H = 180;
    var padL = 46;
    var padR = 10;
    var padT = 12;
    var padB = 24;
    var plotW = W - padL - padR;
    var plotH = H - padT - padB;

    var max = 0;
    daysList.forEach(function (d) {
      if (typeof d.costUsd === 'number' && d.costUsd > max) max = d.costUsd;
    });
    if (max <= 0) max = 1;

    var step = daysList.length > 1 ? plotW / (daysList.length - 1) : 0;
    var xAt = function (i) {
      return padL + (daysList.length > 1 ? i * step : plotW / 2);
    };
    var yAt = function (cost) {
      return padT + plotH - (Math.max(0, cost || 0) / max) * plotH;
    };

    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('class', 'hlabs-usage-chart-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', pick('每日估算费用趋势', 'Daily estimated cost trend'));

    function add(tag, attrs) {
      var node = document.createElementNS(svgNS, tag);
      Object.keys(attrs).forEach(function (k) {
        node.setAttribute(k, attrs[k]);
      });
      svg.appendChild(node);
      return node;
    }

    // Horizontal grid + y-axis cost labels (4 lines: 0 … max).
    for (var g = 0; g <= 3; g++) {
      var gy = padT + (plotH * g) / 3;
      var gv = max * (1 - g / 3);
      add('line', {
        x1: padL,
        y1: gy,
        x2: W - padR,
        y2: gy,
        class: 'hlabs-usage-grid',
      });
      var label = add('text', { x: padL - 6, y: gy + 3, class: 'hlabs-usage-axis' });
      label.textContent = axisCost(gv);
    }

    // Area + line over the daily costs.
    var linePts = daysList.map(function (d, i) {
      return xAt(i) + ',' + yAt(d.costUsd);
    });
    add('polygon', {
      points:
        xAt(0) +
        ',' +
        (padT + plotH) +
        ' ' +
        linePts.join(' ') +
        ' ' +
        xAt(daysList.length - 1) +
        ',' +
        (padT + plotH),
      class: 'hlabs-usage-area',
    });
    add('polyline', { points: linePts.join(' '), class: 'hlabs-usage-line' });

    // X labels: first / middle / last day (MM-DD).
    [0, Math.floor((daysList.length - 1) / 2), daysList.length - 1]
      .filter(function (i, idx, arr) {
        return arr.indexOf(i) === idx;
      })
      .forEach(function (i) {
        var t = add('text', {
          x: xAt(i),
          y: H - 6,
          class: 'hlabs-usage-axis',
          'text-anchor': i === 0 ? 'start' : i === daysList.length - 1 ? 'end' : 'middle',
        });
        t.textContent = daysList[i].date.slice(5);
      });

    // Hover: vertical guide + dot, tooltip in the container below.
    var guide = add('line', { y1: padT, y2: padT + plotH, class: 'hlabs-usage-guide' });
    var dot = add('circle', { r: 3.5, class: 'hlabs-usage-dot' });
    guide.style.display = 'none';
    dot.style.display = 'none';

    var wrap = el('div', 'hlabs-usage-chart');
    var tip = el('div', 'hlabs-usage-tip');
    tip.style.display = 'none';
    wrap.appendChild(svg);
    wrap.appendChild(tip);

    svg.addEventListener('mousemove', function (ev) {
      var rect = svg.getBoundingClientRect();
      var ratio = (ev.clientX - rect.left) / rect.width; // viewBox units scale with width
      var vx = ratio * W;
      var idx = daysList.length > 1 ? Math.round((vx - padL) / step) : 0;
      idx = Math.max(0, Math.min(daysList.length - 1, idx));
      var d = daysList[idx];
      var px = xAt(idx);
      guide.setAttribute('x1', px);
      guide.setAttribute('x2', px);
      dot.setAttribute('cx', px);
      dot.setAttribute('cy', yAt(d.costUsd));
      guide.style.display = '';
      dot.style.display = '';
      tip.textContent =
        d.date +
        ' · ' +
        (typeof d.costUsd === 'number' ? formatCost(d.costUsd) : '—') +
        ' · ' +
        formatCount(d.inputTokens + d.outputTokens) +
        ' tokens' +
        (d.sessions ? ' · ' + d.sessions + pick(' 会话', ' sessions') : '');
      tip.style.display = '';
      // Keep the tooltip inside the chart: flip to the left past 60% width.
      var leftPct = (px / W) * 100;
      tip.style.left = Math.min(Math.max(leftPct, 8), 92) + '%';
      tip.style.transform = leftPct > 60 ? 'translateX(-100%)' : 'translateX(0)';
    });
    svg.addEventListener('mouseleave', function () {
      guide.style.display = 'none';
      dot.style.display = 'none';
      tip.style.display = 'none';
    });

    panel.appendChild(
      el('div', 'hlabs-usage-subtitle', pick('每日估算费用', 'Daily estimated cost'))
    );
    panel.appendChild(wrap);
  }

  /** Horizontal bars: each model's share of the priced total (tokens as fallback). */
  function renderBreakdown(panel, models, totals) {
    panel.appendChild(el('div', 'hlabs-usage-subtitle', pick('按模型分解', 'By model')));
    var totalCost = totals.estimatedCostUsd;
    var useCost = typeof totalCost === 'number' && totalCost > 0;
    // Bar magnitude: priced cost when available, billed-input tokens otherwise.
    var magnitude = function (row) {
      if (useCost) return row.estimatedCostUsd || 0;
      return (
        (row.uncachedInputTokens || 0) + (row.cacheReadTokens || 0) + (row.cacheWriteTokens || 0)
      );
    };
    var maxMag = 0;
    models.forEach(function (row) {
      if (magnitude(row) > maxMag) maxMag = magnitude(row);
    });
    if (maxMag <= 0) maxMag = 1;

    var list = el('div', 'hlabs-usage-bars');
    models.forEach(function (row) {
      var item = el('div', 'hlabs-usage-bar-item');
      var head = el('div', 'hlabs-usage-bar-head');
      head.appendChild(el('span', 'hlabs-usage-bar-name', row.provider + '/' + row.model));
      var right =
        row.estimatedCostUsd === null || row.estimatedCostUsd === undefined
          ? formatCount(magnitude(row)) + (useCost ? ' ' + pick('tokens', 'tokens') : '')
          : formatCost(row.estimatedCostUsd) +
            (useCost
              ? ' · ' + Math.round((row.estimatedCostUsd / totalCost) * 100 || 0) + '%'
              : '');
      head.appendChild(el('span', 'hlabs-usage-bar-value', right));
      item.appendChild(head);
      var track = el('div', 'hlabs-usage-bar-track');
      var fill = el('div', 'hlabs-usage-bar-fill');
      fill.style.width = Math.max(1.5, (magnitude(row) / maxMag) * 100) + '%';
      track.appendChild(fill);
      item.appendChild(track);
      list.appendChild(item);
    });
    panel.appendChild(list);
  }

  function renderUsage(data) {
    var panel = state.panel;
    if (!panel) return;
    panel.textContent = '';

    var models = (data && data.models) || [];
    var totals = (data && data.totals) || {};
    var series = (data && data.series) || [];

    renderHeader(panel);
    if (models.length === 0) {
      panel.appendChild(
        el(
          'div',
          'hlabs-usage-hint',
          pick('该时间范围内没有 Code 模式用量。', 'No Code-mode usage in this range.')
        )
      );
      return;
    }

    renderCards(panel, totals);
    renderChart(panel, series, state.days);
    renderBreakdown(panel, models, totals);

    var table = el('table', 'hlabs-usage-table');
    var thead = document.createElement('thead');
    var headRow = document.createElement('tr');
    var headers = [
      pick('模型', 'Model'),
      pick('会话', 'Sessions'),
      'Turns',
      pick('输入', 'Input'),
      pick('输出', 'Output'),
      pick('估算费用', 'Est. cost'),
    ];
    headers.forEach(function (text, index) {
      var th = el('th', null, text);
      if (index > 0) th.className = 'hlabs-usage-num';
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    models.forEach(function (row) {
      var tr = document.createElement('tr');

      var modelCell = el('td', 'hlabs-usage-model');
      modelCell.appendChild(el('span', 'hlabs-usage-model-name', row.model));
      modelCell.appendChild(el('span', 'hlabs-usage-model-provider', row.provider));
      tr.appendChild(modelCell);

      tr.appendChild(el('td', 'hlabs-usage-num', formatCount(row.sessions)));
      tr.appendChild(el('td', 'hlabs-usage-num', formatCount(row.turns)));

      var billedInput =
        (row.uncachedInputTokens || 0) + (row.cacheReadTokens || 0) + (row.cacheWriteTokens || 0);
      var inputCell = el('td', 'hlabs-usage-num', formatCount(billedInput));
      inputCell.title =
        pick('未命中 ', 'uncached ') +
        formatCount(row.uncachedInputTokens || 0) +
        pick(' · 缓存读取 ', ' · cache read ') +
        formatCount(row.cacheReadTokens || 0) +
        pick(' · 缓存写入 ', ' · cache write ') +
        formatCount(row.cacheWriteTokens || 0);
      tr.appendChild(inputCell);

      tr.appendChild(el('td', 'hlabs-usage-num', formatCount(row.outputTokens || 0)));

      var cost =
        row.estimatedCostUsd === null || row.estimatedCostUsd === undefined
          ? null
          : formatCost(row.estimatedCostUsd);
      tr.appendChild(
        cost === null
          ? el('td', 'hlabs-usage-num hlabs-usage-unknown', '—')
          : el('td', 'hlabs-usage-num', cost)
      );

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    panel.appendChild(table);

    panel.appendChild(
      el(
        'p',
        'hlabs-usage-note',
        pick(
          '费用按 models.dev 公开单价估算，缓存读取 / 写入 token 按输入单价计入；趋势图按会话最后活动日归桶（跨天会话计入最后一天），仅供参考。',
          'Cost is estimated from public models.dev prices; cache read/write tokens bill at the input rate. The trend buckets each session by its last-activity day (a session spanning days lands wholly on its last day). Reference only.'
        )
      )
    );
  }

  function loadUsage() {
    if (state.loading) return;
    state.loading = true;
    hintPanel(pick('加载中…', 'Loading…'));
    var url = '/api/dsh/usage' + (state.days ? '?days=' + state.days : '');
    fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: authHeaders(),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        state.loading = false;
        if (!state.active) return; // user navigated away mid-flight
        if (!data || data.available === false) {
          hintPanel(
            pick(
              '用量数据不可用：Harness home 尚未初始化。',
              'Usage data unavailable: harness home is not initialized.'
            )
          );
          return;
        }
        renderUsage(data);
      })
      .catch(function () {
        state.loading = false;
        if (!state.active) return;
        hintPanel(pick('无法读取用量数据。', 'Could not read usage data.'));
      });
  }

  // ─── 注入与生命周期 ───

  function injectInto(dialog) {
    var parts = dialogParts(dialog);
    if (!parts) return;
    var navList = parts.navList;
    var options = parts.options;

    var cells = navList.querySelectorAll('button');
    var activeCell = realActiveCell(navList);
    var inactiveCell = null;
    for (var i = 0; i < cells.length; i++) {
      if (cells[i] !== activeCell) {
        inactiveCell = cells[i];
        break;
      }
    }
    state.activeClass = activeCell
      ? activeCell.className
      : inactiveCell
        ? inactiveCell.className
        : '';
    state.inactiveClass = inactiveCell ? inactiveCell.className : state.activeClass;

    // Nav row: cloned classes keep the harness's own cell geometry/typography.
    var navCell = document.createElement('button');
    navCell.id = NAV_ID;
    navCell.type = 'button';
    navCell.className = state.inactiveClass;
    navCell.textContent = pick('用量与成本', 'Usage & Cost');
    navCell.addEventListener('click', function (ev) {
      ev.stopPropagation();
      activate();
    });
    navList.appendChild(navCell);

    // Section panel: a foreign child of the harness's section container.
    var panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.setAttribute('data-visible', '0');
    applyTheme(dialog, panel);
    options.appendChild(panel);

    state.navCell = navCell;
    state.panel = panel;
    state.options = options;
    state.active = false;

    // A click on any harness-owned row leaves our section. Capture phase so
    // this runs before the harness's own React handler re-renders.
    navList.addEventListener(
      'click',
      function (ev) {
        var target = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (target && target !== navCell) deactivate();
      },
      true
    );

    // React swaps its section child on every section/locale change; while ours
    // is active the replacement must be hidden again immediately.
    state.sectionObserver = new MutationObserver(applySectionVisibility);
    state.sectionObserver.observe(options, { childList: true });
  }

  function teardown() {
    if (state.sectionObserver) {
      state.sectionObserver.disconnect();
      state.sectionObserver = null;
    }
    state.active = false;
    state.navCell = null;
    state.panel = null;
    state.options = null;
    state.loading = false;
  }

  /**
   * Mount into the dialog when it exists; tear down when it goes away.
   *
   * Self-healing: the harness re-creating the nav list (or the whole dialog)
   * detaches our nodes, and the next mutation re-injects. Driven by ONE
   * body-level observer installed at startup — attaching it only after a
   * successful inject would leave the common case (dialog still closed when
   * this script loads) permanently unwatched, which is exactly how the first
   * version of this panel never appeared.
   */
  function ensureMounted() {
    var dialog = document.querySelector('[role="dialog"]');
    if (!dialog) {
      // Dialog closed (or never opened): its subtree took our nodes with it.
      if (state.navCell || state.panel) teardown();
      return;
    }
    if (state.navCell && state.navCell.isConnected && state.panel && state.panel.isConnected)
      return;
    teardown();
    injectInto(dialog);
  }

  function startWatching() {
    ensureMounted();
    // The harness is a live chat UI: this fires often, so the callback stays
    // at one querySelector plus cheap connected checks.
    new MutationObserver(ensureMounted).observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startWatching);
  } else {
    startWatching();
  }
})();

/* HLabs usage & cost panel — extracted from app.js (WP3 渐进拆分).
 * app.js 闭包成员（state/t/escapeHtml/escapeAttr/authHeaders）经 init() 桥接为模块级
 * let 绑定，迁移的函数体保持逐字不变。加载顺序：i18n.js → hlabs-utils.js →
 * usage-cost.js → storage.js → app.js。跨模块约定：app.js 侧保留同名薄委托调用，
 * 计量累加与单价编辑都直接写 state 上已有的字段（usageStats / customPrices /
 * modelPrices），因此设置面板、导出与同步路径零改动。 */
(function () {
  'use strict';

  let state;
  let t;
  let escapeHtml;
  let escapeAttr;
  let authHeaders;

  function init(bridge) {
    ({ state, t, escapeHtml, escapeAttr, authHeaders } = bridge);
  }

  function recordUsage(modelId, usage) {
    const summary = window.HLabsUtils.sanitizeUsage(usage);
    if (!summary) return;
    const id = modelId || 'unknown';
    const previous = state.usageStats[id] || {};
    state.usageStats = {
      ...state.usageStats,
      [id]: {
        prompt_tokens: (Number(previous.prompt_tokens) || 0) + (summary.prompt_tokens || 0),
        completion_tokens:
          (Number(previous.completion_tokens) || 0) + (summary.completion_tokens || 0),
        turns: (Number(previous.turns) || 0) + 1,
        updatedAt: Date.now(),
      },
    };
    window.HLabsStorage.setSetting('usageStats', state.usageStats).catch(() => {});
    renderUsagePanel();
  }

  /** "1,234 tokens · ≈$0.003", or '' when there is nothing honest to show. */
  /** Hand-entered price wins: it is the user's correction of the catalog. */
  function priceFor(modelId) {
    return state.customPrices[modelId] || state.modelPrices[modelId] || null;
  }

  function usageNoteText(usage, modelId, contextWindow) {
    const summary = window.HLabsUtils.sanitizeUsage(usage);
    if (!summary || !summary.total_tokens) return '';
    const parts = [`${window.HLabsUtils.formatCount(summary.total_tokens)} tokens`];
    // Occupancy, not just spend: the prompt tokens are what the model actually
    // had to read this turn, and comparing them with the window is the only
    // thing that warns the user their conversation is about to be trimmed.
    // Shown only when both numbers exist — a percentage of an unknown window
    // would be a fabricated figure.
    const used = Number(summary.prompt_tokens) || 0;
    if (used > 0 && Number.isFinite(contextWindow) && contextWindow > 0) {
      const percent = Math.min(100, Math.round((used / contextWindow) * 100));
      parts.push(
        t('app.contextUsage', {
          used: window.HLabsUtils.formatCount(used),
          total: window.HLabsUtils.formatCount(contextWindow),
          percent: String(percent),
        })
      );
    }
    const cost = window.HLabsUtils.estimateCost(summary, priceFor(modelId));
    if (cost !== null) parts.push(`≈${window.HLabsUtils.formatCost(cost)}`);
    return parts.join(' · ');
  }

  function appendUsageNote(container, usage, modelId, contextWindow) {
    const text = usageNoteText(usage, modelId, contextWindow);
    if (!text || !container) return;
    const note = document.createElement('div');
    note.className = 'usage-note';
    note.textContent = text;
    container.appendChild(note);
  }

  /** Ask the local server for catalog prices for the models this install uses. */
  async function loadModelPrices() {
    const ids = [...new Set(state.modelList.map((model) => model.id).filter(Boolean))].slice(0, 50);
    if (!ids.length) return;
    try {
      const response = await fetch(`/api/pricing?models=${encodeURIComponent(ids.join(','))}`, {
        headers: authHeaders(),
      });
      if (!response.ok) return;
      const body = await response.json();
      if (body?.prices && typeof body.prices === 'object') {
        state.modelPrices = { ...state.modelPrices, ...body.prices };
        renderUsagePanel();
      }
    } catch {
      // Prices are a nicety; a failure must not surface anywhere.
    }
  }

  function usageTotals() {
    let prompt = 0;
    let completion = 0;
    let turns = 0;
    let cost = 0;
    let priced = false;
    for (const [modelId, entry] of Object.entries(state.usageStats)) {
      prompt += Number(entry?.prompt_tokens) || 0;
      completion += Number(entry?.completion_tokens) || 0;
      turns += Number(entry?.turns) || 0;
      const modelCost = window.HLabsUtils.estimateCost(entry, priceFor(modelId));
      if (modelCost !== null) {
        cost += modelCost;
        priced = true;
      }
    }
    return { prompt, completion, turns, cost: priced ? cost : null };
  }

  function renderUsagePanel() {
    const panel = document.querySelector('.settings-panel[data-panel="usage"]');
    if (!panel) return;
    const totals = usageTotals();
    const rows = Object.entries(state.usageStats)
      .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
      .map(([modelId, entry]) => {
        const cost = window.HLabsUtils.estimateCost(entry, priceFor(modelId));
        const model = state.modelList.find((item) => item.id === modelId);
        return `<tr>
          <td>${escapeHtml(model?.displayName || modelId)}</td>
          <td>${window.HLabsUtils.formatCount(entry?.turns || 0)}</td>
          <td>${window.HLabsUtils.formatCount(entry?.prompt_tokens || 0)}</td>
          <td>${window.HLabsUtils.formatCount(entry?.completion_tokens || 0)}</td>
          <td>${cost === null ? '<span class="usage-unknown">—</span>' : escapeHtml(window.HLabsUtils.formatCost(cost))}</td>
        </tr>`;
      })
      .join('');
    panel.querySelector('#usage-summary').textContent = totals.turns
      ? t('app.usageTotal', {
          turns: window.HLabsUtils.formatCount(totals.turns),
          tokens: window.HLabsUtils.formatCount(totals.prompt + totals.completion),
          cost:
            totals.cost === null
              ? t('app.usageCostUnknown')
              : window.HLabsUtils.formatCost(totals.cost),
        })
      : t('app.usageEmpty');
    panel.querySelector('#usage-tbody').innerHTML = rows;
    panel.querySelector('#usage-table').hidden = !totals.turns;

    // Price editor: only for models this device has actually used, so the panel
    // stays short. Catalog prices are shown as the placeholder of each field.
    const priced = Object.keys(state.usageStats);
    const priceBox = panel.querySelector('#usage-prices');
    priceBox.innerHTML = priced.length
      ? priced
          .map((modelId) => {
            const model = state.modelList.find((item) => item.id === modelId);
            const custom = state.customPrices[modelId] || {};
            const fallback = state.modelPrices[modelId] || {};
            return `<div class="usage-price-row" data-model="${escapeAttr(modelId)}">
              <span class="usage-price-name">${escapeHtml(model?.displayName || modelId)}</span>
              <label>${t('app.usagePriceInput')}
                <input type="number" min="0" step="0.01" data-price="input"
                  value="${escapeAttr(custom.input ?? '')}" placeholder="${escapeAttr(fallback.input ?? '')}">
              </label>
              <label>${t('app.usagePriceOutput')}
                <input type="number" min="0" step="0.01" data-price="output"
                  value="${escapeAttr(custom.output ?? '')}" placeholder="${escapeAttr(fallback.output ?? '')}">
              </label>
            </div>`;
          })
          .join('')
      : `<div class="project-empty-hint">${escapeHtml(t('app.usagePriceEmpty'))}</div>`;
  }

  /** Persist a hand-entered unit price for one model (blank clears it). */
  function setCustomPrice(modelId, field, raw) {
    const value = Number(String(raw).trim());
    const current = { ...(state.customPrices[modelId] || {}) };
    if (String(raw).trim() === '' || !Number.isFinite(value) || value < 0) delete current[field];
    else current[field] = value;
    const next = { ...state.customPrices };
    if (Object.keys(current).length === 0) delete next[modelId];
    else next[modelId] = current;
    state.customPrices = next;
    window.HLabsStorage.setSetting('customPrices', next).catch(() => {});
    renderUsagePanel();
  }

  function resetUsageStats() {
    state.usageStats = {};
    window.HLabsStorage.setSetting('usageStats', {}).catch(() => {});
    renderUsagePanel();
  }

  window.HLabsUsageCost = {
    init,
    recordUsage,
    priceFor,
    usageNoteText,
    appendUsageNote,
    loadModelPrices,
    usageTotals,
    renderUsagePanel,
    setCustomPrice,
    resetUsageStats,
  };
})();

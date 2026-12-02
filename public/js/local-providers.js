/* HLabs local-provider merge rules.
 *
 * Discovering Ollama / LM Studio returns `{id, name, baseUrl, models[]}` records
 * from the server probe. Folding them into the user's `customProviders` list is
 * where the interesting decisions live — which existing entry to reuse, which
 * models are new, and what must survive a re-run — so it is kept here as pure
 * functions the test suite can drive without a DOM.
 *
 * The same merge serves "拉取模型" (POST /api/providers/models) for any provider
 * the user configured themselves, so a discovered model may also carry metadata
 * (contextLength / maxOutputTokens / inputTypes) alongside its id.
 *
 * Invariants:
 *  - Matching is by baseUrl, not by name or id: the user may have renamed their
 *    Ollama entry, and re-running discovery must edit THAT entry rather than
 *    adding a second one pointed at the same server.
 *  - Re-running discovery is idempotent for models (union by id) and never
 *    deletes a model the user added by hand.
 *  - A hand-edited field wins: existing `apiKey`, `apiFormat` and `contextLength`
 *    are preserved; discovery only fills gaps. For models the same rule applies
 *    field by field — a window the user typed (or the form defaulted) is never
 *    replaced by what the gateway reports.
 */
(function () {
  'use strict';

  /** Trailing slashes make `http://x/v1` and `http://x/v1/` different strings. */
  function normalizeBaseUrl(value) {
    return String(value || '')
      .trim()
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function findProviderForBaseUrl(providers, baseUrl) {
    const target = normalizeBaseUrl(baseUrl);
    if (!target || !Array.isArray(providers)) return null;
    return providers.find((p) => normalizeBaseUrl(p.baseUrl) === target) || null;
  }

  /**
   * The add-model form's untouched default (`200000`), not a window the user
   * typed. Catalog enrichment may replace it; `64K` and anything else may not.
   */
  function isPlaceholderContext(value) {
    const text = String(value ?? '')
      .trim()
      .toLowerCase();
    return text === '200000' || text === '200k';
  }

  /** Metadata a discovered model may carry, normalized to what settings store. */
  function modelMeta(model) {
    if (typeof model !== 'object' || !model) return {};
    const meta = {};
    if (model.contextLength) meta.contextLength = String(model.contextLength);
    if (model.maxOutputTokens) meta.maxOutputTokens = String(model.maxOutputTokens);
    if (Array.isArray(model.inputTypes) && model.inputTypes.length) {
      meta.inputTypes = model.inputTypes.slice();
    }
    if (Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) {
      meta.thinkingLevels = model.thinkingLevels.filter((level) => typeof level === 'string');
    }
    if (model.thinking === true || model.thinking === false) meta.thinking = model.thinking;
    if (model.displayName && model.displayName !== model.id) {
      meta.displayName = String(model.displayName);
    }
    return meta;
  }

  function fieldEmpty(key, current) {
    if (current === undefined || current === null || current === '') return true;
    if (Array.isArray(current) && current.length === 0) return true;
    if (key === 'contextLength' && isPlaceholderContext(current)) return true;
    return false;
  }

  /** Fill only the MISSING fields of an existing entry — hand edits always win. */
  function fillModelGaps(existing, model) {
    const meta = modelMeta(model);
    for (const key of Object.keys(meta)) {
      if (key === 'displayName') continue;
      if (fieldEmpty(key, existing[key])) existing[key] = meta[key];
    }
    // A display name that is still the raw id was never edited. A catalog name
    // ("Step 5 Preview") should replace it; a hand-renamed row must not.
    if (meta.displayName && (!existing.displayName || existing.displayName === existing.id)) {
      existing.displayName = meta.displayName;
    }
  }

  /**
   * Fold one catalog lookup into a saved model. Returns whether anything
   * changed, so the caller can skip a write when the catalog had nothing new.
   */
  function applyCatalogMeta(model, meta) {
    if (!model || typeof model !== 'object' || !meta || typeof meta !== 'object') return false;
    const before = JSON.stringify({
      displayName: model.displayName,
      contextLength: model.contextLength,
      maxOutputTokens: model.maxOutputTokens,
      inputTypes: model.inputTypes,
      thinkingLevels: model.thinkingLevels,
      thinking: model.thinking,
    });
    fillModelGaps(model, meta);
    return (
      before !==
      JSON.stringify({
        displayName: model.displayName,
        contextLength: model.contextLength,
        maxOutputTokens: model.maxOutputTokens,
        inputTypes: model.inputTypes,
        thinkingLevels: model.thinkingLevels,
        thinking: model.thinking,
      })
    );
  }

  /**
   * A saved model still owes the public catalog a lookup: no thinking levels
   * yet, or the add-model placeholder window, and we have not already asked.
   */
  function modelNeedsCatalogMeta(model) {
    if (!model || typeof model !== 'object' || !model.id || model.catalogChecked) return false;
    const missingLevels = !Array.isArray(model.thinkingLevels) || model.thinkingLevels.length === 0;
    const placeholderCtx = !model.contextLength || isPlaceholderContext(model.contextLength);
    const rawName = !model.displayName || model.displayName === model.id;
    return missingLevels || placeholderCtx || rawName;
  }

  /**
   * Merge one discovered provider into the settings object, in place.
   * Returns a summary the caller can put in a toast: how many models were new.
   */
  function mergeDiscoveredProvider(settings, discovered) {
    // A non-string or blank baseUrl cannot be matched against an existing entry
    // AND cannot be saved into a provider record — creating one from it would
    // leave an unusable provider the user has to delete by hand.
    if (
      !settings ||
      !discovered ||
      typeof discovered.baseUrl !== 'string' ||
      !discovered.baseUrl.trim()
    ) {
      return { added: 0, total: 0, created: false };
    }
    if (!Array.isArray(settings.customProviders)) settings.customProviders = [];

    const models = Array.isArray(discovered.models) ? discovered.models : [];
    const existing = findProviderForBaseUrl(settings.customProviders, discovered.baseUrl);
    const provider =
      existing ||
      (() => {
        const created = {
          id: 'custom-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          name: discovered.name || discovered.baseUrl,
          baseUrl: discovered.baseUrl,
          apiKey: '',
          apiFormat: 'chat-completions',
          models: [],
        };
        settings.customProviders.push(created);
        return created;
      })();
    if (!Array.isArray(provider.models)) provider.models = [];
    // Local servers need no key; keep an empty string rather than undefined so
    // the provider editor shows a field the user can fill if they front it.
    if (typeof provider.apiKey !== 'string') provider.apiKey = '';
    if (!provider.baseUrl) provider.baseUrl = discovered.baseUrl;

    const known = new Set(
      provider.models.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean)
    );
    let added = 0;
    for (const model of models) {
      const id = typeof model === 'string' ? model : model?.id;
      if (!id || known.has(id)) continue;
      known.add(id);
      provider.models.push({
        id,
        displayName: (typeof model === 'object' && model?.displayName) || id,
        ...modelMeta(model),
      });
      added += 1;
    }
    // Models the provider already had keep every field the user can see; only
    // genuinely missing metadata is filled from this run.
    for (const model of models) {
      const id = typeof model === 'string' ? model : model?.id;
      if (!id) continue;
      const existing = provider.models.find((m) => (typeof m === 'string' ? m : m?.id) === id);
      if (existing && typeof existing === 'object') fillModelGaps(existing, model);
    }
    return { added, total: provider.models.length, created: !existing };
  }

  window.HLabsLocalProviders = {
    normalizeBaseUrl,
    findProviderForBaseUrl,
    mergeDiscoveredProvider,
    applyCatalogMeta,
    modelNeedsCatalogMeta,
    isPlaceholderContext,
  };
})();

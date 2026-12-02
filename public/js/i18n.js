// HLabs i18n — lightweight translation layer (no build step).
//
// The dictionary is assembled at runtime: each frontend script registers its
// own namespace into `window.HLabsI18N` (ui.* from index.html, app.* from
// app.js / mode-capsule.js, …). `t()` resolves at call time and falls
// back to zh-CN and then to the raw key, so the default language (Chinese)
// never regresses even if a key is missing.
(function () {
  'use strict';

  const LANG_KEY = 'hlabs_lang';
  const SUPPORTED = { 'zh-CN': true, en: true };

  // Single global dictionary, extended per-file as scripts load.
  window.HLabsI18N = window.HLabsI18N || { 'zh-CN': {}, en: {} };

  function languagePreference() {
    try {
      const v = (localStorage.getItem(LANG_KEY) || 'zh-CN').trim();
      return SUPPORTED[v] ? v : 'zh-CN';
    } catch {
      return 'zh-CN';
    }
  }

  // The language actually applied to the document.
  function effectiveLanguage() {
    return languagePreference() === 'en' ? 'en' : 'zh-CN';
  }

  function applyLanguage() {
    const lang = effectiveLanguage();
    // Guard for test harnesses / pre-DOM contexts (no document).
    if (typeof document !== 'undefined' && document.documentElement) {
      const root = document.documentElement;
      root.lang = lang === 'en' ? 'en' : 'zh-CN';
      root.dataset.lang = lang;
    }
    return lang;
  }

  function setLanguagePreference(pref) {
    if (!SUPPORTED[pref]) pref = 'zh-CN';
    try {
      localStorage.setItem(LANG_KEY, pref);
    } catch {
      // storage unavailable — apply for this session only
    }
    return applyLanguage();
  }

  function t(key, vars) {
    const lang = effectiveLanguage();
    const dict = window.HLabsI18N;
    let s =
      dict[lang] && dict[lang][key] != null
        ? dict[lang][key]
        : dict['zh-CN'] && dict['zh-CN'][key] != null
          ? dict['zh-CN'][key]
          : key;
    if (vars && typeof s === 'string') {
      for (const name in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, name)) {
          s = s.split('{{' + name + '}}').join(vars[name]);
        }
      }
    }
    return s;
  }

  // Translate static markup marked with data-i18n (text content) and
  // data-i18n-attr="attr:key;attr2:key2" (attributes such as title/placeholder).
  function applyStaticI18n(root) {
    root = root || document;
    root.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    root.querySelectorAll('[data-i18n-attr]').forEach((el) => {
      const spec = el.getAttribute('data-i18n-attr');
      if (!spec) return;
      spec.split(';').forEach((pair) => {
        const idx = pair.indexOf(':');
        if (idx <= 0) return;
        const attr = pair.slice(0, idx).trim();
        const key = pair.slice(idx + 1).trim();
        if (attr && key) el.setAttribute(attr, t(key));
      });
    });
  }

  // Expose on the shared utils object plus a terse global alias.
  window.HLabsUtils = window.HLabsUtils || {};
  window.HLabsUtils.t = t;
  window.HLabsUtils.languagePreference = languagePreference;
  window.HLabsUtils.effectiveLanguage = effectiveLanguage;
  window.HLabsUtils.applyLanguage = applyLanguage;
  window.HLabsUtils.setLanguagePreference = setLanguagePreference;
  window.HLabsUtils.applyStaticI18n = applyStaticI18n;
  window.t = t;

  // Apply before the app modules render so the very first paint matches the
  // stored language.
  applyLanguage();
})();

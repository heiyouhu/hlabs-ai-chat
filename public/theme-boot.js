// HLabs theme boot — resolves the colour-scheme preference before first paint.
//
// Placement is load-bearing: this file is a classic script in <head>, BEFORE
// the stylesheets. CSP is `script-src 'self'`, so an inline <script> in
// index.html would be blocked — this has to be an external same-origin file.
// It also runs standalone: nothing else (i18n, hlabs-utils, app.js) has loaded
// yet, so it may not depend on any other script.
//
// Preference (`hlabs_theme`): 'system' | 'light' | 'dark'.
//   - 'system' resolves through prefers-color-scheme at boot and keeps
//     following the OS while the tab stays open (matchMedia subscription);
//   - explicit 'light'/'dark' always win over the OS setting;
//   - anything else (including a poisoned/older-build value) falls back to
//     'system', so there is no state in which no theme is applied.
//
// Without JS the app does not run at all, so light stays the safe default.
(function () {
  'use strict';

  var THEME_KEY = 'hlabs_theme';
  var SUPPORTED = { system: true, light: true, dark: true };

  function readPreference() {
    try {
      var v = (localStorage.getItem(THEME_KEY) || 'system').trim();
      return SUPPORTED[v] ? v : 'system';
    } catch {
      // Storage unavailable (private mode / blocked cookies).
      return 'system';
    }
  }

  function systemPrefersDark() {
    try {
      return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
      return false;
    }
  }

  function effectiveTheme(pref) {
    var p = pref || readPreference();
    if (p === 'light' || p === 'dark') return p;
    return systemPrefersDark() ? 'dark' : 'light';
  }

  function apply(pref) {
    var resolved = effectiveTheme(pref);
    var p = pref || readPreference();
    var root = document.documentElement;
    if (root) {
      root.dataset.theme = resolved;
      // The RAW preference, so settings UI can show which option is active
      // even when 'system' currently resolves to light.
      root.dataset.themePref = p;
    }
    return resolved;
  }

  // Subscribers are called immediately with the effective theme, and again
  // whenever it changes (OS switch while 'system', or an explicit set).
  var listeners = [];
  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    try {
      fn(effectiveTheme());
    } catch {
      /* a broken listener must not break boot */
    }
    return function unsubscribe() {
      listeners = listeners.filter(function (f) {
        return f !== fn;
      });
    };
  }

  function emit() {
    var resolved = effectiveTheme();
    listeners.slice().forEach(function (fn) {
      try {
        fn(resolved);
      } catch {
        /* ignore listener errors */
      }
    });
  }

  function setPreference(pref) {
    var p = SUPPORTED[pref] ? pref : 'system';
    try {
      localStorage.setItem(THEME_KEY, p);
    } catch {
      // Storage unavailable — apply for this session only.
    }
    apply(p);
    emit();
    return effectiveTheme(p);
  }

  // Follow the OS while the preference is still 'system'.
  try {
    if (typeof matchMedia === 'function') {
      var mq = matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () {
        if (readPreference() === 'system') {
          apply('system');
          emit();
        }
      };
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
      else if (typeof mq.addListener === 'function') mq.addListener(onChange);
    }
  } catch {
    /* matchMedia unavailable — the theme is static */
  }

  window.HLabsTheme = {
    key: THEME_KEY,
    preference: readPreference,
    effective: effectiveTheme,
    apply: apply,
    subscribe: subscribe,
    set: setPreference,
  };

  // Resolve before the first stylesheet is parsed: no flash of the wrong theme.
  apply(readPreference());
})();

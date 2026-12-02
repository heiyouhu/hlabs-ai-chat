import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// theme-boot.js runs alone in <head> before any stylesheet: it may not depend on
// i18n / hlabs-utils / app.js. The sandbox below mirrors that isolation, and the
// `filename` option is what puts public/theme-boot.js into the coverage report
// (without it the file is invisible to the per-file floors).
const bootUrl = new URL('../public/theme-boot.js', import.meta.url);
const bootSource = await readFile(bootUrl, 'utf8');
const themeCssUrl = new URL('../public/theme.css', import.meta.url);
const themeCssSource = await readFile(themeCssUrl, 'utf8');

interface BootStubs {
  pref?: string;
  systemDark?: boolean;
  hasMatchMedia?: boolean;
  throwingStorage?: boolean;
}

function loadBoot(stubs: BootStubs = {}) {
  const { pref = null, systemDark = false, hasMatchMedia = true, throwingStorage = false } = stubs;
  const store = new Map<string, string>();
  if (pref !== null) store.set('hlabs_theme', pref);

  // The OS setting is mutable while the tab is open: the stub reads this ref so
  // a 'change' event can flip the resolution, exactly like the browser does.
  const system = { dark: systemDark };
  const listeners: Array<() => void> = [];
  const matchMedia = hasMatchMedia
    ? () => ({
        matches: system.dark,
        addEventListener: (_: string, fn: () => void) => listeners.push(fn),
        addListener: (fn: () => void) => listeners.push(fn),
      })
    : undefined;

  const dataset: Record<string, string> = {};
  const context: Record<string, unknown> = {
    document: { documentElement: { dataset } },
    matchMedia,
    localStorage: {
      getItem: (key: string) => {
        if (throwingStorage) throw new Error('storage blocked');
        return store.has(key) ? (store.get(key) as string) : null;
      },
      setItem: (key: string, value: string) => {
        if (throwingStorage) throw new Error('storage blocked');
        store.set(key, value);
      },
      removeItem: (key: string) => {
        if (throwingStorage) throw new Error('storage blocked');
        store.delete(key);
      },
    },
  };
  context.window = context;
  context.globalThis = context;

  const ctx = vm.createContext(context);
  vm.runInContext(bootSource, ctx, { filename: bootUrl.href });

  return {
    store,
    dataset,
    theme: context.HLabsTheme as {
      key: string;
      preference: () => string;
      effective: (pref?: string) => string;
      apply: (pref?: string) => string;
      subscribe: (fn: (theme: string) => void) => () => void;
      set: (pref: string) => string;
    },
    emitSystemChange: () => listeners.forEach((fn) => fn()),
    setSystemDark: (next: boolean) => {
      system.dark = next;
    },
  };
}

test('theme-boot: system preference resolves through prefers-color-scheme', () => {
  const boot = loadBoot({ systemDark: true });
  assert.equal(boot.theme.preference(), 'system');
  assert.equal(boot.dataset.theme, 'dark');
  assert.equal(boot.dataset.themePref, 'system');
});

test('theme-boot: an explicit choice wins over the OS setting', () => {
  assert.equal(loadBoot({ pref: 'light', systemDark: true }).dataset.theme, 'light');
  assert.equal(loadBoot({ pref: 'dark', systemDark: false }).dataset.theme, 'dark');
});

test('theme-boot: unknown or missing values fall back to system', () => {
  assert.equal(loadBoot({ pref: 'garbage', systemDark: true }).theme.preference(), 'system');
  assert.equal(loadBoot({ pref: 'garbage', systemDark: true }).dataset.theme, 'dark');
  // A light system with a poisoned key must still paint SOMETHING.
  assert.equal(loadBoot({ pref: '', systemDark: false }).dataset.theme, 'light');
});

test('theme-boot: the raw preference is kept separate from the resolved theme', () => {
  // 'system' on a light OS: the button row needs the preference, the DOM needs
  // the resolution. Both are readable after boot.
  const boot = loadBoot({ systemDark: false });
  assert.equal(boot.dataset.themePref, 'system');
  assert.equal(boot.dataset.theme, 'light');
});

test('theme-boot: set() persists and applies immediately', () => {
  const boot = loadBoot({ systemDark: false });
  assert.equal(boot.theme.set('dark'), 'dark');
  assert.equal(boot.store.get('hlabs_theme'), 'dark');
  assert.equal(boot.dataset.theme, 'dark');
  assert.equal(boot.dataset.themePref, 'dark');
  // An unsupported value is coerced, not stored verbatim.
  assert.equal(boot.theme.set('banana'), 'light');
  assert.equal(boot.store.get('hlabs_theme'), 'system');
});

test('theme-boot: system switches are followed while the preference is system', () => {
  const boot = loadBoot({ systemDark: false });
  assert.equal(boot.dataset.theme, 'light');

  const seen: string[] = [];
  boot.theme.subscribe((theme) => seen.push(theme));
  assert.deepEqual(seen, ['light']); // subscribe fires immediately

  boot.setSystemDark(true);
  boot.emitSystemChange();
  assert.equal(boot.dataset.theme, 'dark');
  assert.deepEqual(seen, ['light', 'dark']);

  // An explicit choice must NOT be yanked around by the OS afterwards.
  boot.theme.set('light');
  boot.setSystemDark(true);
  boot.emitSystemChange();
  assert.equal(boot.dataset.theme, 'light');
});

test('theme-boot: unavailable storage degrades to a session-only theme', () => {
  const boot = loadBoot({ throwingStorage: true });
  assert.equal(boot.dataset.theme, 'light');
  // Must not throw, and the DOM still gets a theme.
  assert.equal(boot.theme.set('dark'), 'dark');
  assert.equal(boot.dataset.theme, 'dark');
  assert.equal(boot.theme.preference(), 'system');
});

test('theme-boot: no matchMedia support falls back to light without crashing', () => {
  const boot = loadBoot({ hasMatchMedia: false });
  assert.equal(boot.dataset.theme, 'light');
  assert.equal(boot.theme.effective('system'), 'light');
  assert.equal(boot.theme.effective('dark'), 'dark');
});

test('theme.css: the dark block exists, is complete, and is ordered last', () => {
  // Equal specificity ([data-theme='dark'] vs :root): source order is what
  // keeps dark glass solid on browsers without backdrop-filter, so the dark
  // block must come AFTER the @supports fallback.
  const supportsIndex = themeCssSource.indexOf('@supports not (');
  const darkIndex = themeCssSource.indexOf("[data-theme='dark']");
  assert.ok(supportsIndex !== -1, 'theme.css lost its no-backdrop-filter fallback');
  assert.ok(darkIndex > supportsIndex, 'dark block must follow the @supports fallback');

  const darkBlock = themeCssSource.slice(darkIndex, themeCssSource.indexOf('/* ═══ Ambient'));
  for (const token of [
    '--bg-app-1',
    '--text-1',
    '--text-2',
    '--text-3',
    '--surface-solid',
    '--layer-1-bg',
    '--layer-2-bg',
    '--layer-3-bg',
    '--layer-4-bg',
    '--brand',
    '--brand-text',
    '--brand-ink',
    '--border-1',
    '--hairline',
    '--scrim',
    '--accent-dim',
    '--user-bubble',
    '--bg-chrome',
    '--hover-quiet',
    '--btn-disabled-bg',
    '--btn-disabled-ink',
    '--logo-ink',
  ]) {
    assert.ok(darkBlock.includes(`${token}:`), `dark block must override ${token}`);
  }
  assert.match(darkBlock, /color-scheme:\s*dark/);

  // The canvas must be tokenised: a literal #ffffff in body would stay white.
  assert.match(themeCssSource, /body\s*\{\s*\/\*[\s\S]*?\*\/\s*background:\s*var\(--bg-app-1\)/);
});

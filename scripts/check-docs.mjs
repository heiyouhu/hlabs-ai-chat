#!/usr/bin/env node
/**
 * Documentation drift gate.
 *
 * The most expensive documentation failure in this repo was not a missing
 * paragraph — it was a document asserting that a mechanism exists when the code
 * had removed it. An audit found three of those at once:
 *
 *   1. README advertised an "Agent Studio" topbar with a Git tools panel
 *      (status / checkout / commit+push) that had been deleted with the Work
 *      Agent. Only dead i18n keys and one stale comment were left behind.
 *   2. ARCHITECTURE listed a "Git 面板写操作" security property under §2.6 —
 *      a described safeguard for code that no longer exists. Design decisions
 *      were being made on top of it.
 *   3. ARCHITECTURE advertised `agent-engine` / `agent-tools` test suites and
 *      pinned the release at V2.0.1 while `package.json` said 2.3.0, and called
 *      the IndexedDB schema "v6" while `DB_VERSION` was 10.
 *
 * Prose cannot be verified automatically, but these four claims can. Each check
 * below is written so that it FAILS on the pre-fix tree — the gate is only worth
 * having if it is falsifiable.
 *
 * Usage: node scripts/check-docs.mjs
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const failures = [];
const passes = [];

const rel = (p) => relative(ROOT, p).split(sep).join('/');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

function fail(message) {
  failures.push(message);
}
function pass(message) {
  passes.push(message);
}

// ── 1. Version consistency ────────────────────────────────────────────────
// `config.ts` already treats package.json as the single source of truth for the
// version served by /api/health; the prose must not disagree with it.
const pkg = JSON.parse(read('package.json'));
const version = pkg.version;

const versionClaims = [
  { file: 'README.md', pattern: /Current release:\s*\*\*V([\d.]+)\*\*/ },
  { file: 'docs/ARCHITECTURE.md', pattern: /#\s*HLabs 架构说明（V([\d.]+)）/ },
];

for (const { file, pattern } of versionClaims) {
  const match = read(file).match(pattern);
  if (!match) {
    fail(`${file}: no version claim matched ${pattern} — the checker is stale, not the doc`);
  } else if (match[1] !== version) {
    fail(`${file}: claims V${match[1]} but package.json is ${version}`);
  } else {
    pass(`${file} release version matches package.json (${version})`);
  }
}

// ── 2. Storage version claims ─────────────────────────────────────────────
// Only an explicit `DB_VERSION = N` is checked: bare "存储 v9" style phrases are
// used for other generations of the schema and would produce false positives.
const storageSource = read('public/storage.js');
const dbVersion = storageSource.match(/const DB_VERSION = (\d+);/)?.[1];

if (!dbVersion) {
  fail('public/storage.js: could not read DB_VERSION — update this checker');
} else {
  const docFiles = ['README.md', 'docs/ARCHITECTURE.md', 'docs/i18n.md'];
  let claims = 0;
  for (const file of docFiles) {
    if (!existsSync(join(ROOT, file))) continue;
    const text = read(file);
    for (const match of text.matchAll(/DB_VERSION\s*=\s*(\d+)/g)) {
      claims += 1;
      if (match[1] !== dbVersion) {
        fail(`${file}: claims DB_VERSION = ${match[1]} but storage.js has ${dbVersion}`);
      }
    }
  }
  if (claims === 0) {
    // Not a failure: docs need not pin the number at all. But if any doc does,
    // it is now checked.
    pass('no document pins DB_VERSION (nothing to verify)');
  } else if (!failures.some((f) => f.includes('DB_VERSION'))) {
    pass(`DB_VERSION claims match storage.js (${dbVersion})`);
  }
}

// ── 3. i18n key inventory ─────────────────────────────────────────────────
// A key defined in a dictionary but consumed nowhere is the fingerprint of a
// deleted feature: the Git panel left `ui.commitMessage`, `ui.diffTitle`, … behind.
//
// Both directions are checked, and both are discovered from the tree rather than
// from a filename whitelist. The whitelist was a blind spot in each direction:
// `dsh.*` / `util.*` / `store.*` are defined inline in dsh-frame.js /
// hlabs-utils.js / storage.js, and those 35 keys were scanned by neither check.
const sources = [];
(function walk(dir) {
  for (const entry of readdirSync(join(ROOT, dir))) {
    if (entry === 'vendor' || entry === 'node_modules' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    const full = join(ROOT, path);
    if (statSync(full).isDirectory()) {
      walk(path);
      continue;
    }
    if (!/\.(js|html)$/.test(entry)) continue;
    sources.push({ path, text: readFileSync(full, 'utf8') });
  }
})('public');

const KEY_DEFINITION = /'([a-z][A-Za-z0-9_]*\.[A-Za-z0-9_.]+)':/g;
const definedKeys = new Set();
for (const source of sources) {
  for (const match of source.text.matchAll(KEY_DEFINITION)) definedKeys.add(match[1]);
}
if (definedKeys.size === 0) {
  fail('no i18n dictionary found under public/ — update this checker');
}

// Usage corpus: every file, with definition occurrences removed so a key is not
// "used" by the line that defines it. Tokens, not substrings: `app.projectCreate`
// used to pass only because `app.projectCreated` exists, and `ui.collapse` only
// because `ui.collapseSidebar` does — a key that survives solely as part of a
// longer key is exactly the leftover this check is for.
const usedTokens = new Set();
for (const source of sources) {
  const text = source.text.replace(KEY_DEFINITION, '');
  for (const match of text.matchAll(/[A-Za-z0-9_.]+/g)) usedTokens.add(match[0]);
}
const deadKeys = [...definedKeys].filter((key) => !usedTokens.has(key));
if (deadKeys.length) {
  fail(
    `dead i18n keys (defined but never referenced — a deleted feature's leftovers):\n` +
      deadKeys.map((k) => `      ${k}`).join('\n')
  );
} else {
  pass(`all ${definedKeys.size} i18n keys are referenced somewhere in public/`);
}

// ── 3b. Missing i18n keys ─────────────────────────────────────────────────
// The mirror image, and the one that actually shipped a defect: a button called
// `t('app.edit')` while no dictionary defined it, so the UI rendered the raw
// string "app.edit". `t()` falls back to the key itself, which is the right
// runtime behaviour and the wrong debug experience — nothing fails, you just see
// a key in the interface. Only `app.*` is checked: `ui.*` keys are consumed from
// index.html's data-i18n attributes and a missing one there is visible as
// untranslated markup, while the app dictionary is where new UI text lands.
const referencedAppKeys = new Set();
for (const source of sources) {
  for (const match of source.text.matchAll(/\bt\(\s*['"](app\.[A-Za-z0-9_.]+)['"]/g)) {
    referencedAppKeys.add(match[1]);
  }
  // Keys passed indirectly as a variable, e.g. t(key) built from a table, cannot
  // be seen here — that is why this only reports keys that LOOK missing rather
  // than asserting an exact inventory.
  for (const match of source.text.matchAll(/['"](app\.[A-Za-z0-9_.]+)['"]/g)) {
    referencedAppKeys.add(match[1]);
  }
}
const missingKeys = [...referencedAppKeys].filter((key) => !definedKeys.has(key));
if (missingKeys.length) {
  fail(
    `missing i18n keys (referenced from public/ but defined in no dictionary — ` +
      `the UI would render the raw key):\n` + missingKeys.map((k) => `      ${k}`).join('\n')
  );
} else {
  pass(`all ${referencedAppKeys.size} referenced app.* keys are defined`);
}

// ── 3c. i18n placeholder agreement ────────────────────────────────────────
// `t()` substitutes `{{name}}` only (public/js/i18n.js) — a value written with
// a single brace is never interpolated, and two keys shipped that way: the
// project deletion confirm asked "删除项目「{name}」？" about an unnamed project
// (a destructive action), and the history counter rendered "已加载 {n} /
// {total} 条" verbatim. Nothing threw; the strings were simply wrong on screen,
// which is why only a static check can hold the line.
//
// Both directions, per language:
//   a) every name a call site passes must be consumed by a `{{name}}` in that
//      language's value — an argument t() cannot substitute is dropped in
//      silence, which is exactly the single-brace defect;
//   b) every placeholder in a value that call sites feed must be fed by one of
//      them, or the user reads the raw `{{name}}`.
// Keys no call site passes variables to are skipped in (b): `app.promptsHint`
// shows `{{变量}}` as prose to document the syntax.
const I18N_BLOCK =
  /Object\.assign\(\s*window\.HLabsI18N\s*(?:\.en|\[\s*(['"])(zh-CN)\1\s*\])\s*,\s*\{/g;
const KEY_VALUE =
  /(['"])([a-z][A-Za-z0-9_]*\.[A-Za-z0-9_.]+)\1\s*:\s*(['"])((?:\\.|(?!\3).)*?)\3/g;
const VAR_CALL = /\bt\(\s*(['"])([a-z][A-Za-z0-9_]*\.[A-Za-z0-9_.]+)\1\s*,\s*\{/g;
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_\-.\u4e00-\u9fa5]+)\s*\}\}/g;

/** Body of the `{ … }` literal opening at `start`, string-aware. */
function objectBody(text, start) {
  let depth = 1;
  let quote = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return text.slice(start, i);
  }
  return '';
}

/** Property names of an object literal body: `{ n, total: x }` → [n, total]. */
function objectArgNames(body) {
  const names = [];
  let segment = '';
  let depth = 0;
  let quote = null;
  const flush = () => {
    const match = /^\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)|['"]([^'"]+)['"])\s*(?::|$)/.exec(segment);
    if (match) names.push(match[1] || match[2]);
    segment = '';
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      segment += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      segment += ch;
    } else if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) flush();
    else segment += ch;
  }
  flush();
  return names;
}

/** `file:line` for an offset — resolved only for the entries that fail. */
const where = (source, index) =>
  `${source.path}:${source.text.slice(0, index).split('\n').length}`;
const placeholdersIn = (value) => new Set([...value.matchAll(PLACEHOLDER)].map((m) => m[1]));

const entriesByLang = new Map();
for (const source of sources) {
  for (const match of source.text.matchAll(I18N_BLOCK)) {
    const lang = match[0].includes('.en') ? 'en' : 'zh-CN';
    const base = match.index + match[0].length;
    if (!entriesByLang.has(lang)) entriesByLang.set(lang, new Map());
    const entries = entriesByLang.get(lang);
    for (const entry of objectBody(source.text, base).matchAll(KEY_VALUE)) {
      entries.set(entry[2], { value: entry[4], source, index: base + entry.index });
    }
  }
}
if (entriesByLang.size === 0) {
  fail('no i18n dictionary blocks found under public/ — update this checker');
}

const suppliedArgs = new Map();
const unconsumed = [];
let varCallSites = 0;
for (const source of sources) {
  for (const match of source.text.matchAll(VAR_CALL)) {
    const key = match[2];
    const names = objectArgNames(objectBody(source.text, match.index + match[0].length));
    if (!names.length) continue;
    varCallSites += 1;
    if (!suppliedArgs.has(key)) suppliedArgs.set(key, new Set());
    for (const name of names) suppliedArgs.get(key).add(name);
    for (const [lang, entries] of entriesByLang) {
      const entry = entries.get(key);
      if (!entry) continue;
      const present = placeholdersIn(entry.value);
      for (const name of names) {
        if (present.has(name)) continue;
        unconsumed.push(
          `${where(source, match.index)} passes {${name}} to t('${key}') but the ${lang} ` +
            `value at ${where(entry.source, entry.index)} has no {{${name}}}: ${JSON.stringify(entry.value)}`
        );
      }
    }
  }
}
if (unconsumed.length) {
  fail(
    `i18n arguments that t() never substitutes (a single-brace placeholder never matches):\n` +
      unconsumed.map((line) => `      ${line}`).join('\n')
  );
} else {
  pass(`all ${varCallSites} t(key, vars) call sites are consumed by their dictionary values`);
}

const unsupplied = [];
for (const [lang, entries] of entriesByLang) {
  for (const [key, entry] of entries) {
    const names = suppliedArgs.get(key);
    // No call site passes variables: a placeholder here is prose (see 3c above).
    if (!names || !names.size) continue;
    for (const name of placeholdersIn(entry.value)) {
      if (names.has(name)) continue;
      unsupplied.push(
        `${key} [${lang}] at ${where(entry.source, entry.index)}: {{${name}}} is never ` +
          `supplied (call sites pass: ${[...names].join(', ')})`
      );
    }
  }
}
if (unsupplied.length) {
  fail(
    `i18n placeholders no call site fills (the raw {{name}} would render):\n` +
      unsupplied.map((line) => `      ${line}`).join('\n')
  );
} else {
  pass(`all ${suppliedArgs.size} variable-fed i18n keys have every placeholder supplied`);
}

// ── 4. Test-suite anchors ─────────────────────────────────────────────────
// §3 of ARCHITECTURE names the suites that exist. It listed `agent-engine` and
// `agent-tools` long after those files were removed.
const architecture = read('docs/ARCHITECTURE.md');
const section = architecture.split(/^## 3\. /m)[1]?.split(/^## /m)[0];
if (!section) {
  fail('docs/ARCHITECTURE.md: §3 (测试策略) not found — update this checker');
} else {
  const named = new Set();
  for (const line of section.split('\n')) {
    if (!line.startsWith('- ')) continue;
    for (const match of line.matchAll(/`([a-z][a-z0-9-]*)`/g)) named.add(match[1]);
  }
  const missing = [...named].filter((name) => !existsSync(join(ROOT, 'tests', `${name}.test.ts`)));
  if (missing.length) {
    fail(
      `docs/ARCHITECTURE.md §3 names test suites that do not exist:\n` +
        missing.map((n) => `      tests/${n}.test.ts`).join('\n')
    );
  } else {
    pass(`all ${named.size} test suites named in ARCHITECTURE §3 exist`);
  }
}

// ── 5. Release bookkeeping ────────────────────────────────────────────────
// Two strings the release path depends on that nothing verified: `release.yml`
// refuses to publish a tag whose version has no `## [x.y.z]` section, and the
// sidebar printed v2.2.0 through a whole release cycle because that number
// lives in markup rather than in package.json.
const changelog = read('CHANGELOG.md');
if (!changelog.includes(`## [${version}]`)) {
  fail(`CHANGELOG.md: no "## [${version}]" section for package.json's version`);
} else {
  pass(`CHANGELOG.md has a section for ${version}`);
}

const shell = read('public/index.html');
const shellVersion = shell.match(/class="sidebar-version"[^>]*>\s*v?([0-9]+\.[0-9]+\.[0-9]+)/);
if (!shellVersion) {
  fail('public/index.html: no sidebar-version string matched — update this checker');
} else if (shellVersion[1] !== version) {
  fail(`public/index.html: sidebar shows v${shellVersion[1]} but package.json is ${version}`);
} else {
  pass(`public/index.html sidebar version matches package.json (${version})`);
}

// ── 6. Front-end script references ────────────────────────────────────────
// `index.html` hand-maintains ~20 `<script src>` tags, and a typo or a renamed
// file is a 404 nobody sees: the feature that file provides simply never
// appears, with no error surfaced anywhere the user would look.
//
// Scope note — this verifies that every referenced file EXISTS. Load ORDER is
// the other half of the same contract and has its own check in 6b below; each
// stays narrow so a failure points at exactly one thing.
const scriptRefs = [...shell.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
if (scriptRefs.length === 0) {
  fail('public/index.html: no <script src> matched — update this checker');
} else {
  const missingScripts = scriptRefs
    .map((src) => src.split('?')[0].replace(/^\//, ''))
    .filter((rel) => !existsSync(join(ROOT, 'public', rel)));
  if (missingScripts.length) {
    fail(
      `public/index.html references scripts that do not exist (the browser 404s ` +
        `silently and the feature never loads):\n` +
        missingScripts.map((s) => `      public/${s}`).join('\n')
    );
  } else {
    pass(`all ${scriptRefs.length} scripts referenced by index.html exist`);
  }
}

// ── 6b. Front-end script load ORDER ────────────────────────────────────────
// §6 proves every referenced script EXISTS; this proves they are listed in
// DEPENDENCY order. The tags form a real graph — each file publishes
// `window.HLabs*` globals that later files read, with no module system to
// enforce the edge. app.js destructures `window.HLabsUtils` at the top of its
// IIFE: list hlabs-utils.js after app.js and the destructure silently yields
// undefineds (i18n.js's `window.HLabsUtils = window.HLabsUtils || {}`
// bootstrap keeps even that from throwing) — the feature dies, typecheck/lint
// stay green, and the reason is logged nowhere a user would look. A missing
// provider this loud is exactly what a bootstrap write can hide, which is why
// rule 4 separates content writes from identity bootstraps.
//
// The reason this was not checked before is telling a load-bearing read from a
// lazy one (see §6's former scope note): `js/kb-ui.js` reads window.HLabsKB /
// window.HLabsStorage only inside handlers that run on user interaction, so it
// works loaded first or last. Failing that tree would cry wolf, and a gate
// that cries wolf stops being a gate. So every read is classified by its
// execution context, mechanically:
//
//   1. A small scanner tracks string / template / regex / comment modes plus a
//      brace stack, flagging `{` blocks that are function bodies: declarations,
//      `name() {` methods, and `=> {` arrows.
//   2. A read is load-time iff its innermost enclosing function frame runs
//      during evaluation: the file top level, an IIFE (decided by how the
//      frame closes — `(function(){…})()`, `(function(){…}())`,
//      `!function(){…}()` — or by a load-time call), or a function CALLED from
//      such a frame. Callee → declaration edges within a file are propagated
//      to a fixpoint, which is what makes `init().catch(…)` at app.js's tail
//      mark init() — and its `await window.HLabsStorage.init()` — load-time.
//      A grouping parenthesis only claims the function that is its direct
//      operand (checked by brace depth), so `})();` marks the IIFE itself and
//      not the 164 functions defined inside it.
//   3. `window.X || …`, `window.X?.…` and `window.X ?? …` are defensive reads:
//      written to survive X's absence, so they impose no order (kb.js reads
//      `window.HLabsUtils?.uid` precisely that way).
//   4. A load-time read is satisfied by a load-time write of the same global
//      in an earlier tag (or an earlier line of the same file) — and when any
//      CONTENT write exists (`window.X = {…}`, `Object.assign(window.X || {},
//      {…})`), only content writes satisfy it: a bare identity bootstrap
//      (`window.X = window.X || {}`, as i18n.js does for HLabsUtils) would
//      otherwise cover for a real provider listed too late. Names whose every
//      write is a bootstrap (HLabsI18N — each dictionary file self-initialises
//      and merges additively, so their order genuinely does not matter) accept
//      any earlier write. AUGMENTATION reads — a property being assigned onto
//      the object (`window.HLabsUtils.t = t`) or the object passed as
//      Object.assign's target — need identity rather than content, so they
//      accept bootstraps too: i18n.js legitimately hangs `t` off its own
//      bootstrap before hlabs-utils.js later merges content into that same
//      object.
//
// LIMITS — where the two directions conflict the scanner errs toward calling
// a read lazy: a missed edge weakens the gate, a wrong required edge turns it
// red on a working tree, and only the second destroys trust in it. Except
// where noted, each limit is a deliberate under-approximation:
//   - only `window.HLabs*` reached from index.html's synchronous <script src>
//     tags is tracked (vendor/ files carry no HLabs globals; inline scripts
//     are banned by CSP; harness-page scripts belong to a different document);
//     bare `t()` / `marked` / `hljs` globals are out of scope;
//   - a callee the scanner cannot name (`el.addEventListener(…)`, `x.method()`)
//     is not propagated, so such bodies read as lazy;
//   - reads inside expression-bodied arrows (`() => window.X.y`, no block
//     body) are attributed to the enclosing frame — over-approximating
//     load-time. No such read exists today (`=> window.HLabs` matches nothing
//     under public/); one landing with deferred intent must gain a block body
//     to stay classifiable;
//   - `/` after `}` is read as value/division, not as a regex literal.
const HLABS_GLOBAL = /^HLabs[A-Za-z0-9]*$/;

const CONTROL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'with',
  'do',
  'else',
  'try',
  'finally',
]);
const OPERATOR_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);
const VALUE_KEYWORDS = new Set(['this', 'true', 'false', 'null', 'undefined', 'super']);
/** Tokens that can never name a function at a `(` — no callee, no frame name. */
const NON_NAME = new Set([
  ...CONTROL_KEYWORDS,
  ...OPERATOR_KEYWORDS,
  ...VALUE_KEYWORDS,
  'function',
  'var',
  'let',
  'const',
  'class',
]);
const ID_START = /[A-Za-z_$]/;
const ID_CHAR = /[A-Za-z0-9_$]/;
const WS = /\s/;

/**
 * Static execution-context analysis of one classic (non-module) script.
 *
 * Returns the window.HLabs* reads that execute while the script is being
 * evaluated (minus defensive ones), the writes that likewise take effect at
 * evaluation, and counts for the pass message. See §6b's docblock for the
 * classification rules and their deliberate limits.
 */
function analyzeScript(text) {
  const reads = [];
  const writes = [];
  const callSites = []; // { name, frame } — callee edges for load-time propagation
  const frames = []; // { name, invoked }
  const declared = new Map(); // function name -> [frame indexes]
  const braces = []; // { frame: number (-1 = plain), interp }
  const parens = []; // { callee, fnKw, fnFrames, braceDepth }
  const n = text.length;

  let mode = 'code'; // code | ' | " | template | regex
  let i = 0;
  let prev = '';
  let prevValue = false; // last token was a value → `/` below is division
  let prevDot = false;
  let prevWasProp = false; // last identifier was a `.property` — never a callee
  let fnKw = false; // saw `function`; its `(` opens a body, not a call
  let arrowPending = false; // saw `=>`; the next `{` opens a body
  let assignLhs = null; // identifier on the LHS of a pending `=`
  let pendingDef = null; // `{` must open this function frame (set at `)`)

  const frameNow = () => {
    for (let k = braces.length - 1; k >= 0; k -= 1) {
      if (braces[k].frame >= 0) return braces[k].frame;
    }
    return -1;
  };

  const openFunction = (name) => {
    const frame = frames.length;
    frames.push({ name, invoked: false });
    braces.push({ frame, interp: false });
    if (name) {
      if (!declared.has(name)) declared.set(name, []);
      declared.get(name).push(frame);
    }
    // A grouping/call parenthesis only claims the function that is its direct
    // operand: the body must open at the depth the parenthesis was opened at,
    // otherwise `})();` would claim every function inside the IIFE.
    if (parens.length) {
      const p = parens[parens.length - 1];
      if (p.braceDepth === braces.length - 1) p.fnFrames.push(frame);
    }
  };

  while (i < n) {
    const c = text[i];

    if (mode !== 'code') {
      if (mode === "'" || mode === '"') {
        if (c === '\\') i += 2;
        else {
          if (c === mode) {
            mode = 'code';
            prev = '#str';
            prevValue = true;
            prevDot = false;
            prevWasProp = false;
          }
          i += 1;
        }
        continue;
      }
      if (mode === 'template') {
        if (c === '\\') i += 2;
        else if (c === '`') {
          mode = 'code';
          prev = '#tmpl';
          prevValue = true;
          prevDot = false;
          prevWasProp = false;
          i += 1;
        } else if (c === '$' && text[i + 1] === '{') {
          braces.push({ frame: -1, interp: true });
          mode = 'code';
          i += 2;
        } else i += 1;
        continue;
      }
      // regex literal
      if (c === '\\') i += 2;
      else if (c === '[') {
        i += 1;
        while (i < n && text[i] !== ']') {
          if (text[i] === '\\') i += 1;
          i += 1;
        }
        i += 1;
      } else if (c === '/') {
        mode = 'code';
        i += 1;
        while (i < n && ID_CHAR.test(text[i])) i += 1;
        prev = '#re';
        prevValue = true;
        prevDot = false;
        prevWasProp = false;
      } else i += 1;
      continue;
    }

    // —— code mode ——
    if (WS.test(c)) {
      i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }

    // A token is arriving: flags that only govern the very next token settle
    // here, before dispatch (comments/whitespace above never reach this).
    if (arrowPending && c !== '{') arrowPending = false;
    if (pendingDef !== null && c !== '{') pendingDef = null;

    if (c === "'" || c === '"') {
      mode = c;
      i += 1;
      continue;
    }
    if (c === '`') {
      mode = 'template';
      i += 1;
      continue;
    }
    if (c === '/') {
      if (!prevValue) {
        mode = 'regex';
        i += 1;
        continue;
      }
      prev = '/';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }

    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_CHAR.test(text[j])) j += 1;
      const tok = text.slice(i, j);

      if (tok === 'window') {
        const member = /^(\.|\?\.)([A-Za-z_$][A-Za-z0-9_$]*)/.exec(text.slice(j, j + 64));
        if (member && HLABS_GLOBAL.test(member[2])) {
          const pos = i;
          i = j + member[0].length;
          let k = i;
          while (k < n && WS.test(text[k])) k += 1;
          const isWrite = text[k] === '=' && text[k + 1] !== '=' && text[k + 1] !== '>';
          const defensive =
            !isWrite &&
            (text.startsWith('?.', k) || text.startsWith('||', k) || text.startsWith('??', k));
          // `window.X = window.X || …` only guarantees X's identity; the real
          // content may still be missing. `window.X = {…}` / `Object.assign(
          // window.X || {}, {…})` carries the content itself.
          let bootstrap = false;
          if (isWrite) {
            let rhs = k + 1;
            while (rhs < n && WS.test(text[rhs])) rhs += 1;
            bootstrap = text.startsWith(`window.${member[2]}`, rhs);
          }
          // Augmentation reads only need the object to EXIST: a property
          // assignment target (`window.X.t = t`), or the object passed into
          // Object.assign — the merge lands on whatever identity is there.
          const augment =
            !isWrite &&
            (/^\.[A-Za-z_$][A-Za-z0-9_$]*\s*=(?![=>])/.test(text.slice(k, k + 64)) ||
              text.slice(Math.max(0, pos - 16), pos).includes('Object.assign('));
          const event = { name: member[2], pos, frame: frameNow() };
          if (isWrite) writes.push({ ...event, bootstrap });
          else reads.push({ ...event, defensive, augment });
          prev = member[2];
          prevValue = true;
          prevDot = false;
          prevWasProp = true;
          continue;
        }
      }

      if (tok === 'function') fnKw = true;
      prev = tok;
      prevValue =
        VALUE_KEYWORDS.has(tok) || (!OPERATOR_KEYWORDS.has(tok) && !CONTROL_KEYWORDS.has(tok));
      prevDot = false;
      prevWasProp = false;
      i = j;
      continue;
    }

    if (c >= '0' && c <= '9') {
      let j = i;
      while (j < n && /[0-9a-fA-FxXbBoOoEe._]/.test(text[j])) j += 1;
      prev = '#num';
      prevValue = true;
      prevDot = false;
      prevWasProp = false;
      i = j;
      continue;
    }

    if (c === '.') {
      prev = '.';
      prevValue = false;
      prevDot = true;
      prevWasProp = false;
      i += 1;
      continue;
    }
    if (c === '?' && text[i + 1] === '.') {
      prev = '?.';
      prevValue = false;
      prevDot = true;
      prevWasProp = false;
      i += 2;
      continue;
    }
    if (c === '=' && text[i + 1] === '>') {
      arrowPending = true;
      prev = '=>';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 2;
      continue;
    }
    if ((c === '+' || c === '-') && text[i + 1] === c) {
      prev = c + c;
      prevValue = true;
      prevDot = false;
      prevWasProp = false;
      i += 2;
      continue;
    }

    if (c === '(') {
      const raw = prev && !prevWasProp && ID_START.test(prev[0]) ? prev : null;
      const callee = raw && !NON_NAME.has(raw) ? raw : null;
      parens.push({ callee, fnKw, fnFrames: [], braceDepth: braces.length });
      fnKw = false;
      prev = '(';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }

    if (c === ')') {
      const p = parens.pop();
      i += 1;
      let k = i;
      while (k < n && WS.test(text[k])) k += 1;
      const next = text[k];
      if (p) {
        if (p.fnKw || (p.callee && next === '{')) {
          // `function foo(…)` / `foo(…)` immediately followed by `{`: body.
          pendingDef = { name: p.callee || assignLhs };
        } else if (p.callee) {
          callSites.push({ name: p.callee, frame: frameNow() });
        } else if (p.fnFrames.length && next === '(') {
          // `(function(){…})(…)`: the parenthesis groups a directly-invoked
          // function expression. Callback parens have a callee and skip this.
          for (const frame of p.fnFrames) frames[frame].invoked = true;
        }
      }
      prev = ')';
      prevValue = true;
      prevDot = false;
      prevWasProp = false;
      continue;
    }

    if (c === '{') {
      if (pendingDef !== null) {
        openFunction(pendingDef.name);
        pendingDef = null;
      } else if (arrowPending) {
        openFunction(assignLhs);
        arrowPending = false;
      } else {
        braces.push({ frame: -1, interp: false });
      }
      prev = '{';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }

    if (c === '}') {
      const b = braces.pop();
      i += 1;
      if (b && b.interp) {
        mode = 'template';
        continue;
      }
      if (b && b.frame >= 0) {
        let k = i;
        while (k < n && WS.test(text[k])) k += 1;
        if (text[k] === '(') frames[b.frame].invoked = true; // `!function(){…}()`
      }
      prev = '}';
      prevValue = true;
      prevDot = false;
      prevWasProp = false;
      continue;
    }

    if (c === '[') {
      prev = '[';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }
    if (c === ']') {
      prev = ']';
      prevValue = true;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }
    if (c === '=') {
      const next = text[i + 1];
      assignLhs =
        next === '=' || next === '>'
          ? null
          : prev && !prevWasProp && ID_START.test(prev[0]) && !NON_NAME.has(prev)
            ? prev
            : null;
      prev = '=';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }
    if (c === ';') {
      assignLhs = null;
      fnKw = false;
      prev = ';';
      prevValue = false;
      prevDot = false;
      prevWasProp = false;
      i += 1;
      continue;
    }

    // Any other punctuator: an operator. (`&&`, `??`, `+=` … decompose into
    // harmless single-char steps; only `++`/`--`/`?.`/`=>` needed care above.)
    prev = c;
    prevValue = false;
    prevDot = false;
    prevWasProp = false;
    i += 1;
  }

  // Propagate load-time calls to their same-file declarations until stable:
  // a frame called from load-time code is itself load-time, which may expose
  // further calls (init() → helpers → …).
  let changed = true;
  while (changed) {
    changed = false;
    for (const site of callSites) {
      if (site.frame !== -1 && !frames[site.frame].invoked) continue;
      for (const frame of declared.get(site.name) || []) {
        if (!frames[frame].invoked) {
          frames[frame].invoked = true;
          changed = true;
        }
      }
    }
  }
  const runsAtLoad = (frame) => frame === -1 || frames[frame].invoked;

  const defensiveCount = reads.filter((r) => r.defensive).length;
  const loadReads = reads.filter((r) => !r.defensive && runsAtLoad(r.frame));
  return {
    reads: loadReads,
    writes: writes.filter((w) => runsAtLoad(w.frame)),
    stats: {
      load: loadReads.length,
      lazy: reads.length - defensiveCount - loadReads.length,
      defensive: defensiveCount,
    },
  };
}

if (/<script[^>]*\s(?:async|defer)(?:\s|>|=)/.test(shell)) {
  fail(
    'public/index.html uses async/defer — §6b assumes synchronous script ' +
      'evaluation; update this checker before relying on tag order'
  );
} else {
  const orderFiles = [];
  for (const src of scriptRefs) {
    const rel = src.split('?')[0].replace(/^\//, '');
    if (rel.startsWith('vendor/')) continue; // no HLabs globals; minified UMD
    const full = join(ROOT, 'public', rel);
    if (!existsSync(full)) continue; // §6 already failed on a missing file
    orderFiles.push({ src, rel, text: readFileSync(full, 'utf8') });
  }
  const analyses = orderFiles.map((file) => ({ ...file, ...analyzeScript(file.text) }));

  // name -> load-time writes in tag order, split by kind: a content write
  // outranks an identity bootstrap (see §6b rule 4).
  const providers = new Map();
  analyses.forEach((a, idx) => {
    for (const w of a.writes) {
      if (!providers.has(w.name)) providers.set(w.name, { content: [], bootstrap: [] });
      providers.get(w.name)[w.bootstrap ? 'bootstrap' : 'content'].push({
        idx,
        pos: w.pos,
        src: a.src,
      });
    }
  });

  const lineOf = (text, pos) => text.slice(0, pos).split('\n').length;
  const violations = [];
  const reported = new Set();
  const stats = { load: 0, lazy: 0, defensive: 0 };
  analyses.forEach((a, idx) => {
    stats.load += a.stats.load;
    stats.lazy += a.stats.lazy;
    stats.defensive += a.stats.defensive;
    for (const r of a.reads) {
      const bucket = providers.get(r.name);
      // A content provider exists → bootstraps no longer count as cover: they
      // would mask the real tag being listed too late. Names written only by
      // bootstraps (HLabsI18N: every dictionary file self-initialises) accept
      // any earlier one. Augmentation reads are exempt from the ranking — they
      // need identity, not content, and i18n.js legitimately hangs its `t`
      // off a bootstrap object before hlabs-utils.js merges content into it.
      const candidates = !bucket
        ? []
        : r.augment || !bucket.content.length
          ? [...bucket.content, ...bucket.bootstrap]
          : bucket.content;
      const satisfied = candidates.some(
        (p) => p.idx < idx || (p.idx === idx && p.pos < r.pos)
      );
      if (satisfied) continue;
      const key = `${a.rel}:${r.name}`;
      if (reported.has(key)) continue;
      reported.add(key);
      const where = `${a.src}:${lineOf(a.text, r.pos)}`;
      const later = candidates[0];
      violations.push(
        later && later.idx === idx
          ? `${where} reads window.${r.name}, but this file only assigns it later`
          : `${where} reads window.${r.name} while the script still runs, but ` +
              (later
                ? `${later.src} assigns it at load time and is listed after it in index.html`
                : `no script in index.html assigns it at load time`)
      );
    }
  });
  if (violations.length) {
    fail(
      `window.HLabs* reads that run before their provider does (swapping these ` +
        `tags drops the feature during script evaluation, with no error anywhere):\n` +
        violations.map((v) => `      ${v}`).join('\n')
    );
  } else {
    pass(
      `all ${stats.load} load-time window.HLabs* reads are satisfied by an earlier ` +
        `script (${stats.lazy} lazy + ${stats.defensive} defensive reads impose no order)`
    );
  }
}

// ── Report ────────────────────────────────────────────────────────────────
for (const line of passes) console.log(`ok: ${line}`);
if (failures.length) {
  console.error(`\ndocs check failed (${failures.length}):`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
}
console.log('ok: documentation matches the code');

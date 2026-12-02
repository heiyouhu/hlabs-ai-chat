import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// scripts/check-docs.mjs guards the docs against the drift that an audit found
// three separate instances of (a README advertising a deleted Git panel, an
// ARCHITECTURE section describing a security property for code that no longer
// exists, and test suites named long after their files were removed).
//
// A gate is only worth having if it is falsifiable, so every check below is
// exercised against a deliberately broken fixture: each case must FAIL, and
// fail for the stated reason. The last case runs the checker against the real
// tree, which is what actually protects this repo.
// `fileURLToPath`, not `.pathname`: this checkout lives under a path with
// non-ASCII characters, which `pathname` would percent-encode into a bogus cwd.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = 'scripts/check-docs.mjs';

/** Minimal but complete fixture tree; each test breaks exactly one invariant. */
function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hlabs-docs-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'public', 'js'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });

  cpSync(join(ROOT, SCRIPT), join(dir, SCRIPT));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  writeFileSync(join(dir, 'README.md'), 'Current release: **V9.9.9**.\n');
  writeFileSync(
    join(dir, 'docs', 'ARCHITECTURE.md'),
    [
      '# HLabs 架构说明（V9.9.9）',
      '',
      '## 3. 测试策略',
      '',
      '- `storage`：IndexedDB 仓库。',
      '',
    ].join('\n')
  );
  writeFileSync(join(dir, 'tests', 'storage.test.ts'), '// fixture\n');
  writeFileSync(
    join(dir, 'public', 'storage.js'),
    'const DB_VERSION = 7;\nwindow.HLabsStorage = { DB_VERSION };\n'
  );
  writeFileSync(
    join(dir, 'public', 'js', 'app-i18n-dict.js'),
    "Object.assign(window.HLabsI18N['zh-CN'], {\n  'app.edit': '编辑',\n});\n" +
      'Object.assign(window.HLabsI18N.en, {\n  "app.edit": "Edit",\n});\n'
  );
  writeFileSync(
    join(dir, 'public', 'js', 'i18n-ui.js'),
    "Object.assign(window.HLabsI18N['zh-CN'], {\n  'ui.send': '发送',\n});\n" +
      'Object.assign(window.HLabsI18N.en, {\n  "ui.send": "Send",\n});\n'
  );
  writeFileSync(
    join(dir, 'public', 'index.html'),
    '<span class="sidebar-version">v9.9.9</span>\n' +
      '<button data-i18n-attr="title:ui.send">go</button>\n' +
      '<script src="/app.js"></script>\n' +
      '<script>t("app.edit")</script>\n'
  );
  // The shell script index.html references; the script-reference check needs the
  // target to exist, and `public/app.js` is what the real tree ships.
  writeFileSync(join(dir, 'public', 'app.js'), '// fixture shell script\n');
  writeFileSync(
    join(dir, 'CHANGELOG.md'),
    '# Changelog\n\n## [9.9.9] — 2020-01-01\n\n### Added\n\n- fixture\n'
  );
  return dir;
}

function runChecker(dir: string): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8' });
    return { status: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

test('check-docs: a consistent fixture passes', () => {
  const dir = makeFixture();
  try {
    const { status, output } = runChecker(dir);
    assert.equal(status, 0, output);
    assert.match(output, /documentation matches the code/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a stale release version fails', () => {
  const dir = makeFixture();
  try {
    writeFileSync(join(dir, 'README.md'), 'Current release: **V1.0.0**.\n');
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /README\.md: claims V1\.0\.0 but package\.json is 9\.9\.9/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a CHANGELOG without the package version fails', () => {
  const dir = makeFixture();
  try {
    writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] — 2020-01-01\n');
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /CHANGELOG\.md: no "## \[9\.9\.9\]" section/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a sidebar version that drifted from package.json fails', () => {
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'index.html'),
      '<span class="sidebar-version">v1.0.0</span>\n<script src="/app.js"></script>\n'
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(
      output,
      /public\/index\.html: sidebar shows v1\.0\.0 but package\.json is 9\.9\.9/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a stale DB_VERSION claim fails', () => {
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'docs', 'ARCHITECTURE.md'),
      '# HLabs 架构说明（V9.9.9）\n\nschema（DB_VERSION = 6）\n'
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /claims DB_VERSION = 6 but storage\.js has 7/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a dead i18n key fails', () => {
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'js', 'i18n-ui.js'),
      "Object.assign(window.HLabsI18N['zh-CN'], {\n" +
        "  'ui.send': '发送',\n" +
        "  'ui.commitMessage': '提交信息',\n" +
        '});\n'
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /dead i18n keys/);
    assert.match(output, /ui\.commitMessage/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: an app.* key used in the UI but defined nowhere fails', () => {
  // This is the defect that shipped: a button called t('app.edit') while no
  // dictionary defined the key, so the UI rendered the literal string
  // "app.edit". The gate is the only thing that can catch it — t() falls back
  // to the key by design, so nothing throws and no test fails.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'js', 'app-i18n-dict.js'),
      "Object.assign(window.HLabsI18N['zh-CN'], {\n  'app.other': 'x',\n});\n"
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /missing i18n keys/);
    assert.match(output, /app\.edit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a test suite named in ARCHITECTURE but absent on disk fails', () => {
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'docs', 'ARCHITECTURE.md'),
      [
        '# HLabs 架构说明（V9.9.9）',
        '',
        '## 3. 测试策略',
        '',
        '- `agent-engine`：mock LLM 流。',
        '',
      ].join('\n')
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /tests\/agent-engine\.test\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a single-brace placeholder the call site fills fails', () => {
  // The defect that shipped: 'app.projectDeleteConfirm': '删除项目「{name}」？'
  // while the call site passes { name }. t() substitutes {{name}} only, so the
  // destructive-action confirm asked about a project it never named.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'js', 'app-i18n-dict.js'),
      "Object.assign(window.HLabsI18N['zh-CN'], {\n  'app.edit': '编辑 {name}',\n});\n" +
        'Object.assign(window.HLabsI18N.en, {\n  "app.edit": "Edit {{name}}",\n});\n'
    );
    writeFileSync(join(dir, 'public', 'js', 'prompt-panel.js'), "t('app.edit', { name });\n");
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /i18n arguments that t\(\) never substitutes/);
    assert.match(output, /app\.edit/);
    assert.match(output, /no \{\{name\}\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a placeholder no call site fills fails', () => {
  // The mirror image, and equally silent: the value carries {{extra}} while
  // every call site passes { name } — the user reads the raw {{extra}}.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'js', 'app-i18n-dict.js'),
      "Object.assign(window.HLabsI18N['zh-CN'], {\n  'app.edit': '编辑 {{name}} {{extra}}',\n});\n" +
        'Object.assign(window.HLabsI18N.en, {\n  "app.edit": "Edit {{name}} {{extra}}",\n});\n'
    );
    writeFileSync(join(dir, 'public', 'js', 'prompt-panel.js'), "t('app.edit', { name });\n");
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /i18n placeholders no call site fills/);
    assert.match(output, /\{\{extra\}\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a script index.html references but that is absent fails', () => {
  // The shell loads ~20 scripts by hand and there is no module system between
  // them. A typo or a rename is a 404 nobody sees: the feature that file
  // provides simply never appears, with no error anywhere the user would look.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'index.html'),
      '<span class="sidebar-version">v9.9.9</span>\n<script src="/app-TYPO.js"></script>\n'
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /scripts that do not exist/);
    assert.match(output, /public\/app-TYPO\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** index.html shell the load-order cases reorder scripts inside. */
function orderShell(tags: string): string {
  return (
    '<span class="sidebar-version">v9.9.9</span>\n' +
    '<button data-i18n-attr="title:ui.send">go</button>\n' +
    tags +
    '<script src="/app.js"></script>\n'
  );
}

test('check-docs: a load-time global read before the script providing it fails', () => {
  // The defect class §6b exists for: app.js destructures window.HLabsUtils at
  // the top of its IIFE, so a tag swap leaves the destructure reading an
  // identity bootstrap (or nothing) while every other gate stays green.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'consumer.js'),
      '(function () {\n  const probe = window.HLabsLate;\n})();\n'
    );
    writeFileSync(join(dir, 'public', 'late-provider.js'), 'window.HLabsLate = {};\n');
    writeFileSync(
      join(dir, 'public', 'index.html'),
      orderShell(
        '<script src="/consumer.js"></script>\n<script src="/late-provider.js"></script>\n'
      )
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /window\.HLabs\* reads that run before their provider does/);
    assert.match(output, /\/consumer\.js:2 reads window\.HLabsLate/);
    assert.match(output, /listed after it in index\.html/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a read reached through a load-time call chain still orders tags', () => {
  // init().catch(…) at app.js's tail is what makes init()'s own reads
  // load-time; without callee→declaration propagation this whole class of
  // reads would pass as "lazy" and the gate would be decorative.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'consumer.js'),
      '(function () {\n  async function boot() {\n    const probe = window.HLabsLate;\n  }\n  boot();\n})();\n'
    );
    writeFileSync(join(dir, 'public', 'late-provider.js'), 'window.HLabsLate = {};\n');
    writeFileSync(
      join(dir, 'public', 'index.html'),
      orderShell(
        '<script src="/consumer.js"></script>\n<script src="/late-provider.js"></script>\n'
      )
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 1);
    assert.match(output, /\/consumer\.js:3 reads window\.HLabsLate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: a lazy read imposes no order on the tags', () => {
  // The mirror image, and the reason §6b classifies execution context at all:
  // js/kb-ui.js reads window.HLabsKB / window.HLabsStorage only inside
  // handlers that run on user interaction, so it works loaded first or last.
  // A checker that failed this tree would cry wolf on every reorder and stop
  // being consulted. A function never called at load (and a defensive
  // `window.X || …` read) must not require a provider at all.
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, 'public', 'consumer.js'),
      '(function () {\n  const fallback = window.HLabsDefensive || {};\n  void fallback;\n})();\n' +
        'function deferredProbe() {\n  return window.HLabsLate;\n}\n'
    );
    writeFileSync(join(dir, 'public', 'late-provider.js'), 'window.HLabsLate = {};\n');
    writeFileSync(
      join(dir, 'public', 'index.html'),
      orderShell(
        '<script src="/consumer.js"></script>\n<script src="/late-provider.js"></script>\n'
      )
    );
    const { status, output } = runChecker(dir);
    assert.equal(status, 0, output);
    assert.match(output, /documentation matches the code/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-docs: this repository passes its own gate', () => {
  const { status, output } = runChecker(ROOT);
  assert.equal(status, 0, output);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';

/**
 * XSS chain guardrail: loads the REAL frontend rendering pipeline
 * (i18n.js → hlabs-utils.js → vendor/marked.min.js → vendor/purify.min.js)
 * inside jsdom and asserts that untrusted model output cannot reach the DOM
 * with executable payload. The sanitize pipeline is the only defense between
 * LLM output and the page — these tests lock it before any refactor of app.js.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MARKDOWN_XSS_SAMPLES = [
  '<script>alert(1)</script>',
  '<img src=x onerror="alert(1)">',
  '<svg onload="alert(1)"></svg>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<a href="javascript:alert(1)">click</a>',
  '<a href="data:text/html,<script>alert(1)</script>">click</a>',
  '<body onload=alert(1)>',
  '<math><mtext><table><mglyph><style><!--</style><img title="--></mglyph><img src=1 onerror=alert(1)>">',
  '<form><button formaction="javascript:alert(1)">go</button></form>',
  '<details open ontoggle="alert(1)">',
  '<object data="javascript:alert(1)">',
  '<embed src="data:image/svg+xml,<svg onload=alert(1)/>">',
];

async function makeWindow(): Promise<JSDOM['window']> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://127.0.0.1:3001/',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const read = (file: string) => readFile(path.join(ROOT, file), 'utf-8');
  // Load order matters: i18n first (utils register into its dictionary), then
  // utils, then the vendored renderer + sanitizer — exactly like index.html.
  window.eval(await read('public/js/i18n.js'));
  window.eval(await read('public/js/hlabs-utils.js'));
  window.eval(await read('public/vendor/marked.min.js'));
  window.eval(await read('public/vendor/purify.min.js'));
  return window;
}

/**
 * Structural assertion: parse the sanitized HTML and walk every element and
 * attribute. Text-level regexes false-positive on ESCAPED payloads inside
 * <pre>/<code> (e.g. `&lt;img onerror=…&gt;` is inert); only live attributes
 * and live elements are dangerous.
 */
function assertStructurallyInert(window: any, html: string, label: string): void {
  const doc = new window.DOMParser().parseFromString(html, 'text/html');
  assert.ok(doc, 'DOMParser unavailable');
  assert.equal(
    doc.body.querySelectorAll('script, iframe, object, embed, frame, frameset').length,
    0,
    `live element survived: ${label}`
  );
  for (const el of Array.from(doc.body.querySelectorAll('*') as never as Element[])) {
    for (const attr of Array.from(el.attributes) as Attr[]) {
      assert.doesNotMatch(attr.name, /^on/i, `event handler survived (${attr.name}): ${label}`);
      if (['href', 'src', 'formaction', 'action', 'data', 'xlink:href'].includes(attr.name)) {
        assert.doesNotMatch(
          attr.value,
          /^\s*javascript:/i,
          `javascript: URL survived (${attr.name}): ${label}`
        );
        assert.doesNotMatch(
          attr.value,
          /^\s*data:text\/html/i,
          `data:text/html URL survived (${attr.name}): ${label}`
        );
      }
    }
  }
}

test('sanitizeMarkdownHtml strips script tags, event handlers and javascript: URLs from LLM output', async () => {
  const window = await makeWindow();
  const utils = (
    window as unknown as { HLabsUtils: Record<string, (...args: unknown[]) => unknown> }
  ).HLabsUtils;
  const marked = (window as unknown as { marked: { parse: (s: string) => string } }).marked;
  utils.configureMarked();
  for (const sample of MARKDOWN_XSS_SAMPLES) {
    const rendered = marked.parse(sample) as string;
    const clean = utils.sanitizeMarkdownHtml(rendered) as string;
    assertStructurallyInert(window, clean, sample);
  }
});

test('sanitizeMarkdownHtml keeps normal markdown formatting intact', async () => {
  const window = await makeWindow();
  const utils = (
    window as unknown as { HLabsUtils: Record<string, (...args: unknown[]) => unknown> }
  ).HLabsUtils;
  const marked = (window as unknown as { marked: { parse: (s: string) => string } }).marked;
  utils.configureMarked();
  const clean = utils.sanitizeMarkdownHtml(
    marked.parse('# 标题\n\n**bold** and `code`\n\n- item1\n- item2') as string
  ) as string;
  assert.match(clean, /<h1[^>]*>标题<\/h1>/);
  assert.match(clean, /<strong>bold<\/strong>/);
  assert.match(clean, /<code>code<\/code>/);
  assert.match(clean, /<li>item1<\/li>/);
});

test('sanitizeMarkdownHtml falls back to full escaping when DOMPurify is missing', async () => {
  const window = await makeWindow();
  const dom = window as unknown as { DOMPurify?: unknown; HLabsUtils: Record<string, unknown> };
  delete dom.DOMPurify;
  const out = (dom.HLabsUtils.sanitizeMarkdownHtml as (v: string) => string)(
    '<img src=x onerror=alert(1)>'
  );
  assert.doesNotMatch(out, /<img/);
  assert.match(out, /&lt;img/);
});

test('safeExternalUrl whitelists http(s) (+data:image) and rejects every other scheme', async () => {
  const window = await makeWindow();
  const utils = (
    window as unknown as {
      HLabsUtils: Record<string, (...args: unknown[]) => unknown>;
    }
  ).HLabsUtils;
  const safe = utils.safeExternalUrl as (v: unknown, allowDataImage?: boolean) => string;
  assert.equal(safe('javascript:alert(1)'), '');
  assert.equal(safe('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safe('vbscript:msgbox'), '');
  assert.equal(safe('file:///etc/passwd'), '');
  assert.equal(safe('JAVASCRIPT:alert(1)'), '');
  assert.equal(safe('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(safe('/relative/path'), 'http://127.0.0.1:3001/relative/path');
  // data: images only pass when explicitly allowed (composer previews).
  assert.equal(safe('data:image/png;base64,AAAA', true), 'data:image/png;base64,AAAA');
  assert.equal(safe('data:image/png;base64,AAAA'), '');
  assert.equal(safe('data:image/svg+xml,<svg onload=alert(1)/>', true), '');
  assert.equal(safe(null as unknown), '');
  assert.equal(safe(42 as unknown), '');
});

test('escapeHtml neutralizes the full HTML-significant charset', async () => {
  const window = await makeWindow();
  const utils = (window as unknown as { HLabsUtils: Record<string, (v: string) => string> })
    .HLabsUtils;
  const out = utils.escapeHtml('<img src=x onerror="alert(1)"> \'a\' & b');
  assert.equal(out.includes('<'), false);
  assert.equal(out.includes('>'), false);
  // innerHTML escaping does not touch quotes — that is escapeAttr's job
  // (attribute values must never go through escapeHtml alone).
  assert.equal(out.match(/&amp;/g)?.length, 1);
});

test('escapeAttr escapes quotes so attribute injection cannot break out', async () => {
  const window = await makeWindow();
  const utils = (window as unknown as { HLabsUtils: Record<string, (v: string) => string> })
    .HLabsUtils;
  const payload = `" onmouseover="alert(1)" data-x="`;
  const out = utils.escapeAttr(payload);
  assert.equal(out.includes('"'), false);
  assert.match(out, /&quot;/);
});

test('injectCitationChips escapes source titles and refuses unsafe URLs', async () => {
  const window = await makeWindow();
  const utils = (
    window as unknown as {
      HLabsUtils: Record<string, (...args: unknown[]) => unknown>;
    }
  ).HLabsUtils;
  const inject = utils.injectCitationChips as (html: string, sources: unknown) => string;

  // Source title is attacker-controlled (search results) — must be escaped.
  const withEvilTitle = inject('see [1]', [
    { title: '<img src=x onerror=alert(1)>', url: 'https://ok.example/a' },
  ]) as string;
  assert.match(withEvilTitle, /class="cite-chip"/);
  assert.doesNotMatch(withEvilTitle, /<img/);
  assert.match(withEvilTitle, /&lt;img/);

  // javascript: source URL → chip is not injected at all.
  const withEvilUrl = inject('see [1]', [{ title: 'ok', url: 'javascript:alert(1)' }]) as string;
  assert.equal(withEvilUrl, 'see [1]');

  // Out-of-range and non-numeric markers stay untouched.
  assert.equal(
    inject('cite [5] and [x]', [{ title: 'a', url: 'https://a.example' }]) as string,
    'cite [5] and [x]'
  );
  // Markers inside code are preserved verbatim.
  const code = inject('<pre>arr[1]</pre>', [{ title: 'a', url: 'https://a.example' }]) as string;
  assert.match(code, /arr\[1\]/);
  assert.doesNotMatch(code, /cite-chip/);
});

test('full chain: marked → DOMPurify output contains no live payload for mixed attack markdown', async () => {
  const window = await makeWindow();
  const utils = (
    window as unknown as { HLabsUtils: Record<string, (...args: unknown[]) => unknown> }
  ).HLabsUtils;
  const marked = (window as unknown as { marked: { parse: (s: string) => string } }).marked;
  utils.configureMarked();
  const attack = [
    '正常文本 [1] 引用。',
    '',
    '<script>alert(1)</script>',
    '[点击](javascript:alert(2))',
    '![](data:text/html,<script>alert(3)</script>)',
    '```html\n<img src=x onerror=alert(4)>\n```',
    '| a | b |',
    '| --- | --- |',
    '| <svg onload=alert(5)> | x |',
  ].join('\n');
  const clean = utils.sanitizeMarkdownHtml(marked.parse(attack) as string) as string;
  assertStructurallyInert(window as unknown, clean, 'mixed attack markdown');
  // The benign parts (citation marker, code block content) survive.
  assert.match(clean, /\[1\]/);
  assert.match(clean, /onerror=alert\(4\)/); // inside escaped <pre> code text
});

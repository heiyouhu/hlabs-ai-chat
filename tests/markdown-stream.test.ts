import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';

/**
 * Streaming replies used to paint the raw markdown (`**`, `###`) and only
 * parse it on flush. These lock the interim frame to the same renderer.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeRenderer() {
  const dom = new JSDOM('<!doctype html><html><body><div id="out"></div></body></html>', {
    url: 'http://127.0.0.1:3001/',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const read = (file: string) => readFile(path.join(ROOT, file), 'utf-8');
  window.eval(await read('public/js/i18n.js'));
  window.eval(await read('public/js/hlabs-utils.js'));
  window.eval(await read('public/vendor/marked.min.js'));
  window.eval(await read('public/vendor/purify.min.js'));
  window.eval(await read('public/js/markdown-render.js'));
  window.HLabsMarkdownRender.init({
    t: (key: string) => key,
    escapeHtml: window.HLabsUtils.escapeHtml,
    rememberCodeBlock: () => {},
    dom: { messages: window.document.body },
  });
  // Run the throttled frame immediately so the test does not wait on rAF.
  window.requestAnimationFrame = (fn: FrameRequestCallback) => {
    fn(0);
    return 1;
  };
  window.cancelAnimationFrame = () => {};
  const el = window.document.getElementById('out');
  if (!el) throw new Error('fixture #out missing');
  const renderer = window.HLabsMarkdownRender.createThrottledMarkdownRenderer(() => el);
  return { window, el, renderer };
}

test('a streaming frame renders markdown instead of the raw source', async () => {
  const { el, renderer } = await makeRenderer();
  const source = [
    '这张图片展示了一只**布偶猫**。',
    '',
    '### 主体特征',
    '',
    '- **毛色与花纹**：双色',
  ].join('\n');
  renderer.update(source);
  assert.equal(el.querySelector('strong')?.textContent, '布偶猫');
  assert.equal(el.querySelector('h3')?.textContent, '主体特征');
  assert.equal(el.querySelector('li strong')?.textContent, '毛色与花纹');
  assert.equal(el.textContent?.includes('**'), false);
  assert.equal(el.textContent?.includes('###'), false);
  assert.ok(el.querySelector('.stream-caret'));
});

test('flush drops the caret and keeps the parsed markdown', async () => {
  const { el, renderer } = await makeRenderer();
  renderer.update('**done**');
  renderer.flush('**done**');
  assert.equal(el.querySelector('strong')?.textContent, 'done');
  assert.equal(el.querySelector('.stream-caret'), null);
});

test('an unclosed fence does not swallow the prose already written', async () => {
  const { el, renderer } = await makeRenderer();
  renderer.update('先说结论。\n\n```js\nconst x = 1');
  assert.match(el.textContent || '', /先说结论/);
  assert.equal(el.querySelectorAll('pre').length, 1);
  assert.equal((el.querySelector('pre')?.textContent || '').includes('先说结论'), false);
});

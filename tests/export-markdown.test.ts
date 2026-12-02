import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// public/js/export-markdown.js is a node-free browser global
// (window.HLabsExportMarkdown); load it into a vm sandbox like the other
// public/ frontend files.
const sourceUrl = new URL('../public/js/export-markdown.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');

interface Labels {
  you: string;
  assistant: string;
  sources: string;
  searchAnalysis: string;
  thinking: string;
  tokensIn: string;
  tokensOut: string;
  tokensTotal: string;
  images: (n: number) => string;
  empty: string;
  untitled: string;
  noMessages: string;
  exportedAt: string;
  footer: string;
}

interface ExportApi {
  renderConversation(conv: unknown, labels: Labels): string;
  renderMessage(msg: unknown, labels: Labels): string;
  fileName(title: unknown): string;
  formatStamp(ms: unknown): string;
}

function load(): ExportApi {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  // renderConversation stamps from the conversation's own numbers; the sandbox
  // has no Date by default, so hand it the real one like a browser would.
  context.Date = Date;
  vm.createContext(context);
  new vm.Script(source, { filename: sourceUrl.href }).runInContext(context);
  return (context as { HLabsExportMarkdown: ExportApi }).HLabsExportMarkdown;
}

const api = load();

const LABELS: Labels = {
  you: '你',
  assistant: '助手',
  sources: '参考来源',
  searchAnalysis: '检索分析',
  thinking: '思考过程',
  tokensIn: '输入',
  tokensOut: '输出',
  tokensTotal: '合计',
  images: (n) => `含 ${n} 张图片`,
  empty: '（无内容）',
  untitled: '未命名会话',
  noMessages: '这个会话还没有消息。',
  exportedAt: '导出时间',
  footer: '由 HLabs 导出',
};

test('a user turn renders as a heading plus its text', () => {
  const out = api.renderMessage({ role: 'user', content: '你好' }, LABELS);
  assert.equal(out, '## 你\n\n你好');
});

test('an assistant turn keeps its markdown body verbatim', () => {
  // The stored content IS markdown; re-escaping or re-wrapping it would corrupt
  // exactly the structure the reader wants to keep.
  const body = '**粗体**\n\n```js\nconst a = 1;\n```';
  const out = api.renderMessage({ role: 'assistant', content: body }, LABELS);
  assert.ok(out.includes(body), 'the body must survive untouched');
});

test('an empty turn says so instead of emitting a bare heading', () => {
  // A heading with nothing under it reads like a rendering bug in the exported
  // document, not like an empty turn.
  for (const msg of [
    { role: 'assistant', content: '' },
    { role: 'user', content: '   ' },
    { role: 'assistant' },
  ]) {
    const out = api.renderMessage(msg, LABELS);
    assert.ok(out.includes(LABELS.empty), `empty turn must be labelled: ${JSON.stringify(msg)}`);
    assert.ok(!/\n$/.test(out), 'no trailing blank line');
  }
});

test('sources are listed with their ordinal and url', () => {
  const out = api.renderMessage(
    {
      role: 'assistant',
      content: '答案 [1]',
      searchSources: [
        { title: '示例站', url: 'https://example.com/a' },
        { url: 'https://example.com/b' },
      ],
    },
    LABELS
  );
  assert.ok(out.includes(LABELS.sources));
  assert.ok(out.includes('1. **示例站** — https://example.com/a'));
  assert.ok(out.includes('2. https://example.com/b'), 'a title-less source falls back to its url');
});

test('a source whose title equals its url is not printed twice', () => {
  const out = api.renderMessage(
    {
      role: 'assistant',
      content: 'x',
      searchSources: [{ title: 'https://a.test', url: 'https://a.test' }],
    },
    LABELS
  );
  assert.ok(out.includes('- 1. https://a.test'));
  assert.ok(!out.includes('**https://a.test**'));
});

test('thinking and analysis are quoted so they cannot be mistaken for the answer', () => {
  const out = api.renderMessage(
    {
      role: 'assistant',
      content: '正式回答',
      thinking: '第一行\n第二行',
      searchAnalysis: '检索分析内容',
    },
    LABELS
  );
  assert.ok(out.includes('> 第一行\n> 第二行'), 'multi-line thinking stays inside the quote');
  assert.ok(out.includes('> 检索分析内容'));
  const answerAt = out.indexOf('正式回答');
  const thinkAt = out.indexOf(LABELS.thinking);
  assert.ok(answerAt < thinkAt, 'the answer comes before the thinking');
});

test('usage renders only the counters the turn reported', () => {
  const both = api.renderMessage(
    { role: 'assistant', content: 'x', usage: { prompt_tokens: 12, completion_tokens: 34 } },
    LABELS
  );
  assert.ok(both.includes('输入 12 · 输出 34'));

  // camelCase is what some upstreams emit; total-only is what others do.
  const camel = api.renderMessage(
    { role: 'assistant', content: 'x', usage: { promptTokens: 5 } },
    LABELS
  );
  assert.ok(camel.includes('输入 5'));
  assert.ok(!camel.includes('输出'));

  const total = api.renderMessage(
    { role: 'assistant', content: 'x', usage: { total_tokens: 99 } },
    LABELS
  );
  assert.ok(total.includes('合计 99'));

  const none = api.renderMessage({ role: 'assistant', content: 'x', usage: {} }, LABELS);
  assert.ok(!none.includes('合计'));
});

test('a vision turn notes how many pictures the export dropped', () => {
  // The image itself is a blob in the browser store; the text has to admit that
  // something is missing rather than silently present a half turn.
  const out = api.renderMessage(
    { role: 'user', content: '看看这个', images: [{ data: 'x' }, { data: 'y' }] },
    LABELS
  );
  assert.ok(out.includes('含 2 张图片'));
  const single = api.renderMessage({ role: 'user', content: 'x', images: [{ data: 'x' }] }, LABELS);
  assert.ok(single.includes('含 1 张图片'));
  const plain = api.renderMessage({ role: 'user', content: 'x' }, LABELS);
  assert.ok(!plain.includes('图片'));
});

test('a whole conversation keeps turn order and leads with its title', () => {
  const out = api.renderConversation(
    {
      title: '测试会话',
      createdAt: Date.UTC(2026, 8, 19, 8, 12),
      updatedAt: Date.UTC(2026, 8, 19, 9, 30),
      messages: [
        { role: 'user', content: '问题' },
        { role: 'assistant', content: '回答' },
      ],
    },
    LABELS
  );
  assert.ok(out.startsWith('# 测试会话'));
  assert.ok(out.indexOf('## 你') < out.indexOf('## 助手'));
  assert.ok(out.endsWith('\n'), 'a file ends with a newline');
  assert.ok(out.includes(LABELS.footer));
});

test('a conversation without a title falls back to the untitled label', () => {
  for (const conv of [{ messages: [] }, { title: '   ', messages: [] }, {}]) {
    const out = api.renderConversation(conv, LABELS);
    assert.ok(out.startsWith(`# ${LABELS.untitled}`));
  }
});

test('an empty conversation says so rather than exporting just a header', () => {
  const out = api.renderConversation({ title: '空', messages: [] }, LABELS);
  assert.ok(out.includes(LABELS.noMessages));
});

test('a malformed conversation never throws', () => {
  // Restored backups and peer-synced rows are external input; an export that
  // throws leaves the user with no way to get their own text out.
  for (const bad of [
    null,
    undefined,
    42,
    'x',
    { messages: 'not-an-array' },
    { messages: [null, 7] },
  ]) {
    assert.doesNotThrow(() => api.renderConversation(bad, LABELS));
  }
  for (const bad of [null, undefined, 42, 'x']) {
    assert.doesNotThrow(() => api.renderMessage(bad, LABELS));
  }
});

test('the timestamp line is omitted when the conversation has no clock', () => {
  const out = api.renderConversation({ title: 't', messages: [] }, LABELS);
  assert.ok(!out.includes(LABELS.exportedAt));
  const stamped = api.renderConversation(
    { title: 't', createdAt: Date.UTC(2026, 8, 19, 8, 12), messages: [] },
    LABELS
  );
  assert.ok(stamped.includes(LABELS.exportedAt));
  // A created-without-updated conversation shows one stamp, not a range.
  assert.ok(!stamped.includes('→'));
});

test('fileName strips path-hostile characters and keeps a usable name', () => {
  assert.equal(api.fileName('My Chat'), 'My-Chat.md');
  assert.equal(api.fileName('a/b:c*d?e"f<g>h|i'), 'abcdefghi.md');
  assert.equal(api.fileName(''), 'conversation.md');
  assert.equal(api.fileName(null), 'conversation.md');
  assert.equal(api.fileName('x'.repeat(200)).length, 63); // 60 chars + '.md'
});

test('formatStamp is local time and survives junk', () => {
  assert.match(api.formatStamp(Date.UTC(2026, 8, 19, 8, 12)), /^2026-09-19 \d{2}:\d{2}$/);
  assert.equal(api.formatStamp('not-a-number'), '');
  assert.equal(api.formatStamp(NaN), '');
});

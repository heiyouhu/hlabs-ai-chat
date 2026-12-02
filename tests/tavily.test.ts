import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import { isSearchConfigured, searchWeb } from '../src/providers/tavily.js';

// searchWeb short-circuits when no key is configured, so these cases used to
// pass only because a developer's local `.env` supplied TAVILY_API_KEY — they
// failed in CI, which has no `.env`. Pin the key explicitly instead.
config.tavilyApiKey = 'test-tavily-key';

const ORIGINAL_FETCH = globalThis.fetch;

function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = impl as typeof fetch;
}

function restoreFetch(): void {
  globalThis.fetch = ORIGINAL_FETCH;
}

test('searchWeb sends Tavily request and normalizes results', async () => {
  // const object instead of `let ... | null`: TS narrows closure-assigned
  // lets back to null at the read site.
  const captured: { url?: string; body?: Record<string, unknown> } = {};
  mockFetch(async (url, init) => {
    captured.url = String(url);
    captured.body = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        answer: '答案摘要',
        results: [
          {
            title: 'T'.repeat(600),
            url: 'U'.repeat(2500),
            content: 'C'.repeat(6000),
            published_date: '2026-08-13T00:00:00.000Z',
          },
        ],
      }),
      { status: 200 }
    );
  });
  try {
    const res = await searchWeb('grok 最新模型');
    assert.equal(captured?.url, 'https://api.tavily.com/search');
    const sentBody = captured?.body ?? {};
    assert.equal(sentBody.query, 'grok 最新模型');
    assert.equal(sentBody.search_depth, 'advanced');
    assert.equal(sentBody.max_results, 5);
    assert.equal(sentBody.include_answer, true);
    assert.equal(res.answer, '答案摘要');
    assert.equal(res.results.length, 1);
    // 字段截断：title 500 / url 2000 / content 5000
    assert.equal(res.results[0].title.length, 500);
    assert.equal(res.results[0].url.length, 2000);
    assert.equal(res.results[0].content.length, 5000);
    assert.equal(res.results[0].publishedDate, '2026-08-13T00:00:00.000Z');
  } finally {
    restoreFetch();
  }
});

test('searchWeb rejects redirects (防凭据经重定向外泄)', async () => {
  mockFetch(
    async () => new Response('', { status: 302, headers: { location: 'https://evil.test' } })
  );
  try {
    await assert.rejects(() => searchWeb('q'), /重定向不被允许/);
  } finally {
    restoreFetch();
  }
});

test('searchWeb surfaces API errors with body text', async () => {
  mockFetch(async () => new Response('rate limited', { status: 429 }));
  try {
    await assert.rejects(() => searchWeb('q'), /Tavily API error \(429\): rate limited/);
  } finally {
    restoreFetch();
  }
});

test('searchWeb tolerates missing optional fields', async () => {
  mockFetch(
    async () =>
      new Response(
        JSON.stringify({ answer: null, results: [{ title: 'x', url: 'y', content: 'z' }] }),
        {
          status: 200,
        }
      )
  );
  try {
    const res = await searchWeb('q');
    assert.equal(res.answer, null);
    assert.equal(res.results[0].publishedDate, undefined);
  } finally {
    restoreFetch();
  }
});

test('searchWeb prefers the per-request key from settings over the server env', async () => {
  const captured: { body?: Record<string, unknown> } = {};
  mockFetch(async (_url, init) => {
    captured.body = JSON.parse(String(init?.body || '{}'));
    return new Response(JSON.stringify({ answer: null, results: [] }), { status: 200 });
  });
  const serverKey = config.tavilyApiKey;
  try {
    const res = await searchWeb('设置面板密钥', undefined, 'tvly-from-settings');
    assert.equal(captured.body?.api_key, 'tvly-from-settings');
    assert.equal(res.answer, null);
  } finally {
    config.tavilyApiKey = serverKey;
    restoreFetch();
  }
});

test('isSearchConfigured/searchWeb honour a per-request key when env is empty', async () => {
  const captured: { calls: number; body?: Record<string, unknown> } = { calls: 0 };
  mockFetch(async (_url, init) => {
    captured.calls += 1;
    captured.body = JSON.parse(String(init?.body || '{}'));
    return new Response(JSON.stringify({ answer: null, results: [] }), { status: 200 });
  });
  const serverKey = config.tavilyApiKey;
  try {
    config.tavilyApiKey = '';
    assert.equal(isSearchConfigured(), false);
    assert.equal(isSearchConfigured('tvly-local'), true);
    // 无任何密钥：不发请求，直接返回空结果。
    assert.deepEqual(await searchWeb('q'), { answer: null, results: [] });
    assert.equal(captured.calls, 0);
    // 只有前端密钥时照常检索。
    await searchWeb('q', undefined, 'tvly-local');
    assert.equal(captured.calls, 1);
    assert.equal(captured.body?.api_key, 'tvly-local');
    // 纯空白的前端密钥视为未配置，回退服务器密钥（此处为空）。
    assert.equal(isSearchConfigured('   '), false);
    assert.deepEqual(await searchWeb('q', undefined, '   '), { answer: null, results: [] });
    assert.equal(captured.calls, 1);
  } finally {
    config.tavilyApiKey = serverKey;
    restoreFetch();
  }
});

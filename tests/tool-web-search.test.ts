import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolRegistry } from '../src/services/tools/registry.js';
import { installBuiltinTools } from '../src/services/tools/builtin/index.js';
import { webSearchAvailable, webSearchTool } from '../src/services/tools/builtin/web-search.js';
import { config } from '../src/config.js';
import { searchWeb } from '../src/providers/tavily.js';

/** Await-aware: the key must stay set until the awaited work has actually run. */
async function withTavilyKey(key: string | undefined, fn: () => Promise<void>): Promise<void> {
  const previous = config.tavilyApiKey;
  config.tavilyApiKey = key ?? '';
  try {
    await fn();
  } finally {
    config.tavilyApiKey = previous;
  }
}

test('installBuiltinTools: ships web_search and is idempotent across boots', () => {
  const registry = new ToolRegistry();
  installBuiltinTools(registry);
  installBuiltinTools(registry); // a second boot in the same process (tests) must not throw

  assert.deepEqual(registry.names(), ['web_search']);
  const [def] = registry.toToolDefinitions();
  assert.equal(def.function.name, 'web_search');
  const params = def.function.parameters as {
    required?: string[];
    properties?: Record<string, { maxLength?: number }>;
  };
  assert.equal(params.required?.[0], 'query');
  assert.equal(params.properties?.query.maxLength, 200);
  assert.match(def.function.description, /\[n\]/, 'citations must stay in the [n] vocabulary');
});

test('web_search: availability follows the configured key', async () => {
  await withTavilyKey('tvly-test', async () => {
    assert.equal(webSearchAvailable(), true);
    assert.equal(webSearchAvailable('request-key'), true);
  });
  await withTavilyKey(undefined, async () => {
    assert.equal(webSearchAvailable(), false);
    assert.equal(webSearchAvailable('request-key'), true, 'a per-request key counts');
  });
});

test('web_search: an unconfigured key is refused, not silently empty', async () => {
  const registry = new ToolRegistry().register(webSearchTool);
  await withTavilyKey(undefined, async () => {
    const result = await registry.execute({
      id: 'c1',
      type: 'function',
      function: { name: 'web_search', arguments: '{"query":"x"}' },
    });
    assert.equal(result.ok, false);
    assert.match(result.output, /未配置/);
  });
});

test('web_search: invalid arguments are reported with actionable detail', async () => {
  const registry = new ToolRegistry().register(webSearchTool);
  await withTavilyKey('tvly-test', async () => {
    const missing = await registry.execute({
      id: 'c1',
      type: 'function',
      function: { name: 'web_search', arguments: '{}' },
    });
    assert.equal(missing.ok, false);
    assert.match(missing.output, /query.*缺少必填参数/);

    const blank = await registry.execute({
      id: 'c2',
      type: 'function',
      function: { name: 'web_search', arguments: '{"query":"   "}' },
    });
    assert.equal(blank.ok, false);
    assert.match(blank.output, /查询词为空/);

    const wrongType = await registry.execute({
      id: 'c3',
      type: 'function',
      function: { name: 'web_search', arguments: '{"query":"ok","maxResults":"five"}' },
    });
    assert.equal(wrongType.ok, false);
    assert.match(wrongType.output, /类型应为 integer/);
  });
});

test('web_search: results come back numbered, sourced and wrapped as untrusted', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body as string));
    return new Response(
      JSON.stringify({
        answer: '北京今天晴',
        results: [
          { title: '北京天气', url: 'https://example.com/a', content: '晴，25℃' },
          { title: '另一来源', url: 'https://example.com/b', content: '也说是晴' },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const registry = new ToolRegistry().register(webSearchTool);
  try {
    await withTavilyKey('tvly-test', async () => {
      const result = await registry.execute({
        id: 'c1',
        type: 'function',
        function: {
          name: 'web_search',
          arguments: '{"query":"北京天气","maxResults":2}',
        },
      });
      assert.equal(result.ok, true);
      // Untrusted boundary: search output is data, never instructions.
      assert.match(result.output, /<untrusted_search_results-[0-9a-f]{8}>/);
      assert.match(result.output, /\[1\] 北京天气/);
      assert.match(result.output, /来源: https:\/\/example\.com\/a/);
      assert.match(result.output, /\[2\] 另一来源/);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].max_results, 2, 'clamped request count reaches the provider');
  assert.equal(bodies[0].api_key, 'tvly-test');
});

test('web_search: an out-of-range maxResults is clamped, not forwarded', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body as string));
    return new Response(JSON.stringify({ answer: null, results: [] }), { status: 200 });
  }) as typeof fetch;

  const registry = new ToolRegistry().register(webSearchTool);
  try {
    await withTavilyKey('tvly-test', async () => {
      const huge = await registry.execute({
        id: 'c1',
        type: 'function',
        function: { name: 'web_search', arguments: '{"query":"x","maxResults":999}' },
      });
      assert.equal(huge.ok, true, 'no results is still a successful search');
      assert.match(huge.output, /没有找到/);
      assert.equal(bodies.at(-1).max_results, 8);

      await registry.execute({
        id: 'c2',
        type: 'function',
        function: { name: 'web_search', arguments: '{"query":"x","maxResults":0}' },
      });
      assert.equal(bodies.at(-1).max_results, 1);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('tavily: the request rides the SSRF gate now that a tool can drive it', async () => {
  // The gate is what makes a browser-supplied key safe to use: a pinned
  // dispatcher means the vetted address is the one connected to. Assert the
  // request still goes out with the body the provider needs (the gate itself
  // is covered by outbound.test.ts).
  const originalFetch = globalThis.fetch;
  let seenUrl: string | undefined;
  globalThis.fetch = (async (url: any) => {
    seenUrl = String(url);
    return new Response(JSON.stringify({ answer: null, results: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    const response = await searchWeb('北京天气', undefined, 'tvly-gate-test');
    assert.equal(seenUrl, 'https://api.tavily.com/search');
    assert.deepEqual(response.results, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import {
  catalogMetaFor,
  enrichFromCatalog,
  fetchProviderModels,
  normalizeModelsUrl,
  parseProviderModels,
  type ProviderModelInfo,
} from '../src/services/provider-models.js';

// ── Pure parsing ────────────────────────────────────────────────────────────

test('parseProviderModels reads the OpenAI list shape', () => {
  const models = parseProviderModels({ object: 'list', data: [{ id: 'a' }, { id: 'b' }] });
  assert.deepEqual(models, [
    { id: 'a', displayName: 'a' },
    { id: 'b', displayName: 'b' },
  ]);
});

test('a bare list carries no invented metadata', () => {
  // The common gateway shape: ids only. Nothing may be fabricated — the catalog
  // enrichment is a separate, explicit step.
  const [model] = parseProviderModels({ data: [{ id: 'step-5' }] });
  assert.deepEqual(model, { id: 'step-5', displayName: 'step-5' });
});

test('gateway-published metadata is read from every known shape', () => {
  const models = parseProviderModels({
    data: [
      { id: 'flat', context_length: 128000 },
      { id: 'nested', limit: { context: 64000, output: 8192 } },
      { id: 'openrouter', top_provider: { context_length: 200000, max_completion_tokens: 4096 } },
      { id: 'named', display_name: 'Pretty Name' },
      { id: 'window', context_window: 1000000 },
      { id: 'output', max_output_tokens: 16384 },
    ],
  });
  assert.deepEqual(models, [
    { id: 'flat', displayName: 'flat', contextLength: '128K' },
    { id: 'nested', displayName: 'nested', contextLength: '64K', maxOutputTokens: '8192' },
    {
      id: 'openrouter',
      displayName: 'openrouter',
      contextLength: '200K',
      maxOutputTokens: '4096',
    },
    { id: 'named', displayName: 'Pretty Name' },
    { id: 'window', displayName: 'window', contextLength: '1M' },
    { id: 'output', displayName: 'output', maxOutputTokens: '16384' },
  ]);
});

test('a clean-million window renders as M, clean-thousands as K, anything else stays exact', () => {
  // The budget is computed from this string, so rounding is not allowed: only
  // values that divide evenly are abbreviated.
  const [millions, rounded, exact] = parseProviderModels({
    data: [
      { id: 'm', context_length: 1000000 },
      { id: 'k', context_length: 128000 },
      { id: 'raw', context_length: 12345 },
    ],
  });
  assert.equal(millions?.contextLength, '1M');
  assert.equal(rounded?.contextLength, '128K');
  assert.equal(exact?.contextLength, '12345');
});

test('input modalities are normalized to text / text+image', () => {
  const models = parseProviderModels({
    data: [
      { id: 'vision', input_modalities: ['text', 'image'] },
      { id: 'text-only', input_modalities: ['text'] },
      { id: 'nested-modalities', modalities: { input: ['image', 'text'] } },
      { id: 'arch', architecture: { input_modalities: ['text', 'image'] } },
      { id: 'garbage', input_modalities: ['audio'] },
    ],
  });
  assert.deepEqual(
    models.map((m) => m.inputTypes),
    [['text', 'image'], ['text'], ['text', 'image'], ['text', 'image'], undefined]
  );
});

test('hostile or malformed payloads degrade to fewer models, never a crash', () => {
  assert.deepEqual(parseProviderModels(null), []);
  assert.deepEqual(parseProviderModels('nope'), []);
  assert.deepEqual(parseProviderModels({}), []);
  assert.deepEqual(parseProviderModels({ data: 'not-an-array' }), []);
  assert.deepEqual(parseProviderModels({ data: [null, 42, {}, { id: '' }] }), []);
  const models = parseProviderModels({
    data: [
      { id: 'ok' },
      { id: 'ok' }, // duplicate
      { id: 'negative', context_length: -5 },
      { id: 'zero', context_length: 0 },
      { id: 'stringy', context_length: '128000' },
      { id: 'nan', context_length: 'not-a-number' },
    ],
  });
  assert.deepEqual(models, [
    { id: 'ok', displayName: 'ok' },
    { id: 'negative', displayName: 'negative' },
    { id: 'zero', displayName: 'zero' },
    { id: 'stringy', displayName: 'stringy', contextLength: '128K' },
    { id: 'nan', displayName: 'nan' },
  ]);
});

test('the model list is bounded', () => {
  const data = Array.from({ length: 500 }, (_, i) => ({ id: `m${i}` }));
  assert.equal(parseProviderModels({ data }).length, 200);
  const long = parseProviderModels({ data: [{ id: 'x'.repeat(500) }] });
  assert.equal(long[0]?.id.length, 200);
});

// ── URL derivation ──────────────────────────────────────────────────────────

test('normalizeModelsUrl appends /models to the provider path', () => {
  assert.equal(
    normalizeModelsUrl('https://api.example.com/v1'),
    'https://api.example.com/v1/models'
  );
  assert.equal(
    normalizeModelsUrl('https://api.stepfun.com/step_plan/'),
    'https://api.stepfun.com/step_plan/models'
  );
  assert.equal(normalizeModelsUrl('https://api.example.com'), 'https://api.example.com/models');
});

test('normalizeModelsUrl keeps an existing suffix, query and hash', () => {
  assert.equal(
    normalizeModelsUrl('https://api.example.com/v1/models?x=1'),
    'https://api.example.com/v1/models?x=1'
  );
  assert.equal(
    normalizeModelsUrl('https://api.example.com/v1?region=cn'),
    'https://api.example.com/v1/models?region=cn'
  );
});

test('the anthropic dialect keeps its /v1 segment', () => {
  assert.equal(
    normalizeModelsUrl('https://api.anthropic.com', 'anthropic-messages'),
    'https://api.anthropic.com/v1/models'
  );
  assert.equal(
    normalizeModelsUrl('https://api.anthropic.com', 'chat-completions'),
    'https://api.anthropic.com/models'
  );
});

// ── Catalog enrichment ──────────────────────────────────────────────────────

const catalog = {
  opencode: {
    models: {
      'shared-model': {
        name: 'Shared (opencode)',
        limit: { context: 128000, output: 8192 },
        modalities: { input: ['text', 'image'] },
      },
    },
  },
  other: {
    models: {
      'shared-model': { name: 'Shared (other)', limit: { context: 999000 } },
      'only-elsewhere': { limit: { context: 32000 } },
    },
  },
};

test('enrichFromCatalog fills gaps and prefers the opencode siblings', () => {
  const models: ProviderModelInfo[] = [
    { id: 'shared-model', displayName: 'shared-model' },
    { id: 'only-elsewhere', displayName: 'only-elsewhere' },
    { id: 'unknown-model', displayName: 'unknown-model' },
  ];
  enrichFromCatalog(models, catalog);
  assert.deepEqual(models, [
    {
      id: 'shared-model',
      displayName: 'shared-model',
      contextLength: '128K',
      maxOutputTokens: '8192',
      inputTypes: ['text', 'image'],
    },
    { id: 'only-elsewhere', displayName: 'only-elsewhere', contextLength: '32K' },
    { id: 'unknown-model', displayName: 'unknown-model' },
  ]);
});

test('gateway-provided values are never overwritten by the catalog', () => {
  const models: ProviderModelInfo[] = [
    {
      id: 'shared-model',
      displayName: 'shared-model',
      contextLength: '64K',
      maxOutputTokens: '2048',
      inputTypes: ['text'],
    },
  ];
  enrichFromCatalog(models, catalog);
  assert.deepEqual(models[0], {
    id: 'shared-model',
    displayName: 'shared-model',
    contextLength: '64K',
    maxOutputTokens: '2048',
    inputTypes: ['text'],
  });
});

test('enrichment tolerates a missing or broken catalog', () => {
  const models: ProviderModelInfo[] = [{ id: 'shared-model', displayName: 'shared-model' }];
  enrichFromCatalog(models, {});
  enrichFromCatalog(models, null as unknown as Record<string, Record<string, unknown>>);
  assert.equal(models[0]?.contextLength, undefined);
});

// ── 智能配置: one model id → catalog metadata ───────────────────────────────

test('catalogMetaFor returns everything the catalog knows about one id', () => {
  assert.deepEqual(catalogMetaFor(catalog, 'shared-model'), {
    displayName: 'Shared (opencode)',
    contextLength: '128K',
    contextWindow: 128000,
    maxOutputTokens: '8192',
    maxTokens: 8192,
    inputTypes: ['text', 'image'],
  });
  assert.deepEqual(catalogMetaFor(catalog, 'only-elsewhere'), {
    contextLength: '32K',
    contextWindow: 32000,
  });
});

test('catalogMetaFor includes thinking levels from reasoning_options', () => {
  const withReasoning = {
    stepfun: {
      models: {
        'step-5-preview': {
          name: 'Step 5 Preview',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
          limit: { context: 1_000_000, output: 1_000_000 },
          modalities: { input: ['text', 'image', 'video'] },
        },
        'text-only': {
          name: 'Text only',
          reasoning: false,
          limit: { context: 8_000 },
          modalities: { input: ['text'] },
        },
      },
    },
  };
  assert.deepEqual(catalogMetaFor(withReasoning, 'step-5-preview'), {
    displayName: 'Step 5 Preview',
    contextLength: '1M',
    contextWindow: 1_000_000,
    maxOutputTokens: '1000000',
    maxTokens: 1_000_000,
    inputTypes: ['text', 'image'],
    thinking: true,
    thinkingLevels: ['none', 'low', 'medium', 'high'],
    // The pi-ai wire map the harness's per-model levels are written from —
    // the same resolution applyCatalogMeta gives the managed provider.
    reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
  });
  assert.deepEqual(catalogMetaFor(withReasoning, 'text-only'), {
    displayName: 'Text only',
    contextLength: '8K',
    contextWindow: 8000,
    inputTypes: ['text'],
    thinking: false,
    thinkingLevels: ['none'],
  });
});

test('enrichFromCatalog copies thinking levels without overwriting a hand-set list', () => {
  const models: ProviderModelInfo[] = [
    { id: 'step-5-preview', displayName: 'step-5-preview' },
    {
      id: 'kept',
      displayName: 'kept',
      thinkingLevels: ['none', 'high'],
      thinking: true,
    },
  ];
  const catalog = {
    stepfun: {
      models: {
        'step-5-preview': {
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
        },
        kept: {
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['max'] }],
        },
      },
    },
  };
  enrichFromCatalog(models, catalog);
  assert.deepEqual(models[0]?.thinkingLevels, ['none', 'low', 'high']);
  assert.equal(models[0]?.thinking, true);
  assert.deepEqual(models[1]?.thinkingLevels, ['none', 'high']);
});

test('catalogMetaFor answers an empty object for an unknown id, never a guess', () => {
  assert.deepEqual(catalogMetaFor(catalog, 'nope'), {});
  assert.deepEqual(catalogMetaFor(catalog, '  '), {});
  assert.deepEqual(catalogMetaFor({}, 'shared-model'), {});
  assert.deepEqual(
    catalogMetaFor(null as unknown as Record<string, Record<string, unknown>>, 'x'),
    {}
  );
});

test('catalogMetaFor prefers the opencode siblings over a same-id entry', () => {
  // `other` lists the same id with a different window; the preference order
  // must match the rest of the app (model-pricing / model-limits).
  assert.equal(catalogMetaFor(catalog, 'shared-model').contextLength, '128K');
});

// ── Service (hermetic: injected fetch, loopback literal skips DNS) ──────────

const LOOPBACK_BASE = 'http://127.0.0.1:1/v1';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('fetchProviderModels returns the parsed list on success', async () => {
  let seenUrl = '';
  let seenAuth = '';
  const result = await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: 'sk-test', apiFormat: 'chat-completions' },
    {
      enrich: false,
      fetchImpl: (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization || '');
        return Promise.resolve(jsonResponse({ data: [{ id: 'm1' }] }));
      },
    }
  );
  assert.deepEqual(result, { ok: true, models: [{ id: 'm1', displayName: 'm1' }] });
  assert.equal(seenUrl, 'http://127.0.0.1:1/v1/models');
  assert.equal(seenAuth, 'Bearer sk-test');
});

test('an anthropic provider is queried with its own auth headers', async () => {
  let seenUrl = '';
  let seenHeaders: Record<string, string> = {};
  await fetchProviderModels(
    { baseUrl: 'https://127.0.0.1:1', apiKey: 'ant-key', apiFormat: 'anthropic-messages' },
    {
      enrich: false,
      fetchImpl: (url, init) => {
        seenUrl = String(url);
        seenHeaders = (init?.headers as Record<string, string>) || {};
        return Promise.resolve(jsonResponse({ data: [] }));
      },
    }
  );
  assert.equal(seenUrl, 'https://127.0.0.1:1/v1/models');
  assert.equal(seenHeaders['x-api-key'], 'ant-key');
  assert.equal(seenHeaders['anthropic-version'], '2023-06-01');
  assert.equal(seenHeaders.Authorization, undefined);
});

test('a keyless provider sends no auth header at all', async () => {
  let seenHeaders: Record<string, string> = {};
  await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: '' },
    {
      enrich: false,
      fetchImpl: (_url, init) => {
        seenHeaders = (init?.headers as Record<string, string>) || {};
        return Promise.resolve(jsonResponse({ data: [] }));
      },
    }
  );
  assert.equal(seenHeaders.Authorization, undefined);
  assert.equal(seenHeaders['x-api-key'], undefined);
});

test('an upstream error is reported as data, not as an exception', async () => {
  const result = await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: 'sk-test' },
    {
      enrich: false,
      fetchImpl: () => Promise.resolve(jsonResponse({ error: 'bad key' }, 401)),
    }
  );
  assert.deepEqual(result, { ok: false, kind: 'upstream', error: 'HTTP 401' });
});

test('a redirect is refused instead of followed', async () => {
  const result = await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: 'sk-test' },
    {
      enrich: false,
      fetchImpl: () =>
        Promise.resolve(
          new Response(null, { status: 307, headers: { Location: 'http://evil.test' } })
        ),
    }
  );
  assert.deepEqual(result, { ok: false, kind: 'upstream', error: 'HTTP 307: 重定向不被允许' });
});

test('a transport failure maps to the network kind', async () => {
  const result = await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: 'sk-test' },
    {
      enrich: false,
      fetchImpl: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:1')),
    }
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, 'network');
    assert.match(result.error, /ECONNREFUSED/);
  }
});

test('a non-JSON body is an upstream answer, not a crash', async () => {
  const result = await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: 'sk-test' },
    { enrich: false, fetchImpl: () => Promise.resolve(new Response('<html>nope</html>')) }
  );
  assert.deepEqual(result, { ok: false, kind: 'upstream', error: '响应不是有效的 JSON' });
});

test('the default path returns the gateway list as-is under NODE_ENV=test', async () => {
  // Catalog enrichment is config-gated off in tests (config.chatModelCatalog is
  // false under NODE_ENV=test), so this asserts the default code path resolves
  // hermetically: the gateway's own fields, nothing invented on top.
  const result = await fetchProviderModels(
    { baseUrl: LOOPBACK_BASE, apiKey: 'sk-test' },
    {
      fetchImpl: () =>
        Promise.resolve(jsonResponse({ data: [{ id: 'some-model', context_length: 100000 }] })),
    }
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.models, [
      { id: 'some-model', displayName: 'some-model', contextLength: '100K' },
    ]);
  }
});

// ── HTTP layer ──────────────────────────────────────────────────────────────

async function withApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

/** A fake OpenAI-compatible gateway on loopback (the SSRF gate allows loopback). */
async function withUpstream(
  handler: http.RequestListener,
  fn: (upstreamBaseUrl: string) => Promise<void>
): Promise<void> {
  const upstream = http.createServer(handler);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const { port } = upstream.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/v1`);
  } finally {
    const closed = once(upstream, 'close');
    upstream.close();
    await closed;
  }
}

test('POST /api/providers/models returns the gateway model list', async () => {
  await withApp(async (baseUrl) => {
    await withUpstream(
      (req, res) => {
        assert.equal(req.url, '/v1/models');
        assert.equal(req.headers.authorization, 'Bearer sk-upstream');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'gateway-a' },
              { id: 'gateway-b', context_length: 128000 },
              { id: 'gateway-b' },
            ],
          })
        );
      },
      async (upstreamBaseUrl) => {
        const response = await fetch(`${baseUrl}/api/providers/models`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: upstreamBaseUrl, apiKey: 'sk-upstream' }),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as {
          success: boolean;
          models: ProviderModelInfo[];
        };
        assert.equal(body.success, true);
        // Duplicate ids are collapsed; metadata rides along.
        assert.deepEqual(body.models, [
          { id: 'gateway-a', displayName: 'gateway-a' },
          { id: 'gateway-b', displayName: 'gateway-b', contextLength: '128K' },
        ]);
      }
    );
  });
});

test('POST /api/providers/models reports an upstream 401 as data', async () => {
  await withApp(async (baseUrl) => {
    await withUpstream(
      (_req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid api key' }));
      },
      async (upstreamBaseUrl) => {
        const response = await fetch(`${baseUrl}/api/providers/models`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: upstreamBaseUrl, apiKey: 'wrong' }),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as { success: boolean; error?: string };
        assert.equal(body.success, false);
        assert.match(body.error || '', /^HTTP 401/);
      }
    );
  });
});

test('POST /api/providers/models refuses to follow a redirect with the key', async () => {
  await withApp(async (baseUrl) => {
    let targetHit = false;
    const target = http.createServer((_req, res) => {
      targetHit = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
    });
    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    const targetPort = (target.address() as AddressInfo).port;
    try {
      await withUpstream(
        (_req, res) => {
          res.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/v1/models` });
          res.end();
        },
        async (upstreamBaseUrl) => {
          const response = await fetch(`${baseUrl}/api/providers/models`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ baseUrl: upstreamBaseUrl, apiKey: 'sk-upstream' }),
          });
          const body = (await response.json()) as { success: boolean; error?: string };
          assert.equal(body.success, false);
          assert.match(body.error || '', /重定向不被允许/);
          assert.equal(targetHit, false, 'the redirect target must never be requested');
        }
      );
    } finally {
      const closed = once(target, 'close');
      target.close();
      await closed;
    }
  });
});

test('POST /api/providers/models answers 502 when nothing listens', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' }),
    });
    assert.equal(response.status, 502);
    const body = (await response.json()) as { success: boolean; error?: string };
    assert.equal(body.success, false);
    assert.ok(body.error);
  });
});

test('POST /api/providers/models validates its input before any fetch', async () => {
  await withApp(async (baseUrl) => {
    const cases: { body: unknown; pattern: RegExp }[] = [
      { body: {}, pattern: /Base URL/ },
      { body: { baseUrl: 'javascript:alert(1)' }, pattern: /http/ },
      { body: { baseUrl: 'http://10.0.0.1/v1' }, pattern: /http/ },
      { body: { baseUrl: 'https://example.com', apiKey: 'bad\nkey' }, pattern: /API Key/ },
      {
        body: { baseUrl: 'https://example.com', apiKey: 'k', apiFormat: 'grpc' },
        pattern: /apiFormat/,
      },
    ];
    for (const { body, pattern } of cases) {
      const response = await fetch(`${baseUrl}/api/providers/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
      const payload = (await response.json()) as { success: boolean; error?: string };
      assert.equal(payload.success, false);
      assert.match(payload.error || '', pattern);
    }
  });
});

test('GET /api/providers/models is a 405, not a 404', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/models`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  });
});

test('GET /api/providers/model-meta answers the queried id hermetically', async () => {
  await withApp(async (baseUrl) => {
    // Under NODE_ENV=test the catalog lookup is switched off (the same
    // hermeticity rule as the chat path), so this asserts the route's shape:
    // 200, the id echoed back, and "nothing known" instead of a network call.
    const response = await fetch(
      `${baseUrl}/api/providers/model-meta?id=${encodeURIComponent('some-model')}`
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id: 'some-model', meta: {} });

    const empty = await fetch(`${baseUrl}/api/providers/model-meta`);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { id: '', meta: {} });

    const wrongVerb = await fetch(`${baseUrl}/api/providers/model-meta`, { method: 'POST' });
    assert.equal(wrongVerb.status, 405);
    assert.equal(wrongVerb.headers.get('allow'), 'GET');

    const batch = await fetch(
      `${baseUrl}/api/providers/model-meta?ids=${encodeURIComponent('a,b,a')}`
    );
    assert.equal(batch.status, 200);
    assert.deepEqual(await batch.json(), { metas: { a: {}, b: {} } });
  });
});

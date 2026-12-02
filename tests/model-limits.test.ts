import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractModelLimits,
  resolveContextWindow,
  _resetContextWindowCache,
} from '../src/services/model-limits.js';
import { _resetModelCatalogCache } from '../src/services/dsh.js';
import { _test as outboundTest } from '../src/utils/outbound.js';

// Minimal stand-in for the models.dev catalog shape:
const catalog = {
  opencode: {
    models: {
      'deepseek-v4.1-flash': { limit: { context: 128_000, output: 16_384 } },
      'no-limit-block': { name: 'no limits published' },
    },
  },
  other: {
    models: {
      'only-elsewhere': { limit: { context: 32_768 } },
      // Same id, different window: the caller's provider wins.
      'deepseek-v4.1-flash': { limit: { context: 64_000 } },
      // Strings are what a JSON catalog with loose typing would give us.
      stringified: { limit: { context: '65536', output: '8192' } },
      garbage: { limit: { context: 'not-a-number', output: null } },
      zero: { limit: { context: 0, output: -1 } },
    },
  },
};

test('extractModelLimits reads the context window from the catalog', () => {
  assert.deepEqual(extractModelLimits(catalog, 'deepseek-v4.1-flash'), {
    context: 128_000,
    output: 16_384,
  });
});

test("the caller's provider entry is preferred over the global scan", () => {
  assert.deepEqual(extractModelLimits(catalog, 'deepseek-v4.1-flash', 'other'), {
    context: 64_000,
  });
  // An unknown provider id falls back to the preference order, not to nothing.
  assert.deepEqual(extractModelLimits(catalog, 'deepseek-v4.1-flash', 'nope'), {
    context: 128_000,
    output: 16_384,
  });
});

test('numeric strings are accepted and unusable limits are dropped', () => {
  assert.deepEqual(extractModelLimits(catalog, 'stringified'), { context: 65_536, output: 8_192 });
  // Non-numeric / zero / negative limits are "unknown", never 0.
  assert.equal(extractModelLimits(catalog, 'garbage'), undefined);
  assert.equal(extractModelLimits(catalog, 'zero'), undefined);
  assert.equal(extractModelLimits(catalog, 'no-limit-block'), undefined);
  assert.equal(extractModelLimits(catalog, 'not-in-catalog'), undefined);
});

test('malformed input returns undefined instead of throwing', () => {
  assert.equal(extractModelLimits(catalog, ''), undefined);
  assert.equal(extractModelLimits(catalog, '   '), undefined);
  assert.equal(extractModelLimits(catalog, undefined as unknown as string), undefined);
  assert.equal(extractModelLimits(null as unknown as typeof catalog, 'x'), undefined);
  assert.equal(
    extractModelLimits({ broken: 'not-an-object' } as unknown as typeof catalog, 'x'),
    undefined
  );
});

test('resolveContextWindow trusts the client value without touching the network', async () => {
  _resetContextWindowCache();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('must not fetch when the client supplied a window');
  }) as unknown as typeof fetch;
  try {
    assert.equal(
      await resolveContextWindow({ model: 'm', requested: 65_536, allowCatalog: true }),
      65_536
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('resolveContextWindow falls back to undefined when the catalog is disallowed', async () => {
  _resetContextWindowCache();
  // The test environment disables the catalog; nothing here may reach the net.
  assert.equal(await resolveContextWindow({ model: 'm', allowCatalog: false }), undefined);
  assert.equal(await resolveContextWindow({ model: '', allowCatalog: true }), undefined);
});

test('resolveContextWindow reads the window from the catalog when allowed', async () => {
  _resetContextWindowCache();
  _resetModelCatalogCache();
  // The catalog URL is hostname-based, so the SSRF gate resolves DNS first.
  outboundTest.setLookup(async () => ['93.184.216.34']);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (input: unknown) => {
    calls += 1;
    assert.equal(String(input), 'https://models.dev/api.json');
    return new Response(JSON.stringify(catalog), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    const window = await resolveContextWindow({
      model: 'deepseek-v4.1-flash',
      allowCatalog: true,
    });
    assert.equal(window, 128_000);
    assert.equal(calls, 1);
    // Second call is served from the per-model memo, not the network.
    assert.equal(
      await resolveContextWindow({ model: 'deepseek-v4.1-flash', allowCatalog: true }),
      128_000
    );
    assert.equal(calls, 1);
    // "unknown" is memoized too. Dropping the catalog cache proves the memo —
    // not the 6 h catalog cache — is what answers the second lookup.
    assert.equal(await resolveContextWindow({ model: 'ghost', allowCatalog: true }), undefined);
    assert.equal(calls, 1);
    _resetModelCatalogCache();
    assert.equal(await resolveContextWindow({ model: 'ghost', allowCatalog: true }), undefined);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
    _resetContextWindowCache();
    _resetModelCatalogCache();
  }
});

test('resolveContextWindow survives a catalog failure', async () => {
  _resetContextWindowCache();
  _resetModelCatalogCache();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;
  try {
    assert.equal(await resolveContextWindow({ model: 'anything', allowCatalog: true }), undefined);
  } finally {
    globalThis.fetch = original;
    _resetContextWindowCache();
    _resetModelCatalogCache();
  }
});

/**
 * Regression: "unknown" was memoized no matter WHY it was unknown.
 *
 * A single transient outage (timeout, DNS failure, the SSRF gate refusing a
 * fake-IP mirror) pinned the model to `undefined` for the life of the process,
 * so every later turn for a 128 K model was trimmed to the 80 000-char
 * fallback — 239 616 chars, ~3x less. Only a SUCCESSFUL catalog response that
 * genuinely lacks the model may be cached.
 */
test('a catalog outage is not memoized as "model unknown"', async () => {
  _resetContextWindowCache();
  _resetModelCatalogCache();
  outboundTest.setLookup(async () => ['93.184.216.34']);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) throw new Error('network down');
    return new Response(JSON.stringify(catalog), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    // First turn lands during the outage: unknown, and the caller falls back.
    assert.equal(
      await resolveContextWindow({ model: 'deepseek-v4.1-flash', allowCatalog: true }),
      undefined
    );
    // The outage is over. The retry must reach the catalog — a memoized
    // "unknown" from the failed attempt would answer 80 K here forever.
    assert.equal(
      await resolveContextWindow({ model: 'deepseek-v4.1-flash', allowCatalog: true }),
      128_000
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
    _resetContextWindowCache();
    _resetModelCatalogCache();
  }
});

test('a catalog timeout is not memoized as "model unknown" either', async () => {
  _resetContextWindowCache();
  _resetModelCatalogCache();
  outboundTest.setLookup(async () => ['93.184.216.34']);
  const original = globalThis.fetch;
  let calls = 0;
  // The wait timer inside resolveContextWindow is unref'd, so without a ref'd
  // handle of our own the loop would drain before the timeout could fire.
  const keepAlive = setTimeout(() => {}, 5_000);
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      // A request that never answers: the race in resolveContextWindow gives
      // up after CATALOG_WAIT_MS and substitutes an empty catalog.
      return new Promise<Response>(() => {});
    }
    return new Response(JSON.stringify(catalog), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    assert.equal(
      await resolveContextWindow({ model: 'deepseek-v4.1-flash', allowCatalog: true }),
      undefined
    );
    assert.equal(
      await resolveContextWindow({ model: 'deepseek-v4.1-flash', allowCatalog: true }),
      128_000
    );
    assert.equal(calls, 2);
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = original;
    _resetContextWindowCache();
    _resetModelCatalogCache();
  }
});

test('a genuinely unknown model stays cached while the catalog is healthy', async () => {
  _resetContextWindowCache();
  _resetModelCatalogCache();
  outboundTest.setLookup(async () => ['93.184.216.34']);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify(catalog), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    // The catalog answered and does not list this id: that answer is stable
    // enough to memoize, so the ~1 MB document is parsed once per model.
    assert.equal(await resolveContextWindow({ model: 'ghost', allowCatalog: true }), undefined);
    assert.equal(await resolveContextWindow({ model: 'ghost', allowCatalog: true }), undefined);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
    _resetContextWindowCache();
    _resetModelCatalogCache();
  }
});

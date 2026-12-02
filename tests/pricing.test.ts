import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PRICING_MODELS, normalizePricingModels } from '../src/routes/pricing.js';
import { extractModelPrices } from '../src/services/model-pricing.js';

// Minimal stand-in for the models.dev catalog shape:
//   { <providerId>: { models: { <modelId>: { cost: { input, output } } } } }
const catalog = {
  opencode: {
    models: {
      'deepseek-v4.1-flash': { cost: { input: 0.1, output: 0.4 } },
      'priced-string': { cost: { input: '1.5', output: '2.5' } },
      'half-priced': { cost: { input: 1 } },
      uncosted: { name: 'no cost block' },
    },
  },
  other: {
    models: {
      'deepseek-v4.1-flash': { cost: { input: 9, output: 9 } },
      'only-elsewhere': { cost: { input: 3, output: 6 } },
    },
  },
};

test('extractModelPrices reads USD per million tokens from the catalog', () => {
  const prices = extractModelPrices(catalog, ['deepseek-v4.1-flash', 'only-elsewhere']);
  assert.deepEqual(prices['deepseek-v4.1-flash'], { input: 0.1, output: 0.4 });
  assert.deepEqual(prices['only-elsewhere'], { input: 3, output: 6 });
});

test('the caller-supplied provider wins when a model is listed by several', () => {
  const prices = extractModelPrices(catalog, ['deepseek-v4.1-flash'], 'other');
  assert.deepEqual(prices['deepseek-v4.1-flash'], { input: 9, output: 9 });
});

test('a half-known price is treated as unknown, not as free', () => {
  // Under-reporting a cost is worse than showing none: `output` is missing here,
  // so the model must be absent from the result entirely.
  const prices = extractModelPrices(catalog, ['half-priced', 'uncosted', 'nope']);
  assert.deepEqual(prices, {});
});

test('numeric strings are accepted and garbage is ignored', () => {
  assert.deepEqual(extractModelPrices(catalog, ['priced-string'])['priced-string'], {
    input: 1.5,
    output: 2.5,
  });
  const hostile = { p: { models: { m: { cost: { input: -1, output: null } } } } };
  assert.deepEqual(extractModelPrices(hostile, ['m']), {});
});

test('extractModelPrices deduplicates ids and tolerates an empty request', () => {
  assert.deepEqual(extractModelPrices(catalog, []), {});
  assert.deepEqual(extractModelPrices(catalog, ['', '   ']), {});
  const prices = extractModelPrices(catalog, ['only-elsewhere', 'only-elsewhere']);
  assert.equal(Object.keys(prices).length, 1);
});

test('normalizePricingModels bounds the query string', () => {
  assert.deepEqual(normalizePricingModels('a, b ,a'), ['a', 'b']);
  assert.deepEqual(normalizePricingModels(undefined), []);
  assert.deepEqual(normalizePricingModels(''), []);
  // An array query (?models=a&models=b) is not the documented shape → ignored.
  assert.deepEqual(normalizePricingModels(['a', 'b']), []);
  const many = Array.from({ length: 200 }, (_, i) => `m${i}`).join(',');
  assert.equal(normalizePricingModels(many).length, MAX_PRICING_MODELS);
  // An absurdly long id is truncated rather than rejected (the catalog lookup
  // simply will not match it), so the route can never be handed a huge string.
  assert.deepEqual(normalizePricingModels('x'.repeat(500)), ['x'.repeat(120)]);
});

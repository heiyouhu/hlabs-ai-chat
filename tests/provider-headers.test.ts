import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProviderHeaders, providerHeadersForUrl } from '../src/utils/provider-headers.js';

test('parses a host → headers map and drops malformed entries', () => {
  const parsed = parseProviderHeaders(
    JSON.stringify({
      'opencode.ai': {
        'x-opencode-session': 'session-1',
        'x-custom': 'ok',
      },
      'Mock.Test.': { 'X-One': '1' },
      'bad host': { 'X-Two': '2' },
      'empty.test': {},
      'array.test': ['nope'],
      'crlf.test': { 'X-Bad': 'line\nbreak' },
      'name.test': { 'Bad Header': 'v', 'ok-name': 'v2' },
    })
  );
  assert.deepEqual(parsed['opencode.ai'], {
    'x-opencode-session': 'session-1',
    'x-custom': 'ok',
  });
  assert.deepEqual(parsed['mock.test'], { 'X-One': '1' });
  assert.deepEqual(parsed['name.test'], { 'ok-name': 'v2' });
  assert.equal(parsed['bad host'], undefined);
  assert.equal(parsed['empty.test'], undefined);
  assert.equal(parsed['array.test'], undefined);
  assert.equal(parsed['crlf.test'], undefined);
});

test('rejects non-JSON or non-object configuration', () => {
  assert.deepEqual(parseProviderHeaders(''), {});
  assert.deepEqual(parseProviderHeaders('not json'), {});
  assert.deepEqual(parseProviderHeaders('["a"]'), {});
  assert.deepEqual(parseProviderHeaders('42'), {});
});

test('matches the configured host exactly (case and trailing dot insensitive)', () => {
  const map = { 'opencode.ai': { 'x-opencode-session': 's1' } };
  assert.deepEqual(providerHeadersForUrl(map, 'https://opencode.ai/zen/go/v1/chat/completions'), {
    'x-opencode-session': 's1',
  });
  assert.deepEqual(providerHeadersForUrl(map, 'https://OPENCODE.AI/v1'), {
    'x-opencode-session': 's1',
  });
  assert.deepEqual(providerHeadersForUrl(map, 'https://opencode.ai./v1'), {
    'x-opencode-session': 's1',
  });
  assert.deepEqual(providerHeadersForUrl(map, 'https://evil-opencode.ai/v1'), {});
  assert.deepEqual(providerHeadersForUrl(map, 'https://sub.opencode.ai/v1'), {});
  assert.deepEqual(providerHeadersForUrl(map, 'not a url'), {});
  assert.deepEqual(providerHeadersForUrl({}, 'https://opencode.ai/v1'), {});
});

/**
 * A malformed HLABS_PROVIDER_HEADERS is dropped, but it must be *reported*:
 * gateways like opencode.ai answer 400 on every chat call without their routing
 * header, and a silent drop leaves the operator with no explanation at all.
 */
test('reports every dropped entry through the diagnostics sink', () => {
  const warnings: string[] = [];
  const parsed = parseProviderHeaders(
    JSON.stringify({
      'ok.example': { 'x-good': '1' },
      'bad host': { 'x-a': '1' },
      'no-headers.example': {},
      'bad-value.example': { 'x-num': 42 },
      'bad-name.example': { 'x bad': '1' },
    }),
    (message) => warnings.push(message)
  );

  // Valid entry survives; everything invalid is gone from the map.
  assert.deepEqual(parsed, { 'ok.example': { 'x-good': '1' } });
  // Each rejected host reports twice: the offending entry, then the fact that
  // the host ended up with no usable headers and was dropped.
  assert.equal(warnings.length, 6, `expected 6 warnings, got: ${warnings.join(' | ')}`);
  for (const host of ['bad host', 'no-headers.example', 'bad-value.example', 'bad-name.example']) {
    assert.ok(
      warnings.some((w) => w.includes(host)),
      `no warning mentions ${host}`
    );
  }
});

test('reports invalid JSON instead of failing silently', () => {
  const warnings: string[] = [];
  assert.deepEqual(
    parseProviderHeaders('{not json', (message) => warnings.push(message)),
    {}
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not valid JSON/);
});

test('stays silent when the configuration is absent or valid', () => {
  const warnings: string[] = [];
  const sink = (message: string) => warnings.push(message);
  assert.deepEqual(parseProviderHeaders('', sink), {});
  assert.deepEqual(parseProviderHeaders('   ', sink), {});
  assert.deepEqual(parseProviderHeaders('{"a.example":{"x":"1"}}', sink), {
    'a.example': { x: '1' },
  });
  assert.deepEqual(warnings, []);
});

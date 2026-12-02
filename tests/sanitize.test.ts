import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeErrorMessage } from '../src/utils/abort.js';

test('sanitizeErrorMessage strips API keys and bearer tokens', () => {
  const raw = 'Chat API error (401): sk-abc123XYZ456def789ghi';
  const out = sanitizeErrorMessage(raw);
  assert.ok(!out.includes('sk-abc123XYZ456def789ghi'));
  assert.ok(out.includes('***'));

  const raw2 = 'unauthorized Bearer sk-live-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  assert.ok(!sanitizeErrorMessage(raw2).includes('sk-live-AAAAAAAA'));

  const raw3 = 'x-api-key: sk-12345678901234567890 in headers';
  assert.ok(!sanitizeErrorMessage(raw3).includes('sk-12345678901234567890'));
});

test('sanitizeErrorMessage truncates to max chars', () => {
  const long = 'x'.repeat(10_000);
  const out = sanitizeErrorMessage(long, 500);
  assert.equal(out.length, 500);
});

test('sanitizeErrorMessage passes through benign text', () => {
  assert.equal(sanitizeErrorMessage('model timeout after 45s'), 'model timeout after 45s');
});

test('sanitizeErrorMessage redacts common third-party credential shapes', () => {
  const cases = [
    [
      'key=ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD',
    ],
    [
      'token github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_1234567890abcdef',
      'github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_1234567890abcdef',
    ],
    ['aws id AKIAIOSFODNN7EXAMPLE leaked', 'AKIAIOSFODNN7EXAMPLE'],
    ['slack xoxb-PLACEHOLDER-TEST-NOT-A-REAL-TOKEN', 'xoxb-PLACEHOLDER-TEST-NOT-A-REAL-TOKEN'],
    ['gitlab glpat-xxxxxxxxxxxxxxxxxxxx', 'glpat-xxxxxxxxxxxxxxxxxxxx'],
    ['stripe sk_live_abc123def456ghi789', 'sk_live_abc123def456ghi789'],
    ['deepseek-abc123XYZ456def', 'deepseek-abc123XYZ456def'],
    ['apiKey=secret-value-12345678', 'secret-value-12345678'],
  ];
  for (const [raw, secret] of cases) {
    const out = sanitizeErrorMessage(raw);
    assert.equal(out.includes(secret), false, `leaked: ${secret}`);
    assert.ok(out.includes('***'), `expected redaction in: ${raw}`);
  }
});

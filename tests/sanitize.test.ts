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

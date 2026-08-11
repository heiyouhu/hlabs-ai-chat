import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeAttr } from '../src/utils/text.js';

test('escapeAttr escapes quotes and angle brackets for attribute contexts', () => {
  assert.equal(escapeAttr('a"b&c<d>e'), 'a&quot;b&amp;c&lt;d&gt;e');
  assert.equal(escapeAttr("it's"), 'it&#39;s');
  assert.equal(escapeAttr('plain'), 'plain');
  // single pass, no double-escaping of pre-escaped input is expected (safe default)
});

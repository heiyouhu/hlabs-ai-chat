import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeAttr, parseYesNo, parseYesNoPreferContent } from '../src/utils/text.js';

test('escapeAttr escapes quotes and angle brackets for attribute contexts', () => {
  assert.equal(escapeAttr('a"b&c<d>e'), 'a&quot;b&amp;c&lt;d&gt;e');
  assert.equal(escapeAttr("it's"), 'it&#39;s');
  assert.equal(escapeAttr('plain'), 'plain');
  // single pass, no double-escaping of pre-escaped input is expected (safe default)
});

test('parseYesNo reads the last whole-word verdict', () => {
  assert.equal(parseYesNo('YES'), true);
  assert.equal(parseYesNo('no'), false);
  assert.equal(parseYesNo('先 NO，再想想，所以 YES'), true);
  assert.equal(parseYesNo('先 YES，再想想，所以 NO'), false);
  assert.equal(parseYesNo('maybe'), null);
  // "NO" inside another word must not count
  assert.equal(parseYesNo('NOTHING here'), null);
});

test('parseYesNo accepts Chinese verdicts as a fallback', () => {
  assert.equal(parseYesNo('需要联网搜索'), true);
  assert.equal(parseYesNo('不需要联网搜索'), false);
  assert.equal(parseYesNo('这个问题无需检索，属于稳定常识'), false);
  assert.equal(parseYesNo('不需要，但如果你坚持需要我也不反对'), false, 'negatives win');
  assert.equal(parseYesNo('是否需要联网？需要'), true, '是否 must not count as a negative');
  assert.equal(parseYesNo('这是一段没有结论的话'), null);
});

test('parseYesNoPreferContent lets the final answer win over reasoning', () => {
  // Regression: reasoning follows content in the raw fields, so the old
  // "last verdict over content+reasoning" parse could flip a YES into a NO.
  assert.equal(
    parseYesNoPreferContent('YES', '用户问的是价格。没有实时数据，所以答案是否定的 NO。'),
    true
  );
  assert.equal(parseYesNoPreferContent('NO', '这类问题通常需要联网，应该回答 YES。'), false);
});

test('parseYesNoPreferContent falls back to reasoning when the answer has no verdict', () => {
  assert.equal(parseYesNoPreferContent('', '这是近期事件，需要联网。YES'), true);
  assert.equal(parseYesNoPreferContent('   ', '稳定常识，NO'), false);
  assert.equal(parseYesNoPreferContent('', ''), null);
  // Unparseable content must not block a verdict that only lives in reasoning.
  assert.equal(parseYesNoPreferContent('嗯……', '需要实时信息，YES'), true);
});

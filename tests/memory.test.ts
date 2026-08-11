import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMemoryDecision } from '../src/services/memory.js';

test('memory decision accepts only explicit valid JSON decisions', () => {
  assert.deepEqual(
    parseMemoryDecision('{"shouldRemember":true,"memory":"用户偏好简洁的中文回答"}'),
    { shouldRemember: true, memory: '用户偏好简洁的中文回答' }
  );
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":false,"memory":"临时任务"}'), {
    shouldRemember: false,
  });
});

test('memory decision fails closed for malformed or empty responses', () => {
  assert.deepEqual(parseMemoryDecision('不是 JSON'), { shouldRemember: false });
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":true,"memory":""}'), {
    shouldRemember: false,
  });
});

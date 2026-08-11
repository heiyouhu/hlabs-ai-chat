import assert from 'node:assert/strict';
import test from 'node:test';
import { fitMessagesWithinBudget } from '../src/utils/context-budget.js';
import type { ChatMessage } from '../src/types.js';

function msg(
  role: ChatMessage['role'],
  content: string,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return { role, content, ...extra } as ChatMessage;
}

test('keeps system prompt and recent messages within budget', () => {
  const system = msg('system', 'S'.repeat(1_000));
  const old = msg('user', 'O'.repeat(10_000));
  const recent = msg('user', 'R'.repeat(1_000));
  const out = fitMessagesWithinBudget([system, old, recent], 5_000);
  assert.ok(out[0].role === 'system');
  const total = out.reduce((n, m) => n + String(m.content).length, 0);
  assert.ok(total <= 5_000, `total ${total} exceeds budget`);
  assert.ok(out.some((m) => m === recent), 'most recent message retained');
});

test('strips reasoning fields from all messages', () => {
  const withReasoning = msg('assistant', 'answer', { reasoning: 'think think' }) as ChatMessage;
  const out = fitMessagesWithinBudget([withReasoning], 80_000);
  assert.equal('reasoning' in out[0], false);
});

test('single oversized message is truncated to the budget', () => {
  const big = msg('user', 'x'.repeat(100_000));
  const out = fitMessagesWithinBudget([big], 10_000);
  assert.equal(String(out[0].content).length, 10_000);
});

test('preserves chronological message order (no reversal)', () => {
  const a = msg('user', 'first');
  const b = msg('assistant', 'second');
  const c = msg('user', 'third');
  const out = fitMessagesWithinBudget([a, b, c], 80_000);
  assert.deepEqual(
    out.map((m) => m.content),
    ['first', 'second', 'third']
  );
});

test('keeps dropped messages removed but order of survivors intact', () => {
  const old1 = msg('user', 'O'.repeat(10_000));
  const old2 = msg('assistant', 'A'.repeat(10_000));
  const recent = msg('user', 'R');
  const out = fitMessagesWithinBudget([old1, old2, recent], 5_000);
  // Newest-first: recent (1) fits, old2 truncated to remaining room (4999),
  // old1 has no room left → dropped.
  assert.equal(out.length, 2);
  assert.equal(out[0].role, 'assistant');
  assert.equal(String(out[0].content).length, 4_999);
  assert.equal(out[1], recent);
});

test('tool_calls assistant messages keep pairing order with their tool results', () => {
  const sys = msg('system', 'S');
  const asst = msg('assistant', null, { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] }) as ChatMessage;
  const tool = msg('tool', 'result');
  const user = msg('user', 'next');
  const out = fitMessagesWithinBudget([sys, asst, tool, user], 80_000);
  assert.deepEqual(
    out.map((m) => m.role),
    ['system', 'assistant', 'tool', 'user']
  );
});

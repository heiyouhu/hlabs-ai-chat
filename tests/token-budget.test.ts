import assert from 'node:assert/strict';
import test from 'node:test';
import {
  budgetCharsForWindow,
  CHARS_PER_TOKEN,
  DEFAULT_CONTEXT_BUDGET_CHARS,
  MAX_CONTEXT_BUDGET_CHARS,
  RESERVED_OUTPUT_TOKENS,
} from '../src/utils/token-budget.js';

test('a known window becomes a smaller character budget than the window itself', () => {
  // 32 K window (a typical local model): reserved output comes off the top, the
  // rest converts at the pessimistic ratio.
  const budget = budgetCharsForWindow(32_768);
  assert.equal(budget, (32_768 - RESERVED_OUTPUT_TOKENS) * CHARS_PER_TOKEN);
  // Sanity: the old fixed default would have overrun a 32 K model outright.
  assert.ok(budget < DEFAULT_CONTEXT_BUDGET_CHARS);
});

test('a large window raises the budget above the old fixed default', () => {
  const budget = budgetCharsForWindow(200_000);
  assert.ok(budget > DEFAULT_CONTEXT_BUDGET_CHARS);
  assert.equal(budget, (200_000 - RESERVED_OUTPUT_TOKENS) * CHARS_PER_TOKEN);
});

test('an unknown window keeps the historical default, not zero', () => {
  // The previous behaviour must survive for every caller that cannot tell us
  // the model's size — a fallback of 0 would silently gut every conversation.
  for (const unknown of [undefined, null, 0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(
      budgetCharsForWindow(unknown as number | null | undefined),
      DEFAULT_CONTEXT_BUDGET_CHARS
    );
  }
  assert.equal(budgetCharsForWindow('65536' as unknown as number), DEFAULT_CONTEXT_BUDGET_CHARS);
});

test('a small known window is never exceeded by the derived budget', () => {
  // The 24 000-char floor used to win for every window below ~20 192 tokens: a
  // 1 000-token window was budgeted 24 000 chars (≈12 000 estimated tokens),
  // i.e. more than the whole window. That is the overrun this function exists
  // to prevent, and it hit exactly the models it was written for — a local
  // Ollama with the default num_ctx=4096.
  assert.equal(budgetCharsForWindow(4_000), 4_000);
  assert.equal(budgetCharsForWindow(1_000), 1_000);
  // Invariant for every window: the budget buys at most a window of estimated
  // tokens, so the trim can never size a request past the model.
  for (const window of [1_000, 2_048, 4_096, 8_192, 16_384, 32_768, 200_000]) {
    const chars = budgetCharsForWindow(window);
    assert.ok(
      chars / CHARS_PER_TOKEN <= window,
      `budget for ${window} (${chars} chars ≈ ${chars / CHARS_PER_TOKEN} tokens) exceeds the window`
    );
  }
});

test('the output reservation never takes more than half a small window', () => {
  // At or below the 8 192-token reservation the prompt still needs room, so at
  // most half the window is held back for the answer. This also keeps the
  // result positive: the trimmer throws on a non-positive budget.
  assert.equal(budgetCharsForWindow(RESERVED_OUTPUT_TOKENS - 1), 8_192);
  assert.equal(budgetCharsForWindow(RESERVED_OUTPUT_TOKENS), 8_192);
  assert.ok(budgetCharsForWindow(1) > 0);
});

test('a hostile window is still clamped at the ceiling', () => {
  // An absurd/hostile window cannot turn into a multi-megabyte request.
  assert.equal(budgetCharsForWindow(10_000_000), MAX_CONTEXT_BUDGET_CHARS);
  assert.equal(budgetCharsForWindow(Number.MAX_SAFE_INTEGER), MAX_CONTEXT_BUDGET_CHARS);
});

test('the reserved output is configurable and cannot inflate the budget', () => {
  assert.equal(budgetCharsForWindow(100_000, 0), 200_000);
  assert.equal(budgetCharsForWindow(100_000, 50_000), 100_000);
  // A negative reservation must never ADD budget.
  assert.equal(budgetCharsForWindow(100_000, -5_000), 200_000);
});

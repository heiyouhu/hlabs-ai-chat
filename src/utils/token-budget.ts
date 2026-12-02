/**
 * Turn a model's context window into the character budget the trimming pass
 * actually enforces (`fitMessagesWithinBudget`).
 *
 * The trimming is character-based because the whole pipeline is (no tokenizer
 * ships with this project, and a wrong tokenizer is worse than honest
 * characters). A fixed 80 000-character constant ignored the one thing that
 * actually decides whether a request fits: the selected model. A 32 K local
 * model and a 200 K hosted model accepted the same payload, so long chats were
 * either cut for no reason or rejected outright with a provider 400.
 *
 * The divisor is deliberately pessimistic. Real English prose runs near 4
 * characters per token and CJK near 1.5, so the mixed-content ratio this app
 * sees sits under 3. Budgeting 2 characters per token means the estimate is
 * only ever too SMALL, which trims a little early instead of overflowing the
 * window mid-request — the failure mode that loses the user's answer entirely.
 * CJK is the exception to that constant: 2 chars/token is a 33 %
 * UNDER-estimate there, so the trimming pass charges CJK characters extra
 * (`CJK_CHARS_PER_TOKEN` via `messageFootprint`) instead of lowering the
 * divisor for everyone and wasting a quarter of the window on English.
 */

/** Fallback budget for a model whose window is unknown — the historical value. */
export const DEFAULT_CONTEXT_BUDGET_CHARS = 80_000;

/** Characters per token assumed when converting a window into a char budget. */
export const CHARS_PER_TOKEN = 2;

/**
 * Characters per token for CJK text — the pessimistic end of the mixed-content
 * range quoted above. A budget derived at 2 chars/token buys 33 % fewer real
 * tokens than this, so a CJK-heavy turn must weigh its characters at
 * `CHARS_PER_TOKEN / CJK_CHARS_PER_TOKEN` instead of 1:1.
 */
export const CJK_CHARS_PER_TOKEN = 1.5;

/**
 * Output tokens reserved before the prompt budget is computed. A response needs
 * headroom of its own; without a reservation a request sized to the full window
 * leaves the provider no room to answer and it 400s on max_tokens.
 */
export const RESERVED_OUTPUT_TOKENS = 8_192;

/**
 * Ceiling: an upper bound on what one turn may send. Guards against a bogus
 * (or hostile) `contextWindow` turning into a multi-megabyte upstream request.
 */
export const MAX_CONTEXT_BUDGET_CHARS = 400_000;

/**
 * Character budget for a model advertising `contextWindow` tokens.
 *
 * Unknown / non-finite / absurdly small windows fall back to the default, so a
 * caller without window information keeps the previous behaviour exactly.
 *
 * A KNOWN window is never exceeded: the result only ever buys the estimated
 * tokens that fit under it. There is deliberately no floor here. A 24 000-char
 * floor used to win for every window below ~20 192 tokens, which handed a
 * 1 000-token window a budget of 24 000 characters (≈12 000 estimated tokens,
 * 33 % more on CJK) — the exact overrun this function exists to prevent, aimed
 * at exactly the models it was written for (Ollama's default `num_ctx` is
 * 4 096). When trimming, "too small" degrades gracefully; "too large" is a
 * provider 400 that loses the turn.
 */
export function budgetCharsForWindow(
  contextWindow?: number | null,
  reservedOutputTokens: number = RESERVED_OUTPUT_TOKENS
): number {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return DEFAULT_CONTEXT_BUDGET_CHARS;
  }
  // Reserve room for the answer, but never more than half a small window: a
  // reservation that swallows the whole window would leave no prompt budget.
  const reserved = Math.min(Math.max(0, reservedOutputTokens), Math.floor(contextWindow / 2));
  // Clamp the TOKENS before converting: multiplying an absurd window by the
  // ratio can overflow to Infinity, and an Infinity budget must not come back
  // out of the clamping below as a positive number.
  const usableTokens = Math.min(
    Math.max(contextWindow - reserved, 0),
    MAX_CONTEXT_BUDGET_CHARS / CHARS_PER_TOKEN
  );
  const chars = Math.floor(usableTokens * CHARS_PER_TOKEN);
  return Math.min(chars, MAX_CONTEXT_BUDGET_CHARS);
}

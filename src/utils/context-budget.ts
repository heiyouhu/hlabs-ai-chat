import type { ChatMessage } from '../types.js';

/** Default per-request context budget (characters) for model calls. */
export const CONTEXT_BUDGET_CHARS = 80_000;

/**
 * Fit a message list into a character budget: the system message is always
 * kept, then messages are kept newest-first; the oldest messages are dropped
 * first, and a single oversized message is truncated to the remaining budget.
 * Also strips `reasoning` from every message (providers reject it on echo).
 */
export function fitMessagesWithinBudget(
  messages: ChatMessage[],
  maxChars = CONTEXT_BUDGET_CHARS
): ChatMessage[] {
  // Strip `reasoning` only when present, keeping untouched messages as-is so
  // callers can rely on reference identity for untouched entries.
  const stripped = messages.map((m) =>
    m.reasoning !== undefined
      ? (({ reasoning: _reasoning, ...rest }) => rest as ChatMessage)(m)
      : m
  );

  const systemMsgs = stripped.filter((m) => m.role === 'system');
  const others = stripped.filter((m) => m.role !== 'system');

  let used = systemMsgs.reduce((n, m) => n + String(m.content ?? '').length, 0);
  // original message → the kept (possibly truncated) copy. The loop only makes
  // keep/drop decisions, newest-first; output preserves chronological order.
  const keep = new Map<ChatMessage, ChatMessage>();

  for (let i = others.length - 1; i >= 0; i--) {
    const m = others[i];
    const len = String(m.content ?? '').length;
    const room = maxChars - used;
    if (len <= room) {
      keep.set(m, m);
      used += len;
    } else if (room > 0) {
      keep.set(m, { ...m, content: String(m.content ?? '').slice(0, room) });
      used += room;
    } else {
      break; // no room left — older messages are dropped
    }
  }

  return [...systemMsgs, ...others.filter((m) => keep.has(m)).map((m) => keep.get(m)!)];
}

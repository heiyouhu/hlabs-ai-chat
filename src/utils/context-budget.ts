import type { ChatMessage, MessageContent } from '../types.js';
import {
  CHARS_PER_TOKEN,
  CJK_CHARS_PER_TOKEN,
  DEFAULT_CONTEXT_BUDGET_CHARS,
} from './token-budget.js';

/**
 * Default per-request context budget (characters) for model calls.
 *
 * Callers should now derive a per-model budget with `budgetCharsForWindow()`;
 * this constant is what both that function and this module fall back to when a
 * model's window is unknown.
 */
export const CONTEXT_BUDGET_CHARS = DEFAULT_CONTEXT_BUDGET_CHARS;

/**
 * How much budget one image consumes.
 *
 * Images travel as base64 data URLs. They are NOT truncated (see
 * truncateContent) and the transport caps allow four of them at up to 8 M
 * characters each — 24 M characters in a single request. A flat 2 000-character
 * weight therefore described at most 0.14 % of the real payload: measured on a
 * 4x1 MB image turn the serialized request was 5,672,350 characters while the
 * budget counted 8,000, an underestimate of 709x. The images were budget-exempt
 * on top of that, so they never forced older history out no matter how large
 * they were.
 *
 * The weight is expressed in the same unit as everything else here — characters
 * of serialized payload — so the totals are dimensionally honest instead of
 * mixing a byte count with a guessed token count. A data URL of N characters
 * costs N towards the budget, clamped so a tiny inline image still registers and
 * one enormous paste cannot single-handedly wipe the conversation.
 */
const MIN_IMAGE_WEIGHT = 200;
const MAX_IMAGE_WEIGHT = 60_000;

function imageFootprint(part: { image_url?: { url?: string } }): number {
  const url = part.image_url?.url;
  if (typeof url !== 'string' || url.length === 0) return MIN_IMAGE_WEIGHT;
  const weight = url.length;
  return Math.min(Math.max(weight, MIN_IMAGE_WEIGHT), MAX_IMAGE_WEIGHT);
}

/**
 * CJK ranges that tokenize near 1.5 characters per token rather than the 2 the
 * budget divisor assumes. Covers CJK Unified Ideographs (+ Extensions A and B),
 * Hiragana/Katakana, Hangul syllables and the CJK punctuation/full-width forms
 * that travel with them.
 */
const CJK_PATTERN =
  /[\u1100-\u11ff\u2e80-\u2fdf\u3000-\u303f\u3040-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

/** True when the string contains at least one CJK character. */
function hasCjk(text: string): boolean {
  return CJK_PATTERN.test(text);
}

/**
 * Budget units consumed by `text`.
 *
 * `CHARS_PER_TOKEN` is calibrated for mixed Latin prose; CJK tokenizes at
 * `CJK_CHARS_PER_TOKEN` (1.5). Counting every character as one budget unit
 * under-charged a Chinese turn by 33 %, so the same window accepted ~1.33x the
 * real token count and the upstream rejected it — the opposite of this budget's
 * promise. CJK characters are therefore charged `CHARS_PER_TOKEN /
 * CJK_CHARS_PER_TOKEN` units each, while ASCII stays 1:1 so an English turn is
 * not trimmed early to pay for a problem it does not have.
 */
function textFootprint(text: string): number {
  if (!hasCjk(text)) return text.length;
  let units = 0;
  for (const char of text) {
    units += hasCjk(char) ? CHARS_PER_TOKEN / CJK_CHARS_PER_TOKEN : 1;
  }
  // Truncation cuts by `room - used` characters, so a fractional total would
  // leave the realized length one off the budget; round up to stay a ceiling.
  return Math.ceil(units);
}

function contentFootprint(content: MessageContent | null | undefined): number {
  if (content == null) return 0;
  if (typeof content === 'string') return textFootprint(content);
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) {
    if (part.type === 'text') n += textFootprint(part.text);
    else if (part.type === 'image_url') n += imageFootprint(part);
  }
  return n;
}

export function messageFootprint(m: ChatMessage): number {
  let n = contentFootprint(m.content);
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      n +=
        (tc.id?.length ?? 0) +
        (tc.function?.name?.length ?? 0) +
        (tc.function?.arguments?.length ?? 0);
    }
  }
  return n;
}

/**
 * Longest prefix of `text` whose `textFootprint` does not exceed `room`.
 *
 * Truncating by raw characters would hand a CJK turn `room` characters that
 * still weigh `room * 4/3` units — the oversized payload the weighting exists
 * to prevent. ASCII keeps the old character-for-character slice exactly.
 */
function sliceByFootprint(text: string, room: number): string {
  if (room <= 0) return '';
  if (!hasCjk(text)) return text.slice(0, room);
  const perCjk = CHARS_PER_TOKEN / CJK_CHARS_PER_TOKEN;
  let units = 0;
  let end = 0;
  for (const char of text) {
    const cost = hasCjk(char) ? perCjk : 1;
    if (units + cost > room) break;
    units += cost;
    end += char.length;
  }
  return text.slice(0, end);
}

function truncateContent(content: MessageContent | null, room: number): MessageContent | null {
  if (content == null) return content;
  if (typeof content === 'string') return sliceByFootprint(content, room);
  if (!Array.isArray(content)) return content;
  const parts: typeof content = [];
  let used = 0;
  const imageParts: typeof content = [];
  for (const part of content) {
    if (part.type === 'image_url') {
      imageParts.push(part);
    } else if (part.type === 'text') {
      if (used >= room) continue;
      const text = sliceByFootprint(part.text, room - used);
      if (!text) continue;
      parts.push({ type: 'text', text });
      used += textFootprint(text);
    }
  }
  // 图片始终保留（豁免预算），追加到文本之后
  return [...parts, ...imageParts];
}

function truncateMessage(m: ChatMessage, room: number): ChatMessage {
  return { ...m, content: truncateContent(m.content, room) };
}

/**
 * Fit a message list into a character budget: the system message is always
 * kept, then messages are kept newest-first; the oldest messages are dropped
 * first, and a single oversized message is truncated to the remaining budget.
 * Also strips `reasoning` from every message (providers reject it on echo).
 *
 * `options.protectIndexes` names messages (by index into `messages`) that must
 * survive the trim. Callers inject retrieval/attachment context *after* the
 * user's question, so a plain newest-first pass keeps that context and can drop
 * the question itself — producing a confidently wrong answer with no error.
 */
export function fitMessagesWithinBudget(
  messages: ChatMessage[],
  maxChars = CONTEXT_BUDGET_CHARS,
  options: { protectIndexes?: readonly number[] } = {}
): ChatMessage[] {
  // A non-positive or non-finite budget would make every `room` check fail and
  // silently reduce the conversation to its system message — fail loudly instead.
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    throw new Error(`fitMessagesWithinBudget: invalid maxChars (${maxChars})`);
  }
  // Strip `reasoning` only when present, keeping untouched messages as-is so
  // callers can rely on reference identity for untouched entries.
  const stripped = messages.map((m) =>
    m.reasoning !== undefined ? (({ reasoning: _reasoning, ...rest }) => rest as ChatMessage)(m) : m
  );

  const systemMsgs = stripped.filter((m) => m.role === 'system');
  const others = stripped.filter((m) => m.role !== 'system');

  // System 超预算也必须截断，否则下游直接 400。保留首条 system 并截断到预算。
  //
  // The cap is HALF the budget, not all of it: a system prompt that consumes
  // every character leaves the model nothing to answer, while the turn still
  // reports success — a small window plus a long custom instruction used to drop
  // every user message silently. Truncating the prompt leaves room for the
  // question, and the pass below is what decides the rest.
  let systemKept: ChatMessage[] = systemMsgs;
  let used = systemMsgs.reduce((n, m) => n + messageFootprint(m), 0);
  if (used > maxChars) {
    const systemCap = Math.max(1, Math.floor(maxChars / 2));
    systemKept = systemMsgs.map((m, idx) =>
      idx === 0 ? truncateMessage(m, systemCap) : truncateMessage(m, 0)
    );
    used = systemKept.reduce((n, m) => n + messageFootprint(m), 0);
  }
  // original message → the kept (possibly truncated) copy. The loop only makes
  // keep/drop decisions, newest-first; output preserves chronological order.
  const keep = new Map<ChatMessage, ChatMessage>();

  // Protected messages are reserved before the newest-first pass, so injected
  // context competing for the same budget can never evict them. Truncation
  // still applies: a protected message larger than the whole budget must not
  // push the payload over the limit.
  for (const idx of options.protectIndexes ?? []) {
    const m = stripped[idx];
    if (!m || m.role === 'system') continue;
    const room = maxChars - used;
    if (room <= 0) break;
    const len = messageFootprint(m);
    if (len <= room) {
      keep.set(m, m);
      used += len;
    } else {
      const truncated = truncateMessage(m, room);
      keep.set(m, truncated);
      used += messageFootprint(truncated);
    }
  }

  for (let i = others.length - 1; i >= 0; i--) {
    const m = others[i];
    if (keep.has(m)) continue;
    const len = messageFootprint(m);
    const room = maxChars - used;
    if (len <= room) {
      keep.set(m, m);
      used += len;
    } else if (room > 0) {
      // tool_calls cannot be truncated piecemeal: stripping them would leave
      // orphan tool results upstream (400). Drop the whole message; the orphan
      // cleanup below also drops its paired tool results.
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        continue;
      }
      const truncated = truncateMessage(m, room);
      keep.set(m, truncated);
      used += messageFootprint(truncated);
    } else {
      break; // no room left — older messages are dropped
    }
  }

  // 丢弃含 tool_calls 的 assistant 消息时，必须同步丢弃其后的 tool 结果，
  // 否则上游 API 会因 tool 消息找不到对应 tool_calls 而 400。
  const keptToolCallIds = new Set<string>();
  for (const keptMsg of keep.values()) {
    if (keptMsg.role === 'assistant' && Array.isArray(keptMsg.tool_calls)) {
      for (const tc of keptMsg.tool_calls) {
        if (tc.id) keptToolCallIds.add(tc.id);
      }
    }
  }
  const finalKeep = new Map<ChatMessage, ChatMessage>();
  for (const [orig, keptMsg] of keep) {
    if (
      keptMsg.role === 'tool' &&
      keptMsg.tool_call_id &&
      !keptToolCallIds.has(keptMsg.tool_call_id)
    ) {
      continue; // orphaned tool result — drop it too
    }
    finalKeep.set(orig, keptMsg);
  }

  return [...systemKept, ...others.filter((m) => finalKeep.has(m)).map((m) => finalKeep.get(m)!)];
}

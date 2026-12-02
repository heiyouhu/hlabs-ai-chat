import type { MessageContent } from '../types.js';

const ATTR_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape text for use inside an HTML attribute value (quotes included). */
export function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ATTR_ESCAPES[ch]);
}

/** Extract plain text from string or multimodal content parts. */
export function extractTextContent(content: MessageContent | undefined | null): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (p): p is { type: 'text'; text: string } =>
        !!p && p.type === 'text' && typeof p.text === 'string'
    )
    .map((p) => p.text)
    .join('\n')
    .trim();
}

/** Negative verdict words (checked first: 「不需要」 contains 「需要」). */
const CN_NO = /(?:不需要|无需|不必|不用|没有必要|不要搜|别搜)/;
/** Positive verdict words a model may emit instead of the requested YES. */
const CN_YES = /(?:需要|是的|应该搜|要搜|可以搜)/;

/**
 * Chinese YES/NO fallback for models that answer in Chinese despite the
 * YES/NO instruction. Negatives are matched before positives, and 是否/否则 are
 * stripped first so a bare 「否」-like substring cannot flip the verdict.
 */
function parseChineseVerdict(text: string): boolean | null {
  const raw = text.replace(/是否|否则/g, '');
  if (CN_NO.test(raw)) return false;
  if (CN_YES.test(raw)) return true;
  return null;
}

/**
 * Parse a YES/NO classifier response.
 * Uses the last whole-word YES/NO in the text. Chinese verdicts (需要/不需要 …)
 * are accepted as a fallback so a model that answers in Chinese still counts.
 * Returns null if no verdict is found.
 */
export function parseYesNo(text: string): boolean | null {
  const full = (text || '').toUpperCase();
  const yesRegex = /\bYES\b/g;
  const noRegex = /\bNO\b/g;
  let lastYesPos = -1;
  let lastNoPos = -1;
  let m: RegExpExecArray | null;
  while ((m = yesRegex.exec(full)) !== null) lastYesPos = m.index;
  while ((m = noRegex.exec(full)) !== null) lastNoPos = m.index;
  if (lastYesPos < 0 && lastNoPos < 0) return parseChineseVerdict(text || '');
  return lastYesPos > lastNoPos;
}

/**
 * YES/NO verdict for a completion split into final answer + reasoning.
 *
 * The final answer wins whenever it carries a verdict: reasoning models think
 * out loud ("…no real-time data needed…") *and* put reasoning AFTER content in
 * the raw fields, so concatenating both (the old behaviour) let reasoning text
 * override a perfectly good "YES". Reasoning is only consulted when the answer
 * itself is empty/verdict-free (some gateways stream everything there).
 */
export function parseYesNoPreferContent(content: string, reasoning = ''): boolean | null {
  return parseYesNo(content) ?? parseYesNo(reasoning);
}

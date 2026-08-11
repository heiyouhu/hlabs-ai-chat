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

/**
 * Parse a YES/NO classifier response.
 * Uses the last whole-word YES/NO in the combined content + reasoning text.
 * Returns null if neither is found.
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
  if (lastYesPos < 0 && lastNoPos < 0) return null;
  return lastYesPos > lastNoPos;
}

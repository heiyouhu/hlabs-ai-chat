import { isIP } from 'net';

import type {
  ChatMessage,
  ImageInput,
  MessageContent,
  PersonalizationInput,
  ResearchClarification,
  ResearchDepth,
  RetrievedBlock,
  TextAttachment,
  ThinkingDepth,
  ToneId,
  ToolSettings,
} from '../types.js';

export const MAX_MESSAGES = 100;
export const MAX_MESSAGE_CHARS = 100_000;
export const MAX_IMAGES = 4;
export const MAX_IMAGE_CHARS = 8_000_000;
export const MAX_TOTAL_IMAGE_CHARS = 24_000_000;
export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 10_000;
export const MAX_TEXT_ATTACHMENTS = 5;
/**
 * Per-attachment and total text budget. Sized to admit a whole document's
 * extracted text (PDF/DOCX attachments parse client-side and ride this same
 * path), aligned with the KB full-context block cap below; the per-turn prompt
 * budget in `fitMessagesWithinBudget` is the real gate — the client
 * pre-truncates to these values so an over-long attachment can never 400.
 */
export const MAX_TEXT_ATTACHMENT_CHARS = 60_000;
export const MAX_TOTAL_TEXT_ATTACHMENT_CHARS = 120_000;
/**
 * Knowledge-base context per turn.
 *
 * These bounds cover both retrieval modes. Top-k retrieval sends a handful of
 * ~1 000-character chunks, but "全文注入" (full-context) sends whole documents
 * instead, so the per-block cap has to admit a real document rather than a
 * chunk. The totals stay far below the 50 MB body limit and are a ceiling, not
 * a target: the client spends its own context budget first, and the trim in
 * `fitMessagesWithinBudget` is the second gate.
 */
export const MAX_RETRIEVED_BLOCKS = 12;
export const MAX_RETRIEVED_BLOCK_CHARS = 60_000;
export const MAX_TOTAL_RETRIEVED_CHARS = 120_000;

const roles = new Set<ChatMessage['role']>(['system', 'user', 'assistant', 'tool']);
const depths = new Set<ThinkingDepth>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const tones = new Set<ToneId>([
  'default',
  'professional',
  'friendly',
  'candid',
  'imaginative',
  'efficient',
  'roast',
]);
export function isThinkingDepth(value: unknown): value is ThinkingDepth | undefined {
  return value === undefined || depths.has(value as ThinkingDepth);
}

export function isMessageContent(value: unknown): value is MessageContent {
  if (typeof value === 'string') return value.length <= MAX_MESSAGE_CHARS;
  if (!Array.isArray(value) || value.length > 16) return false;

  return value.every((part) => {
    if (!part || typeof part !== 'object') return false;
    const item = part as Record<string, unknown>;
    if (item.type === 'text') {
      return typeof item.text === 'string' && item.text.length <= MAX_MESSAGE_CHARS;
    }
    if (item.type === 'image_url') {
      const imageUrl = item.image_url;
      const url =
        imageUrl && typeof imageUrl === 'object'
          ? (imageUrl as Record<string, unknown>).url
          : undefined;
      return (
        typeof url === 'string' && url.startsWith('data:image/') && url.length <= MAX_IMAGE_CHARS
      );
    }
    return false;
  });
}

export function isChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (!roles.has(item.role as ChatMessage['role'])) return false;
  // Assistant messages inside an agent conversation may carry tool_calls with
  // null content; plain chat messages must have valid content.
  if (item.content === null) return Array.isArray(item.tool_calls);
  return isMessageContent(item.content);
}

export function isValidMessageList(value: unknown): value is ChatMessage[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_MESSAGES &&
    value.every(isChatMessage)
  );
}

const DATA_IMAGE_URI = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i;

export function normalizeImage(value: unknown): ImageInput | null {
  if (typeof value === 'string' && value.length > 0 && value.length <= MAX_IMAGE_CHARS) {
    // A client may hand us a full data URI — parse it instead of blindly
    // nesting it into another data URI downstream.
    const match = DATA_IMAGE_URI.exec(value.trim());
    if (match) return { data: match[2], mimeType: match[1].toLowerCase() };
    return { data: value, mimeType: 'image/jpeg' };
  }
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.data !== 'string' ||
    item.data.length === 0 ||
    item.data.length > MAX_IMAGE_CHARS ||
    typeof item.mimeType !== 'string' ||
    !/^image\/[a-z0-9.+-]+$/i.test(item.mimeType)
  ) {
    return null;
  }
  return { data: item.data, mimeType: item.mimeType };
}

export function isModelId(value: unknown): value is string | undefined {
  if (value === undefined) return true;
  return typeof value === 'string' && value.length > 0 && value.length <= 120;
}

function isPrivateOrBlockedV4(host: string): boolean {
  // 0.0.0.0 binds/represents "this host" on Linux and must not be a provider target
  if (host === '0.0.0.0') return true;
  if (host === '127.0.0.1') return false; // loopback allowed for local Ollama etc.
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isFinite(n))) return false;
  const [a, b, c] = octets;
  // 10/8, 172.16/12, 192.168/16, 169.254/16 (link-local + cloud metadata)
  // 127/8 full loopback range beyond 127.0.0.1 is still "local" — allow only 127.0.0.1 above
  if (a === 127) return true; // other 127.x treated as private-ish / blocked for provider URLs
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  // ── Special-use ranges that are never a legitimate provider target ──
  // These were previously ALLOWED (verified: `isPrivateIp('255.255.255.255')`
  // returned false), so a base URL could point the server at them.
  if (host === '255.255.255.255') return true; // limited broadcast
  if (a >= 240) return true; // 240/4 reserved (incl. 255/8), and class E
  if (a === 0) return true; // 0/8 "this network" (0.0.0.0 handled above)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmarking
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2/24 TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113/24 TEST-NET-3
  return false;
}

/** Expand IPv4-mapped / translated IPv6 forms to dotted-quad when possible. */
function extractEmbeddedV4(host: string): string | null {
  const lower = host.toLowerCase();
  // ::ffff:a.b.c.d
  let m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(lower);
  if (m) return m[1];
  // ::ffff:0:a.b.c.d (alternate form seen in the wild)
  m = /^::ffff:0:(\d+\.\d+\.\d+\.\d+)$/i.exec(lower);
  if (m) return m[1];
  // ::ffff:HHHH:HHHH
  m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(lower);
  if (m) {
    const hi = Number.parseInt(m[1], 16);
    const lo = Number.parseInt(m[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  // ::ffff:0:HHHH:HHHH
  m = /^::ffff:0:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(lower);
  if (m) {
    const hi = Number.parseInt(m[1], 16);
    const lo = Number.parseInt(m[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  // NAT64 well-known prefix 64:ff9b::/96 + IPv4
  m = /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/i.exec(lower);
  if (m) return m[1];
  m = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(lower);
  if (m) {
    const hi = Number.parseInt(m[1], 16);
    const lo = Number.parseInt(m[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  // IPv4-compatible deprecated ::c0a8:101 style (leading :: then two hextets = v4)
  m = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(lower);
  if (m && m[1].toLowerCase() !== 'ffff') {
    const hi = Number.parseInt(m[1], 16);
    const lo = Number.parseInt(m[2], 16);
    // only treat as v4-compatible when it looks like a full 32-bit embedding
    if (hi <= 0xffff && lo <= 0xffff) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

function isPrivateLiteralIp(hostname: string): boolean {
  // Strip IPv6 brackets: "::ffff:192.168.1.1" stays intact, "[::1]" -> "::1"
  const host =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

  const version = isIP(host);
  if (version === 4) {
    return isPrivateOrBlockedV4(host);
  }
  if (version === 6) {
    if (host === '::1') return false; // loopback allowed
    if (host === '::' || host === '0:0:0:0:0:0:0:0') return true; // unspecified — block as provider target
    const lower = host.toLowerCase();

    // 2002::/16 (6to4) embeds an IPv4 address in hextets 2-3 and ROUTES TO IT:
    // `2002:7f00:1::1` is literally a route to 127.0.0.1. It must therefore be
    // judged by the address it embeds, not treated as ordinary global unicast v6.
    // Verified before this fix: `isPrivateIp('2002:7f00:1::1')` returned false.
    const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})/.exec(lower);
    if (sixToFour) {
      const hi = Number.parseInt(sixToFour[1], 16);
      const lo = Number.parseInt(sixToFour[2], 16);
      const embedded = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      // A bare literal 127.0.0.1 is allowed (local Ollama etc. — see
      // isPrivateOrBlockedV4), but a 6to4 ROUTE to 127.0.0.1 is a tunnelling
      // trick with no legitimate use, so it is blocked outright.
      if (embedded === '127.0.0.1') return true;
      return isPrivateOrBlockedV4(embedded);
    }
    // Teredo (2001:0000::/32) tunnels to an embedded IPv4 endpoint chosen by the
    // caller. No legitimate model provider lives behind one, so block the prefix.
    if (/^2001:0{0,4}:/.test(lower)) return true;

    const embedded = extractEmbeddedV4(host);
    if (embedded) return isPrivateOrBlockedV4(embedded);

    // fc00::/7 ULA — hextet starts with fc/fd
    if (/^f[cd][0-9a-f]{0,2}:/i.test(lower) || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
    // fe80::/10 link-local
    if (
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    ) {
      return true;
    }
    // fec0::/10 deprecated site-local
    if (
      lower.startsWith('fec') ||
      lower.startsWith('fed') ||
      lower.startsWith('fee') ||
      lower.startsWith('fef')
    ) {
      return true;
    }
    // 64:ff9b:1::/48 and other NAT64 / well-known translation prefixes
    if (lower.startsWith('64:ff9b:')) return true;
    return false;
  }
  return false; // hostname, not an IP literal
}

/** Per-request provider base URL must be plain http(s) and not a private literal. */
export function isProviderBaseUrl(value: unknown): value is string | undefined {
  if (value === undefined) return true;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_000) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return !isPrivateLiteralIp(url.hostname);
  } catch {
    return false;
  }
}

/** Export for the async DNS layer (outbound.ts). */
export { isPrivateLiteralIp as isPrivateIp };

export function isApiKey(value: unknown): value is string | undefined {
  // Empty string is allowed for local unauthenticated providers (Ollama, etc.).
  return (
    value === undefined ||
    (typeof value === 'string' &&
      value.length <= 4_000 &&
      // Reject header-injection characters
      !/[\r\n\0]/.test(value))
  );
}

/**
 * Context window reported by the client for the selected model.
 *
 * Only used to size the prompt budget, so the bounds exist to keep a bogus
 * value from producing a gigantic request: the ceiling is above any real model
 * (10 M tokens) and the floor is below any real local model, while fractional
 * or non-finite values are rejected outright rather than silently truncated.
 */
export function isContextWindow(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 1_000 && value <= 10_000_000)
  );
}

/**
 * Per-request search key from the settings panel. Same injection rules as
 * provider keys with a tighter cap (Tavily keys are `tvly-…`, well under 512).
 */
export function isSearchApiKey(value: unknown): value is string | undefined {
  if (value === undefined || value === '') return true;
  return typeof value === 'string' && value.length <= 512 && !/[\r\n\0]/.test(value);
}

const researchDepths = new Set<ResearchDepth>(['quick', 'deep']);

export function isResearchDepth(value: unknown): value is ResearchDepth | undefined {
  return value === undefined || researchDepths.has(value as ResearchDepth);
}

export const MAX_CLARIFICATIONS = 3;
export const MAX_CLARIFICATION_CHARS = 2_000;

/**
 * Clarify-phase Q&A pairs attached to a deep-research turn. Both sides are
 * user-authored text that later feeds intermediate prompts, so the caps exist
 * to bound what they can smuggle in; the content itself is wrapped in an
 * untrusted boundary downstream like every other external input.
 */
export function normalizeClarifications(value: unknown): ResearchClarification[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CLARIFICATIONS) return null;
  const clarifications: ResearchClarification[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.question !== 'string' ||
      !item.question.trim() ||
      item.question.length > MAX_CLARIFICATION_CHARS ||
      typeof item.answer !== 'string' ||
      item.answer.length > MAX_CLARIFICATION_CHARS
    ) {
      return null;
    }
    clarifications.push({ question: item.question.trim(), answer: item.answer });
  }
  return clarifications;
}

export function isPersonalization(value: unknown): value is PersonalizationInput | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  const boundedText = (raw: unknown) =>
    raw === undefined || (typeof raw === 'string' && raw.length <= MAX_CUSTOM_INSTRUCTIONS_CHARS);
  // Project instructions share the custom-instructions budget: both are
  // free-form user text on the same envelope, so neither may be used to smuggle
  // an unbounded prompt past the other's cap.
  return (
    tones.has(item.tone as ToneId) &&
    boundedText(item.customInstructions) &&
    boundedText(item.projectInstructions)
  );
}

export function normalizeTextAttachments(value: unknown): TextAttachment[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_TEXT_ATTACHMENTS) return null;
  const attachments: TextAttachment[] = [];
  let total = 0;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.length > 240 ||
      typeof item.mimeType !== 'string' ||
      item.mimeType.length > 120 ||
      typeof item.content !== 'string' ||
      item.content.length > MAX_TEXT_ATTACHMENT_CHARS
    ) {
      return null;
    }
    total += item.content.length;
    if (total > MAX_TOTAL_TEXT_ATTACHMENT_CHARS) return null;
    attachments.push({
      name: item.name.trim(),
      mimeType: item.mimeType,
      content: item.content,
      truncated: item.truncated === true,
    });
  }
  return attachments;
}

export function normalizeRetrievedBlocks(value: unknown): RetrievedBlock[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RETRIEVED_BLOCKS) return null;
  const blocks: RetrievedBlock[] = [];
  let total = 0;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.content !== 'string' ||
      item.content.length === 0 ||
      item.content.length > MAX_RETRIEVED_BLOCK_CHARS ||
      (item.source !== undefined &&
        (typeof item.source !== 'string' || item.source.length > 240)) ||
      (item.ord !== undefined && (typeof item.ord !== 'number' || !Number.isFinite(item.ord))) ||
      (item.score !== undefined && (typeof item.score !== 'number' || !Number.isFinite(item.score)))
    ) {
      return null;
    }
    total += item.content.length;
    if (total > MAX_TOTAL_RETRIEVED_CHARS) return null;
    blocks.push({
      source: typeof item.source === 'string' ? item.source.trim() : undefined,
      ord: typeof item.ord === 'number' ? item.ord : undefined,
      content: item.content,
      score: typeof item.score === 'number' ? item.score : undefined,
    });
  }
  return blocks;
}

/** Hard ceiling on tool rounds per turn, whatever the client asks for. */
export const MAX_TOOL_ROUNDS = 8;

/**
 * Turn-scoped tool settings. The client may ask for tools and bound the loop,
 * but the ceiling is the server's: a browser-side "maxRounds: 9999" must not be
 * able to turn one turn into 100 paid upstream calls.
 */
export function isToolSettings(value: unknown): value is ToolSettings | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.toolsEnabled !== undefined && typeof item.toolsEnabled !== 'boolean') return false;
  if (item.maxToolRounds !== undefined) {
    if (typeof item.maxToolRounds !== 'number' || !Number.isInteger(item.maxToolRounds)) {
      return false;
    }
    if (item.maxToolRounds < 1 || item.maxToolRounds > MAX_TOOL_ROUNDS) return false;
  }
  return true;
}

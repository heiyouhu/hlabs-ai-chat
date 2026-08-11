import { isIP } from 'net';

import type {
  ChatMessage,
  ImageInput,
  MessageContent,
  PermissionMode,
  PersonalizationInput,
  TextAttachment,
  ThinkingDepth,
  ToneId,
} from '../types.js';

export const MAX_MESSAGES = 100;
export const MAX_MESSAGE_CHARS = 100_000;
export const MAX_IMAGES = 4;
export const MAX_IMAGE_CHARS = 8_000_000;
export const MAX_TOTAL_IMAGE_CHARS = 24_000_000;
export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 10_000;
export const MAX_TEXT_ATTACHMENTS = 5;
export const MAX_TEXT_ATTACHMENT_CHARS = 20_000;
export const MAX_TOTAL_TEXT_ATTACHMENT_CHARS = 60_000;

const roles = new Set<ChatMessage['role']>(['system', 'user', 'assistant', 'tool']);
const depths = new Set<ThinkingDepth>(['none', 'high', 'max']);
const tones = new Set<ToneId>([
  'default',
  'professional',
  'friendly',
  'candid',
  'imaginative',
  'efficient',
  'roast',
]);
const permissionModes = new Set<PermissionMode>(['ask', 'auto', 'full']);

export function isThinkingDepth(value: unknown): value is ThinkingDepth | undefined {
  return value === undefined || depths.has(value as ThinkingDepth);
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return permissionModes.has(value as PermissionMode);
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
      return Boolean(
        imageUrl &&
        typeof imageUrl === 'object' &&
        typeof (imageUrl as Record<string, unknown>).url === 'string' &&
        ((imageUrl as Record<string, unknown>).url as string).length <= MAX_IMAGE_CHARS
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

export function normalizeImage(value: unknown): ImageInput | null {
  if (typeof value === 'string' && value.length > 0 && value.length <= MAX_IMAGE_CHARS) {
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
  const [a, b] = octets;
  // 10/8, 172.16/12, 192.168/16, 169.254/16 (link-local + cloud metadata)
  // 127/8 full loopback range beyond 127.0.0.1 is still "local" — allow only 127.0.0.1 above
  if (a === 127) return true; // other 127.x treated as private-ish / blocked for provider URLs
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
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
    const embedded = extractEmbeddedV4(host);
    if (embedded) return isPrivateOrBlockedV4(embedded);

    const lower = host.toLowerCase();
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
 * Sanitize client-supplied tool arg overrides from approval UI.
 * Accepts plain JSON objects only (no arrays/null/prototype pollution).
 */
export function sanitizeModifiedArgs(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const json = JSON.stringify(value);
    if (json.length > 100_000) return null;
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // Copy onto a null-prototype object and drop prototype-pollution keys.
    const clean = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(parsed as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      clean[key] = (parsed as Record<string, unknown>)[key];
    }
    return clean;
  } catch {
    return null;
  }
}

export function isPersonalization(value: unknown): value is PersonalizationInput | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    tones.has(item.tone as ToneId) &&
    (item.customInstructions === undefined ||
      (typeof item.customInstructions === 'string' &&
        item.customInstructions.length <= MAX_CUSTOM_INSTRUCTIONS_CHARS))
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

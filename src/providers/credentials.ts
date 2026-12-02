import type { ApiFormat, ThinkingDepth } from '../types.js';
import { config } from '../config.js';

/** Fully-resolved endpoint + model + key for one upstream call. */
export interface ChatCredentials {
  url: string;
  model: string;
  /** May be empty for keyless local providers (e.g. Ollama, LM Studio). */
  apiKey: string;
}

/** Path suffixes that already name a chat-completions-style endpoint. */
const ENDPOINT_SUFFIX = /\/chat\/completions$|\/v1\/messages$|\/responses$/;

const API_FORMATS = new Set<ApiFormat>(['chat-completions', 'anthropic-messages', 'responses']);

/**
 * Canonicalize a provider's dialect id. `openai` / `openai-chat` are the names
 * a client could have saved before the three-way dialect option shipped; they
 * mean chat-completions. Unknown values yield undefined so callers can reject
 * them instead of guessing.
 */
export function normalizeApiFormat(value: unknown): ApiFormat | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().toLowerCase();
  if (API_FORMATS.has(raw as ApiFormat)) return raw as ApiFormat;
  return raw === 'openai' || raw === 'openai-chat' ? 'chat-completions' : undefined;
}

export interface UnsupportedChatDialect {
  format: ApiFormat;
  /** The request field that named the dialect. */
  source: 'baseUrl' | 'apiFormat';
}

/**
 * Endings that name a non-chat-completions dialect. Mirrors ENDPOINT_SUFFIX:
 * these are exactly the URLs `normalizeChatUrl` leaves alone, i.e. where the
 * OpenAI-shaped body would be posted to an endpoint built for another shape.
 */
const DIALECT_SUFFIXES: ReadonlyArray<{ suffix: string; format: ApiFormat }> = [
  { suffix: '/v1/messages', format: 'anthropic-messages' },
  { suffix: '/responses', format: 'responses' },
];

function dialectFromBaseUrl(baseUrl: string): ApiFormat | undefined {
  const path = baseUrl.split(/[?#]/, 1)[0].replace(/\/+$/, '');
  return DIALECT_SUFFIXES.find((entry) => path.endsWith(entry.suffix))?.format;
}

/**
 * The dialect mismatch this request would hit, if any.
 *
 * `baseUrl` is checked before `apiFormat` because the URL decides which path is
 * actually called: a chat-completions label on a `/v1/messages` URL still sends
 * the wrong shape. The frontend only started sending `apiFormat` recently, so
 * both signals must stand on their own. The dialect id is normalized here, so a
 * legacy spelling is not mistaken for a mismatch.
 */
export function unsupportedChatDialect(input: {
  baseUrl?: string;
  apiFormat?: unknown;
}): UnsupportedChatDialect | null {
  if (input.baseUrl) {
    const fromUrl = dialectFromBaseUrl(input.baseUrl);
    if (fromUrl) return { format: fromUrl, source: 'baseUrl' };
  }
  const format = normalizeApiFormat(input.apiFormat);
  if (format && format !== 'chat-completions') {
    return { format, source: 'apiFormat' };
  }
  return null;
}

/**
 * Refusal text: what is wrong, which field says so, and what to change.
 *
 * Deliberately English and self-contained — it travels the SSE error channel and
 * is rendered verbatim, out of reach of the frontend's zh/en dictionary.
 */
export function unsupportedChatDialectMessage(hit: UnsupportedChatDialect): string {
  const named = hit.source === 'baseUrl' ? 'Base URL' : 'API Format';
  return (
    `This provider speaks the "${hit.format}" API (from its ${named}), which this version cannot use for chat. ` +
    'Chatting needs a chat-completions provider: set the provider\'s API Format to "chat-completions" and its ' +
    'Base URL to an OpenAI-compatible endpoint, or pick a model from such a provider.'
  );
}

/**
 * Ensure the URL points at an /embeddings endpoint. Mirrors normalizeChatUrl:
 * rebuilt via `URL` so query strings and hashes survive, and an explicit
 * …/embeddings path in the provider config is kept as-is.
 */
export function normalizeEmbeddingsUrl(baseUrl: string): string {
  const suffix = '/embeddings';
  try {
    const url = new URL(baseUrl);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    const path = url.pathname.replace(/\/+$/, '');
    const full = path.toLowerCase().endsWith(suffix) ? path : path + suffix;
    return `${url.origin}${full}${url.search}${url.hash}`;
  } catch {
    const hashIdx = baseUrl.indexOf('#');
    const queryIdx = baseUrl.indexOf('?');
    let main = baseUrl;
    let tail = '';
    const cut =
      hashIdx !== -1 && queryIdx !== -1
        ? Math.min(hashIdx, queryIdx)
        : hashIdx !== -1
          ? hashIdx
          : queryIdx;
    if (cut !== -1 && cut !== undefined) {
      main = baseUrl.slice(0, cut as number);
      tail = baseUrl.slice(cut as number);
    }
    const trimmed = main.replace(/\/+$/, '');
    if (trimmed.toLowerCase().endsWith(suffix)) return trimmed + tail;
    return trimmed + suffix + tail;
  }
}

/**
 * Ensure the URL has a chat-completions path suffix. Rebuilt via `URL` so
 * query strings and hashes survive: naive string concatenation used to turn
 * `https://h/v1?key=x` into `https://h/v1?key=x/chat/completions`.
 */
export function normalizeChatUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.username || url.password) {
      // userinfo in a provider URL would leak into logs/fetch; reject by
      // stripping to origin+path (callers validate beforehand, this is defense-in-depth).
      url.username = '';
      url.password = '';
    }
    let path = url.pathname.replace(/\/+$/, '');
    if (!ENDPOINT_SUFFIX.test(path)) path += '/chat/completions';
    return `${url.origin}${path}${url.search}${url.hash}`;
  } catch {
    // Not a parseable absolute URL — split off ?/# before suffixing so
    // `host/v1?key=x` doesn't become `host/v1?key=x/chat/completions`.
    const hashIdx = baseUrl.indexOf('#');
    const queryIdx = baseUrl.indexOf('?');
    let main = baseUrl;
    let suffix = '';
    const cut =
      hashIdx !== -1 && queryIdx !== -1
        ? Math.min(hashIdx, queryIdx)
        : hashIdx !== -1
          ? hashIdx
          : queryIdx;
    if (cut !== -1 && cut !== undefined) {
      main = baseUrl.slice(0, cut as number);
      suffix = baseUrl.slice(cut as number);
    }
    const trimmed = main.replace(/\/+$/, '');
    if (ENDPOINT_SUFFIX.test(trimmed)) return trimmed + suffix;
    return trimmed + '/chat/completions' + suffix;
  }
}

/**
 * Resolve credentials for a chat call.
 *
 * Priority: per-request custom provider (frontend settings) → server-side
 * default provider (.env). A request override only needs `baseUrl`; the API
 * key is optional so keyless local providers work.
 */
export function resolveCredentials(
  model?: string,
  override?: { baseUrl?: string; apiKey?: string }
): ChatCredentials {
  if (override?.baseUrl) {
    return {
      url: normalizeChatUrl(override.baseUrl),
      model: model || 'default',
      apiKey: override.apiKey || '',
    };
  }
  const fallback = config.defaultProvider;
  return {
    url: fallback.baseUrl ? normalizeChatUrl(fallback.baseUrl) : '',
    model: model || fallback.model,
    apiKey: fallback.apiKey,
  };
}

/** Resolve the vision (image description) credentials. */
export function resolveVisionCredentials(override?: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}): ChatCredentials {
  const vision = config.vision;
  if (vision.baseUrl && vision.apiKey) {
    return { url: normalizeChatUrl(vision.baseUrl), model: vision.model, apiKey: vision.apiKey };
  }
  // No server-side vision model — describe images with the request's own provider.
  if (override?.baseUrl) {
    return {
      url: normalizeChatUrl(override.baseUrl),
      model: override.model || 'default',
      apiKey: override.apiKey || '',
    };
  }
  return { url: '', model: '', apiKey: '' };
}

export function hasCredentials(creds: ChatCredentials): boolean {
  return Boolean(creds.url);
}

export interface ThinkingParams {
  reasoning_effort?: string;
  max_tokens?: number;
  thinkingEnabled: boolean;
}

/**
 * Maps thinking depth to API parameters.
 *
 * `max_tokens` bounds reasoning AND content together. Reasoning models route a
 * large share of it to `reasoning_content` first — probed on
 * `deepseek-v4.1-flash` (opencode gateway): a `reasoning_effort:'max'` greeting
 * spent 7,185 reasoning tokens of an 8,192 ceiling, i.e. one slightly harder
 * question (a web-search answer) exhausts the budget during thinking, the
 * stream ends with `finish_reason:'stop'` and EMPTY content, and the UI shows a
 * finished timeline with no answer at all. These ceilings are per-turn output
 * caps, not reservations: a model that answers in 200 tokens still pays for
 * 200.
 */
/**
 * Output ceiling per effort. `high` / `max` keep the budgets probed against
 * deepseek-v4.1-flash; the catalog-only levels scale the same way so a
 * `medium` turn is not starved and a `minimal` turn is not given a 32k cap.
 */
const THINKING_BUDGETS: Record<Exclude<ThinkingDepth, 'none'>, number> = {
  minimal: 8_192,
  low: 8_192,
  medium: 16_384,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
};

export function getThinkingParams(depth?: ThinkingDepth): ThinkingParams {
  if (!depth || depth === 'none') return { thinkingEnabled: false };
  const budget = THINKING_BUDGETS[depth];
  if (!budget) return { thinkingEnabled: false };
  return { reasoning_effort: depth, max_tokens: budget, thinkingEnabled: true };
}

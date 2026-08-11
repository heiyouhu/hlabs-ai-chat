import type { ThinkingDepth } from '../types.js';
import { config } from '../config.js';

/** Fully-resolved endpoint + model + key for one upstream call. */
export interface ChatCredentials {
  url: string;
  model: string;
  /** May be empty for keyless local providers (e.g. Ollama, LM Studio). */
  apiKey: string;
}

/** Ensure the URL has a chat-completions path suffix. */
export function normalizeChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (/\/chat\/completions$|\/v1\/messages$|\/responses$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed + '/chat/completions';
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

/** Maps thinking depth to API parameters. */
export function getThinkingParams(depth?: ThinkingDepth): ThinkingParams {
  switch (depth) {
    case 'high':
      return { reasoning_effort: 'high', max_tokens: 4096, thinkingEnabled: true };
    case 'max':
      return { reasoning_effort: 'max', max_tokens: 8192, thinkingEnabled: true };
    case 'none':
    default:
      return { thinkingEnabled: false };
  }
}

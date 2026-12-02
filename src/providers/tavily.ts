import { config } from '../config.js';
import type { TavilyResponse } from '../types.js';
import { readErrorBody, sanitizeErrorMessage, withTimeout } from '../utils/abort.js';
import { assertUrlAllowedWithPin, outboundFetch } from '../utils/outbound.js';
import type { Dispatcher } from 'undici';

/** Pinned so the SSRF gate below has a literal to vet (no runtime templating). */
const TAVILY_URL = 'https://api.tavily.com/search';

/** 请求级密钥（设置面板）优先，其次服务器 .env 的 TAVILY_API_KEY。 */
function resolveSearchKey(apiKey?: string): string {
  return (apiKey || '').trim() || config.tavilyApiKey;
}

export function isSearchConfigured(apiKey?: string): boolean {
  return Boolean(resolveSearchKey(apiKey));
}

/**
 * Searches the web using Tavily API.
 * Returns an answer summary and a list of source results.
 *
 * `options.maxResults` / `options.includeRawContent` serve the deep-research
 * agent: raw page content is what the reading stage analyzes, so it rides
 * alongside the snippet in `rawContent` (separate cap — raw pages can be long,
 * but the context budget downstream is the real gate).
 */
export interface SearchWebOptions {
  maxResults?: number;
  includeRawContent?: boolean;
}

export async function searchWeb(
  query: string,
  signal?: AbortSignal,
  apiKey?: string,
  options?: SearchWebOptions
): Promise<TavilyResponse> {
  const key = resolveSearchKey(apiKey);
  if (!key) {
    return { answer: null, results: [] };
  }
  const trimmed = query.trim().slice(0, 500);
  if (!trimmed) {
    return { answer: null, results: [] };
  }

  const timeout = withTimeout(signal, 30_000);
  try {
    // Same SSRF gate as the chat path: a DNS-pinned dispatcher, so the address
    // vetted before the request is the one actually connected to. This used to
    // be a bare fetch — acceptable while only .env-configured search reached
    // it, not once a chat tool could be driven from a browser-supplied key.
    const gate = await assertUrlAllowedWithPin(TAVILY_URL);
    const response = await outboundFetch(TAVILY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        query: trimmed,
        search_depth: 'advanced',
        max_results: options?.maxResults ?? 5,
        include_answer: true,
        ...(options?.includeRawContent ? { include_raw_content: true } : {}),
      }),
      signal: timeout.signal,
      redirect: 'manual',
      ...(gate.dispatcher ? { dispatcher: gate.dispatcher } : {}),
    } as RequestInit & { dispatcher?: Dispatcher });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Tavily 重定向不被允许 (${response.status})`);
    }

    if (!response.ok) {
      const text = await readErrorBody(response);
      throw new Error(
        `Tavily API error (${response.status})${text ? `: ${sanitizeErrorMessage(text, 500)}` : ''}`
      );
    }

    const data = (await response.json()) as {
      answer: string | null;
      results: {
        title: string;
        url: string;
        content: string;
        raw_content?: string | null;
        published_date?: string;
      }[];
    };

    return {
      answer: data.answer ?? null,
      results: (data.results || []).map((r) => ({
        title: String(r.title || '').slice(0, 500),
        url: String(r.url || '').slice(0, 2000),
        content: String(r.content || '').slice(0, 5000),
        rawContent: r.raw_content ? String(r.raw_content).slice(0, 16_000) : undefined,
        publishedDate: r.published_date ? String(r.published_date).slice(0, 32) : undefined,
      })),
    };
  } finally {
    timeout.cleanup();
  }
}

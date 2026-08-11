import { config } from '../config.js';
import type { TavilyResponse } from '../types.js';
import { readErrorBody, withTimeout } from '../utils/abort.js';

export function isSearchConfigured(): boolean {
  return Boolean(config.tavilyApiKey);
}

/**
 * Searches the web using Tavily API.
 * Returns an answer summary and a list of source results.
 */
export async function searchWeb(query: string, signal?: AbortSignal): Promise<TavilyResponse> {
  if (!config.tavilyApiKey) {
    return { answer: null, results: [] };
  }

  const timeout = withTimeout(signal, 30_000);
  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: config.tavilyApiKey,
        query,
        search_depth: 'advanced',
        max_results: 5,
        include_answer: true,
      }),
      signal: timeout.signal,
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Tavily 重定向不被允许 (${response.status})`);
    }

    if (!response.ok) {
      const text = await readErrorBody(response);
      throw new Error(`Tavily API error (${response.status})${text ? `: ${text}` : ''}`);
    }

    const data = (await response.json()) as {
      answer: string | null;
      results: { title: string; url: string; content: string }[];
    };

    return {
      answer: data.answer ?? null,
      results: (data.results || []).map((r) => ({
        title: String(r.title || '').slice(0, 500),
        url: String(r.url || '').slice(0, 2000),
        content: String(r.content || '').slice(0, 5000),
      })),
    };
  } finally {
    timeout.cleanup();
  }
}

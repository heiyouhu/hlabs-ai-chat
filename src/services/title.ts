import { chatComplete } from '../providers/openai-compatible.js';
import type { Dispatcher } from 'undici';
import type { ChatCredentials } from '../providers/credentials.js';
import { log } from '../utils/logger.js';

/**
 * Generate a short conversation title from the user's first message.
 * Falls back to a prefix of the message when the model is unavailable.
 */
export async function generateTitle(
  message: string,
  credentials: ChatCredentials,
  signal?: AbortSignal,
  dispatcher?: Dispatcher
): Promise<string> {
  const fallback = message.slice(0, 40);
  const messages = [
    { role: 'system' as const, content: '对话标题生成。输出格式：{"title": "..."}' },
    { role: 'user' as const, content: '今天天气怎么样？' },
    { role: 'assistant' as const, content: '{"title": "天气查询"}' },
    { role: 'user' as const, content: '如何用Python写爬虫' },
    { role: 'assistant' as const, content: '{"title": "Python爬虫教程"}' },
    { role: 'user' as const, content: message },
  ];

  try {
    const result = await chatComplete(messages, {
      credentials,
      max_tokens: 100,
      temperature: 0.3,
      signal,
      dispatcher,
    });
    const text = (result.content || result.reasoning || '').trim();
    const jsonMatch = text.match(/"title"\s*:\s*"([^"]+)"/);
    return jsonMatch?.[1] || fallback;
  } catch (err) {
    log.warn('title generation failed', err);
    return fallback;
  }
}

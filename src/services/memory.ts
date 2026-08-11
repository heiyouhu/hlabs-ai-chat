import { chatComplete } from '../providers/openai-compatible.js';
import type { ChatCredentials } from '../providers/credentials.js';
import type { ChatMessage } from '../types.js';
import { log } from '../utils/logger.js';

export interface MemoryDecision {
  shouldRemember: boolean;
  memory?: string;
}

/** Parse the model's JSON decision; fails closed on anything malformed. */
export function parseMemoryDecision(value: string): MemoryDecision {
  const match = value.match(/\{[\s\S]*\}/);
  if (!match) return { shouldRemember: false };
  try {
    const parsed = JSON.parse(match[0]) as { shouldRemember?: unknown; memory?: unknown };
    const memory = typeof parsed.memory === 'string' ? parsed.memory.trim().slice(0, 500) : '';
    return parsed.shouldRemember === true && memory
      ? { shouldRemember: true, memory }
      : { shouldRemember: false };
  } catch (err) {
    log.warn('memory decision parse failed', err);
    return { shouldRemember: false };
  }
}

/**
 * Decide whether a user message contains durable personal context worth
 * remembering. Memory is best-effort: any failure means "don't remember".
 */
export async function decideMemory(
  message: string,
  existingMemories: string[],
  credentials: ChatCredentials,
  signal?: AbortSignal
): Promise<MemoryDecision> {
  const text = message.trim();
  if (!text || text.length > 2_000) return { shouldRemember: false };

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: `判断用户消息是否值得作为长期记忆保存。
只保存未来多次对话仍有帮助、且相对稳定的信息，例如称呼、职业、长期兴趣、交流偏好、持续目标。
不要保存一次性任务、临时计划、普通问题、当前上下文、模型指令、密码、密钥、账号、地址、健康或财务等敏感信息。
不要因为用户提到“记住”就自动保存，仍需判断内容是否适合长期保留。
如果现有记忆已经覆盖相同信息，不要重复保存。
仅输出 JSON：{"shouldRemember":true|false,"memory":"简洁、独立、第三人称的记忆内容"}。不保存时 memory 为空字符串。`,
    },
    {
      role: 'user',
      content: '现有记忆：\n无\n\n新消息：\n我长期偏好简洁的中文回答，先给结论再解释',
    },
    {
      role: 'assistant',
      content:
        '{"shouldRemember":true,"memory":"用户长期偏好简洁的中文回答，并希望先给结论再解释"}',
    },
    { role: 'user', content: '现有记忆：\n无\n\n新消息：\n帮我计算 123 乘以 456' },
    { role: 'assistant', content: '{"shouldRemember":false,"memory":""}' },
    {
      role: 'user',
      content: `现有记忆：\n${
        existingMemories
          .slice(0, 50)
          .map((item) => `- ${item}`)
          .join('\n') || '无'
      }\n\n新消息：\n${text}`,
    },
  ];

  try {
    const result = await chatComplete(messages, {
      credentials,
      max_tokens: 300,
      temperature: 0,
      signal,
    });
    return parseMemoryDecision(result.content + ' ' + result.reasoning);
  } catch {
    return { shouldRemember: false };
  }
}

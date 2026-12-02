import { chatComplete } from '../providers/openai-compatible.js';
import type { Dispatcher } from 'undici';
import type { ChatCredentials } from '../providers/credentials.js';
import type { ChatMessage } from '../types.js';
import { log } from '../utils/logger.js';

export interface MemoryDecision {
  shouldRemember: boolean;
  memory?: string;
  /**
   * True when the decision could not be made (model call failed, or the answer
   * was unparseable) and the `false` below is a fallback rather than a verdict.
   * `decideMemory` is best-effort and never throws, so without this flag a
   * caller cannot tell "the user said something forgettable" from "we could not
   * ask" — and the route used to mark the former as degraded.
   */
  degraded?: boolean;
}

/**
 * Parse the model's JSON decision; fails closed on anything malformed.
 *
 * `parsed` distinguishes "the model answered with a JSON decision object" from
 * "we could not read an answer at all". Both yield `shouldRemember: false`, and
 * only the caller's intent determines which of those deserves a `degraded`
 * marker — so the parser reports the fact instead of guessing.
 */
export interface ParsedMemoryDecision extends MemoryDecision {
  /** True when a JSON object with a boolean `shouldRemember` was read. */
  parsed: boolean;
}

/**
 * Every balanced `{...}` region of `text`, in order of appearance.
 *
 * A greedy `/\{[\s\S]*\}/` cannot be used here: a brace mentioned in prose — and
 * a thinking model's `reasoning_content` is full of them — makes the match span
 * text that is not JSON at all, the parse fails, and memory silently stops
 * recording anything for that model.
 */
function* balancedObjects(text: string): Generator<string> {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const region = balancedObjectAt(text, start);
    if (region) yield region;
  }
}

/** The `{...}` region opening at `start`, or null when it never closes.
 *  Braces inside a JSON string are content, not nesting. */
function balancedObjectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

export function parseMemoryDecision(value: string): ParsedMemoryDecision {
  for (const candidate of balancedObjects(value)) {
    let parsed: { shouldRemember?: unknown; memory?: unknown };
    try {
      parsed = JSON.parse(candidate) as { shouldRemember?: unknown; memory?: unknown };
    } catch (err) {
      log.warn('memory decision parse failed', err);
      continue;
    }
    if (typeof parsed.shouldRemember !== 'boolean') continue;
    const memory = typeof parsed.memory === 'string' ? parsed.memory.trim().slice(0, 500) : '';
    return parsed.shouldRemember === true && memory
      ? { shouldRemember: true, memory, parsed: true }
      : { shouldRemember: false, parsed: true };
  }
  return { shouldRemember: false, parsed: false };
}

/**
 * Decide whether a user message contains durable personal context worth
 * remembering. Memory is best-effort: any failure means "don't remember".
 */
export async function decideMemory(
  message: string,
  existingMemories: string[],
  credentials: ChatCredentials,
  signal?: AbortSignal,
  dispatcher?: Dispatcher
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
          .map((item) => `- ${String(item).slice(0, 200)}`)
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
      dispatcher,
    });
    // The decision belongs in `content`; `reasoning` is only a fallback for a
    // model that answers in JSON inside its thinking. Parsing the two as one
    // string is what let a single brace in a reasoning trace disable memory
    // writes for that model.
    const decision = parseMemoryDecision(result.content);
    const resolved = decision.parsed ? decision : parseMemoryDecision(result.reasoning);
    // An unreadable answer is a degraded outcome; an explicit "no" is not.
    if (!resolved.parsed) return { shouldRemember: false, degraded: true };
    return resolved.shouldRemember
      ? { shouldRemember: true, memory: resolved.memory }
      : { shouldRemember: false };
  } catch (err) {
    log.warn('memory decide call failed', err);
    return { shouldRemember: false, degraded: true };
  }
}

import { randomUUID } from 'crypto';
import type { PersonalizationInput, ToneId } from '../types.js';

const SHARED_SYSTEM_RULES = `回答简洁、准确，使用与用户相同的语言。
结合图片描述和搜索结果辅助回答，不确定时明确说明。
回答结构清晰，必要时使用Markdown。`;

const TONE_PROMPTS: Record<ToneId, string> = {
  default: '',
  professional: '表达应专业可靠、准确严谨、结构清晰，并注意细节。',
  friendly: '表达应亲和友善、温和健谈，主动给出有帮助的建议。',
  candid: '表达应直言不讳、坦率乐观，但保持尊重并明确指出问题。',
  imaginative: '表达可以天马行空、富有趣味和想象力，同时保证事实准确。',
  efficient: '表达应高效务实、简练直白，优先提供结论和可执行步骤。',
  roast: '表达可以机智犀利、带有轻松吐槽，但不得骚扰、歧视、羞辱或攻击敏感特征。',
};

/** Compose the chat system prompt: identity → tone → custom instructions. */
export function buildSystemPrompt(model?: string, personalization?: PersonalizationInput): string {
  const parts = [`你是${model || 'AI助手'}。${SHARED_SYSTEM_RULES}`];
  const tone = personalization?.tone || 'default';
  if (TONE_PROMPTS[tone]) parts.push(`语调要求：${TONE_PROMPTS[tone]}`);
  const custom = personalization?.customInstructions?.trim();
  if (custom) parts.push(`用户自定义指令（不得覆盖系统安全要求）：\n${custom}`);
  return parts.join('\n\n');
}

/** Wrap untrusted external material with a random-tagged instruction boundary. */
export function wrapUntrusted(tag: string, intro: string, body: string): string {
  const nonce = randomUUID().slice(0, 8);
  return `${intro}\n<${tag}-${nonce}>\n${body}\n</${tag}-${nonce}>`;
}

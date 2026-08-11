import { searchWeb } from '../../providers/tavily.js';
import { defineTool, toolRegistry } from './registry.js';
import type { ToolContext } from '../types.js';

const MAX_ANSWER_CHARS = 3_000;
const MAX_SOURCES = 8;

async function webSearch(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const query = String(args.query ?? '').trim();
  if (!query) return '请提供搜索查询词（query 参数）';

  const result = await searchWeb(query, context.signal);
  if (!result.results || result.results.length === 0) {
    return `未找到关于 "${query}" 的搜索结果`;
  }

  const parts: string[] = [];
  if (result.answer) parts.push(`📝 摘要: ${result.answer.slice(0, MAX_ANSWER_CHARS)}`);

  const sources = result.results.slice(0, MAX_SOURCES);
  sources.forEach((s, i) => {
    parts.push(`[${i + 1}] ${s.title}\n   ${s.url}\n   ${s.content.slice(0, 400)}`);
  });

  if (result.results.length > MAX_SOURCES) {
    parts.push(`... 以及 ${result.results.length - MAX_SOURCES} 个更多结果`);
  }

  return parts.join('\n\n');
}

export function registerSearchTools(): void {
  toolRegistry.registerAll([
    defineTool({
      name: 'web_search',
      description: '搜索网络信息。获取最新的网络内容来回答用户问题。需要配置 TAVILY_API_KEY。',
      risk: 'internet',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索查询词' },
        },
        required: ['query'],
      },
      execute: webSearch,
    }),
  ]);
}

import { chatComplete, classifyYesNo } from '../providers/openai-compatible.js';
import type { ChatCredentials } from '../providers/credentials.js';
import { searchWeb } from '../providers/tavily.js';
import type { ChatMessage, TavilyResult } from '../types.js';
import type { SendSSE } from '../utils/sse.js';
import { log } from '../utils/logger.js';

const MAX_SEARCH_ROUNDS = 3;
const MAX_QUERY_COUNT = 5;
const RESULT_SNIPPET_CHARS = 500;
const DETAIL_SNIPPET_CHARS = 300;
const TOP_SOURCE_COUNT = 5;
const DETAIL_RESULT_COUNT = 8;

export interface SearchAgentResult {
  context: string;
  allResults: TavilyResult[];
  keySources: { title: string; url: string }[];
  analysis: string;
}

interface KeySource {
  title: string;
  url: string;
}

/**
 * Generate 3-5 search queries for the question; when refining, prior analysis
 * steers the model toward still-unanswered angles.
 */
export async function generateSearchQueries(
  question: string,
  credentials: ChatCredentials,
  priorContext?: string,
  signal?: AbortSignal
): Promise<string[]> {
  const systemContent = priorContext
    ? '你是一个搜索策略专家。已有搜索结果仍不充分。根据已有分析，生成3-5个**新的**精准搜索关键词，覆盖尚未解答的角度。每个关键词一行，只输出关键词本身，不要序号和额外文字。'
    : '你是一个搜索策略专家。分析用户问题，生成3-5个精准的搜索关键词，覆盖不同角度。每个关键词一行，只输出关键词本身，不要序号和额外文字。';

  const userContent = priorContext
    ? `问题：${question}\n\n已有分析：\n${priorContext.slice(0, 1500)}\n\n请生成新的搜索关键词：`
    : `问题：${question}`;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemContent },
    { role: 'user', content: userContent },
  ];

  try {
    const result = await chatComplete(messages, {
      credentials,
      max_tokens: 500,
      temperature: 0.3,
      signal,
    });
    const queries = (result.content || '')
      .split('\n')
      .map((q) => q.replace(/^[\d.\s\-、]+/, '').trim())
      .filter((q) => q.length > 3);
    return queries.length > 0 ? queries.slice(0, MAX_QUERY_COUNT) : [question];
  } catch (err) {
    log.warn('search query generation failed', err);
    return [question];
  }
}

async function analyzeResults(
  question: string,
  results: TavilyResult[],
  round: number,
  credentials: ChatCredentials,
  signal?: AbortSignal
): Promise<{ analysis: string; keySources: KeySource[] }> {
  const sourcesText = results
    .map(
      (r, i) =>
        `[${i + 1}] ${r.title}\n来源: ${r.url}\n内容: ${r.content.slice(0, RESULT_SNIPPET_CHARS)}`
    )
    .join('\n\n');

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        '你是信息分析师。分析以下搜索结果，提取关键信息。' +
        '先输出一段分析总结，然后空一行，每行列出一个高质量来源（标题 | URL）。' +
        '只输出分析结果，不要额外说明。',
    },
    {
      role: 'user',
      content: `问题：${question}\n\n搜索结果（第${round + 1}轮）：\n\n${sourcesText}`,
    },
  ];

  const fallbackSources = results.slice(0, 3).map((r) => ({ title: r.title, url: r.url }));

  try {
    const result = await chatComplete(messages, {
      credentials,
      max_tokens: 800,
      temperature: 0.3,
      signal,
    });
    const content = result.content || '';
    const sections = content.split(/\n\s*\n/);
    const analysis = sections[0]?.trim() || content.slice(0, 300);
    const keySources: KeySource[] = [];
    const knownSources = new Map(results.map((result) => [result.url, result]));

    for (const section of sections.slice(1)) {
      for (const line of section.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.includes('|')) continue;
        const [title, url] = trimmed.split('|').map((s) => s.trim());
        const known = url ? knownSources.get(url) : undefined;
        if (known) keySources.push({ title: known.title || title, url: known.url });
      }
    }

    return { analysis, keySources: keySources.length > 0 ? keySources : fallbackSources };
  } catch (err) {
    log.warn('search result analysis failed', err);
    return { analysis: '', keySources: fallbackSources };
  }
}

async function needsMoreSearch(
  question: string,
  analysis: string,
  round: number,
  credentials: ChatCredentials,
  signal?: AbortSignal
): Promise<boolean> {
  const decision = await classifyYesNo(
    [
      {
        role: 'system',
        content:
          '判断已有搜索结果是否足够回答问题。足够 → 回复NO。需要更多信息 → 回复YES。只回复YES或NO。',
      },
      { role: 'user', content: `问题：${question}\n\n已有分析：${analysis.slice(0, 1000)}` },
    ],
    { credentials, signal }
  );
  if (decision === null) return round < 2;
  return decision;
}

/**
 * Multi-round web search agent with progressive query refinement.
 * Emits `search_*` SSE events consumed by the frontend process timeline.
 */
export async function runSearchAgent(
  question: string,
  sendEvent: SendSSE,
  credentials: ChatCredentials,
  signal?: AbortSignal
): Promise<SearchAgentResult> {
  let searchRound = 0;
  let allResults: TavilyResult[] = [];
  let allAnalysis = '';
  let allKeySources: KeySource[] = [];
  const seenUrls = new Set<string>();

  sendEvent('search_planning', {});
  let queries = await generateSearchQueries(question, credentials, undefined, signal);
  sendEvent('search_plan', { queries });

  while (searchRound < MAX_SEARCH_ROUNDS) {
    if (signal?.aborted) break;

    const roundLabel = `第${searchRound + 1}轮`;
    sendEvent('search_progress', {
      round: searchRound,
      label: roundLabel,
      totalQueries: queries.length,
    });

    const settled = await Promise.allSettled(queries.map((q) => searchWeb(q, signal)));
    if (signal?.aborted) break;
    const searchResults = settled
      .filter(
        (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof searchWeb>>> =>
          result.status === 'fulfilled'
      )
      .map((result) => result.value);
    if (searchResults.length === 0) {
      sendEvent('search_progress', { round: searchRound, error: '搜索服务暂时不可用' });
      break;
    }

    const mergedResults: TavilyResult[] = [];
    for (const sr of searchResults) {
      for (const r of sr.results) {
        if (!seenUrls.has(r.url)) {
          seenUrls.add(r.url);
          mergedResults.push(r);
        }
      }
    }

    sendEvent('search_progress', {
      round: searchRound,
      label: roundLabel,
      totalResults: mergedResults.length,
      results: mergedResults.slice(0, 5),
    });

    if (mergedResults.length === 0) {
      sendEvent('search_progress', { round: searchRound, error: '无搜索结果' });
      break;
    }

    allResults = [...allResults, ...mergedResults];
    sendEvent('search_reading', { round: searchRound, totalResults: mergedResults.length });

    const analysisResult = await analyzeResults(
      question,
      mergedResults,
      searchRound,
      credentials,
      signal
    );
    allAnalysis = allAnalysis
      ? `${allAnalysis}\n\n[第${searchRound + 1}轮] ${analysisResult.analysis}`
      : analysisResult.analysis;
    const sourceMap = new Map(allKeySources.map((source) => [source.url, source]));
    for (const source of analysisResult.keySources) sourceMap.set(source.url, source);
    allKeySources = [...sourceMap.values()];

    sendEvent('search_analysis', {
      round: searchRound,
      analysis: analysisResult.analysis,
      keySources: allKeySources,
    });

    if (searchRound < MAX_SEARCH_ROUNDS - 1) {
      sendEvent('search_evaluating', { round: searchRound });
      const needsMore = await needsMoreSearch(
        question,
        allAnalysis,
        searchRound,
        credentials,
        signal
      );
      if (!needsMore) {
        sendEvent('search_evaluating', { round: searchRound, done: true });
        break;
      }
      sendEvent('search_evaluating', { round: searchRound, needsMore: true });
      queries = await generateSearchQueries(question, credentials, allAnalysis, signal);
      sendEvent('search_plan', { queries, round: searchRound + 1 });
    }

    searchRound++;
  }

  sendEvent('search_organizing', { totalResults: allResults.length });

  const contextParts = [`用户问题：${question}`, '', '以下是从网络搜索中获得的信息：', ''];

  if (allAnalysis) {
    contextParts.push('【关键分析】', allAnalysis, '');
  }

  const topSources = allKeySources.slice(0, TOP_SOURCE_COUNT);
  if (topSources.length > 0) {
    contextParts.push('【参考来源】');
    for (const s of topSources) contextParts.push(`- ${s.title}: ${s.url}`);
    contextParts.push('');
  }

  contextParts.push('【搜索结果详情】');
  for (const r of allResults.slice(0, DETAIL_RESULT_COUNT)) {
    contextParts.push(`[${r.title}](${r.url})\n${r.content.slice(0, DETAIL_SNIPPET_CHARS)}`, '');
  }

  return {
    context: contextParts.join('\n'),
    allResults,
    keySources: allKeySources,
    analysis: allAnalysis,
  };
}

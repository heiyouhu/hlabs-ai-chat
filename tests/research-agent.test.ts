import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatCredentials } from '../src/providers/credentials.js';
import {
  generateClarifyQuestions,
  resolveResearchPreset,
  runDeepResearch,
} from '../src/services/research-agent.js';

const credentials: ChatCredentials = {
  url: 'https://mock.test/v1',
  apiKey: 'k',
  model: 'test-model',
};

interface RecordedRequest {
  url: string;
  body: any;
}

const TAVILY_URL = 'https://api.tavily.com/search';

function sseResponse(content: string): Response {
  const sse =
    `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n` + 'data: [DONE]\n\n';
  return new Response(sse, { status: 200 });
}

/**
 * Routes by URL and system-prompt marker so every research-stage model call
 * gets a deterministic answer regardless of arrival order.
 */
function mockResearchFetch(
  recorded: RecordedRequest[],
  options?: {
    tavilyResults?: any[];
    tavilyError?: boolean;
    refineVerdict?: string;
    outline?: string;
  }
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const body = JSON.parse(init.body as string);
    recorded.push({ url: String(url), body });

    if (String(url).startsWith(TAVILY_URL)) {
      if (options?.tavilyError) throw new Error('Tavily API error (500)');
      return new Response(JSON.stringify({ answer: null, results: options?.tavilyResults ?? [] }), {
        status: 200,
      });
    }

    const system: string = body.messages?.find((m: any) => m.role === 'system')?.content ?? '';
    if (system.includes('深度研究策划专家')) {
      return sseResponse('REASONING:\n围绕主题展开研究\nQUERIES:\n主题 背景\n主题 现状');
    }
    if (system.includes('研究分析师')) {
      return sseResponse('- 关键要点一\n\n来源A | https://a.test/1');
    }
    if (system.includes('评估一次深度研究')) {
      return sseResponse(options?.refineVerdict ?? 'NO');
    }
    if (system.includes('研究报告架构师')) {
      return sseResponse(options?.outline ?? '- 概述\n- 背景\n- 结论');
    }
    throw new Error(`unexpected LLM call: ${system.slice(0, 40)}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('resolveResearchPreset: quick is fixed, deep follows config caps', () => {
  const quick = resolveResearchPreset('quick');
  assert.equal(quick.rounds, 2);
  assert.equal(quick.timeBudgetMs, 120_000);
  assert.equal(quick.includeRawContent, false);

  const deep = resolveResearchPreset('deep');
  assert.ok(deep.rounds >= 1 && deep.rounds <= 10, 'deep rounds must be bounded');
  assert.equal(deep.includeRawContent, true);
});

test('generateClarifyQuestions parses up to three questions and strips bullets', async () => {
  const recorded: RecordedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const body = JSON.parse(init.body as string);
    recorded.push({ url: String(url), body });
    return new Response(
      JSON.stringify({
        choices: [
          { message: { content: '- 目标用户是谁？\n* 时间范围？\n1. 输出形式？\n- 第四个不收' } },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  try {
    const questions = await generateClarifyQuestions('研究某个主题', credentials);
    assert.deepEqual(questions, ['目标用户是谁？', '时间范围？', '输出形式？']);
    // The clarify call is a small non-streaming completion.
    assert.equal(recorded[0].body.stream, false);
    assert.ok(recorded[0].body.max_tokens <= 500);
  } finally {
    globalThis.fetch = original;
  }
});

test('generateClarifyQuestions: 「无」 and provider failures both degrade to []', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '无' } }] }), {
      status: 200,
    })) as typeof fetch;
  try {
    assert.deepEqual(await generateClarifyQuestions('研究某个主题', credentials), []);
  } finally {
    globalThis.fetch = original;
  }

  globalThis.fetch = (async () => {
    throw new Error('connection refused');
  }) as typeof fetch;
  try {
    assert.deepEqual(await generateClarifyQuestions('研究某个主题', credentials), []);
  } finally {
    globalThis.fetch = original;
  }
});

test('runDeepResearch: one round, refine says done, outline and context are assembled', async () => {
  const recorded: RecordedRequest[] = [];
  const events: Array<{ event: string; data: any }> = [];
  const restore = mockResearchFetch(recorded, {
    tavilyResults: [
      { title: '来源A', url: 'https://a.test/1', content: '片段A', raw_content: '全文A' },
      { title: '来源B', url: 'https://b.test/2', content: '片段B' },
    ],
    refineVerdict: 'NO',
  });
  try {
    const result = await runDeepResearch(
      '研究某个主题',
      (event, data) => events.push({ event, data }),
      credentials,
      undefined,
      {
        depth: 'deep',
        searchApiKey: 'tvly-test',
        preset: { rounds: 2 },
        clarifications: [{ question: '范围？', answer: '中国市场' }],
      }
    );

    assert.equal(result.rounds, 1, 'refine-done after round one must count that round');
    assert.equal(result.allResults.length, 2);
    assert.ok(result.keySources.length > 0);
    assert.deepEqual(result.outline, ['概述', '背景', '结论']);
    assert.match(result.context, /【研究简报】/);
    assert.match(result.context, /【分主题研究笔记】/);
    assert.match(result.context, /【报告大纲】/);
    assert.match(result.context, /【参考来源】/);
    assert.match(result.context, /中国市场/, 'clarification answers ride into the brief');
    assert.match(result.context, /全文A/, 'raw content preferred for deep preset reading');
    assert.ok(!result.degraded);

    const kinds = events.map((e) => e.event);
    assert.ok(kinds.includes('search_planning'));
    assert.ok(kinds.includes('search_plan'));
    assert.ok(kinds.includes('search_reading'));
    assert.ok(kinds.includes('search_analysis'));
    assert.ok(kinds.includes('search_organizing'));
    assert.ok(kinds.includes('research_outline'));
    assert.equal(kinds[0], 'search_planning');
    assert.equal(kinds.at(-1), 'search_organizing');
  } finally {
    restore();
  }
});

test('runDeepResearch: duplicate URLs across queries are deduped', async () => {
  const recorded: RecordedRequest[] = [];
  const restore = mockResearchFetch(recorded, {
    tavilyResults: [
      { title: '同源', url: 'https://same.test/1', content: '片段' },
      { title: '同源', url: 'https://same.test/1', content: '片段' },
    ],
    refineVerdict: 'NO',
  });
  try {
    const events: Array<{ event: string; data: any }> = [];
    const result = await runDeepResearch(
      '研究某个主题',
      (event, data) => events.push({ event, data }),
      credentials,
      undefined,
      {
        depth: 'quick',
        searchApiKey: 'tvly-test',
        preset: { rounds: 1 },
      }
    );
    assert.equal(result.allResults.length, 1, 'same URL from two queries counts once');
    assert.equal(result.rounds, 1);
  } finally {
    restore();
  }
});

test('runDeepResearch: exhausted time budget degrades without throwing', async () => {
  const recorded: RecordedRequest[] = [];
  const events: Array<{ event: string; data: any }> = [];
  const restore = mockResearchFetch(recorded, {
    tavilyResults: [{ title: '来源A', url: 'https://a.test/1', content: '片段A' }],
  });
  try {
    const result = await runDeepResearch(
      '研究某个主题',
      (event, data) => events.push({ event, data }),
      credentials,
      undefined,
      {
        depth: 'deep',
        searchApiKey: 'tvly-test',
        preset: { timeBudgetMs: 0 },
      }
    );
    assert.equal(result.rounds, 0);
    assert.equal(result.context, '');
    assert.equal(result.degraded, true);
    // Planning still ran; the loop never reached search_organizing with data.
    assert.equal(events[0].event, 'search_planning');
  } finally {
    restore();
  }
});

test('runDeepResearch: total search outage surfaces the failure reasons', async () => {
  const recorded: RecordedRequest[] = [];
  const restore = mockResearchFetch(recorded, { tavilyError: true });
  try {
    const result = await runDeepResearch('研究某个主题', () => {}, credentials, undefined, {
      depth: 'quick',
      searchApiKey: 'tvly-test',
    });
    assert.equal(result.context, '');
    assert.equal(result.allResults.length, 0);
    assert.ok(result.searchErrors && result.searchErrors.length > 0);
  } finally {
    restore();
  }
});

test('runDeepResearch: unparseable refine verdict stops instead of billing another round', async () => {
  const recorded: RecordedRequest[] = [];
  const restore = mockResearchFetch(recorded, {
    tavilyResults: [{ title: '来源A', url: 'https://a.test/1', content: '片段A' }],
    refineVerdict: '嗯……我觉得可能差不多还可以了吧',
  });
  try {
    const events: Array<{ event: string; data: any }> = [];
    const result = await runDeepResearch(
      '研究某个主题',
      (event, data) => events.push({ event, data }),
      credentials,
      undefined,
      {
        depth: 'deep',
        searchApiKey: 'tvly-test',
        preset: { rounds: 3 },
      }
    );
    assert.equal(result.rounds, 1, 'noise verdict must not trigger round two');
    const evaluates = events.filter((e) => e.event === 'search_evaluating');
    assert.ok(evaluates.some((e) => e.data.done === true));
  } finally {
    restore();
  }
});

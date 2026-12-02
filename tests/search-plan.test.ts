import assert from 'node:assert/strict';
import test from 'node:test';
import {
  liveReasoningFromPlan,
  parseSearchPlan,
  planSearch,
  resolveSearchTopic,
  runSearchAgent,
} from '../src/services/search-agent.js';
import { shouldSearchForChat } from '../src/services/chat-pipeline.js';

const CREDS = { url: 'https://mock.test/v1/chat/completions', apiKey: 'k', model: 'm' };

test('liveReasoningFromPlan hides QUERIES while streaming', () => {
  const visible = liveReasoningFromPlan(
    'REASONING:\n用户想了解正式版反响。\nQUERIES:\nDeepSeek v4 反响\n'
  );
  assert.match(visible, /正式版反响/);
  assert.doesNotMatch(visible, /QUERIES|DeepSeek v4 反响/);
});

test('parseSearchPlan reads labeled REASONING / QUERIES blocks', () => {
  const parsed = parseSearchPlan(
    'REASONING:\n用户想了解 Grok 最新型号。\nQUERIES:\nGrok 最新模型\nGrok 4.5 发布\n',
    'grok最新模型'
  );
  assert.match(parsed.reasoning, /Grok 最新型号/);
  assert.deepEqual(parsed.queries, ['Grok 最新模型', 'Grok 4.5 发布']);
});

test('parseSearchPlan accepts Chinese labels', () => {
  const parsed = parseSearchPlan(
    '思考：需要覆盖发布与评测。\n查询：\nGrok 发布\nGrok review\n',
    'grok'
  );
  assert.match(parsed.reasoning, /发布与评测/);
  assert.ok(parsed.queries.includes('Grok 发布'));
});

test('parseSearchPlan falls back to rewritten queries, not the raw user sentence', () => {
  const parsed = parseSearchPlan('无法解析的一团输出', '你搜一下 grok');
  assert.ok(parsed.queries.length >= 1);
  assert.ok(
    parsed.queries.every((q) => q !== '你搜一下 grok'),
    'fallback queries must not be the raw user sentence'
  );
  assert.match(parsed.reasoning, /grok/i);
  assert.doesNotMatch(parsed.reasoning, /规划步骤异常|推理失败/);
});

test('planSearch returns fallback plan when the model call fails', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  try {
    const plan = await planSearch('你搜一下 grok', CREDS);
    assert.ok(plan.queries.some((q) => /grok/i.test(q)));
    assert.ok(!plan.queries.includes('你搜一下 grok'));
    assert.doesNotMatch(plan.reasoning, /规划步骤异常/);
  } finally {
    globalThis.fetch = original;
  }
});

interface ClassifierReply {
  content?: string;
  reasoning?: string;
}

/** Capture classifier request bodies while answering with a fixed reply. */
function mockClassifierCapture(reply: ClassifierReply): {
  bodies: Record<string, unknown>[];
  restore: () => void;
} {
  const bodies: Record<string, unknown>[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    if (body.stream === false) {
      bodies.push(body);
      const message: Record<string, string> = { content: reply.content ?? '' };
      if (reply.reasoning !== undefined) message.reasoning_content = reply.reasoning;
      return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
    }
    return new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n', {
      status: 200,
    });
  }) as typeof fetch;
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('classifier gets a token budget that reasoning models cannot eat whole', async () => {
  // Regression: max_tokens 20 made deepseek-style reasoning models spend the whole
  // budget on reasoning_content, return empty content, and silently skip the search.
  const { bodies, restore } = mockClassifierCapture({ content: 'NO' });
  try {
    await shouldSearchForChat([{ role: 'user', content: '帮我看看这个函数的复杂度' }], CREDS);
  } finally {
    restore();
  }
  assert.equal(bodies.length, 1, 'classifier must run exactly once');
  const maxTokens = bodies[0].max_tokens as number;
  assert.ok(maxTokens >= 512, `classifier max_tokens must be >= 512, got ${maxTokens}`);
  assert.equal(bodies[0].temperature, 0);
});

test('classifier prompt carries the latest question, context and the current date', async () => {
  const { bodies, restore } = mockClassifierCapture({ content: 'NO' });
  try {
    await shouldSearchForChat(
      [
        { role: 'user', content: 'HLabs 是什么' },
        { role: 'assistant', content: '一个本地优先的聊天应用' },
        { role: 'user', content: '它的搜索功能最近有什么变化' },
      ],
      CREDS
    );
  } finally {
    restore();
  }
  const messages = bodies[0].messages as { role: string; content: string }[];
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const user = messages.find((m) => m.role === 'user')?.content ?? '';
  assert.match(system, /联网搜索路由判断器/);
  assert.match(system, /不确定时回答 YES/);
  const today = new Date();
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
  assert.ok(system.includes(stamp), 'prompt must carry the current date');
  assert.match(user, /【用户最新问题】/);
  assert.match(user, /它的搜索功能最近有什么变化/, 'latest question must be included');
  assert.match(user, /HLabs 是什么/, 'recent context must be included');
});

test('classifier verdict wins over the keyword heuristics (auto mode)', async () => {
  // The model answers YES on questions no keyword list would catch.
  for (const question of [
    'OpenAI 最近的发布会讲了什么',
    'M4 MacBook Air 的售价是多少',
    '这家公司去年换 CEO 了吗',
  ]) {
    const { restore } = mockClassifierCapture({ content: 'YES' });
    try {
      const yes = await shouldSearchForChat([{ role: 'user', content: question }], CREDS);
      assert.equal(yes, true, `"${question}" must search when the classifier says YES`);
    } finally {
      restore();
    }
  }
});

test('classifier verdict YES survives reasoning that ends in NO', async () => {
  const { restore } = mockClassifierCapture({
    content: 'YES',
    reasoning: '用户问的是价格，训练数据没有实时数据。是否需要搜索？前面说了需要。所以不是 NO。',
  });
  try {
    const yes = await shouldSearchForChat(
      [{ role: 'user', content: 'M4 MacBook Air 的售价是多少' }],
      CREDS
    );
    assert.equal(yes, true);
  } finally {
    restore();
  }
});

test('classifier verdict NO keeps stable-knowledge questions search-free', async () => {
  for (const question of ['什么是向量数据库', 'Python asyncio.gather 怎么用']) {
    const { restore } = mockClassifierCapture({ content: 'NO' });
    try {
      const no = await shouldSearchForChat([{ role: 'user', content: question }], CREDS);
      assert.equal(no, false, `"${question}" must not search when the classifier says NO`);
    } finally {
      restore();
    }
  }
});

test('fast-path guard: 翻译/改写 given text no longer rides the 天气/今天 shortcut', async () => {
  for (const text of ['把这句话翻译成英文：今天天气不错', '把这段文字润色一下，说的是最新价格']) {
    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
      calls += 1;
      const body = JSON.parse(String(init.body || '{}'));
      if (body.stream === false) {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'NO' } }] }), {
          status: 200,
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
      });
    }) as typeof fetch;
    try {
      const result = await shouldSearchForChat([{ role: 'user', content: text }], CREDS);
      assert.equal(result, false, `"${text}" must be decided by the classifier`);
      assert.ok(calls >= 1, `"${text}" must not be decided by the keyword fast path`);
    } finally {
      globalThis.fetch = original;
    }
  }
});

test('fast-path guard: an explicit 搜一下 still wins over the task verbs', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('classifier should not run');
  }) as typeof fetch;
  try {
    assert.equal(
      await shouldSearchForChat([{ role: 'user', content: '帮我搜一下这段话的英文原文' }], CREDS),
      true
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('classifier failure falls back to a factual-question heuristic, not a keyword list', async () => {
  const restore = mockClassifier('fail');
  try {
    // No keyword from the old list, but a question about a product + price.
    assert.equal(
      await shouldSearchForChat([{ role: 'user', content: 'M4 MacBook Air 的售价是多少' }], CREDS),
      true
    );
    assert.equal(
      await shouldSearchForChat([{ role: 'user', content: 'OpenAI 最近的发布会讲了什么' }], CREDS),
      true
    );
    // Coding/rewrite asks must still stay search-free on the fallback path.
    assert.equal(
      await shouldSearchForChat([{ role: 'user', content: '帮我重构这个函数' }], CREDS),
      false
    );
    assert.equal(
      await shouldSearchForChat([{ role: 'user', content: '不要搜索，直接改这段注释' }], CREDS),
      false
    );
  } finally {
    restore();
  }
});

function mockClassifier(answer: 'YES' | 'NO' | 'fail'): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    if (body.stream === false) {
      if (answer === 'fail') throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }), {
        status: 200,
      });
    }
    return new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n', {
      status: 200,
    });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('shouldSearchForChat fast-path: 搜一下 skips classifier', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('classifier should not run');
  }) as typeof fetch;
  try {
    const yes = await shouldSearchForChat(
      [{ role: 'user', content: '搜一下 grok 最新模型' }],
      CREDS
    );
    assert.equal(yes, true);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('shouldSearchForChat fast-path: lone 搜索', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('classifier should not run');
  }) as typeof fetch;
  try {
    assert.equal(await shouldSearchForChat([{ role: 'user', content: '搜索' }], CREDS), true);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('shouldSearchForChat does not fast-path on 不要搜索 / 刚才搜索过了', async () => {
  const restore = mockClassifier('NO');
  try {
    const noBare = await shouldSearchForChat([{ role: 'user', content: '不要搜索这个' }], CREDS);
    assert.equal(noBare, false);
    const mentioned = await shouldSearchForChat(
      [{ role: 'user', content: '刚才搜索过了，总结一下' }],
      CREDS
    );
    assert.equal(mentioned, false);
  } finally {
    restore();
  }
});

test('shouldSearchForChat: binary search / 查一下 不再触发 fast-path', async () => {
  const restore = mockClassifier('NO');
  try {
    const binary = await shouldSearchForChat(
      [{ role: 'user', content: 'how does binary search work' }],
      CREDS
    );
    assert.equal(binary, false);
    const lookup = await shouldSearchForChat(
      [{ role: 'user', content: '查一下这个函数的用法' }],
      CREDS
    );
    assert.equal(lookup, false);
  } finally {
    restore();
  }
});

test('shouldSearchForChat: 否定语境即使含 搜索一下 也不走 fast-path', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    calls += 1;
    const body = JSON.parse(String(init.body || '{}'));
    if (body.stream === false) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'NO' } }] }), {
        status: 200,
      });
    }
    return new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n', {
      status: 200,
    });
  }) as typeof fetch;
  try {
    const yes = await shouldSearchForChat(
      [{ role: 'user', content: '请搜索一下，但先别搜，等我确认' }],
      CREDS
    );
    assert.equal(yes, false);
    assert.ok(calls >= 1, 'negated fast-path must fall through to the classifier');
  } finally {
    globalThis.fetch = original;
  }
});

test('shouldSearchForChat: classifier failure + 最新 still searches', async () => {
  const restore = mockClassifier('fail');
  try {
    const yes = await shouldSearchForChat([{ role: 'user', content: 'grok最新模型' }], CREDS);
    assert.equal(yes, true);
  } finally {
    restore();
  }
});

test('resolveSearchTopic uses prior user turn when latest is just 搜一下', () => {
  const topic = resolveSearchTopic(
    '搜一下',
    '用户：grok4.6的能力怎么样\n助手：我不确定\n用户：搜一下'
  );
  assert.match(topic, /grok4\.6/i);
});

test('shouldSearchForChat fast-path: bare grok4.6 needs opinion/freshness cue', async () => {
  const restore = mockClassifier('NO');
  try {
    assert.equal(await shouldSearchForChat([{ role: 'user', content: 'grok4.6' }], CREDS), false);
    assert.equal(await shouldSearchForChat([{ role: 'user', content: 'Grok 4.6' }], CREDS), false);
  } finally {
    restore();
  }
});

test('shouldSearchForChat fast-path: grok4.6 能力怎么样', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('classifier should not run');
  }) as typeof fetch;
  try {
    const yes = await shouldSearchForChat(
      [{ role: 'user', content: 'grok4.6的能力怎么样' }],
      CREDS
    );
    assert.equal(yes, true);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('planSearch fallback after 搜一下 keeps conversation topic', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  try {
    const plan = await planSearch(
      '搜一下',
      CREDS,
      undefined,
      undefined,
      '用户：grok4.6的能力怎么样\n助手：我不太确定\n用户：搜一下'
    );
    assert.ok(plan.queries.some((q) => /grok/i.test(q)));
    assert.ok(plan.queries.every((q) => !/如何搜索|搜索技巧/.test(q)));
  } finally {
    globalThis.fetch = original;
  }
});

test('shouldSearchForChat fast-path: DeepSeek v4 正式版反响 skips classifier', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('classifier should not run');
  }) as typeof fetch;
  try {
    const yes = await shouldSearchForChat(
      [{ role: 'user', content: 'DeepSeek v4正式版的反响怎么样' }],
      CREDS
    );
    assert.equal(yes, true);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('shouldSearchForChat: everyday 现在/更新/版本 words no longer fast-path', async () => {
  const restore = mockClassifier('NO');
  try {
    for (const text of [
      '现在帮我重构这个函数',
      '更新这段注释',
      '看看版本控制怎么配置',
      '目前进展如何',
      '帮我改一下这段代码',
    ]) {
      const result = await shouldSearchForChat([{ role: 'user', content: text }], CREDS);
      assert.equal(result, false, `"${text}" must not fast-path`);
    }
  } finally {
    restore();
  }
});

test('shouldSearchForChat fast-path: 今天天气怎么样 still searches', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('classifier should not run');
  }) as typeof fetch;
  try {
    assert.equal(
      await shouldSearchForChat([{ role: 'user', content: '今天天气怎么样' }], CREDS),
      true
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('shouldSearchForChat: 你是什么模型 does not fast-path', async () => {
  const restore = mockClassifier('NO');
  try {
    const no = await shouldSearchForChat([{ role: 'user', content: '你是什么模型' }], CREDS);
    assert.equal(no, false);
  } finally {
    restore();
  }
});

test('shouldSearchForChat: freshness / product is not vetoed by classifier NO', async () => {
  const restore = mockClassifier('NO');
  try {
    const yes = await shouldSearchForChat([{ role: 'user', content: 'grok最新模型' }], CREDS);
    assert.equal(yes, true);
  } finally {
    restore();
  }
});

/**
 * A search outage must not be reported as "no results found".
 *
 * Every rejected query reason used to be discarded (`allSettled(...).filter(
 * fulfilled)`), and the pipeline then rewrote the outcome as 未找到相关搜索结果 —
 * so a provider outage produced a confident "this does not exist" answer, with
 * nothing in the log to explain it.
 */
test('all-queries-failed surfaces the provider reasons instead of an empty result', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    // The planner is a normal model call; only the search provider is down.
    if (String(url).includes('/chat/completions')) {
      const sse =
        'data: {"choices":[{"delta":{"content":"REASONING: 需要联网。\\nQUERIES: 今日新闻"}}]}\n\n' +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200 });
    }
    throw new Error('tavily unreachable');
  }) as typeof fetch;
  try {
    const events: Array<{ event: string; data: any }> = [];
    const result = await runSearchAgent(
      '今天有什么新闻',
      (event, data) => events.push({ event, data }),
      { url: 'https://mock.test/v1', apiKey: 'k', model: 'm' },
      undefined,
      { searchApiKey: 'tvly-test' }
    );
    // The agent reports the failure rather than pretending the web was empty.
    assert.ok(
      (result.searchErrors?.length ?? 0) > 0,
      'the provider failure reasons must survive to the caller'
    );
    assert.match(result.searchErrors!.join(' '), /tavily unreachable/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/**
 * Drive the full agent loop (analyse → refine → synthesise) end to end.
 *
 * Only the planning half of search-agent was covered, which left the results
 * pipeline — the part that builds the context the model actually answers from —
 * entirely unexecuted.
 */
test('runSearchAgent analyses, refines and synthesises a cited context', async () => {
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;

  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url);
    if (target.includes('api.tavily.com')) {
      const body = JSON.parse(init.body);
      const q = String(body.query);
      return new Response(
        JSON.stringify({
          answer: `摘要：${q}`,
          results: [
            {
              title: `结果 ${q}`,
              url: `https://example.com/${encodeURIComponent(q)}`,
              content: `关于 ${q} 的正文内容`,
              publishedDate: '2026-01-01',
              score: 0.9,
            },
          ],
        }),
        { status: 200 }
      );
    }

    modelCalls += 1;
    const body = JSON.parse(init.body);
    const isStreaming = body.stream === true;
    // Call 1 = plan, call 2 = analyse, call 3 = refine decision.
    const replies = [
      'REASONING: 需要联网查证。\nQUERIES: 今日新闻',
      '关键分析：这些来源互相印证。',
      'DONE',
    ];
    const content = replies[Math.min(modelCalls - 1, replies.length - 1)];
    if (isStreaming) {
      const sse =
        `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` + 'data: [DONE]\n\n';
      return new Response(sse, { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;

  try {
    const events: Array<{ event: string; data: any }> = [];
    const result = await runSearchAgent(
      '今天有什么新闻',
      (event, data) => events.push({ event, data }),
      { url: 'https://mock.test/v1/chat/completions', apiKey: 'k', model: 'm' },
      undefined,
      { searchApiKey: 'tvly-test' }
    );

    // Context carries the question, the sources and the citation numbering the
    // prompt downstream depends on.
    assert.match(result.context, /今天有什么新闻/);
    assert.match(result.context, /【参考来源】/);
    assert.match(result.context, /\[1\]/);
    assert.match(result.context, /【搜索结果详情】/);
    assert.ok(result.allResults.length > 0, 'results must be collected');
    assert.ok((result.keySources?.length ?? 0) > 0, 'key sources must be selected');
    assert.ok(result.planThought, 'the planning narrative is reported');

    // The process timeline events the UI consumes must all have been emitted.
    const names = new Set(events.map((e) => e.event));
    for (const required of [
      'search_planning',
      'search_thought',
      'search_plan',
      'search_reading',
      'search_organizing',
    ]) {
      assert.ok(names.has(required), `missing ${required} event`);
    }
    assert.ok(events.some((e) => e.event === 'search_analysis'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

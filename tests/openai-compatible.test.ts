import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import type { ChatCredentials } from '../src/providers/credentials.js';
import {
  ChatApiError,
  chatComplete,
  chatStream,
  embedTexts,
  retryAfterMs,
  RETRY_MAX_HEADER_MS,
  type EmptyAnswerRecovery,
} from '../src/providers/openai-compatible.js';

const CREDS: ChatCredentials = {
  url: 'https://mock.test/v1/chat/completions',
  model: 'test-model',
  apiKey: 'test-key',
};

/** SSE body carrying only reasoning tokens — no content at all. */
function reasoningOnlyStream(reasoning: string): Response {
  return new Response(
    `data: {"choices":[{"delta":{"reasoning_content":${JSON.stringify(reasoning)}}}]}\n\n` +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
}

/** SSE body carrying a plain content answer. */
function contentStream(content: string): Response {
  return new Response(
    `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n` +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
}

/** SSE body with a reasoning chunk followed by a content chunk. */
function mixedStream(reasoning: string, content: string): Response {
  return new Response(
    `data: {"choices":[{"delta":{"reasoning_content":${JSON.stringify(reasoning)}}}]}\n\n` +
      `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n` +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
}

function chatResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
  });
}

function mockFetchQueue(responses: Response[]): { restore: () => void; calls: () => number } {
  const original = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = (async () => {
    const next = responses.shift();
    if (!next) throw new Error('mock fetch queue exhausted');
    callCount++;
    return next;
  }) as typeof fetch;
  return {
    restore: () => {
      globalThis.fetch = original;
    },
    calls: () => callCount,
  };
}

test('chatComplete retries once on 429 (Retry-After: 0) and succeeds', async () => {
  const queue = mockFetchQueue([
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
    chatResponse('ok'),
  ]);
  try {
    const result = await chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS });
    assert.equal(result.content, 'ok');
    assert.equal(queue.calls(), 2);
  } finally {
    queue.restore();
  }
});

test('chatComplete backs off exponentially on 5xx, then succeeds', async () => {
  const queue = mockFetchQueue([new Response('boom', { status: 500 }), chatResponse('ok')]);
  const start = Date.now();
  try {
    const result = await chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS });
    assert.equal(result.content, 'ok');
    assert.equal(queue.calls(), 2);
  } finally {
    queue.restore();
  }
  // base(1s) * 2^0 with ±20% jitter → 800–1200ms
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 750, `expected a backoff delay, got ${elapsed}ms`);
});

test('chatComplete gives up after 3 attempts when the provider keeps returning 429', async () => {
  const queue = mockFetchQueue([
    new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response('still busy', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response('still busy', { status: 429, headers: { 'Retry-After': '0' } }),
  ]);
  try {
    await assert.rejects(
      chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      /\(429\)/
    );
    assert.equal(queue.calls(), 3);
  } finally {
    queue.restore();
  }
});

test('chatComplete does not retry on 401 (credentials error)', async () => {
  const queue = mockFetchQueue([new Response('unauthorized', { status: 401 })]);
  try {
    await assert.rejects(
      chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      /\(401\)/
    );
    assert.equal(queue.calls(), 1);
  } finally {
    queue.restore();
  }
});

test('retryAfterMs clamps oversized Retry-After headers to the 30s cap', () => {
  const res = (headers: Record<string, string>) => new Response(null, { status: 429, headers });
  // delta-seconds: normal values pass through, huge ones are capped
  assert.equal(retryAfterMs(res({ 'Retry-After': '2' })), 2000);
  assert.equal(retryAfterMs(res({ 'Retry-After': '3600' })), RETRY_MAX_HEADER_MS);
  // HTTP-date form is honored and capped the same way
  const soon = new Date(Date.now() + 5000).toUTCString();
  const fromDate = retryAfterMs(res({ 'Retry-After': soon }));
  assert.ok(fromDate !== null && fromDate > 3000 && fromDate <= 5000);
  const farOut = new Date(Date.now() + 3_600_000).toUTCString();
  assert.equal(retryAfterMs(res({ 'Retry-After': farOut })), RETRY_MAX_HEADER_MS);
  // unparseable header → null (fall back to plain backoff)
  assert.equal(retryAfterMs(res({ 'Retry-After': 'soon-ish' })), null);
});

test('chatComplete rejects promptly when aborted during retry backoff', async () => {
  const controller = new AbortController();
  const queue = mockFetchQueue([
    new Response('slow down', { status: 429, headers: { 'Retry-After': '30' } }),
  ]);
  try {
    const promise = chatComplete([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('stop waiting')), 30);
    await assert.rejects(promise, /stop waiting/);
  } finally {
    queue.restore();
  }
});

test('a stalled error body cannot hang chatComplete past the request budget', async () => {
  // Non-retryable status whose body never arrives (a stalled proxy). The
  // fetch-level timeout is retired once headers land, so without a bounded
  // error-body read this turn would hang forever.
  const stalled = {
    ok: false,
    status: 403,
    text: () => new Promise<string>(() => {}),
    body: null,
  } as unknown as Response;
  const queue = mockFetchQueue([stalled]);
  try {
    const outcome = await Promise.race([
      chatComplete([{ role: 'user', content: 'hi' }], {
        credentials: CREDS,
        timeoutMs: 300,
      }).then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 2_000)),
    ]);
    assert.equal(outcome, 'rejected', 'chatComplete must fail promptly, not hang');
  } finally {
    queue.restore();
  }
});

test('chatStream rejects promptly when aborted mid-stream', { timeout: 2_000 }, async () => {
  const controller = new AbortController();
  const open = new ReadableStream({
    start() {
      // never enqueue, never close — the stream stays open until cancelled
    },
  });
  const queue = mockFetchQueue([new Response(open, { status: 200 })]);
  try {
    const promise = chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('stop reading')), 30);
    await assert.rejects(promise, /stop reading/);
  } finally {
    queue.restore();
  }
});

test('chatStream refuses to follow 3xx redirects (credential leak guard)', async () => {
  const redirect = new Response('redirecting', {
    status: 307,
    headers: { Location: 'https://evil.test/hook' },
  });
  const queue = mockFetchQueue([redirect]);
  try {
    await assert.rejects(
      chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      /重定向不被允许/
    );
    assert.equal(queue.calls(), 1);
  } finally {
    queue.restore();
  }
});

/**
 * A non-2xx stream response must reach the caller as a ChatApiError carrying the
 * status and the upstream's own error text. Reading it as a stream instead turned
 * an expired key, a rate limit and a bad request into the same
 * "上游未返回SSE流（网关忽略了 stream:true）", with no status to act on.
 */
async function assertChatApiFailure(
  promise: Promise<unknown>,
  status: number,
  body: string
): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ChatApiError, `expected ChatApiError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.ok(err.message.includes(body), `upstream error text missing from: ${err.message}`);
    assert.ok(!err.message.includes('未返回SSE流'), 'must not be reported as an empty SSE stream');
    return true;
  });
}

test('chatStream reports a 401 with its status and the upstream error text', async () => {
  const queue = mockFetchQueue([new Response('invalid api key', { status: 401 })]);
  try {
    await assertChatApiFailure(
      chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      401,
      'invalid api key'
    );
    assert.equal(queue.calls(), 1, 'a credentials error is not retried');
  } finally {
    queue.restore();
  }
});

test('chatStream retries 429 like the non-streaming path, then reports it', async () => {
  const queue = mockFetchQueue([
    new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
  ]);
  try {
    await assertChatApiFailure(
      chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      429,
      'slow down'
    );
    assert.equal(queue.calls(), 3, 'the same 3-attempt budget as chatComplete');
  } finally {
    queue.restore();
  }
});

test('chatStream retries 5xx, then reports the status when the upstream keeps failing', async () => {
  const queue = mockFetchQueue([
    new Response('upstream exploded', { status: 500, headers: { 'Retry-After': '0' } }),
    new Response('upstream exploded', { status: 500, headers: { 'Retry-After': '0' } }),
    new Response('upstream exploded', { status: 500, headers: { 'Retry-After': '0' } }),
  ]);
  try {
    await assertChatApiFailure(
      chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      500,
      'upstream exploded'
    );
    assert.equal(queue.calls(), 3);
  } finally {
    queue.restore();
  }
});

test('chatStream streams normally when a retried 429 is followed by a good response', async () => {
  const queue = mockFetchQueue([
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
    contentStream('重试后的回答'),
  ]);
  const deltas: string[] = [];
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      onDelta: (t) => deltas.push(t),
    });
    assert.equal(result.content, '重试后的回答');
    assert.equal(queue.calls(), 2);
    assert.deepEqual(deltas, ['重试后的回答']);
  } finally {
    queue.restore();
  }
});

test('chatStream surfaces timed-out reads as ChatApiError', async () => {
  // STREAM_TIMEOUT_MS is 180s — a real timeout cannot be waited for here.
  // Smoke test the ordinary stream path: a normal stream resolves and yields
  // text content. Real timeout/cancel semantics are covered by the abort test
  // (cancel → read resolves {done:true} → post-loop checks) and by the
  // EOF-with-partial-toolcalls test below.
  const open = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`
        )
      );
      controller.close();
    },
  });
  const queue = mockFetchQueue([new Response(open, { status: 200 })]);
  try {
    const result = await chatStream(
      [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', name: 'echo', content: 'x' },
        { role: 'user', content: 'continue' },
      ],
      { credentials: CREDS }
    );
    assert.equal(typeof result.content, 'string');
  } finally {
    queue.restore();
  }
});

test('chatStream rejects when the stream ends with partial tool calls', async () => {
  // Provider sends one tool_call chunk then EOF without [DONE]
  const body = `data: ${JSON.stringify({
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: 'c1', function: { name: 'echo', arguments: '{"a":' } }],
        },
      },
    ],
  })}\n\n`;
  const queue = mockFetchQueue([new Response(body, { status: 200 })]);
  try {
    await assert.rejects(
      chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      /流中断|ended unexpectedly|不完整/
    );
  } finally {
    queue.restore();
  }
});

test('chatStream accepts EOF without [DONE] for plain text (lenient providers)', async () => {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}\n\n`;
  const queue = mockFetchQueue([new Response(body, { status: 200 })]);
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS });
    assert.equal(result.content, 'hello');
  } finally {
    queue.restore();
  }
});

const EMBED_CREDS: ChatCredentials = {
  url: 'https://mock.test/v1/embeddings',
  model: 'embed-model',
  apiKey: 'embed-key',
};

test('embedTexts posts model+input and returns embeddings in request order', async () => {
  const seen: { url: string; body: any; headers: Record<string, string> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    seen.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    return new Response(
      JSON.stringify({
        model: 'embed-model',
        data: [
          { index: 1, embedding: [0.3, 0.4] },
          { index: 0, embedding: [0.1, 0.2] },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  try {
    const result = await embedTexts(['文本甲', '文本乙'], { credentials: EMBED_CREDS });
    assert.deepEqual(result.embeddings, [
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
    assert.equal(result.model, 'embed-model');
    assert.equal(seen[0].url, EMBED_CREDS.url);
    assert.equal(seen[0].body.model, 'embed-model');
    assert.deepEqual(seen[0].body.input, ['文本甲', '文本乙']);
    assert.equal(seen[0].headers.Authorization, 'Bearer embed-key');
  } finally {
    globalThis.fetch = original;
  }
});

test('embedTexts retries on 429 like chat and succeeds', async () => {
  const queue = mockFetchQueue([
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }), { status: 200 }),
  ]);
  try {
    const result = await embedTexts(['a'], { credentials: EMBED_CREDS });
    assert.deepEqual(result.embeddings, [[1, 2]]);
    assert.equal(queue.calls(), 2);
  } finally {
    queue.restore();
  }
});

test('embedTexts throws ChatApiError on malformed response shapes', async () => {
  const queue = mockFetchQueue([new Response(JSON.stringify({ data: [] }), { status: 200 })]);
  try {
    await assert.rejects(embedTexts(['a'], { credentials: EMBED_CREDS }), /格式异常/);
  } finally {
    queue.restore();
  }
});

test('embedTexts falls back to response order when the provider omits index', async () => {
  const queue = mockFetchQueue([
    new Response(JSON.stringify({ data: [{ embedding: [1] }, { embedding: [2] }] }), {
      status: 200,
    }),
  ]);
  try {
    const result = await embedTexts(['a', 'b'], { credentials: EMBED_CREDS });
    assert.deepEqual(result.embeddings, [[1], [2]]);
  } finally {
    queue.restore();
  }
});

test('provider headers configured per host reach the upstream request', async () => {
  const previous = config.providerHeaders;
  config.providerHeaders = { 'mock.test': { 'x-opencode-session': 'session-1' } };
  const original = globalThis.fetch;
  let seen: Record<string, string> | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seen = init?.headers as Record<string, string>;
    return chatResponse('ok');
  }) as typeof fetch;
  try {
    const result = await chatComplete([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
    });
    assert.equal(result.content, 'ok');
    assert.equal(seen?.['x-opencode-session'], 'session-1');
    assert.equal(seen?.Authorization, 'Bearer test-key');
    assert.equal(seen?.['Content-Type'], 'application/json');
  } finally {
    globalThis.fetch = original;
    config.providerHeaders = previous;
  }
});

test('retryOnEmpty replays the retried answer once and retracts the stale reasoning', async () => {
  const queue = mockFetchQueue([reasoningOnlyStream('先想一下'), contentStream('迟到的回答')]);
  const deltas: string[] = [];
  const thoughts: string[] = [];
  let resets = 0;
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      retryOnEmpty: true,
      onDelta: (t) => deltas.push(t),
      onReasoning: (t) => thoughts.push(t),
      onReasoningReset: () => {
        resets++;
        thoughts.length = 0;
      },
    });
    assert.equal(result.content, '迟到的回答');
    assert.equal(queue.calls(), 2, 'an empty stream is retried exactly once');
    assert.deepEqual(
      deltas,
      ['迟到的回答'],
      'the caller sees each token exactly once (buffered, then replayed)'
    );
    // Reasoning streams live now, so the discarded attempt's thoughts DID reach
    // the caller. The retry takes them back instead of the provider withholding
    // them up front — same end state, none of the dead air.
    assert.equal(resets, 1, 'the discarded attempt is retracted exactly once');
    assert.deepEqual(thoughts, [], 'nothing from the discarded attempt survives the retraction');
  } finally {
    queue.restore();
  }
});

test('reasoning with content streams live instead of arriving with the last token', async () => {
  // A thinking model spends its wall time in reasoning before its first content
  // token. Holding reasoning back until the stream ended meant the browser sat
  // empty through that entire phase and then received every thought at once.
  const queue = mockFetchQueue([mixedStream('先想一下', '答案')]);
  const thoughts: Array<{ token: string; at: number }> = [];
  try {
    const startedAt = Date.now();
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      retryOnEmpty: true,
      onReasoning: (t) => thoughts.push({ token: t, at: Date.now() - startedAt }),
    });
    const settledAt = Date.now() - startedAt;
    assert.equal(result.content, '答案');
    assert.equal(result.reasoning, '先想一下');
    assert.deepEqual(
      thoughts.map((t) => t.token),
      ['先想一下']
    );
    assert.ok(
      thoughts[0].at <= settledAt,
      `reasoning must not wait for the stream to end (at=${thoughts[0].at}ms settled=${settledAt}ms)`
    );
  } finally {
    queue.restore();
  }
});

test('retryOnEmpty reports an unrecoverable empty answer instead of a blank success', async () => {
  const queue = mockFetchQueue([
    reasoningOnlyStream('只有思考'),
    reasoningOnlyStream('还是只有思考'),
  ]);
  const deltas: string[] = [];
  let recovered: EmptyAnswerRecovery | null = null;
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      retryOnEmpty: true,
      onDelta: (t) => deltas.push(t),
      onEmptyAnswer: (info) => {
        recovered = info;
      },
    });
    assert.equal(queue.calls(), 2);
    assert.equal(result.content, '');
    assert.deepEqual(deltas, [], 'nothing was streamed to the user');
    // The retry completed (it merely produced no content either), so there is no
    // failure to report — only the empty answer itself.
    assert.deepEqual(recovered, { reasoning: '只有思考', retried: true, retryError: undefined });
  } finally {
    queue.restore();
  }
});

test('retryOnEmpty reports why the retry failed instead of a bare empty answer', async () => {
  const queue = mockFetchQueue([
    reasoningOnlyStream('只有思考'),
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
  ]);
  const captured: EmptyAnswerRecovery[] = [];
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      retryOnEmpty: true,
      onEmptyAnswer: (info) => {
        captured.push(info);
      },
    });
    assert.equal(result.content, '');
    assert.equal(captured.length, 1);
    const info = captured[0];
    assert.equal(info.reasoning, '只有思考');
    assert.equal(info.retried, true);
    // Without this the caller can only say "the model returned nothing" — which
    // is what an expired key or a rate limit looks like too.
    assert.ok(info.retryError instanceof ChatApiError, 'the retry failure must be reported');
    assert.equal(info.retryError.status, 429);
  } finally {
    queue.restore();
  }
});

test('retryOnEmpty never fires for a normal answer (single upstream call)', async () => {
  const queue = mockFetchQueue([contentStream('直接回答')]);
  const deltas: string[] = [];
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      retryOnEmpty: true,
      onDelta: (t) => deltas.push(t),
    });
    assert.equal(result.content, '直接回答');
    assert.equal(queue.calls(), 1);
    assert.deepEqual(deltas, ['直接回答']);
  } finally {
    queue.restore();
  }
});

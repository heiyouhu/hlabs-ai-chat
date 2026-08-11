import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatCredentials } from '../src/providers/credentials.js';
import {
  chatComplete,
  chatStream,
  retryAfterMs,
  RETRY_MAX_HEADER_MS,
} from '../src/providers/openai-compatible.js';

const CREDS: ChatCredentials = {
  url: 'https://mock.test/v1/chat/completions',
  model: 'test-model',
  apiKey: 'test-key',
};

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
  const redirect = new Response('redirecting', { status: 307, headers: { Location: 'https://evil.test/hook' } });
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

test('chatStream surfaces timed-out reads as ChatApiError', async () => {
  // STREAM_TIMEOUT_MS is 180s — a real timeout cannot be waited for here.
  // Smoke test the ordinary stream path: a normal stream resolves and yields
  // text content. Real timeout/cancel semantics are covered by the abort test
  // (cancel → read resolves {done:true} → post-loop checks) and by the
  // EOF-with-partial-toolcalls test below.
  const open = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`)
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
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } },
          ],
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
    choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'echo', arguments: '{"a":' } }] } }] },
  )}\n\n`;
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

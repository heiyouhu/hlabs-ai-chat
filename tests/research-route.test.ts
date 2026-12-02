import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';

/**
 * POST /api/research/clarify — the pre-research clarification endpoint.
 *
 * Contract under test: request validation (400s before any model call) and the
 * degraded-answer rule — a model failure must still answer 200 with an empty
 * questions list, because the frontend proceeds straight into research when no
 * questions come back. Blocking the turn on a helper endpoint would be the
 * wrong failure mode.
 *
 * The provider baseUrl is the server's own loopback address: the SSRF gate
 * vettes real DNS, and a loopback provider is the only URL that passes without
 * a network dependency (same trick chat-abort.test.ts uses).
 */
async function withServer<T>(fn: (baseUrl: string, providerUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(baseUrl, `${baseUrl}/v1`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('clarify route rejects malformed input before any model call', async () => {
  await withServer(async (baseUrl, providerUrl) => {
    const provider = { model: 'test-model', baseUrl: providerUrl, apiKey: 'k' };
    const missing = await post(`${baseUrl}/api/research/clarify`, provider);
    assert.equal(missing.status, 400);

    const empty = await post(`${baseUrl}/api/research/clarify`, {
      question: '   ',
      ...provider,
    });
    assert.equal(empty.status, 400);

    const tooLong = await post(`${baseUrl}/api/research/clarify`, {
      question: 'x'.repeat(10_001),
      ...provider,
    });
    assert.equal(tooLong.status, 400);

    const badProvider = await post(`${baseUrl}/api/research/clarify`, {
      question: '研究某个主题',
      model: 'test-model',
      baseUrl: 'not-a-url',
      apiKey: 'k',
    });
    assert.equal(badProvider.status, 400);
  });
});

test('clarify route returns parsed questions from the model', async () => {
  await withServer(async (baseUrl, providerUrl) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      // Only the upstream provider call is mocked; the test's own request to
      // the local server keeps using the real network.
      if (!String(url).endsWith('/chat/completions')) return realFetch(url as any, init as any);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '- 研究目标是什么？\n- 时间范围？' } }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;
    try {
      const res = await post(`${baseUrl}/api/research/clarify`, {
        question: '研究某个主题',
        conversationContext: '用户：之前的问题',
        model: 'test-model',
        baseUrl: providerUrl,
        apiKey: 'k',
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as { questions: string[] };
      assert.deepEqual(data.questions, ['研究目标是什么？', '时间范围？']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test('clarify route degrades to an empty list when the model call fails', async () => {
  await withServer(async (baseUrl, providerUrl) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).endsWith('/chat/completions')) return realFetch(url as any, init as any);
      throw new Error('connection refused');
    }) as typeof fetch;
    try {
      const res = await post(`${baseUrl}/api/research/clarify`, {
        question: '研究某个主题',
        model: 'test-model',
        baseUrl: providerUrl,
        apiKey: 'k',
      });
      assert.equal(res.status, 200, 'a helper failure must not 5xx the research flow');
      const data = (await res.json()) as { questions: string[] };
      assert.deepEqual(data.questions, []);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

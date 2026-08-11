import assert from 'node:assert/strict';
import test from 'node:test';
import { runChatPipeline } from '../src/services/chat-pipeline.js';

interface RecordedRequest {
  url: string;
  body: any;
}

/**
 * Content-aware fetch mock: routes vision / classifier / stream requests by
 * request shape so the test passes whether or not optional features (e.g.
 * Tavily search) are configured in the local environment.
 */
function mockChatFetch(recorded: RecordedRequest[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const body = JSON.parse(init.body as string);
    recorded.push({ url: String(url), body });

    if (body.stream === false) {
      const isVision =
        Array.isArray(body.messages) &&
        body.messages.some(
          (m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === 'image_url')
        );
      const content = isVision ? '图片描述XYZ' : 'NO';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
      });
    }

    const sse = 'data: {"choices":[{"delta":{"content":"最终回答"}}]}\n\n' + 'data: [DONE]\n\n';
    return new Response(sse, { status: 200 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('image description attaches to the real user question, not the attachment context', async () => {
  const recorded: RecordedRequest[] = [];
  const events: Array<{ event: string; data: any }> = [];
  const restore = mockChatFetch(recorded);

  try {
    await runChatPipeline({
      messages: [{ role: 'user', content: '这张图是什么？' }],
      images: [{ data: 'QUFBQQ==', mimeType: 'image/png' }],
      attachments: [{ name: 'notes.md', mimeType: 'text/markdown', content: '一些笔记内容' }],
      model: 'test-model',
      baseUrl: 'https://mock.test/v1',
      apiKey: 'k',
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  const streamRequest = recorded.find((r) => r.body.stream === true);
  assert.ok(streamRequest, 'expected a final streaming request');
  const messages: Array<{ role: string; content: string }> = streamRequest.body.messages;

  const questionMsg = messages.find(
    (m) => typeof m.content === 'string' && m.content.includes('这张图是什么')
  );
  assert.ok(questionMsg, 'user question should be present');
  assert.match(questionMsg.content, /^图片描述XYZ/, 'description must prefix the question');

  const attachmentMsg = messages.find(
    (m) => typeof m.content === 'string' && m.content.includes('untrusted_attachment')
  );
  assert.ok(attachmentMsg, 'attachment context should be present');
  assert.ok(
    !attachmentMsg.content.includes('图片描述XYZ'),
    'description must NOT be attached to the attachment context message'
  );

  assert.ok(events.some((e) => e.event === 'image_description'));
  assert.equal(events.at(-1)?.event, 'done');
  assert.equal(events.at(-1)?.data.fullResponse, '最终回答');
});

test('pipeline streams deltas and completes without images or attachments', async () => {
  const recorded: RecordedRequest[] = [];
  const events: Array<{ event: string; data: any }> = [];
  const restore = mockChatFetch(recorded);

  try {
    await runChatPipeline({
      messages: [{ role: 'user', content: '你好' }],
      model: 'test-model',
      baseUrl: 'https://mock.test/v1',
      apiKey: 'k',
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  const deltas = events.filter((e) => e.event === 'delta').map((e) => e.data.token);
  assert.deepEqual(deltas, ['最终回答']);

  const streamRequest = recorded.find((r) => r.body.stream === true)!;
  assert.equal(streamRequest.body.messages[0].role, 'system');
  assert.match(streamRequest.body.messages[0].content, /test-model/);
});

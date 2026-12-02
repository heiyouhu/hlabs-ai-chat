import assert from 'node:assert/strict';
import test from 'node:test';
import { describeImages } from '../src/services/vision.js';
import type { ImageInput } from '../src/types.js';

const CREDS = { url: 'https://mock.test/v1/chat/completions', apiKey: 'k', model: 'vision' };
const ORIGINAL_FETCH = globalThis.fetch;

function mockChatComplete(content: string): () => void {
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    const contentParts = body.messages[0].content as { type: string }[];
    assert.ok(
      contentParts.some((p) => p.type === 'image_url'),
      'request must carry an image_url content part'
    );
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = ORIGINAL_FETCH;
  };
}

const img = (id: string): ImageInput => ({ mimeType: 'image/png', data: id });

test('describeImages: empty list returns empty string', async () => {
  assert.equal(await describeImages([], CREDS), '');
});

test('describeImages: missing credentials throws', async () => {
  await assert.rejects(
    () => describeImages([img('a')], { url: '', apiKey: '', model: '' }),
    /未配置可用的视觉模型/
  );
});

test('describeImages: single image returns raw description', async () => {
  const restore = mockChatComplete('图中有三只猫');
  try {
    assert.equal(await describeImages([img('a')], CREDS), '图中有三只猫');
  } finally {
    restore();
  }
});

test('describeImages: multiple images are numbered and joined', async () => {
  const restore = mockChatComplete('描述内容');
  try {
    const out = await describeImages([img('a'), img('b')], CREDS);
    assert.equal(out, '[图片 1]\n描述内容\n\n[图片 2]\n描述内容');
  } finally {
    restore();
  }
});

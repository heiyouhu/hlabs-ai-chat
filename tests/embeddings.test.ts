import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { normalizeEmbedInputs } from '../src/routes/embeddings.js';

async function withApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

function post(baseUrl: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('normalizeEmbedInputs accepts a valid batch', () => {
  assert.deepEqual(normalizeEmbedInputs(['a', 'bc']), ['a', 'bc']);
});

test('normalizeEmbedInputs rejects malformed batches', () => {
  assert.equal(normalizeEmbedInputs('nope'), null, 'non-array');
  assert.equal(normalizeEmbedInputs([]), null, 'empty');
  assert.equal(normalizeEmbedInputs(new Array(65).fill('x')), null, 'over per-batch cap');
  assert.equal(normalizeEmbedInputs(['ok', 42]), null, 'non-string item');
  assert.equal(normalizeEmbedInputs(['']), null, 'empty item');
  assert.equal(normalizeEmbedInputs(['x'.repeat(6_001)]), null, 'over per-item cap');
  assert.equal(normalizeEmbedInputs(new Array(64).fill('x'.repeat(6_000))), null, 'over total cap');
});

test('embeddings route rejects an unparsable provider configuration', async () => {
  await withApp(async (baseUrl) => {
    const response = await post(baseUrl, {
      baseUrl: 'not-a-url',
      apiKey: 'sk-test',
      model: 'm',
      input: ['x'],
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid provider configuration' });
  });
});

test('embeddings route refuses a link-local/metadata upstream literal', async () => {
  await withApp(async (baseUrl) => {
    const response = await post(baseUrl, {
      baseUrl: 'http://169.254.169.254/v1',
      apiKey: 'sk-test',
      model: 'm',
      input: ['x'],
    });
    assert.equal(response.status, 400, 'metadata address must be refused before any fetch');
    assert.deepEqual(await response.json(), { error: 'invalid provider configuration' });
  });
});

test('embeddings route lets a loopback upstream through the gate (local provider)', async () => {
  await withApp(async (baseUrl) => {
    // Loopback is deliberately allowed so本机 provider（Ollama 等）可用 — the gate
    // must not reject it as "private". Nothing listens on port 9, so the request
    // proceeds to the upstream attempt and surfaces as 502 rather than 400.
    const response = await post(baseUrl, {
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test',
      model: 'm',
      input: ['x'],
    });
    assert.equal(response.status, 502);
  });
});

test('embeddings route rejects an invalid input batch before calling upstream', async () => {
  await withApp(async (baseUrl) => {
    // A public host passes provider validation, so the failure exercised here is
    // the input-batch guard — no network call is made.
    for (const input of [[], new Array(65).fill('x'), ['ok', 7]]) {
      const response = await post(baseUrl, {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'm',
        input,
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'invalid embedding input' });
    }
  });
});

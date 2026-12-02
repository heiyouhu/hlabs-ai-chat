import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

/**
 * Integration: the full abort chain across process boundaries.
 *
 * browser abort → HLabs res 'close' → createRequestAbort → pipeline signal →
 * openai-compatible reader.cancel() → upstream socket destroyed. A regression
 * anywhere in that chain leaves the fake upstream streaming to nobody (the
 * "永生流" billing leak the review flagged), so we assert the upstream socket
 * is actually torn down.
 */

const FAKE_PORT_KEEPALIVE_MS = 30;

test('client disconnect mid-stream destroys the upstream socket (full abort chain)', async () => {
  let upstreamSawClose = false;

  // Fake OpenAI-compatible upstream: a delta, then an endless keepalive stream.
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      // Search-configured machines send the classifier first (stream:false) —
      // answer it as JSON so the test stays hermetic and fast.
      let streamMode = true;
      try {
        streamMode = JSON.parse(Buffer.concat(chunks).toString('utf8')).stream !== false;
      } catch {
        /* treat as stream */
      }
      if (!streamMode) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'NO' } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"开头"}}]}\n\n');
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(': keepalive\n\n');
      }, FAKE_PORT_KEEPALIVE_MS);
      res.on('close', () => {
        clearInterval(timer);
        upstreamSawClose = true;
      });
    });
  });
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const { createApp } = await import('../src/app.js');
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const appPort = (server.address() as AddressInfo).port;

  try {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${appPort}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: '讲个故事' }],
        model: 'test-model',
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: 'k',
        thinkingDepth: 'none',
      }),
      signal: controller.signal,
    });
    assert.equal(res.status, 200);

    // Read until the first delta crosses the HLabs SSE boundary…
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    while (!seen.includes('event: delta') && !seen.includes('image_description')) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    assert.ok(seen.length > 0, 'stream produced bytes before abort');

    // …then the client walks away. The upstream must feel it.
    controller.abort();
    for (let i = 0; i < 60 && !upstreamSawClose; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(upstreamSawClose, true, 'upstream socket must be destroyed after client abort');
  } finally {
    // closeAllConnections kills the keep-alive sockets (undici agent + fake
    // upstream) that would otherwise hold the test process open for the
    // keepAliveTimeout.
    server.closeAllConnections?.();
    upstream.closeAllConnections?.();
    server.close();
    upstream.close();
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
});

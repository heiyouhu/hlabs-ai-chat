import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { agentAuth, getAgentRemoteToken, timingSafeEqualStr } from '../src/utils/agent-auth.js';

function makeApp(remoteIp: string) {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: remoteIp, configurable: true });
    next();
  });
  app.use(agentAuth);
  app.get('/', (_req, res) => res.json({ ok: true }));
  return app;
}

async function withServer(remoteIp: string, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = makeApp(remoteIp).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('loopback requests pass without a token', async () => {
  await withServer('127.0.0.1', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
  });
});

test('non-loopback requests are rejected without a token', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  });
});

test('non-loopback requests pass with the correct bearer token', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Authorization: `Bearer ${getAgentRemoteToken()}` },
    });
    assert.equal(res.status, 200);
  });
});

test('non-loopback requests are rejected with a wrong token', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(res.status, 401);
  });
});

test('non-loopback requests are rejected with a malformed auth header', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Authorization: 'Basic abc' },
    });
    assert.equal(res.status, 401);
  });
});

/* ─── timingSafeEqualStr unit tests ─── */

test('timingSafeEqualStr rejects strings of different lengths (short-circuit)', async () => {
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false);
  assert.equal(timingSafeEqualStr('', 'a'), false);
  assert.equal(timingSafeEqualStr('a', ''), false);
});

test('timingSafeEqualStr accepts identical strings', async () => {
  assert.equal(timingSafeEqualStr('secret-token-123', 'secret-token-123'), true);
  assert.equal(timingSafeEqualStr('', ''), true);
});

test('timingSafeEqualStr rejects same-length strings with different content', async () => {
  assert.equal(timingSafeEqualStr('abcdef', 'abcdeg'), false);
  assert.equal(timingSafeEqualStr('token-a-1', 'token-b-1'), false);
});

test('createAgentAuth factory returns the same loopback/bearer middleware', async () => {
  const { createAgentAuth } = await import('../src/utils/agent-auth.js');
  const factory = createAgentAuth();
  assert.equal(factory, agentAuth, 'factory must reuse the same middleware');
});

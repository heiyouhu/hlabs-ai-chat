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

test('HLABS_TRUSTED_PROXIES pins the loopback pass to listed proxy sockets', async () => {
  const saved = {
    allow: process.env.HLABS_ALLOW_REMOTE,
    trust: process.env.HLABS_TRUST_LOOPBACK,
    proxies: process.env.HLABS_TRUSTED_PROXIES,
  };
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_TRUST_LOOPBACK = '1';
  try {
    // Loopback socket is on the trust list → frictionless local pass survives.
    process.env.HLABS_TRUSTED_PROXIES = '127.0.0.1,10.0.0.0/8';
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
    });
    // Loopback socket no longer on the list → the pass is gone; bearer works.
    process.env.HLABS_TRUSTED_PROXIES = '10.0.0.0/8';
    await withServer('127.0.0.1', async (baseUrl) => {
      const denied = await fetch(`${baseUrl}/`);
      assert.equal(denied.status, 401);
      const ok = await fetch(`${baseUrl}/`, {
        headers: { Authorization: `Bearer ${getAgentRemoteToken()}` },
      });
      assert.equal(ok.status, 200);
    });
  } finally {
    if (saved.allow === undefined) delete process.env.HLABS_ALLOW_REMOTE;
    else process.env.HLABS_ALLOW_REMOTE = saved.allow;
    if (saved.trust === undefined) delete process.env.HLABS_TRUST_LOOPBACK;
    else process.env.HLABS_TRUST_LOOPBACK = saved.trust;
    if (saved.proxies === undefined) delete process.env.HLABS_TRUSTED_PROXIES;
    else process.env.HLABS_TRUSTED_PROXIES = saved.proxies;
  }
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

test('HLABS_ALLOW_REMOTE=1 requires bearer even on loopback (proxy defense)', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const noToken = await fetch(`${baseUrl}/`);
      assert.equal(noToken.status, 401);
      const withToken = await fetch(`${baseUrl}/`, {
        headers: { Authorization: `Bearer ${getAgentRemoteToken()}` },
      });
      assert.equal(withToken.status, 200);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
  }
});

test('HLABS_TRUST_LOOPBACK=1 restores frictionless local access', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_TRUST_LOOPBACK = '1';
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
    delete process.env.HLABS_TRUST_LOOPBACK;
  }
});

/* ─── reverse-proxy hardening (HLABS_ALLOW_REMOTE=1 + proxy headers) ─── */

test('allowRemote=1 + trustLoopback=1 + X-Forwarded-For and no token → 401', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_TRUST_LOOPBACK = '1';
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`, {
        headers: { 'X-Forwarded-For': '203.0.113.7' },
      });
      assert.equal(res.status, 401);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
    delete process.env.HLABS_TRUST_LOOPBACK;
  }
});

test('allowRemote=1 + trustLoopback=1 without proxy headers still passes', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_TRUST_LOOPBACK = '1';
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
    delete process.env.HLABS_TRUST_LOOPBACK;
  }
});

test('allowRemote=1 + trustLoopback=1 + X-Forwarded-For + correct token → 200', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_TRUST_LOOPBACK = '1';
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`, {
        headers: {
          'X-Forwarded-For': '203.0.113.7',
          Authorization: `Bearer ${getAgentRemoteToken()}`,
        },
      });
      assert.equal(res.status, 200);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
    delete process.env.HLABS_TRUST_LOOPBACK;
  }
});

test('allowRemote=1 + trustLoopback=1 + X-Real-IP and no token → 401', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_TRUST_LOOPBACK = '1';
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`, {
        headers: { 'X-Real-Ip': '203.0.113.7' },
      });
      assert.equal(res.status, 401);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
    delete process.env.HLABS_TRUST_LOOPBACK;
  }
});

test('proxy headers tighten auth even when HLABS_ALLOW_REMOTE is unset (reverse-proxy safety)', async () => {
  try {
    await withServer('127.0.0.1', async (baseUrl) => {
      const res = await fetch(`${baseUrl}/`, {
        headers: { 'X-Forwarded-For': '203.0.113.7' },
      });
      assert.equal(res.status, 401);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
  }
});

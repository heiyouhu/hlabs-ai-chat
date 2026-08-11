import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { registerPickedRoot } from '../src/routes/agent.js';
import { rateLimit } from '../src/utils/rate-limit.js';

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

test('returns JSON 400 for an empty title request', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/title`, { method: 'POST' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'message must be a non-empty string of at most 10000 characters',
    });
  });
});

test('keeps malformed API requests as JSON responses', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad-json',
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Invalid JSON body' });
  });
});

test('returns a JSON 404 for unknown API routes', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'API route not found' });
  });
});

test('health reports the package.json version', async () => {
  const pkg = JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    version: string;
  };
  await withApp(async (baseUrl) => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const body = (await health.json()) as { version: string; status: string };
    assert.equal(body.version, pkg.version);
    assert.equal(body.status, 'ok');
  });
});

test('rejects requests with a foreign Host header (DNS rebinding guard)', async () => {
  await withApp(async (baseUrl) => {
    // fetch/undici refuses to override Host, so issue a raw HTTP request.
    const { port } = new URL(baseUrl);
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/health',
          headers: { Host: 'evil.example.com' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode || 0);
        }
      );
      request.on('error', reject);
      request.end();
    });
    assert.equal(status, 403);
  });
});

test('origin guard rejects foreign origins and port mismatches but allows the matching host', async () => {
  await withApp(async (baseUrl) => {
    const { port } = new URL(baseUrl);
    const raw = (origin: string) =>
      new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/title',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Host: `127.0.0.1:${port}`,
              ...(origin ? { Origin: origin } : {}),
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode || 0);
          }
        );
        request.on('error', reject);
        request.end('{}');
      });

    assert.equal(await raw('http://evil.example'), 403);
    assert.equal(await raw(`http://127.0.0.1:${Number(port) + 1}`), 403);
    assert.equal(await raw(`http://127.0.0.1:${port}`), 400); // 到达处理器（title 空消息）
    assert.equal(await raw(''), 400); // 无 Origin（curl 风格）放行
  });
});

test('serves the SPA shell only for app routes', async () => {
  await withApp(async (baseUrl) => {
    const home = await fetch(baseUrl);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /<!DOCTYPE html>/i);

    const conversation = await fetch(`${baseUrl}/c/some-conversation-id`);
    assert.equal(conversation.status, 200);
    assert.match(await conversation.text(), /<!DOCTYPE html>/i);

    const missing = await fetch(`${baseUrl}/definitely-not-a-route/deep`);
    assert.equal(missing.status, 404);
  });
});

test('chat rejects invalid provider baseUrl before opening a stream', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        baseUrl: 'ftp://not-http.example',
        apiKey: 'k',
      }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid provider configuration' });
  });
});

test('chat accepts agent-style assistant messages with tool_calls history', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'user', content: 'list files' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'README.md' },
          { role: 'user', content: 'now summarize' },
        ],
        workspaceRoot: '/definitely/not/a/real/dir',
      }),
    });
    // Message shape passes validation; the invalid workspaceRoot is what fails.
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'workspaceRoot must be an existing absolute directory path',
    });
  });
});

test('agent chat refuses an existing directory outside the workspace allowlist', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        workspaceRoot: '/', // 根目录必然不在白名单
        model: 'm',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
      }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: string };
    assert.match(body.error || '', /不在允许列表/);
  });
});

test('agent chat accepts the default workspace root', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        workspaceRoot: config.agent.workspaceRoot, // 默认根（.env 可覆盖）
        model: 'm',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
      }),
    });
    // 默认根在白名单内 → 通过校验进入运行（无 provider → SSE error，200）
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
  });
});

test('agent chat accepts a root registered via registerPickedRoot', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-picked-'));
  await registerPickedRoot(dir);
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        workspaceRoot: dir,
        model: 'm',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
      }),
    });
    assert.equal(response.status, 200);
  });
});

test('agent decision endpoint requires decisionToken and 404s for unknown tasks', async () => {
  await withApp(async (baseUrl) => {
    const missingToken = await fetch(`${baseUrl}/api/agent/nope/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.equal(missingToken.status, 400);

    const response = await fetch(`${baseUrl}/api/agent/nope/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', decisionToken: 'test-token-xx' }),
    });
    assert.equal(response.status, 404);
  });
});

test('provider test endpoint validates the base URL', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'javascript:alert(1)', apiKey: 'k' }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { success: boolean; error?: string };
    assert.equal(body.success, false);
    assert.match(body.error || '', /http/);
  });
});

test('memory decision endpoint rejects malformed requests before model access', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/memory/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '', existingMemories: [] }),
    });
    assert.equal(response.status, 400);
  });
});

test('agent stop requires a decisionToken', async () => {
  await withApp(async (baseUrl) => {
    const noToken = await fetch(`${baseUrl}/api/agent/nope/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noToken.status, 400);

    const response = await fetch(`${baseUrl}/api/agent/nope/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decisionToken: 'test-token-xx' }),
    });
    assert.equal(response.status, 404);
  });
});

test('serves security headers including CSP', async () => {
  await withApp(async (baseUrl) => {
    const res = await fetch(baseUrl);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  });
});

test('provider test endpoint never forwards credentials on redirects', async () => {
  let captured = false;
  const target = http.createServer((req, res) => {
    captured = true; // should never be reached after the fix
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end('{}');
  });
  const redirector = http.createServer((_req, res) => {
    const targetPort = (target.address() as AddressInfo).port;
    res.writeHead(307, {
      Location: `http://127.0.0.1:${targetPort}/v1/chat/completions`,
      Connection: 'close',
    });
    res.end();
  });
  target.listen(0);
  redirector.listen(0);
  await Promise.all([once(redirector, 'listening'), once(target, 'listening')]);
  const baseUrl = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
  let outcome: { success: boolean; error?: string } | null = null;
  try {
    await withApp(async (appBase) => {
      const response = await fetch(`${appBase}/api/providers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl, apiKey: 'secret-key-123' }),
      });
      outcome = (await response.json()) as { success: boolean; error?: string };
    });
  } finally {
    // Await the closes so no dangling server handles outlive the test
    // (they would otherwise drain the event loop and cancel later tests).
    await Promise.all([
      new Promise<void>((resolve) => redirector.close(() => resolve())),
      new Promise<void>((resolve) => target.close(() => resolve())),
    ]);
  }
  assert.equal(outcome?.success, false);
  assert.match(outcome?.error || '', /重定向/);
  assert.equal(captured, false); // 目标服务器从未被请求 → 凭据未被转发
});

// ─── rate limiter (unit-level: the app binds to loopback, which is exempt) ───

function makeFakeRes() {
  return {
    statusCode: 200,
    payload: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.payload = payload;
      return this;
    },
  };
}

test('rate limiter blocks a non-localhost IP over the per-window limit', () => {
  const limiter = rateLimit({ windowMs: 60_000, max: 3 });
  const res = makeFakeRes();
  const passed: string[] = [];
  for (let i = 0; i < 4; i++) {
    limiter({ ip: '203.0.113.7' } as never, res as never, (() => passed.push(`req${i}`)) as never);
  }
  assert.equal(passed.length, 3);
  assert.equal(res.statusCode, 429);
  assert.deepEqual(res.payload, { error: 'Too many requests' });
});

test('rate limiter exempts loopback requests', () => {
  const limiter = rateLimit({ windowMs: 60_000, max: 1 });
  const passed: string[] = [];
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    limiter({ ip } as never, makeFakeRes() as never, (() => passed.push(ip)) as never);
  }
  assert.equal(passed.length, 3);
});

test('rate limiter resets after the window elapses', async () => {
  const limiter = rateLimit({ windowMs: 50, max: 2 });
  const res = makeFakeRes();
  const passed: string[] = [];
  const call = () =>
    limiter({ ip: '203.0.113.8' } as never, res as never, (() => passed.push('p')) as never);
  call();
  call();
  call(); // third hit within the window → blocked
  assert.equal(passed.length, 2);
  assert.equal(res.statusCode, 429);
  await new Promise((r) => setTimeout(r, 80));
  res.statusCode = 200;
  call(); // window has elapsed → allowed again
  assert.equal(passed.length, 3);
  assert.equal(res.statusCode, 200);
});

test('non-loopback chat request without token is rejected by hostGuard', async () => {
  await withApp(async (baseUrl) => {
    // fetch() forbids overriding the Host header (undici), so use http.request
    // to send a foreign Host and prove hostGuard rejects it with 403.
    const { request } = await import('node:http');
    const url = new URL(`${baseUrl}/api/chat`);
    const res = await new Promise<{ statusCode?: number }>((resolve, reject) => {
      const req = request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Host: 'evil.example.com',
          },
        },
        (r) => {
          r.resume();
          resolve(r);
        }
      );
      req.on('error', reject);
      req.end(
        JSON.stringify({
          messages: [{ role: 'user', content: 'hi' }],
          baseUrl: 'https://example.com/v1',
          apiKey: 'k',
          model: 'm',
        })
      );
    });
    assert.equal(res.statusCode, 403);
  });
});

test('hostGuard rejects foreign Host not matching the loopback set', async () => {
  await withApp(async (baseUrl) => {
    const { request } = await import('node:http');
    const url = new URL(`${baseUrl}/api/chat`);
    const res = await new Promise<{ statusCode?: number }>((resolve, reject) => {
      const req = request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Host: 'config-host-example.com' },
        },
        (r) => {
          r.resume();
          resolve(r);
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }));
    });
    assert.equal(res.statusCode, 403);
  });
});

test('picked roots persist across app restarts', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir, homedir } = await import('node:os');
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-persist-'));
  await registerPickedRoot(dir);
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(path.join(homedir(), '.hlabs', 'picked-roots.json'), 'utf-8');
  assert.ok(raw.includes(dir), 'persisted file must contain the picked root');
});

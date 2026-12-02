import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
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

/**
 * A raw GET, for the path spellings `fetch` refuses to send.
 *
 * WHATWG URL resolution rewrites `/./`, `/%2e/`, `/../` and `/./index.html`
 * before they reach the wire, so a test built on `fetch` would exercise the
 * client's normalisation instead of the server's.
 */
async function rawGet(
  port: number,
  requestPath: string
): Promise<{ status: number; cacheControl: string; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: 'GET' },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode || 0,
            cacheControl: String(response.headers['cache-control'] || ''),
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    request.on('error', reject);
    request.end();
  });
}

/**
 * A POST that declares a body it never sends.
 *
 * The sharpest probe for "was the body read before the request was refused?": a
 * request that reaches a body parser waits for those bytes and answers nothing,
 * while one refused on its headers answers at once. Returns null when no answer
 * arrived within the deadline.
 */
async function declaredBodyResponse(
  port: number,
  requestPath: string,
  contentLength: number
): Promise<{ status: number; body: string } | null> {
  const request = http.request({
    host: '127.0.0.1',
    port,
    path: requestPath,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(contentLength) },
  });
  request.on('error', () => {
    // A torn-down connection is reported as "no answer" by the race below.
  });
  // Node writes the headers lazily, on the first write or end(). The whole point
  // here is a request whose headers arrive and whose body never does.
  request.flushHeaders();
  const settled = await Promise.race([
    once(request, 'response'),
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), 2000).unref();
    }),
  ]);
  try {
    if (!settled) return null;
    const [response] = settled as [http.IncomingMessage];
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk as Buffer);
    return { status: response.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') };
  } finally {
    request.destroy();
  }
}

/**
 * A server whose `public/` directory is missing (a broken packaging step, or a
 * half-finished `npm run sync:server`).
 *
 * This used to throw straight out of createApp(), so the process never came up
 * and the desktop shell had nothing to display: no window, no error, no clue.
 * The app must still boot, keep /api/health reachable, and explain itself.
 */
test('a missing public/ directory degrades to a diagnostic page instead of refusing to boot', async () => {
  const missing = path.join(os.tmpdir(), 'hlabs-no-such-public-dir');
  const server = createApp({ publicDir: missing }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200, 'the shell must still be served');
    const html = await page.text();
    assert.match(html, /前端资源缺失/);
    assert.match(html, /hlabs-no-such-public-dir/, 'the page must name the path it could not read');

    // The API stays usable, so an operator can still see the app is alive.
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

test('returns JSON 400 for an empty title request', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/title`, { method: 'POST' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'message must be a non-empty string of at most 10000 characters',
    });
  });
});

test('generateTitle success path returns the model title', async () => {
  const original = globalThis.fetch;
  // 拦截 LLM 上游调用（非 /api/ 的请求），app 请求放行原 fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/')) return original(input, init);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"title": "模型生成的标题"}' } }] }),
      { status: 200 }
    );
  }) as typeof fetch;
  try {
    await withApp(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/title`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: '你好世界',
          model: 'm',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKey: 'k',
        }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { title: '模型生成的标题' });
    });
  } finally {
    globalThis.fetch = original;
  }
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

test('chat rejects invalid tool settings before opening a stream', async () => {
  // The check must land BEFORE the SSE headers go out: a 400 discovered after
  // the stream opened is a 200-with-error-body the client cannot render.
  await withApp(async (baseUrl) => {
    for (const toolSettings of [{ maxToolRounds: 99_999 }, { toolsEnabled: 'yes' }, [], null]) {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'hi' }],
          baseUrl: 'https://mock.test/v1',
          apiKey: 'k',
          toolSettings,
        }),
      });
      assert.equal(response.status, 400, `toolSettings=${JSON.stringify(toolSettings)}`);
      assert.equal(
        (await response.headers.get('content-type'))?.includes('application/json'),
        true
      );
      assert.deepEqual(await response.json(), { error: 'invalid tool settings' });
    }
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

test('provider test allows empty apiKey', async () => {
  await withApp(async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);
    const missingBody = (await missing.json()) as { error?: string };
    assert.match(missingBody.error || '', /Base URL/);

    const response = await fetch(`${baseUrl}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://example.com', apiKey: '' }),
    });
    const body = (await response.json()) as { success?: boolean; error?: string };
    assert.doesNotMatch(body.error || '', /缺少/);
  });
});

test('local model discovery answers 200 with an empty list when nothing is running', async () => {
  await withApp(async (baseUrl) => {
    // The probe targets are a fixed loopback table; on a machine (or CI runner)
    // with neither server up, "nothing found" is a normal 200, not a 5xx.
    const response = await fetch(`${baseUrl}/api/providers/local`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      providers: unknown[];
      errors: { id: string; name: string; reason: string }[];
    };
    assert.ok(Array.isArray(body.providers));
    assert.ok(Array.isArray(body.errors));
    // Every entry is one of the known servers — the endpoint takes no
    // parameters, so a caller cannot steer the probe at another host.
    for (const entry of [...body.providers, ...body.errors] as { id: string }[]) {
      assert.ok(['ollama', 'lmstudio'].includes(entry.id), `unexpected probe target ${entry.id}`);
    }
  });
});

test('POST /api/providers/local is a 405, not a 404', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/local`, { method: 'POST' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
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

test('provider test endpoint returns 502 when the upstream is unreachable', async () => {
  await withApp(async (baseUrl) => {
    // Port 9 (discard) has no listener — connection refused lands in the catch branch.
    const response = await fetch(`${baseUrl}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:9', apiKey: 'k' }),
    });
    assert.equal(response.status, 502);
    const body = (await response.json()) as { success: boolean; error?: string };
    assert.equal(body.success, false);
    assert.ok(body.error);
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

test('serves security headers including CSP', async () => {
  await withApp(async (baseUrl) => {
    const res = await fetch(baseUrl);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  });
});

test('provider test endpoint never forwards credentials on redirects', async () => {
  let captured = false;
  const target = http.createServer((_req, res) => {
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
  const result = outcome as unknown as { success?: boolean; error?: string } | undefined;
  assert.equal(result?.success, false);
  assert.match(result?.error || '', /重定向/);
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

test('HLABS_PUBLIC_HOSTS allowlist passes the Host guard on wildcard-bind deployments', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  process.env.HLABS_PUBLIC_HOSTS = 'Public.Example.com:3001';
  try {
    await withApp(async (baseUrl) => {
      const { request } = await import('node:http');
      const { getAgentRemoteToken } = await import('../src/utils/agent-auth.js');
      const url = new URL(`${baseUrl}/`);
      const res = await new Promise<{ statusCode?: number }>((resolve, reject) => {
        const req = request(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: 'GET',
            headers: {
              Host: 'public.example.com:3001',
              Authorization: `Bearer ${getAgentRemoteToken()}`,
            },
          },
          (r) => {
            r.resume();
            resolve(r);
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(res.statusCode, 200);
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
    delete process.env.HLABS_PUBLIC_HOSTS;
  }
});

// ─── Embedded DeepSeek Harness routes ───

test('GET /api/dsh/status reports a well-formed status object', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/dsh/status`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok?: unknown;
      state?: unknown;
    };
    assert.equal(typeof body.ok, 'boolean');
    assert.ok(['disabled', 'starting', 'ready', 'error'].includes(String(body.state)));
  });
});

test('POST /api/dsh/restart requires explicit confirm', async () => {
  await withApp(async (baseUrl) => {
    const noConfirm = await fetch(`${baseUrl}/api/dsh/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noConfirm.status, 400);
    assert.deepEqual(await noConfirm.json(), {
      ok: false,
      error: '重启需要显式确认（confirm: true）',
    });
  });
});

test('CSP allows framing the local embedded harness', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`);
    const csp = response.headers.get('content-security-policy') ?? '';
    assert.match(csp, /frame-src 'self'/);
    assert.doesNotMatch(csp, /http:\/\/127\.0\.0\.1:\*/);
  });
});

test('dsh status requires the bearer under HLABS_ALLOW_REMOTE (like agent routes)', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  try {
    await withApp(async (baseUrl) => {
      const denied = await fetch(`${baseUrl}/api/dsh/status`);
      assert.equal(denied.status, 401);
      const { getAgentRemoteToken } = await import('../src/utils/agent-auth.js');
      const allowed = await fetch(`${baseUrl}/api/dsh/status`, {
        headers: { Authorization: `Bearer ${getAgentRemoteToken()}` },
      });
      assert.equal(allowed.status, 200);
      const status = (await allowed.json()) as { state?: string };
      assert.ok(['disabled', 'starting', 'ready', 'error'].includes(status.state ?? ''));
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
  }
});

// ─── Hashed asset versions & shell serving ───

/** Every local versioned asset in the served shell, as [url, version] pairs. */
async function fetchHashedAssets(baseUrl: string): Promise<Array<[string, string]>> {
  const html = await (await fetch(`${baseUrl}/`)).text();
  return [...html.matchAll(/(?:href|src)="(\/[^"?]+)\?v=([0-9a-f]{10})"/g)].map((m) => [
    m[1] as string,
    m[2] as string,
  ]);
}

test('serves the app shell with content-hash asset versions', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-cache/i);
    const hashed = await fetchHashedAssets(baseUrl);
    assert.ok(hashed.length >= 10, `expected 10+ hashed assets, found ${hashed.length}`);
    // No literal hand-bumped versions may leak into the served shell.
    const html = await (await fetch(`${baseUrl}/`)).text();
    assert.doesNotMatch(html, /(?:href|src)="\/[^"?]+\?v=\d{1,9}"/);
  });
});

test('serves the injected shell for /index.html and conversation routes', async () => {
  await withApp(async (baseUrl) => {
    // /library is a client-side view (the knowledge page): a reload or a
    // bookmark must land on the shell, not 404 out of express.static.
    for (const route of ['/index.html', '/c/abc123', '/library']) {
      const response = await fetch(`${baseUrl}${route}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('cache-control') ?? '', /no-cache/i);
      assert.match(await response.text(), /\?v=[0-9a-f]{10}/);
    }
  });
});

test('hashed asset URLs are immutable; plain or stale URLs are not', async () => {
  await withApp(async (baseUrl) => {
    const hashed = await fetchHashedAssets(baseUrl);
    const [assetPath, version] = hashed[0];
    const immutable = await fetch(`${baseUrl}${assetPath}?v=${version}`);
    assert.equal(immutable.status, 200);
    assert.match(immutable.headers.get('cache-control') ?? '', /immutable/);
    for (const url of [`${baseUrl}${assetPath}`, `${baseUrl}${assetPath}?v=stale123`]) {
      const plain = await fetch(url);
      assert.equal(
        (plain.headers.get('cache-control') ?? '').includes('immutable'),
        false,
        `${url} must not be immutable`
      );
    }
  });
});

/**
 * Every spelling of the shell path must land on the injected shell.
 *
 * `express.static` decodes and resolves the path before it looks for a file, so
 * these six all reached `public/index.html` on disk: 200 with `Cache-Control:
 * public, max-age=0` and the hand-written `?v=` numbers, bypassing the content
 * hashes and the `no-cache` the shell branch promises. The served bytes are
 * compared against `/` exactly, because the injected and the raw file differ
 * only in those version strings.
 */
test('every spelling of the shell path serves the injected shell, not the disk copy', async () => {
  await withApp(async (baseUrl) => {
    const port = Number(new URL(baseUrl).port);
    const shell = await rawGet(port, '/');
    assert.equal(shell.status, 200);
    assert.match(shell.cacheControl, /no-cache/i);

    for (const route of ['/./', '//', '/%2e/', '/./index.html', '//index.html']) {
      const response = await rawGet(port, route);
      assert.equal(response.status, 200, `${route} must serve the shell`);
      assert.match(response.cacheControl, /no-cache/i, `${route} must not be cacheable`);
      assert.equal(response.body, shell.body, `${route} must serve the injected shell`);
    }

    // Traversal-shaped and undecodable paths keep the 404 the static layer gave
    // them: they must not be normalised onto the shell, and a bad escape must
    // not turn into an unhandled error either.
    for (const route of ['/../', '/%2e%2e/', '/%zz']) {
      const response = await rawGet(port, route);
      assert.equal(response.status, 404, `${route} must stay a 404`);
    }
  });
});

test('oversized non-chat API bodies are rejected even without Content-Length', async () => {
  await withApp(async (baseUrl) => {
    const big = 'x'.repeat(1_100_000);

    const declared = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: big }),
    });
    assert.equal(declared.status, 413);

    // Chunked upload carries no Content-Length: the limit must be enforced while
    // the body is read, otherwise the old pre-check let it buffer fully.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ content: big })));
        controller.close();
      },
    });
    const chunked = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    assert.equal(chunked.status, 413);
  });
});

test('/harness gates cross-site browser requests by Origin==Host', async () => {
  await withApp(async (baseUrl) => {
    const cross = await fetch(`${baseUrl}/harness/`, {
      headers: { Origin: 'http://evil.example' },
    });
    assert.equal(cross.status, 403);
    // Same-origin navigation passes the origin gate (then hits the harness
    // "not running" 503 page — the point is that it is NOT 403).
    const same = await fetch(`${baseUrl}/harness/`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(same.status, 503);
  });
});

test('GET /api/pricing answers with an empty price map when asked about nothing', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/pricing`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { prices: Record<string, unknown> };
    // No model ids → nothing to look up. It must NOT reach for the catalog
    // (which would hit the public internet) just to return an empty object.
    assert.deepEqual(body.prices, {});
  });
});

test('POST /api/pricing is a 405, not a 404', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/pricing`, { method: 'POST' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
  });
});

test('API routes are case-sensitive: /API/… is not a synonym for /api/…', async () => {
  await withApp(async (baseUrl) => {
    const lower = await fetch(`${baseUrl}/api/health`);
    assert.equal(lower.status, 200);
    // Both worked before the fix: `app.set('case sensitive routing', true)` at
    // the app level does NOT reach the `Router()` instances in routes/, so the
    // prefix guard in createApp is what actually closes this. It also covers the
    // harness branch, which sits outside the /api mount.
    for (const path of ['/API/health', '/API/sync/changes', '/HARNESS/', '/Harness/x']) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 404, `${path} must not reach a route`);
    }
  });
});

test('the case guard only judges the prefix, never the camelCase path under it', async () => {
  // The first version of that guard compared the WHOLE path against its
  // lowercase form, so every camelCase route below a correctly-cased prefix was
  // answered with a bare 404 before any proxy or router saw it. The embedded
  // harness's RPC routes are camelCase by construction, which made its model
  // list come up empty ("加载提供方目录失败 … HTTP 404").
  await withApp(async (baseUrl) => {
    for (const path of [
      '/api/llm/listProviders',
      '/api/llm/listConfigurableProviders',
      '/api/session/modelCatalog',
      '/api/dynamicCordisRunner/inventory',
    ]) {
      const res = await fetch(`${baseUrl}${path}`, { method: 'POST' });
      // Reaching the app's own API fallback proves the guard let it through; the
      // bare-text "Not found" is the guard's refusal.
      const body = await res.text();
      assert.ok(
        !body.includes('Not found') || body.includes('"error"'),
        `${path} was refused by the case guard instead of reaching routing`
      );
      assert.equal(res.status, 404, `${path} is not an HLabs route; 404 is routing's answer`);
      assert.match(body, /API route not found/, `${path} must fall through to the API 404`);
    }
  });
});

test('a harness-originated /open-in-app/… request is proxied, not answered 404', async () => {
  // `open-in-app` registers its routes at the TOP level, not under /api, so the
  // Referer passthrough needs it listed explicitly. Without the entry the
  // harness's "open in…" menu got HLabs's bare-text 404 and came up empty.
  await withApp(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/open-in-app/apps`, {
      headers: { Referer: `${baseUrl}/harness/` },
    });
    const body = await res.text();
    // The harness is not running in this test, so the passthrough answers 503
    // (it renders the "starting" page). What matters is that the request LEFT
    // HLabs's own routing: a bare-text "Not found" would mean it never did.
    assert.ok(!/^Not found$/.test(body), 'the request was shadowed by HLabs routing');
    assert.notEqual(res.status, 404, 'a harness path must not get HLabs 404');

    // Without the harness Referer the same path is not harness traffic and must
    // stay a plain HLabs 404.
    const withoutReferer = await fetch(`${baseUrl}/open-in-app/apps`);
    assert.equal(withoutReferer.status, 404);
  });
});

// ─── Auth before parsing, client-error statuses, 404 vs 401 ───

test('an unauthenticated request is refused before its body is read', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  try {
    await withApp(async (baseUrl) => {
      const port = Number(new URL(baseUrl).port);
      // 30 MB declared and never sent. `/api/chat` is parsed by the 50mb parser,
      // which would sit waiting for those bytes, so an answer that arrives at
      // all can only come from a check placed before it. Every router mounts the
      // same `agentAuth`, but they are mounted after the parsers: a real 30 MB
      // body with no token used to be buffered and `JSON.parse`d in full before
      // the 401 (measured: 41ms and the whole body read).
      const response = await declaredBodyResponse(port, '/api/chat', 30_000_000);
      assert.ok(response, 'no answer arrived — the request was waiting on its body');
      assert.equal(response.status, 401);
      assert.deepEqual(JSON.parse(response.body), { error: 'Unauthorized' });
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
  }
});

test('a body the client mis-encoded is a 4xx, not a 500 with a stack', async () => {
  await withApp(async (baseUrl) => {
    // body-parser reports these without a `type`: a corrupt gzip stream is a
    // zlib error carrying `status: 400`, `Content-Encoding: br` an
    // `encoding.unsupported` 415. Both used to fall through to the 500 branch.
    for (const [encoding, expected] of [
      ['gzip', 400],
      ['br', 415],
    ] as Array<[string, number]>) {
      const response = await fetch(`${baseUrl}/api/memory/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': encoding },
        body: 'not-compressed-at-all',
      });
      assert.equal(response.status, expected, `Content-Encoding: ${encoding}`);
      // Fixed text: the library's own message ("incorrect header check")
      // describes internals and must not be echoed back.
      assert.deepEqual(await response.json(), { error: 'Invalid request body' });
    }
  });
});

test('the sync parser refuses the first byte the store would drop', async () => {
  await withApp(async (baseUrl) => {
    // The store's per-push budget is 25 MiB and the parser sat at 26mb, so this
    // body was buffered in full and handed to the store's synchronous
    // `JSON.stringify` only to be dropped there — while the route's own 30 MiB
    // declared-length check could never fire at all. One byte past the budget is
    // the smallest body that tells the two limits apart.
    const body = JSON.stringify({
      changes: { conversations: { puts: [{ id: 'big', blob: 'x'.repeat(25 * 1024 * 1024 + 1) }] } },
    });
    const response = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: 'Request body too large' });
  });
});

test('GET /api/dsh/team is a 405, not a 404', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/dsh/team`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  });
});

test('a remote client gets 404 for a path no route serves, and 401 only under /api', async () => {
  process.env.HLABS_ALLOW_REMOTE = '1';
  try {
    await withApp(async (baseUrl) => {
      // Fail-closed is right for the API, but the routers' pathless `agentAuth`
      // answered 401 on paths no route serves — "authenticate" where the truth
      // was "there is nothing here", and the 404 fallback below was unreachable
      // for remote traffic.
      for (const route of ['/zzz', '/definitely-not-a-route/deep', '/missing.css']) {
        const response = await fetch(`${baseUrl}${route}`);
        assert.equal(response.status, 404, `${route} must be a 404`);
      }
      const api = await fetch(`${baseUrl}/api/does-not-exist`);
      assert.equal(api.status, 401, 'unknown /api paths stay fail-closed');
    });
  } finally {
    delete process.env.HLABS_ALLOW_REMOTE;
  }
});

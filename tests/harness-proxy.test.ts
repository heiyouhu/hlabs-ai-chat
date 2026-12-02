import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { dshService } from '../src/services/dsh.js';

async function withApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

interface FakeUpstream {
  url: string;
  close: () => Promise<void>;
}

/**
 * Fake harness: every route answers SLOWLY on purpose.
 *
 * Background: proxying used to tear down the upstream request on req 'close'.
 * IncomingMessage emits 'close' as soon as its own body is fully read — while
 * the client is still waiting for the response (verified: +0ms with
 * res.writableEnded=false for both GET and POST on raw http). For POST the
 * proxy consumes the body via req.pipe(proxyReq), so 'close' fires ~1ms in
 * and the 300ms upstream is aborted → 502 "socket hang up". That POST case is
 * the discriminating regression test below. (Bodyless GETs are usually cut
 * later because nobody consumes the stream, but gating on req 'close' is
 * still semantically wrong, so the GET chain test pins the slow-upstream
 * contract for both shapes.)
 */
function startFakeUpstream(delayMs: number): Promise<FakeUpstream> {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow.txt') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('slow-ok');
      }, delayMs);
      return;
    }
    if (req.url === '/echo' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ echo: Buffer.concat(chunks).toString('utf-8') }));
        }, delayMs);
      });
      return;
    }
    if (req.url === '/' && req.method === 'GET') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head></head><body>hi</body></html>');
      }, delayMs);
      return;
    }
    if (req.url === '/plain.txt') {
      // Carries a header the spy below refuses to forward, so the proxy throws
      // while copying upstream headers.
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Boom': '1' });
      res.end('plain-ok');
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: async () => {
          const closed = once(server, 'close');
          server.close();
          await closed;
        },
      });
    });
  });
}

/** Point the dsh singleton at the fake upstream; returns a restore function. */
function pointHarnessAt(url: string): () => void {
  const svc = dshService as unknown as Record<string, unknown>;
  const prev = { state: svc.state, url: svc.url, _internalUrl: svc._internalUrl };
  svc.state = 'ready';
  svc.url = 'http://127.0.0.1:3001/harness/';
  svc._internalUrl = url;
  return () => {
    svc.state = prev.state;
    svc.url = prev.url;
    svc._internalUrl = prev._internalUrl;
  };
}

test('harness proxy: slow GET static resource survives (no 502 socket hang up)', async () => {
  const upstream = await startFakeUpstream(400);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const started = Date.now();
      const res = await fetch(`${baseUrl}/harness/slow.txt`);
      const body = await res.text();
      assert.equal(res.status, 200);
      assert.equal(body, 'slow-ok');
      // Must have waited for the upstream, not failed fast with a 502.
      assert.ok(Date.now() - started >= 300, 'response returned before the slow upstream');
    });
  } finally {
    restore();
    await upstream.close();
  }
});

test('harness proxy: slow POST RPC body is forwarded intact', async () => {
  const upstream = await startFakeUpstream(300);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const payload = JSON.stringify({ hello: 'world' });
      const res = await fetch(`${baseUrl}/harness/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { echo: payload });
    });
  } finally {
    restore();
    await upstream.close();
  }
});

test('harness proxy: slow HTML page is buffered, injected, and served', async () => {
  const upstream = await startFakeUpstream(300);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      // Bypass the launch-token mint path: present a dummy auth cookie.
      const res = await fetch(`${baseUrl}/harness/`, {
        headers: { Cookie: 'dsh-auth-test=1' },
      });
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /hlabs-harness-exit/);
      // The Code-mode team switch rides the same injection as the exit button:
      // the OUTER overlay cannot host it (the exit button's z-index is 9999 and
      // covers it), so the harness document gets the stylesheet for all three
      // controls plus the script that mounts the switch next to the exit button.
      assert.match(html, /code-mode-overlay\.css/);
      assert.match(html, /harness-team-control\.js/);
      // The usage & cost panel is a fourth injectee: it extends the harness's
      // OWN settings dialog (nav row + section), so both its stylesheet (head)
      // and its script (body) must reach the document.
      assert.match(html, /harness-usage-panel\.css/);
      assert.match(html, /harness-usage-panel\.js/);
      // The styles themselves moved out of this injection into the linked
      // stylesheet (they used to be a ~2 kB inline <style> string). Asserting
      // their absence here is what stops them creeping back in.
      assert.doesNotMatch(html, /<style>#hlabs-harness-exit/);
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * The injected control script is an HLabs asset fetched BY the harness page, so
 * it carries a `/harness` Referer — the exact shape the harness-asset
 * passthrough forwards to the child. Without the explicit exemption it 404s and
 * the Code-mode team switch never mounts.
 */
test('harness proxy: the injected control script is served by HLabs, not proxied', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/harness-team-control.js`, {
        headers: { Referer: `${baseUrl}/harness/` },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /javascript/);
      const body = await res.text();
      assert.match(body, /hlabs-harness-team/);
      assert.match(body, /api\/dsh\/team/);
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * The usage panel script is an HLabs asset fetched BY the harness page too —
 * same `/harness` Referer shape as the team control, so the same passthrough
 * exemption applies. A 404 here leaves the settings dialog without its
 * 「用量与成本」section and nothing else would notice.
 */
test('harness proxy: the injected usage panel script is served by HLabs, not proxied', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/harness-usage-panel.js`, {
        headers: { Referer: `${baseUrl}/harness/` },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /javascript/);
      const body = await res.text();
      // It must guard the pre-warm iframe and know its data endpoint.
      assert.match(body, /window\.top !== window/);
      assert.match(body, /api\/dsh\/usage/);
    });
  } finally {
    restore();
    await upstream.close();
  }
});

test('harness proxy: the injected usage panel stylesheet is served by HLabs, not proxied', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/harness-usage-panel.css`, {
        headers: { Referer: `${baseUrl}/harness/` },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /css/);
      const body = await res.text();
      assert.match(body, /#hlabs-harness-usage-panel\s*\{/);
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * The overlay stylesheet is fetched BY the harness page too, so it carries the
 * same `/harness` Referer — but it is a root-level `.css`, which
 * `isHarnessAssetPath` does not match, so it survives on the referer branch
 * falling through to express.static. A 404 here leaves the exit button, the team
 * switch and the toast unstyled, and nothing else would notice.
 */
test('harness proxy: the injected overlay stylesheet is served by HLabs, not proxied', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/code-mode-overlay.css`, {
        headers: { Referer: `${baseUrl}/harness/` },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /css/);
      const body = await res.text();
      // `\s*` because the file is Prettier-formatted (`selector {`), unlike the
      // minified string it replaced (`selector{`).
      assert.match(body, /#hlabs-harness-exit\s*\{/);
      assert.match(body, /#hlabs-harness-team\s*\{/);
      assert.match(body, /#hlabs-harness-toast\[data-visible=["']1["']\]\s*\{/);
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * Regression: /harness/favicon.* must not kill the process.
 *
 * The favicon branch used to call res.setHeader() *after* res.writeHead(),
 * which throws ERR_HTTP_HEADERS_SENT. That throw happens inside the proxy's
 * upstream socket callback — outside Express' error handling — so it reached
 * the uncaughtException handler in server.ts and called process.exit(1).
 * One unauthenticated GET was enough: the /harness branch needs no bearer on
 * loopback and a request without Origin passes harnessSameOrigin, so any web
 * page the user visited could fire <img src=".../harness/favicon.svg"> and take
 * the local server down.
 *
 * The test also asserts the server is still serving afterwards, which is the
 * part that actually fails (by killing the test runner) if this regresses.
 */
test('harness proxy: favicon request serves the HLabs logo and does not kill the process', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      for (const path of ['/harness/favicon.svg', '/harness/favicon.ico']) {
        const res = await fetch(`${baseUrl}${path}`);
        assert.equal(res.status, 200, `${path} should be served, not error`);
        assert.equal(res.headers.get('content-type'), 'image/png');
        assert.equal(res.headers.get('cache-control'), 'no-cache');
        const body = Buffer.from(await res.arrayBuffer());
        assert.ok(body.length > 0, `${path} should return the logo bytes`);
        // PNG magic number — proves the cached logo, not a proxied upstream body.
        assert.deepEqual([...body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      }

      // The process must still be healthy: a second request after the favicon
      // hits is what fails when the bug exits the process.
      const after = await fetch(`${baseUrl}/harness/slow.txt`);
      assert.equal(after.status, 200);
      assert.equal(await after.text(), 'slow-ok');
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * Regression: a throw inside the proxy's upstream socket callback must degrade
 * to a per-request 502, never reach uncaughtException.
 *
 * server.ts exits the process on an uncaught exception, and the whole proxy path
 * runs outside Express' error handling. Any malformed upstream response or
 * header race therefore used to kill the entire local server instead of failing
 * the one request that hit it.
 *
 * The throw is injected at the header-copy step rather than hunted for in a real
 * malformed response: `proxyRes.headers` values are always strings, string[] or
 * undefined (Node's client normalizes them), so every "malformed upstream" shape
 * we tried was absorbed by Node before reaching the proxy. Spying pins the
 * contract the guard actually has to hold — a throw anywhere in that callback.
 */
test('harness proxy: a throwing upstream callback yields 502 and keeps the process alive', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      // Inject the failure only for the proxied request: mimic an upstream
      // header the proxy cannot legally forward.
      const original = http.ServerResponse.prototype.setHeader;
      const spy = test.mock.method(
        http.ServerResponse.prototype,
        'setHeader',
        function (this: http.ServerResponse, name: string, value: unknown) {
          if (String(name).toLowerCase() === 'x-boom') {
            throw new TypeError('injected header failure');
          }
          return original.call(this, name, value as string);
        }
      );
      try {
        const res = await fetch(`${baseUrl}/harness/plain.txt`);
        assert.equal(res.status, 502, 'a throwing proxy callback must degrade to 502');
      } finally {
        spy.mock.restore();
      }

      // Still serving afterwards — this is the assertion that fails (by killing
      // the test runner) if the guard is removed.
      const after = await fetch(`${baseUrl}/harness/slow.txt`);
      assert.equal(after.status, 200);
      assert.equal(await after.text(), 'slow-ok');
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * The /harness branch is mounted BEFORE the app's CSP middleware and the harness
 * sends no CSP of its own, so proxied harness HTML used to have no policy at
 * all — a vendored-UI XSS would have run with full access to this origin
 * (IndexedDB chat history, the agent bearer in localStorage).
 */
test('harness proxy: proxied HTML carries a baseline CSP and nosniff', async () => {
  const upstream = await startFakeUpstream(0);
  const restore = pointHarnessAt(upstream.url);
  try {
    await withApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/harness/`, { headers: { Cookie: 'dsh-auth-test=1' } });
      assert.equal(res.status, 200);
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-ancestors 'self'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    });
  } finally {
    restore();
    await upstream.close();
  }
});

/**
 * The harness's OWN policy must win when it sends one — the proxy only fills a
 * gap, it never overrides a stricter upstream policy.
 */
test('harness proxy: an upstream CSP is preserved, not replaced', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'",
    });
    res.end('<html><head></head><body>hi</body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const restore = pointHarnessAt(`http://127.0.0.1:${port}`);
  try {
    await withApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/harness/`, { headers: { Cookie: 'dsh-auth-test=1' } });
      assert.equal(
        res.headers.get('content-security-policy'),
        "default-src 'self'; script-src 'self'"
      );
    });
  } finally {
    restore();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

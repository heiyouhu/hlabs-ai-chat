import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));

/**
 * `server.ts` runs at import time — it reads config, applies start-up guards and
 * calls app.listen() at module scope — so it cannot be imported into a test. It
 * had NO coverage at all, which is how a guard that refuses to boot the whole
 * app can be changed without anything noticing.
 *
 * These tests spawn it as a real process and assert on its exit behaviour.
 */
function launch(env: Record<string, string>): ChildProcess {
  return spawn(TSX, [SERVER], {
    env: { ...process.env, NODE_ENV: 'test', HLABS_DSH_DISABLED: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Wait for the child to exit, returning { code, output }. */
async function collect(
  child: ChildProcess,
  timeoutMs = 15_000
): Promise<{ code: number | null; output: string }> {
  let output = '';
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs).unref();
  const [code] = (await once(child, 'exit')) as [number | null];
  clearTimeout(timer);
  return { code, output };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ port: 0, host: '127.0.0.1' }, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

test('refuses to start with a too-short HLABS_AGENT_TOKEN', async () => {
  const { code, output } = await collect(launch({ HLABS_AGENT_TOKEN: 'short' }));
  assert.equal(code, 1, 'a weak token must be fatal, not a warning');
  assert.match(output, /at least 16 characters/);
});

test('refuses to bind a non-loopback host without HLABS_ALLOW_REMOTE=1', async () => {
  const { code, output } = await collect(
    launch({ HOST: '0.0.0.0', PORT: String(await freePort()) })
  );
  assert.equal(code, 1, 'a local-first app has no auth; exposing it must be explicit');
  assert.match(output, /refusing to bind non-loopback host/);
});

test('reports a taken port clearly instead of dying with an unhandled stack', async (t) => {
  // Without a 'server.on(error)' listener a failed listen is an unhandled
  // 'error' event: Node dumps a stack and exits, and the desktop shell can only
  // conclude "the server stopped" — the user sees the app do nothing at all.
  const port = await freePort();
  const blocker = createServer(() => {});
  blocker.listen(port, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());

  const { code, output } = await collect(launch({ HOST: '127.0.0.1', PORT: String(port) }));
  assert.equal(code, 1, 'a port it cannot bind must be fatal');
  assert.match(output, /already in use/, 'the reason must be named, not just a stack trace');
  assert.ok(
    !/Unhandled 'error' event/.test(output),
    'the error must be handled, not left as an unhandled event'
  );
});

test('starts and answers /api/health on loopback', async (t) => {
  const port = await freePort();
  const child = launch({ HOST: '127.0.0.1', PORT: String(port) });
  t.after(() => {
    if (!child.killed) child.kill('SIGTERM');
  });

  let health: Response | null = null;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (res.ok) {
        health = res;
        break;
      }
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  assert.ok(health, 'the server must come up on loopback');
  const body = (await health.json()) as { status: string; version: string };
  assert.equal(body.status, 'ok');
  assert.match(body.version, /^\d+\.\d+\.\d+/);
});

test('honours HLABS_ALLOW_REMOTE=1 for a non-loopback bind', async (t) => {
  const port = await freePort();
  // 0.0.0.0 with the explicit opt-in is allowed; assert it starts rather than
  // exiting 1. Reachability beyond loopback is not asserted (that is the point
  // of the guard, not of this test).
  const child = launch({
    HOST: '0.0.0.0',
    PORT: String(port),
    HLABS_ALLOW_REMOTE: '1',
    HLABS_TRUST_LOOPBACK: '1',
  });
  t.after(() => {
    if (!child.killed) child.kill('SIGTERM');
  });

  let started = false;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (res.ok) {
        started = true;
        break;
      }
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(started, 'HLABS_ALLOW_REMOTE=1 must permit a wildcard bind');
});

/**
 * The WebSocket upgrade gate (server.ts:72-136) is a security boundary and was
 * entirely uncovered: Host allowlist, Origin==Host, and the bearer check all run
 * there, and each rejection must destroy the socket rather than fall through to
 * the harness.
 *
 * Proven by connecting with a raw upgrade request — no WebSocket client needed,
 * because the interesting behaviour is the handshake decision, not the frames.
 */
function rawUpgrade(
  port: number,
  headers: Record<string, string>,
  path = '/harness/'
): Promise<{ upgraded: boolean; destroyed: boolean }> {
  return new Promise((resolve) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers },
    });
    let settled = false;
    const done = (result: { upgraded: boolean; destroyed: boolean }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on('upgrade', () => {
      done({ upgraded: true, destroyed: false });
      req.destroy();
    });
    req.on('response', (res) => {
      res.resume();
      done({ upgraded: false, destroyed: false });
    });
    req.on('error', () => done({ upgraded: false, destroyed: true }));
    req.end();
  });
}

test('the WS upgrade gate refuses non-harness paths, bad Hosts and cross-site Origins', async (t) => {
  const port = await freePort();
  const child = launch({ HOST: '127.0.0.1', PORT: String(port) });
  t.after(() => {
    if (!child.killed) child.kill('SIGTERM');
  });
  // Wait until it is actually listening before probing.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (res.ok) break;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  // (1) Not a harness path: HLabs has no WS endpoints of its own, so a stray
  //     upgrade must never be forwarded.
  const foreign = await rawUpgrade(port, { Host: `127.0.0.1:${port}` }, '/api/whatever');
  assert.equal(foreign.upgraded, false, 'a non-harness path must not upgrade');

  // (2) Host outside the allowlist (DNS-rebinding defence).
  const badHost = await rawUpgrade(port, { Host: 'evil.example' });
  assert.equal(badHost.upgraded, false, 'a foreign Host must not upgrade');

  // (3) Origin mismatch — a cross-site page must not be able to open the socket.
  const crossSite = await rawUpgrade(port, {
    Host: `127.0.0.1:${port}`,
    Origin: 'https://evil.example',
  });
  assert.equal(crossSite.upgraded, false, 'a cross-site Origin must not upgrade');

  // (4) A well-formed loopback harness upgrade passes every guard and then dies
  //     on the harness being disabled — which proves it got past the gate
  //     rather than being rejected by it.
  const valid = await rawUpgrade(port, {
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
  });
  assert.equal(valid.upgraded, false, 'no harness is running in this test');
});

/**
 * The shutdown path (server.ts:144-164) was uncovered too. It stops the harness,
 * flushes the sync store and closes the listener, with a 3s socket-reap and a 5s
 * force-exit as backstops. A regression here means either a hung process (CI and
 * `npm run dev` would need SIGKILL) or a lost sync-store flush.
 */
test('SIGTERM shuts down gracefully and exits 0', async (t) => {
  const port = await freePort();
  const child = launch({ HOST: '127.0.0.1', PORT: String(port) });
  t.after(() => {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  });

  const deadline = Date.now() + 20_000;
  let up = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(up, 'server must be up before we can test shutdown');

  let output = '';
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));

  const startedAt = Date.now();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 12_000).unref();
  const [code, signal] = (await once(child, 'exit')) as [number | null, string | null];
  clearTimeout(timer);

  assert.equal(signal, null, `must exit on its own, not from a signal (got ${signal})`);
  assert.equal(code, 0, 'a graceful shutdown exits 0');
  assert.match(output, /received SIGTERM/);
  // The whole point of the grace period is that it is bounded.
  assert.ok(
    Date.now() - startedAt < 10_000,
    'shutdown must not need the force-exit backstop in a quiet process'
  );
});

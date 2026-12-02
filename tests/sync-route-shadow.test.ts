import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { dshService } from '../src/services/dsh.js';
import { SyncStore } from '../src/services/sync-store.js';

/**
 * Regression: `/api/sync/*` must never be forwarded to the Harness proxy.
 *
 * The "harness asset" passthrough runs BEFORE originGuard and the routers, and
 * routes anything with a `/harness` Referer to the embedded Harness. `/api/sync`
 * was missing from the `isHlabsApi` allowlist, so the sync API was shadowed:
 * a request carrying a harness Referer was answered by the Harness (503 from the
 * proxy) instead of the sync store. Reproduced live via app.handle() before the
 * fix: Referer present → 503 harness page, Referer absent → 200 sync JSON.
 */
test('/api/sync is not shadowed by the harness proxy when a harness Referer is present', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-shadow-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  // A fake harness upstream: if the sync route is shadowed, this answers instead.
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>HARNESS</body></html>');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const svc = dshService as unknown as Record<string, unknown>;
  const prev = { state: svc.state, url: svc.url, _internalUrl: svc._internalUrl };
  svc.state = 'ready';
  svc.url = 'http://127.0.0.1:3001/harness/';
  svc._internalUrl = `http://127.0.0.1:${upstreamPort}`;

  const store = new SyncStore(dir);
  store.push({
    conversations: { puts: [{ id: 'c1', at: 10, data: { id: 'c1', updatedAt: 10 } }] },
  });

  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    for (const referer of ['http://127.0.0.1:3001/harness/', undefined]) {
      const res = await fetch(`${baseUrl}/api/sync/changes?since=0`, {
        headers: referer ? { Referer: referer } : {},
      });
      assert.equal(res.status, 200, `since=0 with referer=${referer ?? 'none'} must hit the store`);
      const body = (await res.json()) as { tables?: { conversations?: { puts?: unknown[] } } };
      assert.equal(
        body.tables?.conversations?.puts?.length,
        1,
        'the sync store must answer, not the harness'
      );
      assert.ok(!JSON.stringify(body).includes('HARNESS'));
    }

    // POST is the write half of the same surface and must route identically.
    // Note: a mutating request with a FOREIGN Origin is correctly rejected by
    // originGuard (403), so use the app's own origin. The point is that the
    // request reaches originGuard/the router at all, instead of being swallowed
    // by the harness proxy first.
    const post = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Referer: `${baseUrl}/harness/`,
      },
      body: JSON.stringify({ changes: { conversations: { puts: [{ id: 'c2', updatedAt: 20 }] } } }),
    });
    assert.equal(post.status, 200, 'POST must reach the sync router');
    assert.equal(((await post.json()) as { puts: number }).puts, 1);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
    svc.state = prev.state;
    svc.url = prev.url;
    svc._internalUrl = prev._internalUrl;
    const upClosed = once(upstream, 'close');
    upstream.close();
    await upClosed;
  }
});

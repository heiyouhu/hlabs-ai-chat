import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { SyncStore } from '../src/services/sync-store.js';

async function withSyncApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-route-'));
  const store = new SyncStore(dir);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
}

test('sync route pushes, pulls and deletes through HTTP', async () => {
  await withSyncApp(async (baseUrl) => {
    const push = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        changes: {
          conversations: {
            puts: [{ id: 'c1', updatedAt: 100, title: '来自网页版' }],
          },
        },
      }),
    });
    assert.equal(push.status, 200);
    const pushBody = (await push.json()) as {
      rev: number;
      puts: number;
      persisted: boolean;
      rejected: Record<string, number>;
    };
    assert.equal(pushBody.puts, 1);
    assert.ok(pushBody.rev >= 1);
    assert.equal(pushBody.persisted, true, 'a 200 must mean the batch is on disk');
    assert.deepEqual(pushBody.rejected, {
      stale: 0,
      tombstoned: 0,
      malformed: 0,
      blocked: 0,
      unsupported: 0,
      dropped: 0,
    });

    const pull = await fetch(`${baseUrl}/api/sync/changes?since=0`);
    assert.equal(pull.status, 200);
    const pullBody = (await pull.json()) as {
      rev: number;
      tables: { conversations?: { puts: { id: string; data: { title: string } }[] } };
    };
    assert.equal(pullBody.tables.conversations?.puts[0].id, 'c1');
    assert.equal(pullBody.tables.conversations?.puts[0].data.title, '来自网页版');

    const incremental = await fetch(
      `${baseUrl}/api/sync/changes?since=${encodeURIComponent(pullBody.rev)}`
    );
    assert.deepEqual(((await incremental.json()) as { tables: unknown }).tables, {});

    const del = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changes: { conversations: { deletes: [{ id: 'c1', at: 200 }] } } }),
    });
    assert.equal(((await del.json()) as { deletes: number }).deletes, 1);
    const afterDelete = (await (
      await fetch(`${baseUrl}/api/sync/changes?since=${encodeURIComponent(pushBody.rev)}`)
    ).json()) as { tables: { conversations?: { deletes: { id: string; at: number }[] } } };
    assert.deepEqual(afterDelete.tables.conversations?.deletes, [{ id: 'c1', at: 200 }]);
  });
});

test('sync route rejects malformed payloads and ignores unknown tables', async () => {
  await withSyncApp(async (baseUrl) => {
    const unknown = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changes: { nope: { puts: [{ id: 'x', updatedAt: 1 }] } } }),
    });
    assert.equal(unknown.status, 200);
    assert.equal(((await unknown.json()) as { puts: number }).puts, 0);

    const malformed = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    assert.equal(malformed.status, 400);
  });
});

/**
 * Regression: an oversized sync body must be refused BEFORE it is buffered.
 *
 * `/api/sync` shares the 50 MB chat parser, and the store size-checks a push by
 * running a synchronous JSON.stringify over the already-parsed value — so a
 * multi-megabyte body froze the single event loop (and every in-flight SSE
 * stream) before any guard could fire. The declared Content-Length is now
 * checked first.
 */
test('sync route rejects an oversized body from its declared length', async () => {
  await withSyncApp(async (baseUrl) => {
    const oversized = 'x'.repeat(31 * 1024 * 1024);
    const res = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changes: { conversations: { puts: [{ id: oversized }] } } }),
    });
    assert.equal(res.status, 413);
    assert.match(JSON.stringify(await res.json()), /too large/);
  });
});

test('sync route still accepts a normal-sized body', async () => {
  await withSyncApp(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/sync/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        changes: { conversations: { puts: [{ id: 'ok', updatedAt: 1, title: 'fine' }] } },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { puts: number }).puts, 1);
  });
});

/**
 * Regression: the route acknowledged a push before the store had persisted it
 * (the write was only scheduled, and a failed write was never retried), so a
 * 200 could stand for data that vanished with the process.
 */
test('sync route answers 503 when the merge could not be persisted', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-route-ro-'));
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  const store = new SyncStore(home);
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await chmod(home, 0o700).catch(() => {});
    store.flush();
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  // Read-only data home: the store can merge, but cannot write the file.
  await chmod(home, 0o500);

  const res = await fetch(`${baseUrl}/api/sync/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      changes: { conversations: { puts: [{ id: 'c1', updatedAt: 100, title: '内存中' }] } },
    }),
  });
  assert.equal(res.status, 503, 'an unpersisted merge must not be acknowledged as success');
  const body = (await res.json()) as { persisted: boolean; puts: number };
  assert.equal(body.persisted, false);
  assert.equal(body.puts, 1, 'the merge itself is reported so the client can retry knowingly');

  // Nothing is lost while the disk problem lasts: the store still serves it.
  const pull = await fetch(`${baseUrl}/api/sync/changes?since=0`);
  const pulled = (await pull.json()) as {
    tables: { conversations?: { puts: { id: string }[] } };
  };
  assert.equal(pulled.tables.conversations?.puts[0].id, 'c1');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_CLOCK_SKEW_MS, SyncStore, TOMBSTONE_TTL_MS } from '../src/services/sync-store.js';

async function makeStore(t: { after: (fn: () => Promise<void>) => void }): Promise<{
  dir: string;
  store: SyncStore;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-store-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store: new SyncStore(dir) };
}

test('push/pull round-trip returns only changes after the client revision', async (t) => {
  const { store } = await makeStore(t);
  const push = store.push({
    conversations: {
      puts: [{ id: 'c1', updatedAt: 100, title: '第一' }],
    },
  });
  assert.equal(push.puts, 1);
  assert.equal(push.rev, 1);

  const first = store.pull(0);
  assert.equal(first.full, false);
  assert.equal(first.rev, 1);
  assert.equal(first.tables.conversations?.puts.length, 1);
  assert.equal(first.tables.conversations?.puts[0].id, 'c1');
  assert.equal(first.tables.conversations?.puts[0].data.title, '第一');

  const second = store.pull(first.rev);
  assert.deepEqual(second.tables, {});
});

test('per-record LWW: older pushes are dropped, newer ones replace', async (t) => {
  const { store } = await makeStore(t);
  store.push({ memories: { puts: [{ id: 'm1', updatedAt: 200, content: 'new' }] } });
  const stale = store.push({ memories: { puts: [{ id: 'm1', updatedAt: 100, content: 'old' }] } });
  assert.equal(stale.puts, 0, 'stale push must not be accepted');
  store.push({ memories: { puts: [{ id: 'm1', updatedAt: 300, content: 'newest' }] } });

  const state = store.pull(0);
  const puts = state.tables.memories?.puts ?? [];
  assert.equal(puts.length, 1, 'the journal is deduped to the current state');
  assert.equal(puts[0].data.content, 'newest');
});

test('delete tombstones win over older writes and block them', async (t) => {
  const { store } = await makeStore(t);
  // Timestamps are real wall-clock values: the store reclaims tombstones older
  // than TOMBSTONE_TTL_MS, so epoch-tiny fixtures would be reclaimed the moment
  // they are written and the assertions below would test nothing.
  const t0 = Date.now() - 120_000;
  store.push({ kbDocs: { puts: [{ id: 'd1', updatedAt: t0, name: 'doc' }] } });
  store.push({ kbDocs: { deletes: [{ id: 'd1', at: t0 + 500 }] } });

  const afterDelete = store.pull(0);
  assert.deepEqual(afterDelete.tables.kbDocs?.puts ?? [], []);
  assert.deepEqual(afterDelete.tables.kbDocs?.deletes, [{ id: 'd1', at: t0 + 500 }]);

  // An older put cannot resurrect the row…
  const stale = store.push({
    kbDocs: { puts: [{ id: 'd1', updatedAt: t0 + 200, name: 'stale' }] },
  });
  assert.equal(stale.puts, 0);
  assert.deepEqual(store.pull(0).tables.kbDocs?.puts ?? [], []);
  // …a newer one does.
  const fresh = store.push({
    kbDocs: { puts: [{ id: 'd1', updatedAt: t0 + 900, name: 'fresh' }] },
  });
  assert.equal(fresh.puts, 1);
  assert.equal(store.pull(0).tables.kbDocs?.puts[0].data.name, 'fresh');
});

test('a delete timestamped BEFORE a later edit must not destroy that edit', async (t) => {
  const { store } = await makeStore(t);
  // The real-world sequence: device A (offline / lagging clock) deletes at 100,
  // device B edits at 200, device A finally pushes at 900.
  store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: 200, title: 'edit made after the delete' }] },
  });
  const result = store.push({ conversations: { deletes: [{ id: 'c1', at: 100 }] } });

  assert.equal(result.deletes, 0, 'the delete is older than the record and must be dropped');
  const state = store.pull(0);
  assert.equal(state.tables.conversations?.puts.length, 1, 'the newer edit must survive');
  assert.equal(state.tables.conversations?.puts[0].data.title, 'edit made after the delete');
});

test('a delete timestamped AFTER the edit still wins', async (t) => {
  const { store } = await makeStore(t);
  store.push({ conversations: { puts: [{ id: 'c2', updatedAt: 200, title: 'stale' }] } });
  const result = store.push({ conversations: { deletes: [{ id: 'c2', at: 300 }] } });
  assert.equal(result.deletes, 1);
  assert.deepEqual(store.pull(0).tables.conversations?.puts ?? [], []);
});

test('a delete with NO timestamp is recorded at the epoch instead of "now"', async (t) => {
  const { store } = await makeStore(t);
  store.push({ conversations: { puts: [{ id: 'c3', updatedAt: 500, title: 'existing' }] } });

  // Legacy/foreign client: bare id, no `at`. Substituting the push ARRIVAL time
  // (the old behaviour) made this delete beat the record and wipe it — the P0
  // this contract exists to prevent. Recorded at the epoch it must lose, and
  // the same rule protects every future record too.
  const result = store.push({ conversations: { deletes: ['c3'] } });
  assert.equal(result.deletes, 0, 'a timestamp-less delete must not override an existing record');
  assert.equal(store.pull(0).tables.conversations?.puts[0].data.title, 'existing');

  // Still cannot destroy anything that arrives afterwards with a real time.
  store.push({ conversations: { puts: [{ id: 'c4', updatedAt: 600, title: 'later' }] } });
  store.push({ conversations: { deletes: ['c4'] } });
  const survivor = (store.pull(0).tables.conversations?.puts ?? []).find(
    (entry) => entry.id === 'c4'
  );
  assert.equal(survivor?.data.title, 'later');
});

test('settings sync skips device-local and credential-bearing keys', async (t) => {
  const { store } = await makeStore(t);
  const result = store.push({
    settings: {
      puts: [
        // Credential-bearing: must never reach the shared dataset.
        { key: 'modelSettings', value: { providers: ['p'] }, updatedAt: 10 },
        { key: 'webSearch', value: { apiKey: 'tvly-secret' }, updatedAt: 10 },
        // Device-local: the tab's active ids must not follow the user around.
        { key: 'activeConversationId', value: 'c9', updatedAt: 10 },
        { key: 'legacyMigrationCompleted', value: true, updatedAt: 10 },
        // The one key that IS shareable.
        { key: 'appearance', value: { theme: 'light' }, updatedAt: 10 },
      ],
    },
  });
  assert.equal(result.puts, 1, 'only appearance is shareable');
  const puts = store.pull(0).tables.settings?.puts ?? [];
  assert.equal(puts.length, 1);
  assert.equal(puts[0].id, 'appearance');

  // A rejected key must not be retrievable through a full snapshot either.
  const ids = puts.map((row) => row.id);
  for (const blocked of ['modelSettings', 'webSearch', 'activeConversationId']) {
    assert.ok(!ids.includes(blocked), `${blocked} must not be stored`);
  }
});

test('persists across instances and reloads the journal', async (t) => {
  const { dir, store } = await makeStore(t);
  store.push({ projects: { puts: [{ id: 'p1', updatedAt: 42, name: '项目' }] } });
  store.flush();

  const reloaded = new SyncStore(dir);
  const state = reloaded.pull(0);
  assert.equal(state.tables.projects?.puts[0].id, 'p1');
  assert.equal(state.tables.projects?.puts[0].data.name, '项目');

  // New changes after reload keep the revision monotonic.
  const next = reloaded.push({ projects: { puts: [{ id: 'p2', updatedAt: 43, name: '二' }] } });
  assert.equal(next.rev, 2);
  reloaded.flush();
  const file = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8'));
  assert.equal(file.rev, 2);
});

test('falls back to a full snapshot when the journal cannot cover `since`', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-full-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(dir, 'sync-store.json'),
    JSON.stringify({
      version: 1,
      rev: 10,
      journal: [],
      records: {
        conversations: { c1: { at: 5, data: { id: 'c1', updatedAt: 5, title: '旧' } } },
      },
      tombstones: { memories: { m1: 7 } },
    }),
    'utf-8'
  );
  const store = new SyncStore(dir);
  const snapshot = store.pull(1);
  assert.equal(snapshot.full, true);
  assert.equal(snapshot.tables.conversations?.puts[0].id, 'c1');
  assert.deepEqual(snapshot.tables.memories?.deletes, [{ id: 'm1', at: 7 }]);
});

test('ignores unknown tables and oversized payloads', async (t) => {
  const { store } = await makeStore(t);
  const result = store.push({
    notATable: { puts: [{ id: 'x', updatedAt: 1 }] },
  });
  assert.equal(result.puts, 0);
  assert.deepEqual(store.pull(0).tables, {});
});

/**
 * Regression: a store file that exists but cannot be read must never be
 * replaced by an empty in-memory store.
 *
 * The old loader swallowed every failure (corrupt JSON, unknown schema version,
 * unreadable file) and left an empty store behind. The next push then flushed
 * that empty store over the real file — silently destroying the user's only
 * copy of every conversation, memory and setting.
 */
test('a corrupt store file is preserved and the store goes read-only', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-corrupt-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-store.json');
  const corrupt = '{ this is not valid json';
  await writeFile(file, corrupt, 'utf-8');

  const store = new SyncStore(dir);
  assert.equal(store.loadFailed, true, 'the failure must be visible to callers');

  // Writes are refused rather than accepted into a doomed empty store.
  assert.throws(() => store.push({ conversations: { puts: [{ id: 'c1', updatedAt: 5 }] } }));
  store.flush();

  // The bytes on disk are untouched — no data was destroyed.
  assert.equal(await readFile(file, 'utf-8'), corrupt);
});

test('a store written by an unknown schema version is preserved too', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-version-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-store.json');
  // A future build's file: readable JSON, version we do not understand.
  const future = JSON.stringify({ version: 99, rev: 42, records: {}, tombstones: {} });
  await writeFile(file, future, 'utf-8');

  const store = new SyncStore(dir);
  assert.equal(store.loadFailed, true);
  assert.throws(() => store.push({ conversations: { puts: [{ id: 'x', updatedAt: 1 }] } }));
  store.flush();
  assert.equal(await readFile(file, 'utf-8'), future);
});

test('a missing store file is a normal first run, not a failure', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-empty-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const store = new SyncStore(dir);
  assert.equal(store.loadFailed, false);
  // And a push on a genuinely empty home works.
  const result = store.push({ conversations: { puts: [{ id: 'c1', updatedAt: 5 }] } });
  assert.equal(result.puts, 1);
});

/**
 * Capture what the store logs. The logger redacts and then calls console.*, so
 * intercepting console is the only honest way to assert on the emitted line.
 */
function captureLog(fn: () => void): string[] {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  console.warn = (...args: unknown[]) => lines.push(args.join(' '));
  console.error = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
  return lines;
}

/**
 * Regression (P1-12): pointing the web app and the desktop app at one
 * `HLABS_DATA_HOME` (what the README used to recommend) gave each process its
 * own in-memory snapshot of the same whole-file store. The second writer
 * replaced the file from memory alone and silently erased everything the first
 * one had stored — no warning on either side, no recovery.
 *
 * `flush` now compares the file with the bytes this process last saw and merges
 * a foreign write instead of overwriting it.
 */
test('a store file rewritten by another process is merged, not overwritten', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-foreign-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-store.json');
  // Wall-clock timestamps: the store reclaims tombstones older than the TTL.
  const t0 = Date.now() - 120_000;

  // Both processes are up on the same (still empty) data home, as they are when
  // a user launches the desktop app while the web app is already running.
  const web = new SyncStore(dir);
  const desktop = new SyncStore(dir);

  // The web process stores a conversation and writes it out; the desktop
  // process's snapshot predates that write entirely.
  web.push({ conversations: { puts: [{ id: 'web-1', updatedAt: t0, title: '网页版' }] } });
  const lines = captureLog(() =>
    desktop.push({
      conversations: { puts: [{ id: 'desktop-1', updatedAt: t0 + 1, title: '桌面版' }] },
    })
  );
  const collision = lines.find((line) => line.includes('rewritten by another process'));
  assert.ok(collision, `the foreign write must be reported, got ${JSON.stringify(lines)}`);
  assert.match(collision, new RegExp(`pid ${process.pid}`), 'both pids belong in the log');
  assert.ok(
    lines.some((line) => line.includes('merged 1 entry')),
    `the merge must be reported too, got ${JSON.stringify(lines)}`
  );

  const onDisk = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, { data: { id: string } }> };
  };
  assert.deepEqual(
    Object.keys(onDisk.records.conversations).sort(),
    ['desktop-1', 'web-1'],
    "the other process's record must survive the write"
  );

  // The merged row is part of this store's own state, not only of the file: a
  // client that pulls by revision must be handed it.
  const tail = desktop.pull(desktop.pull(0).rev - 1).tables.conversations?.puts ?? [];
  assert.deepEqual(
    tail.map((put) => put.id),
    ['web-1'],
    'the merged row earns a journal entry, so a diff pull still sees it'
  );

  // And the other process converges the same way on its next write.
  web.push({ conversations: { puts: [{ id: 'web-2', updatedAt: t0 + 2, title: '再来一条' }] } });
  const after = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.deepEqual(
    Object.keys(after.records.conversations).sort(),
    ['desktop-1', 'web-1', 'web-2'],
    'each process keeps what the other one wrote'
  );
});

/**
 * The merge is last-write-wins per record, with the same tie rule as `push` (a
 * tombstone at or after the record's timestamp wins), and it must not import
 * anything it cannot read.
 */
test('a foreign write is merged per record: newer wins, tombstones still apply', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-foreign-lww-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-store.json');
  const t0 = Date.now() - 120_000;

  const store = new SyncStore(dir);
  store.push({
    conversations: {
      puts: [
        { id: 'ours-newer', updatedAt: t0 + 900, title: '本机较新' },
        { id: 'same-stamp', updatedAt: t0 + 500, title: '同刻本机' },
        { id: 'deleted-theirs', updatedAt: t0 + 100, title: '对端已删' },
      ],
    },
  });
  store.push({ conversations: { deletes: [{ id: 'deleted-here', at: t0 + 600 }] } });

  // What the other process wrote, hand-built so every LWW direction is present.
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      rev: 40,
      journal: [],
      writer: { pid: 4242, at: t0 + 950 },
      records: {
        conversations: {
          'ours-newer': {
            at: t0 + 100,
            data: { id: 'ours-newer', updatedAt: t0 + 100, title: '对端较旧' },
          },
          'same-stamp': {
            at: t0 + 500,
            data: { id: 'same-stamp', updatedAt: t0 + 500, title: '同刻对端' },
          },
          theirs: { at: t0 + 700, data: { id: 'theirs', updatedAt: t0 + 700, title: '对端新增' } },
          broken: { at: t0 + 700, data: 'not an object' },
        },
      },
      tombstones: {
        conversations: { 'deleted-theirs': t0 + 800, 'deleted-here': t0 + 200, theirs: t0 + 100 },
      },
    }),
    'utf-8'
  );

  const lines = captureLog(() =>
    store.push({ memories: { puts: [{ id: 'm1', updatedAt: t0 + 1_000 }] } })
  );
  const collision = lines.find((line) => line.includes('rewritten by another process'));
  assert.ok(collision, 'the collision must be reported');
  assert.match(collision, /pid 4242/, "the other process's pid comes from the file it wrote");
  assert.match(collision, new RegExp(`pid ${process.pid}`), 'this process is named too');
  assert.match(collision, /2026-|20\d\d-/); // the writer's ISO timestamp

  const state = store.pull(0);
  const puts: Record<string, Record<string, unknown>> = {};
  for (const put of state.tables.conversations?.puts ?? []) puts[put.id] = put.data;
  const deletes: Record<string, number> = {};
  for (const entry of state.tables.conversations?.deletes ?? []) deletes[entry.id] = entry.at;
  assert.equal(puts['ours-newer']?.title, '本机较新', 'an older foreign copy is not taken');
  assert.equal(puts['same-stamp']?.title, '同刻本机', 'a tie keeps this side');
  assert.equal(puts['theirs']?.title, '对端新增', 'a newer foreign record is taken');
  assert.equal('broken' in puts, false, 'a row that is not an object is ignored');
  assert.equal('deleted-theirs' in puts, false, "the foreign tombstone deletes this side's row");
  assert.equal(deletes['deleted-theirs'], t0 + 800);
  assert.equal(
    deletes['deleted-here'],
    t0 + 600,
    "an older foreign tombstone does not replace this side's newer one"
  );
  assert.equal('theirs' in deletes, false, 'a tombstone below the record it names does not win');

  // The merged state — not the other process's file — is what this store keeps.
  const onDisk = JSON.parse(await readFile(file, 'utf-8')) as {
    rev: number;
    records: { conversations: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(onDisk.records.conversations).sort(), [
    'ours-newer',
    'same-stamp',
    'theirs',
  ]);
  assert.ok(onDisk.rev > 40, 'the adopted revision stays monotonic and covers the merge');
});

test('a foreign write this build cannot read is preserved, and the push is refused', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-foreign-bad-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-store.json');
  const t0 = Date.now() - 120_000;

  const store = new SyncStore(dir);
  store.push({ conversations: { puts: [{ id: 'mine', updatedAt: t0, title: '本机' }] } });

  // Another process replaces the file with bytes this build cannot parse.
  const foreign = '{ this is not a store';
  await writeFile(file, foreign, 'utf-8');

  const refused = store.push({
    conversations: { puts: [{ id: 'mine-2', updatedAt: t0 + 1, title: '本机二' }] },
  });
  assert.equal(refused.puts, 1, 'the merge still happens in memory');
  assert.equal(refused.persisted, false, 'but it must not be reported as stored');
  assert.equal(await readFile(file, 'utf-8'), foreign, 'the unreadable file is left untouched');
  assert.equal(
    store.pull(0).tables.conversations?.puts.length,
    2,
    'nothing is lost from this process either'
  );

  // Once the file is readable again the store writes the merged state and
  // retries by itself (the same recovery path a human fixing the file takes).
  await writeFile(
    file,
    JSON.stringify({ version: 1, rev: 0, journal: [], records: {}, tombstones: {} }),
    'utf-8'
  );
  assert.equal(store.flush(), true, 'a readable file ends the refusal');
  const recovered = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(recovered.records.conversations).sort(), ['mine', 'mine-2']);
});

test('a store file another process removed is written back from memory', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-foreign-gone-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync-store.json');
  const t0 = Date.now() - 120_000;

  const store = new SyncStore(dir);
  store.push({ conversations: { puts: [{ id: 'kept', updatedAt: t0, title: '保留' }] } });
  await rm(file);

  const result = store.push({
    conversations: { puts: [{ id: 'kept-2', updatedAt: t0 + 1, title: '二' }] },
  });
  assert.equal(result.persisted, true, 'a missing file is not a reason to refuse a write');
  const restored = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(restored.records.conversations).sort(), ['kept', 'kept-2']);
});

test('a foreign store file this process cannot read is refused, not replaced', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-foreign-unreadable-'));
  const file = path.join(dir, 'sync-store.json');
  t.after(async () => {
    await chmod(file, 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const t0 = Date.now() - 120_000;

  const store = new SyncStore(dir);
  store.push({ conversations: { puts: [{ id: 'mine', updatedAt: t0, title: '本机' }] } });

  // Another process replaced the file, and this one may not read the result
  // (a different owner, a mode it did not set).
  const foreign = JSON.stringify({ version: 1, rev: 1, records: {}, tombstones: {} });
  await writeFile(file, foreign, 'utf-8');
  await chmod(file, 0o000);

  const lines = captureLog(() => {
    const refused = store.push({
      conversations: { puts: [{ id: 'mine-2', updatedAt: t0 + 1, title: '本机二' }] },
    });
    assert.equal(refused.persisted, false, 'the push must not be reported as stored');
  });
  assert.ok(
    lines.some((line) => line.includes('cannot be read')),
    `the refusal must be logged, got ${JSON.stringify(lines)}`
  );
  assert.equal(store.pull(0).tables.conversations?.puts.length, 2, 'memory keeps both rows');

  // Readable again (the human fixed it, or the other process exited): the write
  // goes through and the retry is no longer needed.
  await chmod(file, 0o600);
  assert.equal(store.flush(), true, 'a readable file ends the refusal');
  const recovered = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(recovered.records.conversations).sort(), ['mine', 'mine-2']);
});

/**
 * Regression: a client whose cursor is AHEAD of the store must receive a full
 * snapshot, not an empty diff.
 *
 * `since > rev` happens whenever the data directory was reset (or the client was
 * synced against another store): the journal cannot describe a diff from a
 * revision it never issued. The old predicate returned `{full:false, tables:{}}`,
 * so the client concluded it was up to date and never saw the server's records.
 */
test('a client cursor ahead of the store gets a full snapshot, not an empty diff', async (t) => {
  const { store } = await makeStore(t);
  store.push({
    conversations: { puts: [{ id: 'c1', at: 30, data: { id: 'c1', updatedAt: 30 } }] },
  });

  const ahead = store.pull(9_999);
  assert.equal(ahead.full, true, 'a cursor past the end must force a snapshot');
  assert.equal(ahead.tables.conversations?.puts.length, 1, 'the record must be delivered');

  // A cursor exactly at the current revision is up to date — still not "full".
  const current = store.pull(store.pull(0).rev);
  assert.equal(current.full, false);
  assert.equal(current.tables.conversations?.puts.length ?? 0, 0);
});

/**
 * Regression: a push answered `{rev, puts, deletes}` only, so every entry the
 * store dropped — LWW losers, tombstone-blocked rows, malformed entries,
 * device-local settings — looked like a success to the client, which then
 * advanced its push cursor past data the server never stored.
 */
test('a push reports stale puts and deletes instead of dropping them silently', async (t) => {
  const { store } = await makeStore(t);
  // Wall-clock timestamps: see the note in the tombstone test above.
  const t0 = Date.now() - 120_000;
  store.push({ conversations: { puts: [{ id: 'c1', updatedAt: t0 + 200, title: 'newer' }] } });
  store.push({ memories: { puts: [{ id: 'm1', updatedAt: t0 + 600, content: 'x' }] } });
  store.push({ kbDocs: { deletes: [{ id: 'd1', at: t0 + 900 }] } });

  const result = store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: t0 + 100, title: 'older' }] },
    memories: { deletes: [{ id: 'm1', at: t0 + 400 }] },
    kbDocs: { puts: [{ id: 'd1', updatedAt: t0 + 300, name: 'blocked by tombstone' }] },
  });
  assert.equal(result.puts, 0);
  assert.equal(result.deletes, 0);
  assert.equal(result.rejected.stale, 2, 'the stale put and the stale delete are both reported');
  assert.equal(
    result.rejected.tombstoned,
    1,
    'the put blocked by the tombstone has its own reason'
  );
  // The counts alone are not actionable: the client quarantines exactly these
  // entries so the push cursor can advance past rows the server will never take.
  assert.deepEqual(
    result.rejectedEntries.map((entry) => `${entry.table}:${entry.id}:${entry.reason}`).sort(),
    ['conversations:c1:stale', 'kbDocs:d1:tombstoned', 'memories:m1:stale']
  );

  // A winner is still reported as applied, not as rejected.
  const fresh = store.push({ conversations: { puts: [{ id: 'c1', updatedAt: t0 + 300 }] } });
  assert.equal(fresh.puts, 1);
  assert.equal(fresh.rejected.stale, 0);
});

test('a push reports malformed, blocked and unsupported entries', async (t) => {
  const { store } = await makeStore(t);
  const result = store.push({
    settings: {
      puts: [
        // Credential-bearing key: refused by design, not data loss.
        { key: 'modelSettings', value: { providers: [] }, updatedAt: 10 },
        // No usable id for any table.
        { title: 'no id at all', updatedAt: 10 },
      ],
      deletes: ['activeConversationId'],
    },
    // A table this server does not know (the client is newer than the server).
    brandNewTable: {
      puts: [
        { id: 'x', updatedAt: 1 },
        { id: 'y', updatedAt: 1 },
      ],
    },
  });
  assert.equal(result.puts, 0);
  assert.equal(result.deletes, 0);
  assert.equal(result.rejected.malformed, 1);
  assert.equal(result.rejected.blocked, 2, 'both the settings put and delete are refused');
  assert.equal(result.rejected.unsupported, 2);
});

test('a payload refused whole is reported as dropped, not as an empty success', async (t) => {
  const { store } = await makeStore(t);
  const tooManyEntries: Record<string, unknown> = {};
  for (let i = 0; i < 50_001; i++) tooManyEntries[`t${i}`] = { puts: [] };

  const result = store.push(tooManyEntries);
  assert.equal(result.puts, 0);
  assert.equal(result.rejected.dropped, 1, 'the whole payload must be visible as refused');
});

/**
 * Regression: the merge was acknowledged before anything reached the disk (the
 * flush was only scheduled, 1.5s out) and a failed flush was never retried.
 * A crash, a full disk or a permissions problem therefore destroyed the
 * acknowledged batch, and the client — told 200 — never resent it.
 */
test('a push that cannot be flushed is reported as unpersisted and retried', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-readonly-'));
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  t.after(async () => {
    await chmod(home, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  // No write permission on the data home: the tmp file cannot be created.
  await chmod(home, 0o500);

  const store = new SyncStore(home);
  const result = store.push({ conversations: { puts: [{ id: 'c1', updatedAt: 5 }] } });
  assert.equal(result.puts, 1, 'the merge itself still happens in memory');
  assert.equal(result.persisted, false, 'an in-memory merge must not be reported as on disk');
  assert.equal(store.flush(), false, 'flush reports the failure to its callers');
  assert.equal(store.pull(0).tables.conversations?.puts[0].id, 'c1', 'the data is still readable');

  // Fix the directory; the store must retry by itself (no further push) after
  // the failed flush. The retry timer is unref'd, so poll with a live timer.
  // The wait is longer than the schedule's 5s step on purpose: the deadline used
  // to sit exactly on it, so the assertion raced the timer by a couple of
  // milliseconds and failed whenever the loop was even slightly busy.
  await chmod(home, 0o700);
  const file = path.join(home, 'sync-store.json');
  const deadline = Date.now() + 8_000;
  while (!existsSync(file) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(existsSync(file), 'the retry timer must persist the store without another push');
  const onDisk = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, { data: { id: string } }> };
  };
  assert.equal(onDisk.records.conversations.c1.data.id, 'c1');
});

/**
 * Regression: after a failed flush, re-pushing the IDENTICAL batch hit the
 * identical-put skip (puts=0) and the no-merge path reported `persisted: true`
 * without even attempting a flush — the client advanced its cursor past data
 * that still lived only in RAM, and a crash then destroyed it.
 */
test('an identical re-push after a failed flush attempts the flush again', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-repush-'));
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  t.after(async () => {
    await chmod(home, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await chmod(home, 0o500);

  const store = new SyncStore(home);
  const batch = { conversations: { puts: [{ id: 'c1', updatedAt: 5 }] } };
  const first = store.push(batch);
  assert.equal(first.persisted, false, 'the failed flush is reported honestly');

  await chmod(home, 0o700);
  const second = store.push(batch);
  assert.equal(second.puts, 0, 'the identical batch merges nothing new');
  assert.equal(second.persisted, true, '…but the still-pending flush must be attempted again');

  const file = path.join(home, 'sync-store.json');
  assert.ok(existsSync(file), 'the re-push persisted the earlier batch');
  const onDisk = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, { data: { id: string } }> };
  };
  assert.equal(onDisk.records.conversations.c1.data.id, 'c1');
});

/**
 * Regression: `at` was trusted verbatim, so one record stamped in the far
 * future won every LWW comparison forever — permanently suppressing every
 * honest edit of that record, with no warning and no recovery.
 */
test('a client timestamp far in the future is clamped to a small skew allowance', async (t) => {
  const { store } = await makeStore(t);
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen;
  try {
    const poisoned = frozen + 365 * 24 * 60 * 60 * 1000;
    store.push({
      conversations: {
        puts: [
          { id: 'c1', at: poisoned, data: { id: 'c1', updatedAt: poisoned, title: 'poison' } },
        ],
      },
      memories: { deletes: [{ id: 'm1', at: poisoned }] },
    });

    const state = store.pull(0);
    assert.equal(
      state.tables.conversations?.puts[0].at,
      frozen + MAX_CLOCK_SKEW_MS,
      'a far-future timestamp must be clamped, not adopted'
    );
    assert.equal(
      state.tables.memories?.deletes?.[0].at,
      frozen + MAX_CLOCK_SKEW_MS,
      'deletes must be clamped too'
    );
    assert.ok(state.tables.conversations?.puts[0].data.title === 'poison', 'the row itself lands');
  } finally {
    Date.now = realNow;
  }
});

/**
 * Regression: a repeated delete of an already-tombstoned row still appended a
 * journal entry and bumped the revision — for the same state. Every bump wakes
 * every peer into a pull, so a client that re-sends its tombstone inflated the
 * revision (and the journal) once per round.
 */
test('a repeated delete is a no-op: no new revision, no new journal entry', async (t) => {
  const { store } = await makeStore(t);
  // Wall-clock timestamps: see the note in the tombstone test above.
  const t0 = Date.now() - 120_000;
  store.push({ conversations: { puts: [{ id: 'c1', updatedAt: t0 }] } });
  const first = store.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 500 }] } });
  assert.equal(first.deletes, 1);
  const revAfterDelete = first.rev;

  const again = store.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 500 }] } });
  assert.equal(again.deletes, 0, 'a repeated tombstone is not a new deletion');
  assert.equal(again.rev, revAfterDelete, 'a repeated delete must not bump the revision');

  const older = store.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 400 }] } });
  assert.equal(older.deletes, 0);
  assert.equal(older.rev, revAfterDelete, 'an older tombstone does not move anything either');

  // A genuinely newer delete still advances the tombstone (it must beat puts
  // whose timestamps fall between the old and the new deletion time).
  const newer = store.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 600 }] } });
  assert.equal(newer.deletes, 1);
  assert.equal(store.pull(0).tables.conversations?.deletes?.[0].at, t0 + 600);
});

/**
 * Regression: tombstones were never reclaimed — the journal was capped, the
 * tombstone map was not — so a long-lived store grew without bound and shipped
 * every tombstone in every full snapshot.
 */
test('expired tombstones are reclaimed; fresh ones keep protecting', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-tombstones-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  await writeFile(
    path.join(dir, 'sync-store.json'),
    JSON.stringify({
      version: 1,
      rev: 2,
      journal: [],
      records: {},
      tombstones: {
        conversations: { ancient: now - TOMBSTONE_TTL_MS - 60_000, fresh: now - 60_000 },
      },
    }),
    'utf-8'
  );
  const store = new SyncStore(dir);

  // A push is the store's only mutation path, and the point where it reclaims.
  const result = store.push({
    conversations: { puts: [{ id: 'ancient', updatedAt: 1, title: '复活' }] },
  });
  assert.equal(result.puts, 1, 'an expired tombstone must no longer block a put');
  store.flush();

  const onDisk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    tombstones: { conversations: Record<string, number> };
  };
  assert.ok(!('ancient' in onDisk.tombstones.conversations), 'the expired tombstone is gone');
  assert.ok('fresh' in onDisk.tombstones.conversations, 'a recent tombstone is still needed');
  assert.deepEqual(store.pull(0).tables.conversations?.deletes, [
    { id: 'fresh', at: now - 60_000 },
  ]);
});

test('flush leaves no lock behind, so a later process is never blocked', async (t) => {
  const { dir, store } = await makeStore(t);
  store.push({ conversations: { puts: [{ id: 'c1', updatedAt: Date.now(), title: 'x' }] } });
  assert.equal(store.flush(), true);
  assert.equal(
    existsSync(path.join(dir, 'sync-store.lock')),
    false,
    'the lock covers one flush, never the process lifetime'
  );
});

test('a flush lock whose holder is gone is broken rather than blocking the store', async (t) => {
  // The shape a process killed mid-flush leaves behind. `withFileLock`-style
  // protocols cannot prove a lock is orphaned from the file alone; here the
  // recorded pid is the proof, and refusing to act on it would brick the store.
  const { dir, store } = await makeStore(t);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(dead !== undefined);
  const lock = path.join(dir, 'sync-store.lock');
  await writeFile(lock, `${dead}\n`, 'utf-8');

  const result = store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: Date.now(), title: 'survived' }] },
  });
  assert.equal(result.puts, 1);
  assert.equal(store.flush(), true, 'a dead holder must not block the write');

  const onDisk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.ok('c1' in onDisk.records.conversations, 'the record reached the file');
  assert.equal(existsSync(lock), false, 'the stale lock is gone');
});

test('a flush defers while another live process holds the lock, without dropping the batch', async (t) => {
  // Two writers must not both read "no foreign write" and then both rename: the
  // later rename would discard the earlier one's records with nothing left to
  // detect it. The lock makes that check-and-write one critical section.
  const { dir, store } = await makeStore(t);
  const lock = path.join(dir, 'sync-store.lock');
  // This process stands in for a live holder — its pid is certainly alive.
  await writeFile(lock, `${process.pid}\n`, 'utf-8');

  store.push({ conversations: { puts: [{ id: 'c1', updatedAt: Date.now(), title: 'x' }] } });
  assert.equal(store.flush(), false, 'a live holder must not be overrun');
  assert.equal(existsSync(path.join(dir, 'sync-store.json')), false, 'nothing was written');

  // The batch is not lost: the store stays dirty and the next flush writes it.
  await rm(lock, { force: true });
  assert.equal(store.flush(), true, 'the deferred batch is written once the lock frees');
  const onDisk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.ok('c1' in onDisk.records.conversations);
});

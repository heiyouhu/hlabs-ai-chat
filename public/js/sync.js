/* HLabs cross-version Chat-data sync transport.
 *
 * The heavy lifting (change collection, LWW apply, tombstones, cursors) lives
 * in storage.js; this module only moves batches between the local IndexedDB
 * and the shared server store (/api/sync/changes). Both the web app and the
 * desktop app load this file, so they converge on one dataset.
 */
(function () {
  'use strict';

  const PULL_INTERVAL_MS = 8_000;
  const PUSH_DEBOUNCE_MS = 1_200;
  /**
   * Last-resort tick. Every other trigger here can stand down or be dropped
   * (a poll skipped while backing off, a timer lost to a suspended tab), so one
   * round is re-armed at this cadence no matter how long an outage has lasted.
   */
  const FALLBACK_INTERVAL_MS = 5 * 60_000;
  /**
   * Hard ceiling on one sync request. The browser only reports a dead
   * connection eventually, and the server deliberately leaves its own
   * `server.timeout` disabled for long-lived SSE streams — so without this a
   * half-open socket never settles, `running` stays true forever, and sync dies
   * silently for the rest of the session.
   */
  const REQUEST_TIMEOUT_MS = 15_000;
  /** Backoff after consecutive failures, so a dead server is not hammered. */
  const BACKOFF_BASE_MS = 8_000;
  const BACKOFF_MAX_MS = 5 * 60_000;

  let started = false;
  let timer = null;
  let running = false;
  let queued = false;
  let consecutiveFailures = 0;

  function storage() {
    return window.HLabsStorage;
  }

  function api(path, options = {}) {
    const headers = {
      'content-type': 'application/json',
      ...(window.HLabsUtils?.authHeaders?.() || {}),
      ...(options.headers || {}),
    };
    // AbortSignal.timeout is available in every browser this app supports
    // (Chrome 103+/Safari 16+); fall back to no signal rather than throwing.
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        : undefined;
    return fetch(path, { ...options, headers, signal });
  }

  /** Server rejection reasons in a stable order, for one diagnostic line. */
  const REJECTION_REASONS = [
    'stale',
    'tombstoned',
    'malformed',
    'blocked',
    'unsupported',
    'dropped',
  ];

  function describeRejections(rejected) {
    return REJECTION_REASONS.filter((reason) => Number(rejected[reason]) > 0)
      .map((reason) => `${reason}=${Number(rejected[reason])}`)
      .join(' ');
  }

  /** Soft ceiling for one push; a larger batch is cut by timestamp. */
  const SOFT_BATCH_CHARS = 8 * 1024 * 1024;

  /** Set when a push gave up on refused entries: the next pull must be full. */
  let fullPullRequested = false;

  /**
   * Rows this tab has given up on pushing (see giveUpOnBiggest). Reported
   * through getStatus: a record the server will never accept is otherwise only
   * visible in the console, and the user has no way to tell why it is missing on
   * the other device.
   */
  let blockedEntries = 0;

  /** The `{ <table>: { puts, deletes } }` body shape the server expects. */
  function payloadOf(batch) {
    const byTable = {};
    for (const [table, records] of Object.entries(batch.puts || {})) {
      (byTable[table] = byTable[table] || { puts: [], deletes: [] }).puts = records;
    }
    for (const [table, ids] of Object.entries(batch.deletes || {})) {
      (byTable[table] = byTable[table] || { puts: [], deletes: [] }).deletes = ids;
    }
    return byTable;
  }

  /** The timestamp the server will derive for a pushed row (see recordAtOf). */
  function recordStampOf(table, record) {
    return table === 'settings'
      ? Number(record?.updatedAt) || 0
      : Number(record?.updatedAt ?? record?.createdAt) || 0;
  }

  /**
   * The same batch cut at the median of its own timestamps, i.e. roughly half.
   *
   * A batch too large for one request is not something the server can accept a
   * piece of: the whole payload is refused, so the client has to find a smaller
   * window itself. `until` makes the cut a cursor the next round continues from.
   * Returns null when there is nothing to cut.
   *
   * The cut is taken between DISTINCT timestamps and never at the highest one.
   * `until` is inclusive, so a cut at the maximum re-collects the whole batch and
   * the caller reads "cannot be split" for a batch it could split — which is what
   * the median of the raw stamp list does for a two-entry batch, and for any
   * number of rows that share one millisecond.
   */
  async function shrinkBatch(store, since, batch) {
    const stamps = [];
    for (const [table, records] of Object.entries(batch.puts || {})) {
      for (const record of records) {
        const at = recordStampOf(table, record);
        if (at > 0) stamps.push(at);
      }
    }
    for (const entries of Object.values(batch.deletes || {})) {
      for (const entry of entries) {
        const at = Number(entry?.at) || 0;
        if (at > 0) stamps.push(at);
      }
    }
    const cuts = [...new Set(stamps)].sort((a, b) => a - b);
    // One distinct timestamp: every entry shares it, so a timestamp cut cannot
    // leave anything out. That is the real "cannot be split" boundary.
    if (cuts.length < 2) return null;
    const smaller = await store.collectSyncChanges(since, {
      until: cuts[Math.floor((cuts.length - 1) / 2)],
    });
    return smaller.count > 0 && smaller.count < batch.count ? smaller : null;
  }

  /** Cut a batch by timestamp until one request can carry it. */
  async function cutToFit(store, since, batch) {
    let current = batch;
    let serialized = JSON.stringify({ changes: payloadOf(current) });
    for (let attempt = 0; attempt < 6 && serialized.length > SOFT_BATCH_CHARS; attempt += 1) {
      const smaller = await shrinkBatch(store, since, current);
      if (!smaller) break;
      current = smaller;
      serialized = JSON.stringify({ changes: payloadOf(current) });
    }
    return { batch: current, serialized };
  }

  /**
   * The entry a payload refused as a whole is most likely too large because of.
   * Deletes carry no payload, so they only ever win over an empty set of puts.
   */
  function biggestEntry(batch) {
    let biggest = null;
    const consider = (table, id, at, size) => {
      if (typeof id !== 'string' || !id) return;
      if (biggest && size <= biggest.size) return;
      biggest = { size, entry: { table, id, at, reason: 'dropped' } };
    };
    for (const [table, records] of Object.entries(batch.puts || {})) {
      for (const record of records) {
        consider(
          table,
          String(record?.id || ''),
          recordStampOf(table, record),
          JSON.stringify(record ?? null).length
        );
      }
    }
    for (const [table, entries] of Object.entries(batch.deletes || {})) {
      for (const entry of entries)
        consider(table, String(entry?.id || ''), Number(entry?.at) || 0, 0);
    }
    return biggest ? biggest.entry : null;
  }

  /**
   * Give up on the biggest entry of a batch the server refuses as a whole, and
   * hand back the batch without it.
   *
   * A record larger than the server's body limit can never be pushed, and
   * re-sending it every round is what stopped sync for good: the 413 made the
   * push throw, the pull that follows never ran, and this device stayed stale
   * for the rest of the session. Quarantining the row keeps it local — a later
   * edit gives it a new timestamp and it is sent again — and lets every other
   * row through.
   */
  async function giveUpOnBiggest(store, since, batch) {
    const entry = biggestEntry(batch);
    if (!entry) return null;
    await store.quarantineSyncEntries([entry]);
    blockedEntries += 1;
    console.warn(
      `[HLabsSync] ${entry.table}:${entry.id} cannot be pushed (the server refused the batch as ` +
        'too large); it stays on this device and is sent again if it changes. ' +
        'The rest of the batch is retried without it.'
    );
    return store.collectSyncChanges(since);
  }

  /**
   * The server refused the payload as a whole (a 413, or `dropped` in the body).
   * Returns the smaller batch to retry with, or null when nothing can be done:
   * cutting by timestamp first, then giving up on the biggest single entry.
   */
  async function retryRefusedWhole(store, since, batch) {
    const smaller = await shrinkBatch(store, since, batch);
    if (smaller) {
      return { batch: smaller, serialized: JSON.stringify({ changes: payloadOf(smaller) }) };
    }
    const next = await giveUpOnBiggest(store, since, batch);
    if (!next) return null;
    return cutToFit(store, since, next);
  }

  async function push() {
    const store = storage();
    if (!store) return 0;
    const since = Number(await store.getSyncMeta('lastPushAt', 0)) || 0;
    let batch = await store.collectSyncChanges(since);
    if (!batch.count) {
      // Advance the cursor even on an empty scan so tombstones/rows written
      // during the scan are picked up next round without replaying history.
      await store.setSyncMeta('lastPushAt', batch.cursor);
      return 0;
    }
    // Keep one request bounded: cut by timestamp until it fits. Every cut moves
    // the cursor to the cut, so the remainder is the next round's work instead
    // of a batch that can never be accepted.
    const cut = await cutToFit(store, since, batch);
    batch = cut.batch;
    let serialized = cut.serialized;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await api('/api/sync/changes', {
        method: 'POST',
        body: serialized,
      });
      // A 413 means the server refused the payload before reading it (the route
      // checks Content-Length itself). It is the same situation as `dropped`
      // below — the batch is the problem, not the server — and it must not be
      // thrown: one oversized row would then fail the whole round, the pull that
      // follows never runs, and this device stops receiving anything at all.
      const refusedWhole = response.status === 413;
      if (!response.ok && !refusedWhole) throw new Error(`push HTTP ${response.status}`);
      // A 200 is not enough: the server reports per-reason drops and whether the
      // batch reached its disk. Both fields are additions — an older server omits
      // them, an older client ignores them, so the parse is version-tolerant.
      const result = refusedWhole ? null : await response.json().catch(() => null);
      if (result && result.persisted === false) {
        // The merge exists only in the server's memory and a restart would lose
        // it; retry rather than advance the cursor past it.
        throw new Error('push not persisted by the server');
      }
      const rejected = result && result.rejected;
      const refused = refusedWhole
        ? 'HTTP 413 (payload too large)'
        : rejected
          ? describeRejections(rejected)
          : '';
      if (!refused) {
        await store.setSyncMeta('lastPushAt', batch.cursor);
        return batch.count;
      }
      // The whole payload was refused (too big, too many entries): nothing was
      // stored, so a smaller batch may pass. Cut and retry; the cursor only ever
      // advances past what the server actually took.
      if (refusedWhole || Number(rejected?.dropped) > 0) {
        const next = attempt < 3 ? await retryRefusedWhole(store, since, batch) : null;
        if (next) {
          batch = next.batch;
          serialized = next.serialized;
          continue;
        }
        // Nothing left to cut or to give up on in this round: the cursor stays
        // where it is, so the batch (minus whatever was just quarantined) is
        // retried from scratch on the next round.
        console.warn(
          `[HLabsSync] the server refused the whole push (${refused}); the rows stay local and ` +
            'are retried on the next round'
        );
        return 0;
      }
      const entries = Array.isArray(result?.rejectedEntries) ? result.rejectedEntries : [];
      if (entries.length === 0) {
        // A server too old to name the refused entries: they cannot be
        // quarantined, so keep the cursor rather than forget the rows.
        console.warn(
          `[HLabsSync] push only partly stored (${refused}) and the server named no entries; ` +
            'keeping the push cursor so nothing is forgotten'
        );
        return 0;
      }
      // Entries the server will never accept as they stand: they lost
      // last-write-wins, or they can never be stored (a blocked key, a table it
      // does not know). Give up on exactly those and advance the cursor —
      // re-sending them every round is how one refused row used to stall sync
      // for good. A later edit carries a new timestamp and is sent again.
      const quarantined = await store.quarantineSyncEntries(entries);
      blockedEntries += quarantined;
      console.warn(
        `[HLabsSync] gave up on ${quarantined} refused entr(ies) (${refused}); ` +
          'they stay local and are re-sent if they change'
      );
      // The rows we gave up on exist only on the server's side of the LWW race:
      // one full pull brings this device back in line with it.
      fullPullRequested = true;
      await store.setSyncMeta('lastPushAt', batch.cursor);
      return batch.count;
    }
    return 0;
  }

  async function pull(options = {}) {
    const store = storage();
    if (!store) return 0;
    // A full pull (since 0) is the repair path after giving up on refused
    // entries: the server answers with its current state, so a row this device
    // deleted but lost the LWW race for comes back instead of staying divergent.
    const full = options.full === true || fullPullRequested;
    fullPullRequested = false;
    const since = full ? 0 : Number(await store.getSyncMeta('lastServerRev', 0)) || 0;
    const response = await api(`/api/sync/changes?since=${encodeURIComponent(since)}`);
    if (!response.ok) throw new Error(`pull HTTP ${response.status}`);
    const payload = await response.json();
    const applied = await store.applySyncChanges(payload?.tables || {});
    await store.setSyncMeta('lastServerRev', Number(payload?.rev) || 0);
    return applied;
  }

  async function syncOnce() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      await push();
      await pull();
      // Pulls can race a local write; one more push closes the loop. It is a
      // cheap no-op when nothing changed (cursor already advanced).
      await push();
      if (consecutiveFailures > 0) {
        console.warn(`[HLabsSync] sync recovered after ${consecutiveFailures} failure(s)`);
        consecutiveFailures = 0;
      }
    } catch (err) {
      consecutiveFailures += 1;
      // Report the first failure and then only every 10th, so a server that is
      // down for an hour does not fill the console with 450 identical lines
      // while still making the outage visible.
      if (consecutiveFailures === 1 || consecutiveFailures % 10 === 0) {
        console.warn(
          `[HLabsSync] sync failed (${consecutiveFailures} consecutive):`,
          err?.message || err
        );
      }
    } finally {
      running = false;
      if (consecutiveFailures > 0) {
        // A failed round arms its own retry: nothing else here would. The poll
        // interval and the focus handlers all stand down while failures are
        // counted, and `online` only fires for a connection change — so a
        // machine that stayed connected through a server restart or a 503 would
        // never sync again. The delay still backs off, so a dead server is not
        // hammered by a write-heavy tab.
        queued = false;
        schedule(backoffDelay());
      } else if (queued) {
        queued = false;
        schedule(0);
      }
    }
  }

  /** Exponential backoff with jitter, capped — see BACKOFF_MAX_MS. */
  function backoffDelay() {
    const exponent = Math.min(consecutiveFailures - 1, 6);
    const base = Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS);
    return Math.round(base * (0.5 + Math.random() * 0.5));
  }

  function schedule(delay = PUSH_DEBOUNCE_MS) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      syncOnce();
    }, delay);
    timer.unref?.();
  }

  function start() {
    if (started || !storage()) return;
    started = true;
    schedule(0);
    setInterval(() => {
      // Skip a poll round entirely while backing off — the interval must not
      // bypass the backoff a failing server earned.
      if (consecutiveFailures === 0) schedule(0);
    }, PULL_INTERVAL_MS);
    // The poll above stands down while backing off, so if the retry chain ever
    // ends up empty — a timer lost to a suspended tab, a frozen page — this one
    // restarts it without an `online` event that a still-connected machine will
    // never get. It only acts on an empty chain, so it never pushes a retry that
    // is already armed further out.
    setInterval(() => {
      if (!timer) schedule(consecutiveFailures > 0 ? backoffDelay() : 0);
    }, FALLBACK_INTERVAL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && consecutiveFailures === 0) schedule(0);
    });
    window.addEventListener('focus', () => {
      if (consecutiveFailures === 0) schedule(0);
    });
    // Coming back online is exactly when an immediate retry IS wanted.
    window.addEventListener('online', () => {
      consecutiveFailures = 0;
      schedule(0);
    });
    try {
      // storage.js broadcasts on every local write; mirroring those broadcasts
      // here is what makes a saved conversation push within ~1s.
      const channel = new BroadcastChannel('hlabs-sync');
      channel.onmessage = (event) => {
        if (event?.data?.tabId === storage()?.tabId) return; // own writes already scheduled
        schedule();
      };
      channel.unref?.();
    } catch {
      // BroadcastChannel is best-effort; the poll interval still converges.
    }
  }

  /**
   * Read-only snapshot for whatever consumes it (a sync indicator, a support
   * report). `consecutiveFailures > 0` is the only signal that this tab is
   * behind: the sync loop reports an outage nowhere else. `blockedEntries` is
   * the count of rows this tab gave up on pushing (an oversized record, an entry
   * the server refuses for good) — those rows exist only here, so the UI can
   * tell the user rather than letting them wonder why a conversation is missing
   * on the other device.
   */
  function getStatus() {
    return { started, running, queued, consecutiveFailures, blockedEntries };
  }

  window.HLabsSync = { start, syncOnce, push, pull, getStatus };
})();

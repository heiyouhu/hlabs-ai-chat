/**
 * Shared, file-backed store that lets the web app and the desktop app read and
 * write the same Chat dataset (conversations, projects, settings/provider
 * credentials, memories, knowledge-base text).
 *
 * The frontend remains IndexedDB-first: each client pushes its local changes
 * (`updatedAt` cursor + delete tombstones) and pulls server changes since its
 * last revision. Server-side merge is per-record last-write-wins using the
 * client `updatedAt` timestamps, with tombstones so deletions propagate.
 *
 * Persistence is one JSON file per data home, written atomically (tmp+rename,
 * mode 0600) before a push is acknowledged, with a bounded background retry
 * when the write fails. The scale target is a single local user, so whole-file
 * rewrites are acceptable. Two processes (the web app and the desktop app
 * pointed at the same `HLABS_DATA_HOME`) each hold a full snapshot, so a plain
 * whole-file rewrite by whichever writes last erases every record the other one
 * holds. `flush` therefore checks the file it is about to replace against the
 * bytes it last saw, merges a foreign write instead of overwriting it (see
 * `mergeForeignWrite`), and runs both under a lock that makes the check and the
 * rename one critical section (see `acquireFlushLock`). Sharing a home across
 * two running instances is still not recommended — the merge is per-record
 * last-write-wins, so a genuine concurrent edit of the same row still resolves
 * to one side — but it no longer silently drops the other side's records.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { log } from '../utils/logger.js';

export const SYNC_TABLES = [
  'projects',
  'conversations',
  'conversationHeaders',
  'settings',
  'memories',
  'kbDocs',
  'kbChunks',
] as const;
export type SyncTable = (typeof SYNC_TABLES)[number];

const TABLE_SET = new Set<string>(SYNC_TABLES);

/**
 * Device-local setting keys that must never round-trip through the store.
 *
 * `modelSettings` / `webSearch` carry provider and Tavily credentials. The client
 * already excludes them from its push (SYNC_SETTING_SKIP in public/storage.js),
 * but the server is the component shared across app versions, so it enforces the
 * same rule: an older or modified client must not be able to write plaintext API
 * keys into the synced dataset. Credentials are per-device by design.
 */
export const SYNC_SETTING_SKIP = new Set([
  'activeProjectId',
  // Per-device token counters: see the matching entry in public/storage.js.
  'usageStats',
  'customPrices',
  'activeConversationId',
  'legacyMigrationCompleted',
  'modelSettings',
  'webSearch',
]);

const STORE_FILE_VERSION = 1;
const MAX_LOG_ENTRIES = 5_000;
const MAX_CHANGES_BYTES = 25 * 1024 * 1024;
/**
 * Real entry budget, enforced while the buckets are walked. The top-level key
 * count is only a cheap pre-filter: the shape a hostile payload actually takes
 * is one table carrying 50 000 entries, which the key count cannot see.
 */
const MAX_PUSH_ENTRIES = 50_000;

/**
 * Upper bound on how far into the future a client timestamp may point. Records
 * are ordered by raw wall clock, so a single record stamped a year ahead wins
 * every LWW comparison for a year and permanently suppresses honest edits of
 * the same row. Five minutes absorbs real NTP drift between a phone and a
 * laptop without letting a broken clock own the dataset.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * How long a tombstone stays authoritative.
 *
 * Reclaiming one is a trade-off, not a free win: after this window the id is
 * gone from BOTH the snapshot and the diff, so a client that has been offline
 * for longer keeps whatever copy it holds — nothing will tell it the row was
 * deleted, and editing that ghost copy re-creates the row for everyone (its
 * `updatedAt` is newer than the tombstone that used to block it). Thirty days is
 * chosen as far beyond any realistic offline window; the alternative is an
 * unbounded tombstone map that ships inside every full snapshot. Clients prune
 * their own tombstones only at import, so this map is the long-lived copy.
 */
export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Retry schedule after a failed flush. Bounded: after the last delay the store
 * simply stays dirty and the next push (or the shutdown flush) tries again —
 * a permanently broken disk must not spin the event loop forever.
 */
const FLUSH_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const;
const MAX_FLUSH_RETRIES = FLUSH_RETRY_DELAYS_MS.length;

/** Why entries in a push did not become (or stay) part of the dataset. */
export interface SyncRejections {
  /** Lost LWW against a newer record. */
  stale: number;
  /** Blocked by a tombstone at or after the incoming timestamp. */
  tombstoned: number;
  /** No usable id, or the entry was not an object at all. */
  malformed: number;
  /** Device-local / credential-bearing key refused by SYNC_SETTING_SKIP. */
  blocked: number;
  /** A table this server build does not know (a newer client). */
  unsupported: number;
  /** The whole payload was refused (too big, too many entries, not an object). */
  dropped: number;
}

/**
 * One refused entry, named well enough for the client to act on it.
 *
 * The counts alone are not actionable: a client that only learns "one entry was
 * stale" has to keep the whole batch in flight, and a single permanently
 * refused entry then pins its push cursor forever (the batch grows until it
 * exceeds every size limit and sync dies). With the entry identified, the
 * client can quarantine exactly that row and move on.
 */
export interface SyncRejectedEntry {
  /** The table as the client named it — may be one this build does not know. */
  table: string;
  id: string;
  at: number;
  reason: keyof SyncRejections;
}

/**
 * Cap on how many refused entries one response names. The client only needs
 * enough to quarantine the offending rows; a pathological payload must not turn
 * the response into a second copy of itself.
 */
export const MAX_REJECTED_ENTRIES = 200;

/** Record one refused entry, up to the cap (see MAX_REJECTED_ENTRIES). */
function recordRejection(
  entries: SyncRejectedEntry[],
  table: string,
  id: string,
  at: number,
  reason: keyof SyncRejections
): void {
  if (entries.length >= MAX_REJECTED_ENTRIES) return;
  entries.push({ table, id, at, reason });
}

interface StoredRecord {
  at: number;
  data: Record<string, unknown>;
}

export interface SyncPut {
  id: string;
  at: number;
  data: Record<string, unknown>;
}

export interface SyncDelete {
  id: string;
  at: number;
}

export interface SyncChanges {
  puts: SyncPut[];
  deletes: SyncDelete[];
}

export interface SyncPullResult {
  rev: number;
  /** True when the journal could not cover `since` and a full snapshot is sent. */
  full: boolean;
  tables: Partial<Record<SyncTable, SyncChanges>>;
}

export interface SyncPushResult {
  rev: number;
  puts: number;
  deletes: number;
  /** Counts of entries that did NOT land, by reason. Additive/optional for old clients. */
  rejected: SyncRejections;
  /**
   * The refused entries themselves (up to MAX_REJECTED_ENTRIES), so the client
   * can quarantine them instead of re-sending the batch forever. Additive: an
   * old client ignores the field, an old server omits it.
   */
  rejectedEntries: SyncRejectedEntry[];
  /** False when the merge happened in memory but could not be written to disk yet. */
  persisted: boolean;
}

interface JournalEntry {
  rev: number;
  table: SyncTable;
  id: string;
  deleted: boolean;
}

interface StoreFile {
  version: number;
  rev: number;
  journal: JournalEntry[];
  records: Record<string, Record<string, StoredRecord>>;
  tombstones: Record<string, Record<string, number>>;
  /**
   * Which process wrote these bytes, and when. Only read back when a foreign
   * write is detected, so the log can name the other side of the collision;
   * absent in files written by older builds. Purely additive: an older reader
   * ignores it, and `version` stays the same.
   */
  writer?: { pid: number; at: number };
}

/** `{mtimeMs,size}` of the store file as this process last saw it. */
interface FileStamp {
  mtimeMs: number;
  size: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Byte-identical payload check for a same-timestamp re-push. Serialization is
 * key-order stable here because both sides store the object exactly as JSON
 * parsed it, but a false "different" only costs a redundant journal entry —
 * never data loss — so a plain stringify comparison is the right trade-off.
 */
function samePayload(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function recordIdOf(table: SyncTable, data: Record<string, unknown>): string {
  // settings rows are keyed by `key`; every other table has `id`.
  const raw = table === 'settings' ? data.key : data.id;
  return typeof raw === 'string' ? raw : '';
}

function recordAtOf(table: SyncTable, data: Record<string, unknown>, fallback: number): number {
  if (table === 'settings') {
    return Number(data.updatedAt) > 0 ? Number(data.updatedAt) : fallback;
  }
  return Number(data.updatedAt ?? data.createdAt) > 0
    ? Number(data.updatedAt ?? data.createdAt)
    : fallback;
}

/** `kill(pid, 0)` probe: signal 0 tests existence without delivering anything. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class SyncStore {
  private readonly records = new Map<SyncTable, Map<string, StoredRecord>>();
  private readonly tombstones = new Map<SyncTable, Map<string, number>>();
  private journal: JournalEntry[] = [];
  private rev = 0;
  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;
  /** Failed-flush retries used so far; reset on every successful write. */
  private flushFailures = 0;
  private readonly file: string;
  /**
   * Exclusive marker held only for the read-check-write window of one `flush()`
   * — see `acquireFlushLock` for why the window has to be closed.
   */
  private readonly lockFile: string;
  /**
   * The bytes this process last read or wrote at `file`. A different
   * mtime/size at flush time means another process replaced them in between —
   * see `foreignWriteDetected`.
   */
  private fileStamp: FileStamp | null = null;
  /**
   * Set when an existing store file could NOT be read (corrupt JSON, foreign
   * schema version, unreadable). Persisting in that state would replace the
   * user's only copy with an empty store, so writes are refused until the file
   * is dealt with — see `loadFailed`.
   */
  private loadError: string | null = null;

  constructor(private readonly dataHome: string) {
    this.file = path.join(dataHome, 'sync-store.json');
    this.lockFile = path.join(dataHome, 'sync-store.lock');
    for (const table of SYNC_TABLES) {
      this.records.set(table, new Map());
      this.tombstones.set(table, new Map());
    }
    this.load();
  }

  /** True when the on-disk store exists but could not be read. */
  get loadFailed(): boolean {
    return this.loadError !== null;
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf-8');
    } catch (err) {
      // Unreadable (permissions, I/O): do NOT treat as "no data yet".
      this.loadError = `read failed: ${err instanceof Error ? err.message : String(err)}`;
      log.error(
        `[sync] cannot read ${this.file} (${this.loadError}); refusing to overwrite it. ` +
          'Fix or move the file, then restart.'
      );
      return;
    }

    let parsed: Partial<StoreFile> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<StoreFile>;
    } catch (err) {
      this.loadError = `corrupt JSON: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!this.loadError && (!parsed || parsed.version !== STORE_FILE_VERSION)) {
      // A newer/unknown schema belongs to another build — the same rule applies:
      // an empty in-memory store must never be flushed over it.
      this.loadError = `unsupported store version ${JSON.stringify(parsed?.version)} (expected ${STORE_FILE_VERSION})`;
    }

    if (this.loadError) {
      log.error(
        `[sync] ${this.file} could not be loaded (${this.loadError}). ` +
          'The store stays read-only so the existing file is preserved; ' +
          'back it up or remove it, then restart.'
      );
      return;
    }

    const store = parsed as StoreFile;
    this.rev = Number(store.rev) || 0;
    this.journal = (Array.isArray(store.journal) ? store.journal : []).filter((entry) =>
      TABLE_SET.has(String(entry?.table))
    );
    for (const table of SYNC_TABLES) {
      for (const [id, record] of Object.entries(store.records?.[table] ?? {})) {
        if (isPlainObject(record?.data)) {
          this.records.get(table)!.set(id, { at: Number(record.at) || 0, data: record.data });
        }
      }
      for (const [id, at] of Object.entries(store.tombstones?.[table] ?? {})) {
        this.tombstones.get(table)!.set(id, Number(at) || 0);
      }
    }
    log.info(`[sync] store loaded: rev ${this.rev}, ${this.countRecords()} records`);
    // The bytes this snapshot was built from: any other mtime/size at flush
    // time means someone else wrote the file after this process read it.
    this.fileStamp = this.statFile();
  }

  private countRecords(): number {
    let total = 0;
    for (const table of SYNC_TABLES) total += this.records.get(table)!.size;
    return total;
  }

  private appendJournal(table: SyncTable, id: string, deleted: boolean): void {
    this.rev += 1;
    this.journal.push({ rev: this.rev, table, id, deleted });
    if (this.journal.length > MAX_LOG_ENTRIES) {
      this.journal = this.journal.slice(-MAX_LOG_ENTRIES);
    }
  }

  /** Changes after `since`, or a full snapshot when the journal cannot cover it. */
  pull(sinceRaw: number): SyncPullResult {
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    const oldestRev = this.journal.length > 0 ? this.journal[0].rev : this.rev + 1;
    // `since > this.rev` means the client holds a revision this store never
    // issued — the data directory was reset, or the client was synced against a
    // different store. The journal cannot describe a diff from there, so answer
    // with a full snapshot instead of an empty one; an empty diff silently
    // hides every record the server still holds.
    const full = since > this.rev || since < oldestRev - 1;
    const tables: Partial<Record<SyncTable, SyncChanges>> = {};

    const ensure = (table: SyncTable): SyncChanges => {
      tables[table] ??= { puts: [], deletes: [] };
      return tables[table];
    };

    if (full) {
      for (const table of SYNC_TABLES) {
        for (const [id, record] of this.records.get(table)!) {
          ensure(table).puts.push({ id, at: record.at, data: record.data });
        }
        for (const [id, at] of this.tombstones.get(table)!) {
          ensure(table).deletes.push({ id, at });
        }
      }
      return { rev: this.rev, full: true, tables };
    }

    const seen = new Set<string>();
    for (const entry of this.journal) {
      if (entry.rev <= since) continue;
      const key = `${entry.table}:${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const tombstone = this.tombstones.get(entry.table)!.get(entry.id);
      if (tombstone !== undefined) {
        ensure(entry.table).deletes.push({ id: entry.id, at: tombstone });
      } else {
        const record = this.records.get(entry.table)!.get(entry.id);
        if (record)
          ensure(entry.table).puts.push({ id: entry.id, at: record.at, data: record.data });
      }
    }
    return { rev: this.rev, full: false, tables };
  }

  /**
   * Merge a client push with per-record LWW; returns the new revision.
   *
   * Throws when the on-disk store could not be loaded (`loadFailed`): accepting
   * changes into an empty in-memory store and flushing them would replace the
   * user's file — the only copy — with just this push. Refusing is the only
   * non-destructive answer; the caller surfaces it as a 5xx so clients retry.
   */
  push(rawChanges: unknown): SyncPushResult {
    if (this.loadError) {
      throw new Error(
        `sync store is read-only: ${this.file} could not be loaded (${this.loadError})`
      );
    }
    const now = Date.now();
    this.reclaimTombstones(now);
    const rejected: SyncRejections = {
      stale: 0,
      tombstoned: 0,
      malformed: 0,
      blocked: 0,
      unsupported: 0,
      dropped: 0,
    };
    const rejectedEntries: SyncRejectedEntry[] = [];
    const normalized = this.normalizeChanges(rawChanges, now, rejected, rejectedEntries);
    let puts = 0;
    let deletes = 0;

    for (const change of normalized.puts) {
      const tombstone = this.tombstones.get(change.table)!.get(change.id);
      if (tombstone !== undefined && tombstone >= change.at) {
        rejected.tombstoned += 1;
        recordRejection(rejectedEntries, change.table, change.id, change.at, 'tombstoned');
        continue;
      }
      const existing = this.records.get(change.table)!.get(change.id);
      // Older client copy: last-write-wins drops it.
      if (existing && existing.at > change.at) {
        rejected.stale += 1;
        recordRejection(rejectedEntries, change.table, change.id, change.at, 'stale');
        continue;
      }
      // Identical copy at the same timestamp: not a change. Journaling it would
      // bump the revision, which wakes every other client into a full pull and
      // (before the UI fix) a page reload — a redundant re-push must not do that.
      if (existing && existing.at === change.at && samePayload(existing.data, change.data)) {
        continue;
      }
      this.tombstones.get(change.table)!.delete(change.id);
      this.records.get(change.table)!.set(change.id, { at: change.at, data: change.data });
      this.appendJournal(change.table, change.id, false);
      puts += 1;
    }
    for (const change of normalized.deletes) {
      const record = this.records.get(change.table)!.get(change.id);
      if (record && record.at > change.at) {
        rejected.stale += 1;
        recordRejection(rejectedEntries, change.table, change.id, change.at, 'stale');
        continue;
      }
      const tableTombstones = this.tombstones.get(change.table)!;
      const existingTombstone = tableTombstones.get(change.id);
      // Re-deleting an id that is already gone at an unchanged time is a no-op.
      // Journaling it would bump the revision for an identical state, waking
      // every peer into a pull — the same failure mode the identical-put check
      // above prevents.
      if (!record && existingTombstone !== undefined && existingTombstone >= change.at) {
        continue;
      }
      this.records.get(change.table)!.delete(change.id);
      tableTombstones.set(change.id, Math.max(existingTombstone ?? 0, change.at));
      this.appendJournal(change.table, change.id, true);
      deletes += 1;
    }

    if (puts + deletes > 0) {
      this.dirty = true;
      // Persist BEFORE acknowledging: the response asserts the batch is stored.
      // A failed flush leaves `dirty` set and re-arms the retry timer, and is
      // reported as `persisted: false` for the route to surface as a 503.
      const persisted = this.flush();
      log.debug(`[sync] push accepted: +${puts} ~${deletes} (rev ${this.rev})`);
      return { rev: this.rev, puts, deletes, rejected, rejectedEntries, persisted };
    }
    // Nothing merged — but "nothing new to lose" only holds if earlier pushes
    // are not still sitting unflushed in memory. An identical re-push after a
    // failed flush used to report `persisted: true` here and let the client
    // advance its cursor past data that lived only in RAM.
    if (this.dirty) {
      const persisted = this.flush();
      return { rev: this.rev, puts, deletes, rejected, rejectedEntries, persisted };
    }
    return { rev: this.rev, puts, deletes, rejected, rejectedEntries, persisted: true };
  }

  private normalizeChanges(
    raw: unknown,
    now: number,
    rejected: SyncRejections,
    rejectedEntries: SyncRejectedEntry[]
  ): { puts: (SyncPut & { table: SyncTable })[]; deletes: (SyncDelete & { table: SyncTable })[] } {
    const puts: (SyncPut & { table: SyncTable })[] = [];
    const deletes: (SyncDelete & { table: SyncTable })[] = [];
    let deleteWithoutAt = 0;
    /** Entries seen so far, for the real MAX_PUSH_ENTRIES budget below. */
    let entryCount = 0;
    // Client clocks drift forward, and a single far-future `at` would win LWW
    // against every honest edit from then on. Clamp rather than reject: the
    // record still propagates, just without the poisoned ordering.
    const maxAt = now + MAX_CLOCK_SKEW_MS;
    if (!isPlainObject(raw)) {
      rejected.dropped += 1;
      return { puts, deletes };
    }
    // Cheap early exit: rough size from the top-level key count before doing any
    // real work. `JSON.stringify` below is the accurate check, but this keeps a
    // hostile payload of trivial entries from reaching it.
    if (Object.keys(raw).length > MAX_PUSH_ENTRIES) {
      log.warn(
        `[sync] rejecting push with ${Object.keys(raw).length} top-level entries (cap ${MAX_PUSH_ENTRIES})`
      );
      rejected.dropped += 1;
      return { puts, deletes };
    }
    const serialized = JSON.stringify(raw);
    // Bytes, not UTF-16 code units. The route's Content-Length gate is bytes, so
    // measuring characters let a CJK payload pass here and be refused there —
    // a batch the store accepted that could never actually be delivered.
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > MAX_CHANGES_BYTES) {
      log.warn(`[sync] rejecting oversized push (${serializedBytes} bytes)`);
      rejected.dropped += 1;
      return { puts, deletes };
    }
    // Accept both shapes: table-grouped `{ <table>: { puts, deletes } }` and
    // direction-grouped `{ puts: { <table>: [...] }, deletes: { <table>: [...] } }`.
    let tables: Record<string, unknown> = raw;
    const rawPuts = raw.puts;
    const rawDeletes = raw.deletes;
    if (isPlainObject(rawPuts) || isPlainObject(rawDeletes)) {
      const restructured: Record<string, unknown> = {};
      for (const [table, entries] of Object.entries(isPlainObject(rawPuts) ? rawPuts : {})) {
        const bucket = isPlainObject(restructured[table]) ? restructured[table] : {};
        restructured[table] = { ...bucket, puts: entries };
      }
      for (const [table, entries] of Object.entries(isPlainObject(rawDeletes) ? rawDeletes : {})) {
        const bucket = isPlainObject(restructured[table]) ? restructured[table] : {};
        restructured[table] = { ...bucket, deletes: entries };
      }
      tables = restructured;
    }
    for (const [tableRaw, bucket] of Object.entries(tables)) {
      if (!TABLE_SET.has(tableRaw)) {
        // A newer client pushing a table this build does not know. Its data is
        // reported as unsupported rather than silently answered "accepted", and
        // named entry by entry so the client can quarantine it instead of
        // re-sending the same batch forever.
        if (isPlainObject(bucket)) {
          const unsupportedPuts = Array.isArray(bucket.puts) ? bucket.puts : [];
          const unsupportedDeletes = Array.isArray(bucket.deletes) ? bucket.deletes : [];
          rejected.unsupported += unsupportedPuts.length + unsupportedDeletes.length;
          for (const entry of unsupportedPuts) {
            if (!isPlainObject(entry)) continue;
            const id = typeof entry.id === 'string' && entry.id ? entry.id : '';
            if (id) {
              recordRejection(rejectedEntries, tableRaw, id, Number(entry.at) || 0, 'unsupported');
            }
          }
          for (const entry of unsupportedDeletes) {
            const id =
              typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : '';
            if (id) {
              recordRejection(
                rejectedEntries,
                tableRaw,
                id,
                isPlainObject(entry) ? Number(entry.at) || 0 : 0,
                'unsupported'
              );
            }
          }
        }
        continue;
      }
      if (!isPlainObject(bucket)) {
        rejected.malformed += 1;
        continue;
      }
      const table = tableRaw as SyncTable;
      const rawPuts = Array.isArray(bucket.puts) ? bucket.puts : [];
      const rawDeletes = Array.isArray(bucket.deletes) ? bucket.deletes : [];
      // The real entry budget (see MAX_PUSH_ENTRIES): bail before the merge
      // loops do any work, and answer with an empty result so a refused payload
      // is never half-merged.
      entryCount += rawPuts.length + rawDeletes.length;
      if (entryCount > MAX_PUSH_ENTRIES) {
        log.warn(`[sync] rejecting push with more than ${MAX_PUSH_ENTRIES} entries`);
        rejected.dropped += 1;
        return { puts: [], deletes: [] };
      }
      for (const entry of rawPuts) {
        if (!isPlainObject(entry)) {
          rejected.malformed += 1;
          continue;
        }
        const data = isPlainObject(entry.data) ? entry.data : entry;
        const id = typeof entry.id === 'string' && entry.id ? entry.id : recordIdOf(table, data);
        if (!id) {
          rejected.malformed += 1;
          continue;
        }
        if (table === 'settings' && SYNC_SETTING_SKIP.has(id)) {
          rejected.blocked += 1;
          recordRejection(rejectedEntries, table, id, Number(entry.at) || 0, 'blocked');
          continue;
        }
        const rawAt = Number(entry.at) > 0 ? Number(entry.at) : recordAtOf(table, data, now);
        puts.push({ table, id, at: Math.min(rawAt, maxAt), data });
      }
      for (const entry of rawDeletes) {
        const id =
          typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : '';
        if (!id) {
          rejected.malformed += 1;
          continue;
        }
        if (table === 'settings' && SYNC_SETTING_SKIP.has(id)) {
          rejected.blocked += 1;
          recordRejection(
            rejectedEntries,
            table,
            id,
            isPlainObject(entry) ? Number(entry.at) || 0 : 0,
            'blocked'
          );
          continue;
        }
        // A delete MUST carry the time it happened.
        //
        // This used to fall back to `now` — the moment the push ARRIVED. Since
        // applyPush lets a delete win whenever `record.at <= delete.at`, that
        // made every timestamp-less delete beat records edited in between: a
        // device that had been offline (or whose clock lagged) deleted an item
        // at T, edited it on another device at T+1, then pushed at T+2 and
        // silently destroyed the newer edit. Permanently, and with no signal.
        //
        // Epoch is the safe default for a legacy/foreign client that sends a
        // bare id: the delete then loses to any real record. Under-deleting is
        // visible and recoverable; over-deleting is neither.
        const rawAt = isPlainObject(entry) ? Number(entry.at) : NaN;
        if (Number.isFinite(rawAt) && rawAt > 0) {
          deletes.push({ table, id, at: Math.min(rawAt, maxAt) });
        } else {
          deletes.push({ table, id, at: 0 });
          deleteWithoutAt += 1;
        }
      }
    }
    if (deleteWithoutAt > 0) {
      log.warn(
        `[sync] ${deleteWithoutAt} delete(s) arrived without a timestamp and were recorded at the ` +
          'epoch, so they cannot override existing records. The client is older than this server ' +
          '(or modified); its deletions will not propagate until it is updated.'
      );
    }
    return { puts, deletes };
  }

  /**
   * Drop tombstones no client can still need (see TOMBSTONE_TTL_MS). Run from
   * `push`, the store's only mutation path, so memory and the on-disk file stay
   * bounded without a timer of their own. Expired tombstones are removed from
   * the map only — the journal is left alone, so a client pulling by revision
   * still gets the delete it was owed.
   */
  private reclaimTombstones(now: number): void {
    const cutoff = now - TOMBSTONE_TTL_MS;
    let removed = 0;
    for (const table of SYNC_TABLES) {
      const tableTombstones = this.tombstones.get(table)!;
      for (const [id, at] of tableTombstones) {
        if (at < cutoff) {
          tableTombstones.delete(id);
          removed += 1;
        }
      }
    }
    if (removed > 0) {
      this.dirty = true;
      log.debug(`[sync] reclaimed ${removed} expired tombstone(s)`);
    }
  }

  /**
   * Re-arm the retry timer after a failed write, with a bounded schedule: an
   * unwritable file must not turn into an infinite retry loop, but the batch
   * must not be abandoned either — the next push, or the shutdown flush, picks
   * it up as a last resort.
   */
  private scheduleFlushRetry(): void {
    if (this.flushTimer || this.flushFailures >= MAX_FLUSH_RETRIES) return;
    const delay = FLUSH_RETRY_DELAYS_MS[this.flushFailures];
    this.flushFailures += 1;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, delay);
    this.flushTimer.unref?.();
  }

  /** `{mtimeMs,size}` of the store file, or null when it is not there. */
  private statFile(): FileStamp | null {
    try {
      const stat = statSync(this.file);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }

  /**
   * True when the file is no longer the one this process last read or wrote.
   *
   * mtime+size is the whole test: it costs one `statSync` per flush. It cannot
   * separate a foreign write that landed in the same millisecond with the same
   * byte count, which is why `flush` holds `acquireFlushLock` across this check
   * and the rename — the stamp narrows the window, the lock closes it.
   * A file this process never saw (it was created after this store loaded an
   * empty home) and a file that vanished both count too: either way someone else
   * owns those bytes, and replacing them is a decision worth logging.
   */
  private foreignWriteDetected(): boolean {
    if (!this.fileStamp) return existsSync(this.file);
    const current = this.statFile();
    if (!current) return true;
    return current.mtimeMs !== this.fileStamp.mtimeMs || current.size !== this.fileStamp.size;
  }

  /**
   * Merge a store file another process wrote into this process's memory, instead
   * of overwriting it.
   *
   * Both processes hold a full in-memory snapshot and rewrite the whole file, so
   * whichever writes last would erase every record the other one holds — the
   * reason a data home must not be shared by two running versions. Merging uses
   * the same per-record last-write-wins rule as `push` (a tombstone at or after
   * the record's timestamp wins, ties included) and journals every entry it
   * takes, so clients that pull by revision receive the merged records instead
   * of an empty diff.
   *
   * Returns false when the file cannot be understood (unreadable, corrupt, or
   * another build's schema). The write is then refused and retried later: bytes
   * this build cannot read are not an empty store, and replacing them would
   * destroy whatever the other process holds.
   */
  private mergeForeignWrite(): boolean {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        // Gone entirely: nothing to merge, and this process's snapshot is the
        // only copy left, so writing it back is the safe answer.
        log.warn(
          `[sync] ${this.file} was removed by another process; writing this process's data back`
        );
        return true;
      }
      log.error(
        `[sync] ${this.file} was changed by another process and cannot be read ` +
          `(${err instanceof Error ? err.message : String(err)}); this process is pid ${process.pid}. ` +
          'Refusing to overwrite it — the merged data stays in memory and the write is retried.'
      );
      return false;
    }
    let parsed: Partial<StoreFile> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<StoreFile>;
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.version !== STORE_FILE_VERSION) {
      log.error(
        `[sync] ${this.file} was changed by another process and cannot be understood ` +
          `(store version ${JSON.stringify(parsed?.version)}, expected ${STORE_FILE_VERSION}); ` +
          `this process is pid ${process.pid}. Refusing to overwrite it.`
      );
      return false;
    }

    const writer = parsed.writer;
    const writerPid = Number(writer?.pid) || 0;
    const writerAt = Number(writer?.at) || 0;
    log.error(
      `[sync] ${this.file} was rewritten by another process ` +
        `(pid ${writerPid || 'unknown'}` +
        `${writerAt ? ` at ${new Date(writerAt).toISOString()}` : ', time unknown'}; ` +
        `this process is pid ${process.pid}). Merging its records instead of overwriting them — ` +
        'run only one version against a data home at a time (see README.md).'
    );

    // Merge before journaling: entries taken from the other process are changes
    // this store's clients have not seen, so each one earns a revision above the
    // other process's rev (which this store adopts, to stay monotonic).
    this.rev = Math.max(this.rev, Number(parsed.rev) || 0);
    let merged = 0;
    for (const table of SYNC_TABLES) {
      const mine = this.records.get(table)!;
      const myTombstones = this.tombstones.get(table)!;

      for (const [id, record] of Object.entries(parsed.records?.[table] ?? {})) {
        if (!isPlainObject(record?.data)) continue;
        const at = Number(record.at) || 0;
        const tombstone = myTombstones.get(id);
        // Deleted here at or after their write: this side's delete still wins.
        if (tombstone !== undefined && tombstone >= at) continue;
        const existing = mine.get(id);
        // Their copy is not newer than this side's: nothing to take.
        if (existing && existing.at >= at) continue;
        mine.set(id, { at, data: record.data });
        myTombstones.delete(id);
        this.appendJournal(table, id, false);
        merged += 1;
      }

      for (const [id, atRaw] of Object.entries(parsed.tombstones?.[table] ?? {})) {
        const at = Number(atRaw) || 0;
        const existing = mine.get(id);
        // A record here that is newer than their delete survives, exactly as it
        // would in `push`.
        if (existing && existing.at > at) continue;
        const tombstone = myTombstones.get(id);
        if (tombstone !== undefined && tombstone >= at) continue;
        mine.delete(id);
        myTombstones.set(id, at);
        this.appendJournal(table, id, true);
        merged += 1;
      }
    }
    // Whatever the caller intended, this store now holds entries that are not on
    // disk yet — the write that follows (or its retry) has to happen.
    this.dirty = true;
    log.info(
      `[sync] merged ${merged} entry(ies) from the other process's file ` +
        `(rev now ${this.rev}); both processes keep their own copy of the dataset`
    );
    return true;
  }

  /**
   * Take the flush lock, breaking a lock whose holder is provably gone.
   *
   * `flush` replaces the whole file, so its "has anyone else written since I last
   * looked?" test and its `rename` have to be one critical section. Without that,
   * two processes can both read "no foreign write", both build a snapshot that
   * omits the other's records, and both rename theirs into place — the later
   * rename discards the earlier one's records, with nothing left to detect it.
   * `foreignWriteDetected` cannot close that window on its own: it runs before
   * the rename, and two writes landing in the same millisecond with the same byte
   * length are indistinguishable to it (the collision the README cites as the
   * reason two instances must not share a home).
   *
   * `openSync(..., 'wx')` is the atomic primitive — the create fails with EEXIST
   * rather than interleaving, so acquiring it is race-free. The holder's pid goes
   * inside so a lock left by a process that died mid-flush can be broken instead
   * of blocking the store forever; only a holder that is provably gone is broken,
   * because a live holder may be mid-rename.
   *
   * Held for one flush, never for the process lifetime. A lock spanning the whole
   * run would turn "another instance is using this data home" into "this one
   * cannot start", which is a worse failure than the one it prevents.
   */
  private acquireFlushLock(): boolean {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        mkdirSync(this.dataHome, { recursive: true });
        const fd = openSync(this.lockFile, 'wx', 0o600);
        writeFileSync(fd, String(process.pid), { encoding: 'utf-8' });
        closeSync(fd);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
        // Stale and now removed — the second attempt wins it.
        if (!this.breakStaleFlushLock()) return false;
      }
    }
    return false;
  }

  /**
   * Drop a lock whose recorded holder no longer exists. Returns whether the lock
   * is gone — broken here, or already absent.
   */
  private breakStaleFlushLock(): boolean {
    let holder: number;
    try {
      holder = Number.parseInt(readFileSync(this.lockFile, 'utf-8').trim(), 10);
    } catch {
      return true; // vanished between EEXIST and this read
    }
    if (Number.isInteger(holder) && holder > 0 && processAlive(holder)) {
      log.warn(`[sync] another process (pid ${holder}) is flushing this store; deferring`);
      return false;
    }
    try {
      unlinkSync(this.lockFile);
      log.warn(`[sync] broke a stale flush lock left by pid ${holder || 'unknown'}`);
    } catch {
      // Someone broke it first, or it is unlinkable — the retry decides.
    }
    return true;
  }

  /** Best-effort release; a failure stays recoverable through the stale path. */
  private releaseFlushLock(): void {
    try {
      unlinkSync(this.lockFile);
    } catch {
      // Already gone, or the home went unwritable. The lock names this pid, so
      // the next flush — ours included — breaks it rather than blocking.
    }
  }

  /**
   * Persist immediately; returns whether the data is on disk.
   *
   * A store file another process wrote in the meantime is merged in first (see
   * `mergeForeignWrite`) — never replaced by this process's snapshot alone — and
   * the whole check-then-write runs under `acquireFlushLock`.
   */
  flush(): boolean {
    // Last line of defence: even if a caller managed to mark the store dirty,
    // never write an in-memory store that failed to load over the real file.
    if (this.loadError) {
      log.error(`[sync] refusing to persist over unreadable store (${this.loadError})`);
      return false;
    }
    if (!this.dirty && existsSync(this.file)) return true;
    // Losing the lock is not an error: the holder is finishing a write this one
    // would have had to merge anyway. Defer into the same retry path a failed
    // merge already uses, so the batch is never dropped.
    if (!this.acquireFlushLock()) {
      this.scheduleFlushRetry();
      return false;
    }
    try {
      if (this.foreignWriteDetected() && !this.mergeForeignWrite()) {
        // The file belongs to someone else and cannot be read: writing now would
        // destroy their records. Stay dirty and let the retry (or the next push)
        // try again.
        this.scheduleFlushRetry();
        return false;
      }
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      try {
        mkdirSync(this.dataHome, { recursive: true });
        const payload: StoreFile = {
          version: STORE_FILE_VERSION,
          rev: this.rev,
          journal: this.journal,
          records: {},
          tombstones: {},
          writer: { pid: process.pid, at: Date.now() },
        };
        for (const table of SYNC_TABLES) {
          payload.records[table] = Object.fromEntries(this.records.get(table)!);
          payload.tombstones[table] = Object.fromEntries(this.tombstones.get(table)!);
        }
        const tmp = `${this.file}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf-8', mode: 0o600 });
        renameSync(tmp, this.file);
        chmodSync(this.file, 0o600);
        this.fileStamp = this.statFile();
        this.dirty = false;
        this.flushFailures = 0;
        return true;
      } catch (err) {
        log.warn('[sync] failed to persist store', err);
        try {
          unlinkSync(`${this.file}.tmp-${process.pid}`);
        } catch {
          // best effort
        }
        // The data is still in memory and the retry keeps trying, but the caller
        // (a push response) must not claim it is stored.
        this.scheduleFlushRetry();
        return false;
      }
    } finally {
      this.releaseFlushLock();
    }
  }
}

let instance: SyncStore | null = null;

/** Process-wide store bound to `HLABS_DATA_HOME` (default <repo>/.hlabs-data). */
export function getSyncStore(dataHome: string = config.dataHome): SyncStore {
  if (!instance) instance = new SyncStore(dataHome);
  return instance;
}

export function flushSyncStore(): void {
  instance?.flush();
}

/** Test seam: drop the singleton (flush first so nothing is lost). */
export function resetSyncStoreForTests(): void {
  instance?.flush();
  instance = null;
}

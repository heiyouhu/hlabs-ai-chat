/**
 * Code-mode usage & cost, read from the harness's persisted projections.
 *
 * Chat mode meters its own turns — the provider reports `usage` on the stream
 * and the client folds it into `usageStats`. Code mode never routes an LLM call
 * through HLabs (the harness is its own OpenAI-compatible client, dialing the
 * provider directly from its settings.yaml), so there is no stream to tap.
 * What the harness DOES persist is every projection it computes per session —
 * `tokenUsage` (provider-reported, billing-grade buckets), `modelSelection`
 * (the provider/model pair the session last called), `sessionStats` (turns,
 * timings) — as plain JSON under `<DSH_HOME>/storages/session_projcache/`.
 * This module turns that into the same per-model usage + estimated-cost shape
 * the chat panel shows, priced through the same models.dev catalog.
 *
 * Two on-disk formats are read:
 *   1. `session_projcache/sessions/<id>.json` — current, one file per session
 *      (`{ version, record: { identity, rows } }`);
 *   2. `session_projcache.json` — legacy monolithic snapshot
 *      (`{ unit, tables: { sessions: { <id>: { identity, rows } } } }`).
 * A session present in both resolves to the per-session file (it is the newer
 * writer); the monolithic file is only a fallback for a home that has not
 * migrated yet.
 *
 * The session event logs (`sessions/**\/*.jsonl.zstd`) are deliberately NOT
 * read: they are multi-frame zstd (one frame per flush) and Node decodes only
 * the first frame, so anything derived from them would be silently partial.
 * Everything this module needs lives in the projection cache as plain JSON.
 *
 * Everything degrades: a missing home, an unreadable file or a malformed row
 * costs that session's numbers, never the endpoint — the same contract as
 * `model-pricing.ts` ("tokens, no cost" rather than a wrong number).
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { log } from '../utils/logger.js';
import { getModelCatalog } from './dsh/catalog.js';
import { type ModelPrice, extractModelPrices } from './model-pricing.js';

/** Cap on per-session files read per refresh; a runaway home must not stall the route. */
const MAX_SESSION_FILES = 5_000;

/** How long a computed summary is reused; the panel re-fetches on every open. */
const TTL_MS = 5_000;

/** USD per 1,000,000 tokens; same unit as `ModelPrice` and the chat panel. */
export interface CodeUsageModelRow {
  provider: string;
  model: string;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Number of sessions attributed to this model. */
  sessions: number;
  turns: number;
  /** Epoch ms of the newest prompt across the model's sessions. */
  updatedAt: number;
  /** models.dev unit price, or null when the catalog does not list the model. */
  price: ModelPrice | null;
  /** Estimated USD; null when the price is unknown — never a fabricated $0. */
  estimatedCostUsd: number | null;
}

export interface CodeUsageTotals {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  sessions: number;
  turns: number;
  /** Sum over priced models; null when no model carries a catalog price. */
  estimatedCostUsd: number | null;
}

/**
 * One local calendar day of usage, for the panel's trend chart.
 *
 * The projection cache carries only SESSION-level timestamps
 * (`lastPromptAt` / `identity.createdAt`), so a session that spanned several
 * days lands wholly on its last-activity day — a trend approximation, not a
 * per-turn bill (the session logs that would give per-turn times are
 * multi-frame zstd, which Node cannot decode; see the module header).
 */
export interface CodeUsageDayBucket {
  /** Local calendar day `YYYY-MM-DD`; sorts lexicographically. */
  date: string;
  /** Day cost over priced models; null when nothing that day carried a price. */
  costUsd: number | null;
  /** Input-side billed tokens (uncached + cacheRead + cacheWrite). */
  inputTokens: number;
  outputTokens: number;
  /** Sessions whose last activity falls on this day. */
  sessions: number;
}

export interface CodeUsageSummary {
  ok: boolean;
  /** False when the harness home carries no projection cache at all. */
  available: boolean;
  /** The `days` filter that produced this payload; null = full history. */
  days: number | null;
  models: CodeUsageModelRow[];
  totals: CodeUsageTotals;
  series: CodeUsageDayBucket[];
}

/** One parsed session record: the `identity` + `rows` both formats share. */
interface SessionRecord {
  identity: Record<string, unknown>;
  rows: Record<string, unknown>;
}

/** Per-model aggregation accumulator, keyed `provider\u0000model`. */
interface Bucket {
  provider: string;
  model: string;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  sessions: number;
  turns: number;
  updatedAt: number;
}

/** The four billing buckets `tokenUsage.totals` carries. */
interface UsageBuckets {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function emptyTotals(): CodeUsageTotals {
  return {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    sessions: 0,
    turns: 0,
    estimatedCostUsd: null,
  };
}

function unavailableSummary(days: number | null): CodeUsageSummary {
  return { ok: true, available: false, days, models: [], totals: emptyTotals(), series: [] };
}

/** The bounded ranges `?days=` accepts; anything else falls back to full history. */
export const USAGE_DAY_RANGES = [7, 30, 90] as const;

/**
 * Parse the endpoint's `?days=` filter. `7|30|90` pass through; `all`,
 * absent, empty or nonsense all mean "no filter" — a malformed query must
 * widen the answer, never fail it (same degrade-first contract as the rest
 * of this module).
 */
export function parseUsageDays(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw === 'all') return null;
  const n = Number(raw);
  return (USAGE_DAY_RANGES as readonly number[]).includes(n) ? n : null;
}

/** Local calendar day `YYYY-MM-DD` (local, so "today" means the user's today). */
export function dayKeyOf(timestampMs: number): string {
  const d = new Date(timestampMs);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * First local day kept by a bounded range: `days=7` ⇒ the last 7 calendar
 * days including today. String comparison against `dayKeyOf` does the rest.
 */
export function firstDayFor(days: number | null, now: number = Date.now()): string | null {
  if (!days || days <= 0) return null;
  const d = new Date(now);
  d.setDate(d.getDate() - (days - 1));
  return dayKeyOf(d.getTime());
}

function nonNegNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf-8'));
  } catch {
    // Unreadable or torn mid-rewrite: this session's numbers are lost, nothing
    // else is — the harness rewrites the whole file per write, so a reader sees
    // either the previous or the next complete snapshot.
    return undefined;
  }
}

/**
 * Normalize one storage entry (per-session file OR legacy table row) into the
 * shared `{ identity, rows }` shape. The per-session file wraps its record in
 * `{ version, record }`; the legacy table stores the record directly.
 */
function recordOf(entry: unknown): SessionRecord | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const outer = entry as Record<string, unknown>;
  const inner =
    outer.record && typeof outer.record === 'object'
      ? (outer.record as Record<string, unknown>)
      : outer;
  const rows = inner.rows;
  if (!rows || typeof rows !== 'object') return undefined;
  const identity =
    inner.identity && typeof inner.identity === 'object'
      ? (inner.identity as Record<string, unknown>)
      : {};
  return { identity, rows: rows as Record<string, unknown> };
}

/** The legacy monolithic file's `tables.sessions` map. */
function legacySessionsOf(payload: unknown): Record<string, SessionRecord> | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const tables = (payload as Record<string, unknown>).tables;
  if (!tables || typeof tables !== 'object') return undefined;
  const sessions = (tables as Record<string, unknown>).sessions;
  if (!sessions || typeof sessions !== 'object') return undefined;
  const out: Record<string, SessionRecord> = {};
  for (const [id, entry] of Object.entries(sessions as Record<string, unknown>)) {
    const record = recordOf(entry);
    if (record) out[id] = record;
  }
  return out;
}

function rowValue(rows: Record<string, unknown> | undefined, key: string): unknown {
  const row = rows?.[key];
  if (!row || typeof row !== 'object') return undefined;
  return (row as Record<string, unknown>).val;
}

function usageTotalsOf(rows: Record<string, unknown>): UsageBuckets | undefined {
  const val = rowValue(rows, 'tokenUsage');
  if (!val || typeof val !== 'object') return undefined;
  const totals = (val as Record<string, unknown>).totals;
  if (!totals || typeof totals !== 'object') return undefined;
  const t = totals as Record<string, unknown>;
  const buckets: UsageBuckets = {
    uncachedInputTokens: nonNegNumber(t.uncachedInputTokens),
    outputTokens: nonNegNumber(t.outputTokens),
    cacheReadTokens: nonNegNumber(t.cacheReadTokens),
    cacheWriteTokens: nonNegNumber(t.cacheWriteTokens),
  };
  const billed =
    buckets.uncachedInputTokens +
    buckets.outputTokens +
    buckets.cacheReadTokens +
    buckets.cacheWriteTokens;
  // A session that never completed a model call reports all zeroes (or no
  // tokenUsage row at all): counting it would pad the session count with a
  // session that spent nothing.
  return billed > 0 ? buckets : undefined;
}

function lastUsedModelOf(
  rows: Record<string, unknown>
): { provider: string; model: string } | undefined {
  const val = rowValue(rows, 'modelSelection');
  if (!val || typeof val !== 'object') return undefined;
  const lastUsed = (val as Record<string, unknown>).lastUsed;
  if (!lastUsed || typeof lastUsed !== 'object') return undefined;
  const provider = (lastUsed as Record<string, unknown>).provider;
  const model = (lastUsed as Record<string, unknown>).model;
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined;
  if (!provider.trim() || !model.trim()) return undefined;
  return { provider, model };
}

function turnsOf(rows: Record<string, unknown>): number {
  const val = rowValue(rows, 'sessionStats');
  if (!val || typeof val !== 'object') return 0;
  return nonNegNumber((val as Record<string, unknown>).turns);
}

function updatedAtOf(record: SessionRecord): number {
  const meta = rowValue(record.rows, 'sessionListMetadata');
  if (meta && typeof meta === 'object') {
    const lastPromptAt = nonNegNumber((meta as Record<string, unknown>).lastPromptAt);
    if (lastPromptAt > 0) return lastPromptAt;
  }
  return nonNegNumber(record.identity.createdAt);
}

/**
 * Every session record in one harness home, both formats merged.
 *
 * The legacy monolithic file is read first so the per-session files (the newer
 * writer) overwrite it: a home mid-migration can carry both, and the directory
 * format is the one the running harness still updates.
 */
export async function readSessionRecords(home: string): Promise<Map<string, SessionRecord>> {
  const records = new Map<string, SessionRecord>();
  const storageDir = path.join(home, 'storages');

  const legacy = legacySessionsOf(await readJson(path.join(storageDir, 'session_projcache.json')));
  if (legacy) for (const [id, record] of Object.entries(legacy)) records.set(id, record);

  const dir = path.join(storageDir, 'session_projcache', 'sessions');
  let files: string[];
  try {
    files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch {
    // No per-session directory: a legacy-only (or brand-new, empty) home.
    return records;
  }
  for (const file of files.slice(0, MAX_SESSION_FILES)) {
    const record = recordOf(await readJson(path.join(dir, file)));
    if (record) records.set(file.replace(/\.json$/, ''), record);
  }
  return records;
}

/**
 * Fold session records into per-model buckets.
 *
 * A session without billable usage, or without a `modelSelection` record, is
 * skipped: there is nothing to attribute (and an unattributed row would have
 * to invent a price). `modelSelection.lastUsed` is the session's LAST model —
 * a session that switched models mid-run bills its whole total to the last
 * one. That is the same attribution the harness's own stats strip shows;
 * per-turn attribution would require decoding the multi-frame zstd logs.
 */
export function aggregateCodeUsage(records: Map<string, SessionRecord>): Map<string, Bucket> {
  const buckets = new Map<string, Bucket>();
  for (const record of records.values()) {
    const usage = usageTotalsOf(record.rows);
    if (!usage) continue;
    const model = lastUsedModelOf(record.rows);
    if (!model) continue;
    const key = `${model.provider}\u0000${model.model}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        provider: model.provider,
        model: model.model,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        sessions: 0,
        turns: 0,
        updatedAt: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.uncachedInputTokens += usage.uncachedInputTokens;
    bucket.cacheReadTokens += usage.cacheReadTokens;
    bucket.cacheWriteTokens += usage.cacheWriteTokens;
    bucket.outputTokens += usage.outputTokens;
    bucket.sessions += 1;
    bucket.turns += turnsOf(record.rows);
    bucket.updatedAt = Math.max(bucket.updatedAt, updatedAtOf(record));
  }
  return buckets;
}

/**
 * Fold sessions into per-day buckets for the trend chart.
 *
 * Accepts exactly the sessions `aggregateCodeUsage` accepts (billable usage +
 * a last-used model), so `series` token/session sums match `totals` for the
 * same filter. A session with no usable timestamp at all (both `lastPromptAt`
 * and `createdAt` missing) stays in `totals` but cannot be placed in time and
 * is skipped here.
 */
function buildSeries(
  records: Map<string, SessionRecord>,
  prices: Map<string, ModelPrice>
): CodeUsageDayBucket[] {
  interface Acc {
    inputTokens: number;
    outputTokens: number;
    sessions: number;
    pricedCost: number;
    anyPriced: boolean;
  }
  const days = new Map<string, Acc>();
  for (const record of records.values()) {
    const usage = usageTotalsOf(record.rows);
    if (!usage) continue;
    const model = lastUsedModelOf(record.rows);
    if (!model) continue;
    const activityAt = updatedAtOf(record);
    if (activityAt <= 0) continue;
    let acc = days.get(dayKeyOf(activityAt));
    if (!acc) {
      acc = { inputTokens: 0, outputTokens: 0, sessions: 0, pricedCost: 0, anyPriced: false };
      days.set(dayKeyOf(activityAt), acc);
    }
    acc.inputTokens += usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    acc.outputTokens += usage.outputTokens;
    acc.sessions += 1;
    const cost = estimateCodeCost(
      usage,
      prices.get(`${model.provider}\u0000${model.model}`) ?? null
    );
    if (cost !== null) {
      acc.pricedCost += cost;
      acc.anyPriced = true;
    }
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, acc]) => ({
      date,
      costUsd: acc.anyPriced ? acc.pricedCost : null,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      sessions: acc.sessions,
    }));
}

/**
 * Estimated USD for one model's buckets.
 *
 * All three input-side buckets (uncached, cache read, cache write) bill at the
 * INPUT unit price: models.dev publishes only `cost.input` / `cost.output`,
 * and a discounted cache-read price is not part of that schema. Charging cache
 * reads at the full input rate can over-report, never under-report — the
 * direction this app's money readouts must err in (the same rule
 * `estimateCost` in hlabs-utils.js follows by refusing to show $0 for an
 * unknown price).
 */
export function estimateCodeCost(usage: UsageBuckets, price: ModelPrice | null): number | null {
  if (!price) return null;
  const input = Number(price.input);
  const output = Number(price.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  const billedInput = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return (billedInput / 1e6) * input + (usage.outputTokens / 1e6) * output;
}

/**
 * Read, aggregate and price one harness home.
 *
 * `days` bounds both `models`/`totals` and `series` to the last N calendar
 * days (local, inclusive of today); null reads full history. Sessions whose
 * activity timestamp is missing fall out of any bounded range — they cannot
 * be proven recent, and a range that silently includes them would overstate
 * it.
 *
 * Never throws: a catalog outage leaves the rows unpriced (tokens, no cost)
 * exactly like `GET /api/pricing` degrades.
 */
export async function buildCodeUsageSummary(
  home: string,
  days: number | null = null
): Promise<CodeUsageSummary> {
  let records: Map<string, SessionRecord>;
  try {
    records = await readSessionRecords(home);
  } catch (err) {
    log.debug(
      `[code-usage] projection cache unreadable (${home}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return unavailableSummary(days);
  }
  if (records.size === 0) return unavailableSummary(days);

  const firstDate = firstDayFor(days);
  if (firstDate !== null) {
    const inRange = new Map<string, SessionRecord>();
    for (const [id, record] of records) {
      const activityAt = updatedAtOf(record);
      if (activityAt > 0 && dayKeyOf(activityAt) >= firstDate) inRange.set(id, record);
    }
    records = inRange;
  }

  const buckets = aggregateCodeUsage(records);
  if (buckets.size === 0) {
    return { ok: true, available: true, days, models: [], totals: emptyTotals(), series: [] };
  }

  let catalog: Record<string, Record<string, unknown>> = {};
  try {
    catalog = await getModelCatalog();
  } catch {
    // Prices are a nicety: the rows below simply carry `price: null`.
  }

  // One extraction per distinct provider: the same model id can be listed by
  // several providers at different prices, and the session named the provider
  // it actually called.
  const byProvider = new Map<string, Bucket[]>();
  for (const bucket of buckets.values()) {
    const list = byProvider.get(bucket.provider) ?? [];
    list.push(bucket);
    byProvider.set(bucket.provider, list);
  }
  const prices = new Map<string, ModelPrice>();
  for (const [provider, list] of byProvider) {
    const found = extractModelPrices(
      catalog,
      list.map((bucket) => bucket.model),
      provider
    );
    for (const bucket of list) {
      const price = found[bucket.model];
      if (price) prices.set(`${provider}\u0000${bucket.model}`, price);
    }
  }

  const models = [...buckets.values()].map((bucket) => {
    const price = prices.get(`${bucket.provider}\u0000${bucket.model}`) ?? null;
    return { ...bucket, price, estimatedCostUsd: estimateCodeCost(bucket, price) };
  });
  // Most expensive first; an unpriced model sinks below a priced one so the
  // rows the user can act on (correct the price) come first.
  models.sort((a, b) => {
    const ca = a.estimatedCostUsd ?? -1;
    const cb = b.estimatedCostUsd ?? -1;
    if (cb !== ca) return cb - ca;
    return a.model.localeCompare(b.model);
  });

  const totals = emptyTotals();
  let anyPriced = false;
  for (const row of models) {
    totals.uncachedInputTokens += row.uncachedInputTokens;
    totals.cacheReadTokens += row.cacheReadTokens;
    totals.cacheWriteTokens += row.cacheWriteTokens;
    totals.outputTokens += row.outputTokens;
    totals.sessions += row.sessions;
    totals.turns += row.turns;
    if (row.estimatedCostUsd !== null) {
      totals.estimatedCostUsd = (totals.estimatedCostUsd ?? 0) + row.estimatedCostUsd;
      anyPriced = true;
    }
  }
  totals.estimatedCostUsd = anyPriced ? totals.estimatedCostUsd : null;

  const series = buildSeries(records, prices);

  return { ok: true, available: true, days, models, totals, series };
}

let cache: { home: string; days: number | null; at: number; summary: CodeUsageSummary } | null =
  null;

/**
 * Cached summary for the endpoint. The TTL keeps a panel that re-renders (or
 * two quick opens) from re-reading the whole cache per call; the harness's own
 * writes land on the next expiry. The cache key carries `days` — switching
 * ranges must not serve the previous range's payload.
 */
export async function getCodeUsageSummary(
  home: string = config.agent.dsh.home,
  days: number | null = null
): Promise<CodeUsageSummary> {
  if (cache && cache.home === home && cache.days === days && Date.now() - cache.at < TTL_MS) {
    return cache.summary;
  }
  const summary = await buildCodeUsageSummary(home, days);
  cache = { home, days, at: Date.now(), summary };
  return summary;
}

/** Test seam: drop the TTL cache so another home is read fresh. */
export function _resetCodeUsageCache(): void {
  cache = null;
}

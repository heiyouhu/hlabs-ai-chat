import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  aggregateCodeUsage,
  buildCodeUsageSummary,
  dayKeyOf,
  estimateCodeCost,
  firstDayFor,
  getCodeUsageSummary,
  parseUsageDays,
  readSessionRecords,
  _resetCodeUsageCache,
} from '../src/services/code-usage.js';
import { _resetModelCatalogCache } from '../src/services/dsh.js';
import { _test as outboundTest } from '../src/utils/outbound.js';

// Hermetic: no real DNS (the catalog fetch goes through the same SSRF gate as
// every other outbound call) and no real HTTP — the fetch mock below serves
// the models.dev catalog. Node's test runner spawns one process per file, so
// patching globalThis.fetch here cannot leak into another suite.
outboundTest.setLookup(async () => ['93.184.216.34']);

/** Minimal models.dev shape the pricing extractor consumes. */
const CATALOG = {
  'opencode-go': {
    models: {
      'deepseek-flash': { cost: { input: 0.1, output: 0.4 } },
      // Half-priced entries must stay unknown rather than bill as free.
      'half-priced': { cost: { input: 1 } },
    },
  },
};

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown) => {
  const url = String(input);
  if (url.includes('models.dev')) {
    return new Response(JSON.stringify(CATALOG), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

after(() => {
  globalThis.fetch = originalFetch;
  outboundTest.setLookup(null);
});

/** One per-session projection file (the current storage format). */
function sessionFile(
  rows: Record<string, unknown>,
  identity: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 3, createdAt: 1_700_000_000_000, cwd: '/tmp/x', ...identity },
      rows,
    },
  });
}

function tokenUsageRow(totals: Record<string, number>): Record<string, unknown> {
  return { ver: 1, seq: 10, val: { totals, last: null } };
}

function modelSelectionRow(provider: string, model: string): Record<string, unknown> {
  return {
    ver: 1,
    seq: 9,
    val: { lastUsed: { provider, model, reasoningEffort: 'high' }, pending: null },
  };
}

function sessionStatsRow(turns: number): Record<string, unknown> {
  return { ver: 1, seq: 11, val: { turns, steps: turns * 2 } };
}

function metaRow(lastPromptAt: number): Record<string, unknown> {
  return { ver: 1, seq: 12, val: { blank: false, lastPromptAt } };
}

async function makeHome(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'hlabs-code-usage-'));
}

async function writeSession(
  home: string,
  id: string,
  rows: Record<string, unknown>,
  identity?: Record<string, unknown>
): Promise<void> {
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${id}.json`), sessionFile(rows, identity ?? {}), 'utf-8');
}

test('per-session format: aggregates tokenUsage per model and prices it', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  await writeSession(home, 's1', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 1000,
      outputTokens: 800,
      cacheReadTokens: 5000,
      cacheWriteTokens: 200,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionStats: sessionStatsRow(2),
    sessionListMetadata: metaRow(1_700_000_100_000),
    title: { ver: 1, seq: 1, val: 'first' },
  });
  await writeSession(home, 's2', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 500,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionStats: sessionStatsRow(1),
    sessionListMetadata: metaRow(1_700_000_200_000),
  });

  const summary = await buildCodeUsageSummary(home);
  assert.equal(summary.ok, true);
  assert.equal(summary.available, true);
  assert.equal(summary.models.length, 1);

  const row = summary.models[0];
  assert.equal(row.provider, 'opencode-go');
  assert.equal(row.model, 'deepseek-flash');
  assert.equal(row.sessions, 2);
  assert.equal(row.turns, 3);
  assert.equal(row.uncachedInputTokens, 1500);
  assert.equal(row.cacheReadTokens, 5000);
  assert.equal(row.cacheWriteTokens, 200);
  assert.equal(row.outputTokens, 1100);
  assert.equal(row.updatedAt, 1_700_000_200_000);
  assert.deepEqual(row.price, { input: 0.1, output: 0.4 });
  // Billed input = uncached + cacheRead + cacheWrite = 6700 @ $0.1/M, plus
  // output 1100 @ $0.4/M.
  assert.ok(Math.abs((row.estimatedCostUsd as number) - 0.00111) < 1e-12);

  // Totals carry the same cost; the newest prompt wins as updatedAt.
  assert.equal(summary.totals.sessions, 2);
  assert.equal(summary.totals.turns, 3);
  assert.ok(Math.abs((summary.totals.estimatedCostUsd as number) - 0.00111) < 1e-12);
});

test('legacy monolithic file is parsed when no per-session directory exists', async () => {
  _resetCodeUsageCache();
  const home = await makeHome();
  const dir = path.join(home, 'storages');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'session_projcache.json'),
    JSON.stringify({
      unit: { name: 'session_projcache', version: 3 },
      global: null,
      tables: {
        sessions: {
          old1: {
            identity: { createdAt: 1_700_000_000_000, cwd: '/tmp/old' },
            rows: {
              tokenUsage: tokenUsageRow({
                uncachedInputTokens: 100,
                outputTokens: 50,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              }),
              modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
              sessionStats: sessionStatsRow(1),
            },
          },
        },
      },
    }),
    'utf-8'
  );

  const records = await readSessionRecords(home);
  assert.equal(records.size, 1);
  assert.ok(records.has('old1'));
  const buckets = aggregateCodeUsage(records);
  assert.equal(buckets.size, 1);
  const bucket = [...buckets.values()][0];
  assert.equal(bucket.model, 'deepseek-flash');
  assert.equal(bucket.uncachedInputTokens, 100);
  assert.equal(bucket.outputTokens, 50);
  // No sessionListMetadata row: createdAd is the activity timestamp.
  assert.equal(bucket.updatedAt, 1_700_000_000_000);
});

test('the per-session file wins over the legacy row for the same id', async () => {
  _resetCodeUsageCache();
  const home = await makeHome();
  const dir = path.join(home, 'storages');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'session_projcache.json'),
    JSON.stringify({
      tables: {
        sessions: {
          dual: {
            identity: { createdAt: 1 },
            rows: {
              tokenUsage: tokenUsageRow({
                uncachedInputTokens: 999,
                outputTokens: 999,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              }),
              modelSelection: modelSelectionRow('opencode-go', 'stale-model'),
            },
          },
        },
      },
    }),
    'utf-8'
  );
  await writeSession(home, 'dual', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
  });

  const records = await readSessionRecords(home);
  assert.equal(records.size, 1);
  const buckets = aggregateCodeUsage(records);
  const bucket = [...buckets.values()][0];
  assert.equal(bucket.model, 'deepseek-flash');
  assert.equal(bucket.uncachedInputTokens, 7);
});

test('sessions without billable usage or without a model are skipped', async () => {
  _resetCodeUsageCache();
  const home = await makeHome();
  // Blank session: tokenUsage all zeroes.
  await writeSession(home, 'blank', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionStats: sessionStatsRow(0),
  });
  // Usage but no modelSelection: cannot be priced, must not invent a row.
  await writeSession(home, 'nomodel', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
  });
  // The one session that counts.
  await writeSession(home, 'real', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionStats: sessionStatsRow(1),
  });

  const buckets = aggregateCodeUsage(await readSessionRecords(home));
  assert.equal(buckets.size, 1);
  const bucket = [...buckets.values()][0];
  assert.equal(bucket.sessions, 1);
  assert.equal(bucket.uncachedInputTokens, 10);
});

test('a model missing from the catalog keeps its tokens and loses only the cost', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  await writeSession(home, 's1', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'not-in-catalog'),
    sessionStats: sessionStatsRow(1),
  });

  const summary = await buildCodeUsageSummary(home);
  assert.equal(summary.models.length, 1);
  const row = summary.models[0];
  assert.equal(row.price, null);
  assert.equal(row.estimatedCostUsd, null);
  assert.equal(row.outputTokens, 200);
  // Nothing priced ⇒ totals cost is null, never a fabricated $0.
  assert.equal(summary.totals.estimatedCostUsd, null);
});

test('a missing home reports unavailable instead of throwing', async () => {
  _resetCodeUsageCache();
  const summary = await buildCodeUsageSummary(
    path.join(tmpdir(), 'hlabs-code-usage-does-not-exist')
  );
  assert.equal(summary.ok, true);
  assert.equal(summary.available, false);
  assert.deepEqual(summary.models, []);
  assert.equal(summary.totals.estimatedCostUsd, null);
});

test('a corrupt session file costs only its own numbers', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  await writeSession(home, 'good', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 42,
      outputTokens: 8,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
  });
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
  await writeFile(path.join(dir, 'torn.json'), '{"version": 7, "record": {"rows": {', 'utf-8');

  const summary = await buildCodeUsageSummary(home);
  assert.equal(summary.models.length, 1);
  assert.equal(summary.models[0].uncachedInputTokens, 42);
  assert.equal(summary.totals.sessions, 1);
});

test('estimateCodeCost bills every input-side bucket at the input price', () => {
  const usage = {
    uncachedInputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
  };
  // 3M input-side tokens @ $0.1/M + 1M output @ $0.4/M = $0.70.
  assert.ok(
    Math.abs((estimateCodeCost(usage, { input: 0.1, output: 0.4 }) as number) - 0.7) < 1e-12
  );
  assert.equal(estimateCodeCost(usage, null), null);
});

test('getCodeUsageSummary serves the TTL cache until reset', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  await writeSession(home, 's1', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
  });

  const first = await getCodeUsageSummary(home);
  assert.equal(first.models[0].uncachedInputTokens, 10);

  // A new session lands inside the TTL window: the cached answer stands.
  await writeSession(home, 's2', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 90,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
  });
  const cached = await getCodeUsageSummary(home);
  assert.equal(cached.models[0].uncachedInputTokens, 10);

  _resetCodeUsageCache();
  const fresh = await getCodeUsageSummary(home);
  assert.equal(fresh.models[0].uncachedInputTokens, 100);
});

// ─── Range filter + daily series (dashboard) ───

/** A timestamp on a local calendar day `n` days ago (noon, DST-safe). */
function daysAgoTs(n: number): number {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d.getTime();
}

test('parseUsageDays accepts the bounded ranges and degrades everything else to full history', () => {
  assert.equal(parseUsageDays('7'), 7);
  assert.equal(parseUsageDays('30'), 30);
  assert.equal(parseUsageDays('90'), 90);
  // Absent, explicit-all and nonsense all WIDEN the answer, never fail it.
  assert.equal(parseUsageDays(undefined), null);
  assert.equal(parseUsageDays(null), null);
  assert.equal(parseUsageDays(''), null);
  assert.equal(parseUsageDays('all'), null);
  assert.equal(parseUsageDays('14'), null);
  assert.equal(parseUsageDays('junk'), null);
  assert.equal(parseUsageDays(-7), null);
});

test('dayKeyOf is the local calendar day and firstDayFor keeps N days incl. today', () => {
  const now = new Date(2026, 8, 22, 15, 30).getTime(); // 2026-09-22 local
  assert.equal(dayKeyOf(now), '2026-09-22');
  assert.equal(firstDayFor(null, now), null);
  assert.equal(firstDayFor(1, now), '2026-09-22'); // today only
  assert.equal(firstDayFor(7, now), '2026-09-16'); // 7 calendar days incl. today
});

test('series buckets sessions by last-activity day and sums match totals', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  // Two sessions on day D-1, one on day D-3.
  await writeSession(home, 'a1', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(1)),
  });
  await writeSession(home, 'a2', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 3000,
      outputTokens: 1500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(1)),
  });
  await writeSession(home, 'b1', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 700,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(3)),
  });

  const summary = await buildCodeUsageSummary(home);
  assert.equal(summary.days, null);
  assert.equal(summary.series.length, 2);

  const d1 = summary.series.find((s) => s.date === dayKeyOf(daysAgoTs(1)));
  const d3 = summary.series.find((s) => s.date === dayKeyOf(daysAgoTs(3)));
  assert.ok(d1 && d3);
  assert.equal(d1.sessions, 2);
  assert.equal(d1.inputTokens, 4000);
  assert.equal(d1.outputTokens, 2000);
  assert.equal(d3.sessions, 1);
  // Ascending date order.
  assert.ok(summary.series[0].date < summary.series[1].date);

  // Same pricing rule as totals: (4000+700+300 input + 0 cache) @ $0.1/M... per day:
  // d1: 4000*0.1/1e6 + 2000*0.4/1e6; d3: 700*0.1/1e6 + 300*0.4/1e6.
  assert.ok(Math.abs((d1.costUsd as number) - 0.0012) < 1e-12);
  assert.ok(Math.abs((d3.costUsd as number) - 0.00019) < 1e-12);
  // Series token sums equal totals for the same payload.
  const seriesIn = summary.series.reduce((n, s) => n + s.inputTokens, 0);
  const seriesOut = summary.series.reduce((n, s) => n + s.outputTokens, 0);
  assert.equal(
    seriesIn,
    summary.totals.uncachedInputTokens +
      summary.totals.cacheReadTokens +
      summary.totals.cacheWriteTokens
  );
  assert.equal(seriesOut, summary.totals.outputTokens);
});

test('days=7 bounds models, totals and series to the last 7 local days', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  await writeSession(home, 'recent', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(2)),
  });
  await writeSession(home, 'old', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 99999,
      outputTokens: 99999,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(30)),
  });
  // Truly no timestamp (createdAt zeroed): cannot be proven recent, so it
  // drops out of a bounded range and cannot be placed in `series` at all.
  await writeSession(
    home,
    'no-time',
    {
      tokenUsage: tokenUsageRow({
        uncachedInputTokens: 500,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
      modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    },
    { createdAt: 0 }
  );

  const bounded = await buildCodeUsageSummary(home, 7);
  assert.equal(bounded.days, 7);
  assert.equal(bounded.totals.sessions, 1);
  assert.equal(bounded.totals.uncachedInputTokens, 100);
  assert.equal(bounded.series.length, 1);
  assert.ok(bounded.series[0].date >= (firstDayFor(7) as string));

  // Full history still sees all three in totals; the timestampless session
  // cannot be placed in time, so series covers only the two dated ones.
  const all = await buildCodeUsageSummary(home, null);
  assert.equal(all.totals.sessions, 3);
  assert.equal(
    all.series.reduce((n, s) => n + s.sessions, 0),
    2
  );
});

test('getCodeUsageSummary caches per range: switching days does not serve the old payload', async () => {
  _resetModelCatalogCache();
  _resetCodeUsageCache();
  const home = await makeHome();
  await writeSession(home, 'in7', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(1)),
  });
  await writeSession(home, 'out7', {
    tokenUsage: tokenUsageRow({
      uncachedInputTokens: 900,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    modelSelection: modelSelectionRow('opencode-go', 'deepseek-flash'),
    sessionListMetadata: metaRow(daysAgoTs(20)),
  });

  const seven = await getCodeUsageSummary(home, 7);
  assert.equal(seven.totals.uncachedInputTokens, 100);
  const all = await getCodeUsageSummary(home, null);
  assert.equal(all.totals.uncachedInputTokens, 1000);
  // And the bounded answer is still cached under its own key.
  const sevenAgain = await getCodeUsageSummary(home, 7);
  assert.equal(sevenAgain.totals.uncachedInputTokens, 100);
});

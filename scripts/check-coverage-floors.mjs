#!/usr/bin/env node
/**
 * Per-file coverage ratchet.
 *
 * `node:test --test-coverage-lines/branches` applies its thresholds to the WHOLE
 * run. That let a genuine hole hide behind a healthy average: the chat API entry
 * point sat at ~11% branch coverage while the global figure was 91%, so the gate
 * stayed green and the weakest modules got weaker.
 *
 * This script reads the coverage table the test runner already prints and
 * enforces a FLOOR PER FILE for the modules that matter. Floors are ratchets:
 * raise them when coverage improves, never lower them to make a run pass.
 *
 * Usage:
 *   node scripts/check-coverage-floors.mjs <coverage-output-file>
 */
import { readFileSync } from 'node:fs';

/**
 * Per-file floors. Chosen just below the measured value at the time of writing
 * so the gate is enforceable today, and deliberately not "the average".
 * Keys are the path the coverage table prints (reconstructed from the table's
 * directory-tree indentation), so same-basename files in different directories
 * (providers/credentials.ts vs services/dsh/credentials.ts) get their own floor.
 */
const FLOORS = {
  'src/app.ts': { lines: 86, branches: 81 },
  'src/middleware/http-guards.ts': { lines: 96, branches: 78 },
  'src/routes/chat.ts': { lines: 88, branches: 71 },
  'src/routes/dsh.ts': { lines: 64, branches: 65 },
  'src/routes/providers.ts': { lines: 81, branches: 75 },
  'src/routes/memory.ts': { lines: 91, branches: 76 },
  'src/routes/pricing.ts': { lines: 89, branches: 74 },
  'src/services/memory.ts': { lines: 99, branches: 99 },
  // Measured 93.7 / 65.8; the old 55 / 60 let this module lose ~40 points of
  // line coverage and still pass — exactly the hole the per-file floors exist
  // for (a healthy average hid a module nobody tested).
  'src/services/search-agent.ts': { lines: 92, branches: 64 },
  'src/services/chat-pipeline.ts': { lines: 95, branches: 82 },
  // Deep research: measured 92.5 / 69.2 and 87.5 / 70.6 at introduction; the
  // uncovered branches are the clarify/outline degrade paths covered only on
  // one side each (failure injection for the outline stream is not wired yet).
  'src/services/research-agent.ts': { lines: 91, branches: 68 },
  'src/routes/research.ts': { lines: 86, branches: 69 },
  'src/services/dsh.ts': { lines: 86, branches: 75 },
  'src/services/dsh-overlay.ts': { lines: 85, branches: 82 },
  'src/services/harness-proxy.ts': { lines: 78, branches: 59 },
  'src/services/code-usage.ts': { lines: 90, branches: 86 },
  'src/services/provider-models.ts': { lines: 92, branches: 93 },
  'src/services/prompts.ts': { lines: 96, branches: 85 },
  'src/services/dsh/catalog.ts': { lines: 90, branches: 79 },
  'src/services/dsh/credentials.ts': { lines: 76, branches: 65 },
  'src/services/dsh/llm-sync.ts': { lines: 84, branches: 85 },
  'src/services/dsh/reaper.ts': { lines: 82, branches: 66 },
  'src/services/dsh/shared.ts': { lines: 72, branches: 99 },
  'src/services/dsh/workspace.ts': { lines: 86, branches: 94 },
  'src/services/dsh/yaml-config.ts': { lines: 89, branches: 89 },
  'src/providers/credentials.ts': { lines: 79, branches: 72 },
  'src/providers/openai-compatible.ts': { lines: 90, branches: 80 },
  'src/providers/sse-stream.ts': { lines: 93, branches: 96 },
  'src/utils/validation.ts': { lines: 98, branches: 93 },
  'src/utils/outbound.ts': { lines: 95, branches: 86 },
  'src/utils/logger.ts': { lines: 82, branches: 94 },
  'src/utils/context-budget.ts': { lines: 96, branches: 88 },
  'src/utils/agent-auth.ts': { lines: 97, branches: 79 },
  'src/utils/rate-limit.ts': { lines: 95, branches: 78 },
  'src/utils/asset-version.ts': { lines: 59, branches: 82 },
  'src/services/sync-store.ts': { lines: 90, branches: 88 },
  // Uncovered lines are the module docblock plus the catalog-unavailable catch,
  // which needs a failure injection the HTTP-level suite does not have yet.
  'src/services/model-pricing.ts': { lines: 77, branches: 96 },
  // Runs at import time with real start-up guards; covered by spawning it.
  // The remaining branches are the uncaughtException / unhandledRejection
  // handlers and the post-listen accept-error branch — none can be triggered
  // without actually crashing the process or exhausting its file descriptors.
  'src/server.ts': { lines: 76, branches: 47 },
  // Token budgeting: the uncovered lines are the module docblock, the export
  // statement itself and one defensive branch, which is why the line floor sits
  // below the others while branches are pinned at 100 %.
  'src/utils/token-budget.ts': { lines: 71, branches: 99 },
  'src/services/model-limits.ts': { lines: 90, branches: 92 },
  // Uncovered lines are the module docblock plus the interfaces; the probe
  // paths (both dialects, refusal, timeout, redirect) all have HTTP-level tests.
  'src/services/local-models.ts': { lines: 76, branches: 89 },
  // ── Frontend (public/) ──────────────────────────────────────────────────
  // These rows only exist because every vm.runInContext call site now passes
  // `{ filename }`: without it the frontend is entirely absent from the report
  // (13.8k lines -- more than half the product -- were unmeasured). The floors
  // sit just under the value measured the day the attribution landed, so they
  // ratchet rather than merely document.
  'public/js/hlabs-utils.js': { lines: 84, branches: 79 },
  'public/js/export-markdown.js': { lines: 99, branches: 93 },
  'public/js/i18n.js': { lines: 70, branches: 65 },
  'public/js/kb-ui.js': { lines: 35, branches: 57 },
  'public/js/kb.js': { lines: 97, branches: 79 },
  'public/js/local-providers.js': { lines: 99, branches: 85 },
  'public/js/project.js': { lines: 99, branches: 96 },
  'public/js/prompt-lib.js': { lines: 98, branches: 94 },
  'public/js/search-query.js': { lines: 99, branches: 83 },
  'public/js/sync.js': { lines: 94, branches: 72 },
  'public/storage.js': { lines: 88, branches: 71 },
};

/**
 * The coverage table is a directory tree: directory rows carry empty value
 * cells, a row's indentation (spaces after `#`) is one past its directory's.
 * Reconstruct full paths so same-basename files get their own floor instead of
 * collapsing into one ambiguous bucket keyed by basename.
 */
function parseRows(report) {
  const rows = new Map();
  const dirs = []; // 1-based: dirs[d] = label of the directory at indent depth d
  for (const rawLine of report.split('\n')) {
    const match = /^#( +)([^|\s][^|]*?)\s*\|/.exec(rawLine);
    if (!match) continue;
    const depth = match[1].length;
    const label = match[2].trim();
    const cells = rawLine
      .slice(match.index + match[0].length)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.every((cell) => cell === '')) {
      dirs.length = depth; // a shallower directory supersedes deeper ones
      dirs[depth] = label;
      continue;
    }
    if (!/^[\d.]+$/.test(cells[0] ?? '')) continue; // header row and friends
    const path = [...dirs.slice(1, depth), label].join('/');
    rows.set(path, { lines: Number(cells[0]), branches: Number(cells[1]) });
  }
  return rows;
}

const reportPath = process.argv[2];
if (!reportPath) {
  console.error('usage: check-coverage-floors.mjs <coverage-output-file>');
  process.exit(2);
}

const report = readFileSync(reportPath, 'utf-8');
const rows = parseRows(report);
if (rows.size === 0) {
  console.error('coverage-floors: could not parse any coverage rows — refusing to pass silently');
  process.exit(2);
}

const failures = [];
const missing = [];
for (const [file, floor] of Object.entries(FLOORS)) {
  const measured = rows.get(file);
  if (!measured) {
    missing.push(file);
    continue;
  }
  const problems = [];
  if (measured.lines < floor.lines) {
    problems.push(`lines ${measured.lines}% < ${floor.lines}%`);
  }
  if (measured.branches < floor.branches) {
    problems.push(`branches ${measured.branches}% < ${floor.branches}%`);
  }
  if (problems.length) failures.push(`${file}: ${problems.join(', ')}`);
}

if (missing.length) {
  // A file listed in FLOORS that the report does not mention is either renamed
  // or no longer covered — both worth failing on, since a silently-dropped floor
  // is worse than no floor.
  console.error(`coverage-floors: no coverage row for: ${missing.join(', ')}`);
  process.exit(2);
}

if (failures.length) {
  console.error('coverage-floors: per-file thresholds not met:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`coverage-floors: all ${Object.keys(FLOORS).length} per-file floors met`);

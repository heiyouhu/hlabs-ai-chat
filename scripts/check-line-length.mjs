#!/usr/bin/env node
/**
 * Line-length ratchet for `src/`.
 *
 * `src/app.ts` injects a ~2 kB inline `<style>` blob into the harness page as one
 * template literal (the `</body>` replacement). Prettier cannot wrap it, editors
 * cannot highlight it, and the only way to read it is to scroll sideways — which
 * is how a stylesheet ends up maintained by searching for substrings.
 *
 * The limit is deliberately far above ordinary code: Prettier already wraps at
 * 100, and the longest legitimate line in `src/` is a 227-character regex. This
 * exists to stop a NEW embedded blob from landing, not to police formatting —
 * `format:check` owns that.
 *
 * Scope is `src/**\/*.ts`. `public/` carries six over-limit lines of its own
 * (four in app.js, two in index.html); extending the ratchet there is a separate
 * decision, and folding them in silently would ship a gate that is red on
 * arrival.
 *
 * The baseline is a ratchet in the same sense as `check-coverage-floors.mjs`'s
 * per-file floors: a file may exceed the limit only while it is listed, the
 * recorded ceiling may never be raised, and the entry must be deleted once the
 * blob is extracted. A stale entry fails too, so the debt cannot be quietly
 * forgotten — the same reason those floors are written as ratchets rather than
 * as documentation of the current number.
 *
 * Usage: node scripts/check-line-length.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

/** Chars. See the docblock: this catches blobs, not long expressions. */
const LIMIT = 400;

/**
 * Known debt: files allowed to exceed {@link LIMIT}, with the ceiling each is
 * currently at. `reason` is what a reader needs to know how to retire it.
 *
 * Ratchet history:
 *   - `src/app.ts` entered at 2001 — the ~2 kB inline `<style>` blob injected
 *     into the harness page. That moved to `public/code-mode-overlay.css`, so the
 *     ceiling dropped to 675 (the 503 page below).
 *   - The 503 page then moved with `proxyToHarness` into
 *     `src/services/harness-proxy.ts`, and the entry moved with it. The stale
 *     entry in `app.ts` failed the check until it was deleted, which is the point
 *     of tracking this per file: a debt that moves is still a debt.
 */
const BASELINE = new Map([
  [
    'src/services/harness-proxy.ts',
    {
      max: 675,
      reason:
        'harness 启动中/失败时的 503 页面（内联样式 + nonce 授权的内联脚本）。它自带 ' +
        '`default-src \'none\'` 的 CSP，抽出样式必须放宽为 `style-src \'self\'`，脚本则' +
        '只能保持内联（外部脚本被 default-src 拦住）—— 这是有意的自包含设计，不是待还的债。',
    },
  ],
]);

/** `relPath -> { max, line, length }` for the longest line in each file. */
function longestLine(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  let max = 0;
  let line = 0;
  for (let i = 0; i < lines.length; i += 1) {
    // Trailing `\r` on a CRLF checkout is not a long line.
    const length = lines[i].replace(/\r$/, '').length;
    if (length > max) {
      max = length;
      line = i + 1;
    }
  }
  return { max, line };
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (entry.isFile() && entry.name.endsWith('.ts')) yield full;
  }
}

const failures = [];
const passes = [];
const seen = new Set();

for (const file of sourceFiles(join(ROOT, 'src'))) {
  const rel = relative(ROOT, file).split(sep).join('/');
  const { max, line } = longestLine(file);
  const entry = BASELINE.get(rel);

  if (entry === undefined) {
    if (max > LIMIT) {
      failures.push(
        `${rel}:${line} is ${max} chars (limit ${LIMIT}). ` +
          'Move the embedded markup into a file under public/ rather than raising the limit.'
      );
    }
    continue;
  }

  seen.add(rel);
  if (max <= LIMIT) {
    failures.push(
      `${rel} no longer exceeds ${LIMIT} chars (longest is ${max} at line ${line}) — ` +
        `delete its BASELINE entry so the ratchet holds. Recorded reason: ${entry.reason}`
    );
  } else if (max > entry.max) {
    failures.push(
      `${rel}:${line} is ${max} chars, above the recorded ceiling of ${entry.max}. ` +
        'The baseline is a ratchet: it may only be lowered, never raised.'
    );
  } else {
    passes.push(
      `${rel} is within its recorded ceiling (${max}/${entry.max} chars, line ${line}) — ${entry.reason}`
    );
  }
}

for (const rel of BASELINE.keys()) {
  if (!seen.has(rel)) {
    failures.push(
      `BASELINE lists ${rel}, but that file is no longer under src/ — remove the entry.`
    );
  }
}

for (const line of passes) console.log(`ok: ${line}`);
if (failures.length > 0) {
  console.error(`\nline-length check failed (${failures.length}):`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
}
console.log(`ok: no src/**/*.ts line exceeds ${LIMIT} chars outside the recorded baseline`);

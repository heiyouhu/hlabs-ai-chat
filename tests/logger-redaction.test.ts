import assert from 'node:assert/strict';
import test from 'node:test';
import { log } from '../src/utils/logger.js';

/**
 * Capture what the logger actually writes. The logger redacts and then calls
 * console.*, so intercepting console is the only honest way to assert on the
 * emitted line (asserting on a re-implementation would prove nothing).
 */
function capture(fn: () => void): string[] {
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

const SECRET = 'abcdefghijklmnop';

/**
 * Regression: redaction used to run per ARGUMENT, so any secret split across
 * arguments was printed verbatim — `log.info('api_key=', key)` kept the keyword
 * and the value in different strings and no pair pattern ever matched. Measured
 * before the fix: 9 of 10 shapes leaked, including `password=`, `Basic` auth,
 * cookies, JWTs and `?key=` URLs.
 */
test('logger redacts secrets regardless of how they are split across arguments', () => {
  const cases: Array<[string, () => void]> = [
    ['split args', () => log.info('api_key=', SECRET)],
    ['single arg', () => log.info(`api_key=${SECRET}`)],
    ['object', () => log.info({ apiKey: SECRET })],
    ['password', () => log.info(`password=${SECRET}`)],
    ['basic auth', () => log.info('authorization: Basic dXNlcjpwYXNzd29yZA==')],
    ['cookie', () => log.info(`cookie: session=${SECRET}`)],
    ['jwt', () => log.info('token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-def_ghi')],
    ['query param', () => log.info(`https://x.test/v1?key=${SECRET}`)],
    ['suffixed name', () => log.info(`apiKey2=${SECRET}`)],
    ['bearer', () => log.info(`Authorization: Bearer sk-${SECRET}`)],
    ['sk- prefix', () => log.info(`using sk-${SECRET} now`)],
    ['tavily', () => log.info(`search key tvly-${SECRET}`)],
    ['error message', () => log.error(new Error(`upstream rejected api_key=${SECRET}`))],
  ];

  for (const [label, fn] of cases) {
    const lines = capture(fn);
    assert.equal(lines.length, 1, `${label}: expected exactly one log line`);
    assert.ok(!lines[0].includes(SECRET), `${label}: secret leaked into the log — ${lines[0]}`);
    assert.ok(lines[0].includes('***'), `${label}: expected a redaction marker`);
  }
});

test('logger keeps ordinary operational lines readable', () => {
  // Over-redaction is its own failure: these must survive verbatim.
  const readable = [
    'server started on port 3001',
    'chat pipeline completed in 1200ms',
    'model deepseek-v4.1-flash',
    'harness proxy upstream error after 5000ms',
  ];
  for (const line of readable) {
    const out = capture(() => log.info(line));
    assert.equal(out[0].endsWith(line), true, `over-redacted: ${out[0]}`);
  }
});

test('logger still serializes errors with their stack', () => {
  const out = capture(() => log.error(new Error('boom')));
  assert.ok(out[0].includes('boom'));
  assert.ok(out[0].includes('at '), 'stack frames should be preserved');
});

/**
 * `serialize` falls back to `String(value)` for the values `JSON.stringify`
 * rejects (cycles, BigInt). Reporting a failure must never become the failure:
 * the whole point of the fallback is that the log line still gets written.
 */
test('logger serializes values JSON.stringify rejects', () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const cases: Array<[string, unknown, string]> = [
    ['circular object', circular, '[object Object]'],
    ['bigint', 10n, '10'],
  ];
  for (const [label, value, expected] of cases) {
    const out = capture(() => log.info(value));
    assert.equal(out.length, 1, `${label}: logging threw instead of falling back`);
    assert.ok(out[0].endsWith(expected), `${label}: ${out[0]}`);
  }
});

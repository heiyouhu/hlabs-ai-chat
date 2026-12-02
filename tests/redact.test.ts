import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readErrorBody, sanitizeErrorMessage } from '../src/utils/abort.js';
import { log } from '../src/utils/logger.js';

/**
 * The same upstream error text travels two ways — into the log and out to the
 * browser — and each way used to own a private pattern list. They drifted:
 * `api_key=QUJDREVG+/w==` was masked in the log but reached the browser as
 * `***+/w==`, and `?key=`, `password=`, `proxy-authorization:` and `cookie:`
 * leaked into the browser in full. Every case below is asserted in BOTH
 * directions, because a shape masked on one side only is the bug.
 *
 * Expectations are the exact masked text, not "the secret is gone": the old
 * browser-side list DID remove `QUJDREVG` from that first row and left `+/w==`
 * behind, which a substring check for the whole secret would have accepted.
 */
const CASES: Array<[label: string, input: string, masked: string]> = [
  ['base64 api_key', 'api_key=QUJDREVG+/w==', '***'],
  [
    'query key',
    'upstream https://gw.test/v1/chat?key=abcDEF123456789 rejected',
    'upstream https://gw.test/v1/chat*** rejected',
  ],
  ['password', 'password=hunter2xyz!', '***'],
  ['proxy-authorization', 'proxy-authorization: Basic dXNlcjpwYXNz', '***'],
  ['cookie', 'cookie: session=abc123def456', '***'],
  [
    'google key',
    'API key not valid: AIzaSyA1B2C3D4E5F6G7H8I9J0KLMNOPQRSTUV',
    'API key not valid: ***',
  ],
];

const BENIGN = [
  'model timeout after 45s',
  'upstream returned 502 from gateway',
  'chat pipeline completed in 1200ms',
];

/** Capture what the logger writes; redaction happens on the emitted line. */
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

/** Mask a line the way the logger does, without the timestamp/level prefix. */
function logLineBody(input: string): string {
  const lines = capture(() => log.info(input));
  assert.equal(lines.length, 1, 'expected exactly one log line');
  return lines[0].replace(/^\S+ \[INFO\] /, '');
}

test('credential shapes are masked on the way to the browser', () => {
  for (const [label, input, masked] of CASES) {
    assert.equal(sanitizeErrorMessage(input), masked, label);
  }
});

test('credential shapes are masked in the log', () => {
  for (const [label, input, masked] of CASES) {
    assert.equal(logLineBody(input), masked, label);
  }
});

/**
 * The invariant behind the two tests above: both directions are one function of
 * one list, so they cannot mask a shape on one side only. Compared against each
 * other rather than against a third copy of the expectations, so a future edit
 * that updates one side and not the other fails here by construction.
 */
test('both directions mask identically', () => {
  for (const [, input] of CASES) {
    assert.equal(
      sanitizeErrorMessage(input, input.length),
      logLineBody(input),
      `directions disagree on: ${input}`
    );
  }
  for (const input of BENIGN) {
    assert.equal(sanitizeErrorMessage(input, input.length), input, `over-redacted: ${input}`);
    assert.equal(logLineBody(input), input, `over-redacted in the log: ${input}`);
  }
});

/**
 * Structural half of the same invariant: a second pattern list is what drifted
 * last time, so assert there is nowhere left for one to live.
 */
test('the credential patterns have exactly one definition', async () => {
  const utils = path.join(fileURLToPath(new URL('..', import.meta.url)), 'src', 'utils');
  const owners: string[] = [];
  for (const name of await readdir(utils)) {
    if (!name.endsWith('.ts')) continue;
    const source = await readFile(path.join(utils, name), 'utf-8');
    if (source.includes('RegExp[]')) owners.push(name);
  }
  assert.deepEqual(
    owners,
    ['redact.ts'],
    'the credential patterns must be defined in exactly one module'
  );
  for (const consumer of ['abort.ts', 'logger.ts']) {
    const source = await readFile(path.join(utils, consumer), 'utf-8');
    assert.ok(
      source.includes('./redact.js'),
      `${consumer} must consume the shared pattern list instead of its own`
    );
  }
});

/**
 * A bare 48-hex token is the shape of HLabs' own agent token
 * (`randomBytes(24).toString('hex')`) and of gateway keys that arrive with no
 * label to match on. It must not be stretched over longer digests: those are
 * checksums and identifiers, not credentials.
 */
test('bare 48-hex tokens are masked, longer digests are not', () => {
  const hex48 = '0123456789abcdef'.repeat(3);
  const hex48Upper = '0123456789ABCDEF'.repeat(3);
  const sha1 = '0123456789abcdef'.repeat(2) + '01234567';
  const sha256 = '0123456789abcdef'.repeat(4);

  for (const token of [hex48, hex48Upper]) {
    assert.equal(sanitizeErrorMessage(`token ${token} rejected`), 'token *** rejected');
    assert.equal(logLineBody(`token ${token} rejected`), 'token *** rejected');
  }
  for (const digest of [sha1, sha256]) {
    assert.equal(sanitizeErrorMessage(`blob ${digest} written`), `blob ${digest} written`);
    assert.equal(logLineBody(`blob ${digest} written`), `blob ${digest} written`);
  }
});

/**
 * The path the leak was found on: a gateway echoes the server-side fallback key
 * in the body of the request it rejected, `readErrorBody` reads it, and the
 * message is echoed to the browser. Exercised through both real functions
 * rather than on a hand-written string, so the 2000-char slice `readErrorBody`
 * applies is part of what is asserted.
 */
test('an upstream body echoing the fallback key reaches the caller masked', async () => {
  const body = JSON.stringify({
    error: {
      message:
        'Incorrect API key provided: sk-livekey12345678. Request: POST /v1/chat/completions?key=AIzaSyA1B2C3D4E5F6G7H8I9J0KLMNOPQRSTUV',
      param: 'api_key=QUJDREVG+/w==',
    },
  });
  const text = await readErrorBody(new Response(body, { status: 401 }));
  const message = `Chat API error (401): ${sanitizeErrorMessage(text, 500)}`;

  for (const secret of [
    'sk-livekey12345678',
    'AIzaSyA1B2C3D4E5F6G7H8I9J0KLMNOPQRSTUV',
    'QUJDREVG+/w==',
  ]) {
    assert.equal(message.includes(secret), false, `leaked to the browser: ${message}`);
  }
  assert.ok(message.includes('Incorrect API key provided'), 'the failure reason must survive');
});

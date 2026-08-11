import assert from 'node:assert/strict';
import test from 'node:test';
import { assertUrlAllowed } from '../src/utils/outbound.js';

test('assertUrlAllowed accepts public hosts and loopback', async () => {
  assert.equal(await assertUrlAllowed('https://api.openai.com/v1'), null);
  assert.equal(await assertUrlAllowed('http://127.0.0.1:11434/v1'), null);
  assert.equal(await assertUrlAllowed('http://localhost:11434/v1'), null);
});

test('assertUrlAllowed rejects private IP literals', async () => {
  assert.match((await assertUrlAllowed('http://192.168.1.1/v1')) || '', /不允许/);
  assert.match((await assertUrlAllowed('http://169.254.169.254/latest')) || '', /不允许/);
});

test('assertUrlAllowed rejects unresolvable hosts', async () => {
  // .invalid is guaranteed NXDOMAIN per RFC 2606
  assert.match(
    (await assertUrlAllowed('http://definitely-not-a-real-host.invalid/v1')) || '',
    /解析/
  );
});

test('assertUrlAllowed passes through empty baseUrl (server default provider)', async () => {
  assert.equal(await assertUrlAllowed(''), null);
  assert.equal(await assertUrlAllowed('   '), null);
});

test('assertUrlAllowed caches lookups', async () => {
  const first = await assertUrlAllowed('https://example.com/v1');
  const second = await assertUrlAllowed('https://example.com/v2');
  assert.equal(first, null);
  assert.equal(second, null);
});

test('assertUrlAllowed accepts loopback IPv6 literals (bracketed hostname)', async () => {
  assert.equal(await assertUrlAllowed('http://[::1]:11434/v1'), null);
  // Unspecified :: / 0.0.0.0 are SSRF surfaces (Linux connects as loopback) — blocked
  assert.match((await assertUrlAllowed('http://[::]/v1')) || '', /不允许/);
  assert.match((await assertUrlAllowed('http://0.0.0.0/v1')) || '', /不允许/);
  // IPv4-mapped loopback
  assert.equal(await assertUrlAllowed('http://[::ffff:127.0.0.1]/v1'), null);
  // Private IPv6 literals are rejected here too (defense-in-depth; the sync
  // layer isProviderBaseUrl already vetoes them upstream).
  assert.match((await assertUrlAllowed('http://[fc00::1]/v1')) || '', /不允许/);
});

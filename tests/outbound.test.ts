import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from 'undici';
import {
  assertUrlAllowed,
  assertUrlAllowedWithPin,
  outboundFetch,
  _test,
} from '../src/utils/outbound.js';

/**
 * Hermetic suite: DNS resolution is injected via the _test hook, so no test
 * here touches the network (the suite must pass offline / in CI sandboxes).
 */
function withLookup(
  resolve: (hostname: string) => string[] | null | Promise<string[] | null>,
  fn: () => Promise<void>
): Promise<void> {
  return (async () => {
    _test.setLookup(async (hostname) => resolve(hostname));
    try {
      await fn();
    } finally {
      _test.setLookup(null);
    }
  })();
}

test('assertUrlAllowed accepts public and loopback hosts', async () => {
  await withLookup(
    (h) => (h === 'api.openai.com' ? ['104.18.7.192'] : h === 'localhost' ? ['127.0.0.1'] : null),
    async () => {
      assert.equal(await assertUrlAllowed('https://api.openai.com/v1'), null);
      assert.equal(await assertUrlAllowed('http://127.0.0.1:11434/v1'), null);
      assert.equal(await assertUrlAllowed('http://localhost:11434/v1'), null);
    }
  );
});

test('assertUrlAllowed rejects private IP literals', async () => {
  assert.match((await assertUrlAllowed('http://192.168.1.1/v1')) || '', /不允许/);
  assert.match((await assertUrlAllowed('http://169.254.169.254/latest')) || '', /不允许/);
});

test('assertUrlAllowed rejects hostnames resolving to private addresses', async () => {
  await withLookup(
    () => ['203.0.113.10', '10.0.0.5'],
    async () => {
      assert.match((await assertUrlAllowed('https://rebind.example/v1')) || '', /不允许/);
    }
  );
});

test('a public hostname resolving to loopback is rejected (rebinding)', async () => {
  // The 127.0.0.1 exemption is for the literal branch (local Ollama), not for
  // DNS answers: a name like `provider.evil.test` pointing at 127.0.0.1 must
  // not pass, or the gate vouches for the app's own port and its neighbours.
  await withLookup(
    () => ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
    async () => {
      assert.match((await assertUrlAllowed('https://provider.evil.test/v1')) || '', /不允许/);
      // The localhost-family names keep their pass (local Ollama/LM Studio).
      assert.equal(await assertUrlAllowed('http://localhost:11434/v1'), null);
      assert.equal(await assertUrlAllowed('http://ollama.localhost:11434/v1'), null);
    }
  );
});

test('assertUrlAllowed trusts a named provider host behind a fake-IP proxy', async () => {
  // Clash/Surge/mihomo in fake-IP mode answer every query from 198.18.0.0/15.
  // Without the opt-in that range is rejected and no chat can start at all.
  await withLookup(
    () => ['198.18.0.20'],
    async () => {
      assert.match((await assertUrlAllowed('https://opencode.ai/v1')) || '', /不允许/);
      _test.setTrustedHosts(['opencode.ai']);
      try {
        assert.equal(await assertUrlAllowed('https://opencode.ai/v1'), null);
        // The opt-in is per host, and an IP literal never borrows the pass.
        assert.match((await assertUrlAllowed('https://other.example/v1')) || '', /不允许/);
        assert.match((await assertUrlAllowed('https://198.18.0.20/v1')) || '', /不允许/);
      } finally {
        _test.setTrustedHosts(null);
      }
    }
  );
});

test('assertUrlAllowed rejects unresolvable hosts', async () => {
  await withLookup(
    () => null,
    async () => {
      assert.match(
        (await assertUrlAllowed('http://definitely-not-a-real-host.invalid/v1')) || '',
        /解析/
      );
    }
  );
});

test('assertUrlAllowed passes through empty baseUrl (server default provider)', async () => {
  assert.equal(await assertUrlAllowed(''), null);
  assert.equal(await assertUrlAllowed('   '), null);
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

test('deny results are cached without re-resolving', async () => {
  _test.clear();
  let lookups = 0;
  await withLookup(
    () => {
      lookups += 1;
      return ['10.0.0.9'];
    },
    async () => {
      assert.match((await assertUrlAllowed('https://deny-cached.example/v1')) || '', /不允许/);
      assert.match((await assertUrlAllowed('https://deny-cached.example/v2')) || '', /不允许/);
      assert.equal(lookups, 1, 'second call served from the deny cache');
    }
  );
  _test.clear();
});

test('allow results are NOT cached (rebinding window must stay closed)', async () => {
  _test.clear();
  let lookups = 0;
  await withLookup(
    () => {
      lookups += 1;
      // A genuine public address: 203.0.113.0/24 is TEST-NET-3 and is now
      // correctly rejected by isPrivateIp, so it can no longer stand in for one.
      return ['8.8.8.8'];
    },
    async () => {
      assert.equal(await assertUrlAllowed('https://allow-recheck.example/v1'), null);
      assert.equal(await assertUrlAllowed('https://allow-recheck.example/v2'), null);
      assert.equal(lookups, 2, 'each request re-resolves; no allow cache');
    }
  );
  _test.clear();
});

test('deny cache is bounded and clearable', async () => {
  _test.clear();
  await withLookup(
    () => ['10.0.0.1'],
    async () => {
      await assertUrlAllowed('http://cache-bound-a.invalid/v1');
      await assertUrlAllowed('http://cache-bound-b.invalid/v1');
      assert.ok(_test.cacheSize() >= 1);
      assert.ok(_test.cacheSize() <= _test.max);
      _test.prune();
      _test.clear();
      assert.equal(_test.cacheSize(), 0);
    }
  );
});

test('assertUrlAllowedWithPin returns a dispatcher bound to vetted addresses', async () => {
  await withLookup(
    () => ['93.184.216.34'],
    async () => {
      const gate = await assertUrlAllowedWithPin('https://pinned.example/v1');
      assert.equal(gate.error, null);
      assert.ok(gate.dispatcher, 'hostname fetches get a pinned dispatcher');
      // The pinned DNS layer only answers for the vetted hostname…
      const resolveVia = (host: string) =>
        new Promise<string[]>((resolve, reject) => {
          _test.pinnedLookup(host, { all: true }, (err, addresses) =>
            err
              ? reject(err)
              : resolve((addresses as { address: string }[]).map((entry) => entry.address))
          );
        });
      assert.deepEqual(await resolveVia('pinned.example'), ['93.184.216.34']);
      // …and fails closed (ENOTFOUND) for anything it never vetted.
      await assert.rejects(() => resolveVia('never-vetted.example'), /no vetted DNS entry/);
      _test.clearVetted();
      // After clearing, even the previously vetted host is refused — pinning
      // never outlives the gate that produced it.
      await assert.rejects(() => resolveVia('pinned.example'), /no vetted DNS entry/);
    }
  );
});

test('IP literals and empty baseUrl fetch without pinning', async () => {
  const empty = await assertUrlAllowedWithPin('');
  assert.equal(empty.error, null);
  assert.equal(empty.dispatcher, undefined);
  const literal = await assertUrlAllowedWithPin('https://93.184.216.34/v1');
  assert.equal(literal.error, null);
  assert.equal(literal.dispatcher, undefined);
  const bad = await assertUrlAllowedWithPin('http://192.168.1.1/v1');
  assert.match(bad.error || '', /不允许/);
  assert.equal(bad.dispatcher, undefined);
});

test('outboundFetch keeps a replaced global fetch as the transport', async () => {
  // Pinned requests go through undici's own fetch (Node's built-in fetch
  // rejects a per-request dispatcher minted by another undici copy with
  // UND_ERR_INVALID_ARG). A replaced globalThis.fetch must still win: that is
  // how the whole suite stays hermetic, and routing around the double would
  // make every mocked provider test hit the real network instead.
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    return new Response('stubbed', { status: 200 });
  }) as typeof fetch;
  const agent = new Agent({});
  try {
    const response = await outboundFetch('https://pinned.example.test/v1/models', {
      dispatcher: agent,
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'stubbed');
    assert.deepEqual(calls, ['https://pinned.example.test/v1/models']);
  } finally {
    globalThis.fetch = original;
    await agent.close();
  }
});

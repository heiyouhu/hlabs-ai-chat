import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  LOCAL_PROVIDERS,
  parseLocalModels,
  probeLocalProviders,
  type LocalProviderProbe,
} from '../src/services/local-models.js';

test('the probe table only contains loopback endpoints', () => {
  assert.ok(LOCAL_PROVIDERS.length >= 2);
  for (const provider of LOCAL_PROVIDERS) {
    // A non-loopback entry here would silently turn discovery into an
    // internal-network scanner.
    assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.match(provider.probeUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
  }
});

test('parseLocalModels reads the OpenAI dialect', () => {
  const ids = parseLocalModels('openai', {
    object: 'list',
    data: [{ id: 'qwen3-8b' }, { id: 'llama-3.2-3b' }, { id: 'qwen3-8b' }],
  });
  assert.deepEqual(ids, ['qwen3-8b', 'llama-3.2-3b']);
});

test('parseLocalModels reads the Ollama dialect and keeps tags', () => {
  const ids = parseLocalModels('ollama', {
    models: [
      { name: 'llama3.2:latest', model: 'llama3.2:latest' },
      { model: 'qwen2.5-coder:7b' },
      { name: '  ' },
    ],
  });
  assert.deepEqual(ids, ['llama3.2:latest', 'qwen2.5-coder:7b']);
});

test('parseLocalModels tolerates junk without throwing', () => {
  for (const bad of [null, undefined, 'nope', 42, {}, { data: 'nope' }, { models: null }]) {
    assert.deepEqual(parseLocalModels('openai', bad), []);
    assert.deepEqual(parseLocalModels('ollama', bad), []);
  }
});

test('local discovery reports models from a real running server', async () => {
  // A real HTTP server on an OS-assigned port, injected as the probe target:
  // the production table's ports are never touched, so a developer running
  // Ollama alongside the test suite sees no interference in either direction.
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mistral-7b' }, { id: 'gemma-2b' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const probe: LocalProviderProbe = {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/v1/models`,
    dialect: 'openai',
  };

  try {
    const result = await probeLocalProviders({ providers: [probe] });
    assert.deepEqual(result.errors, []);
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].id, 'lmstudio');
    assert.equal(result.providers[0].baseUrl, probe.baseUrl);
    assert.deepEqual(
      result.providers[0].models.map((m) => m.id),
      ['mistral-7b', 'gemma-2b']
    );
  } finally {
    server.close();
  }
});

test('a refused probe becomes an error entry, not a throw or a silent drop', async () => {
  // Port 1 on loopback: nothing listens, so the connection is refused fast.
  const refused: LocalProviderProbe = {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:1/v1',
    probeUrl: 'http://127.0.0.1:1/api/tags',
    dialect: 'ollama',
  };
  const result = await probeLocalProviders({ providers: [refused], timeoutMs: 400 });
  assert.deepEqual(result.providers, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].id, 'ollama');
  assert.ok(result.errors[0].reason.length > 0, 'reason must be non-empty for the UI');
});

test('one probe failing does not hide the other', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const good: LocalProviderProbe = {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/api/tags`,
    dialect: 'ollama',
  };
  const dead: LocalProviderProbe = {
    ...good,
    id: 'lmstudio',
    name: 'LM Studio',
    probeUrl: 'http://127.0.0.1:1/v1/models',
  };

  try {
    const result = await probeLocalProviders({ providers: [good, dead], timeoutMs: 400 });
    assert.deepEqual(
      result.providers.map((p) => p.id),
      ['ollama']
    );
    assert.deepEqual(
      result.providers[0].models.map((m) => m.id),
      ['llama3.2:latest']
    );
    assert.deepEqual(
      result.errors.map((e) => e.id),
      ['lmstudio']
    );
  } finally {
    server.close();
  }
});

test('a running server with no models is found, not reported as an error', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const empty: LocalProviderProbe = {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/v1/models`,
    dialect: 'openai',
  };
  try {
    const result = await probeLocalProviders({ providers: [empty] });
    // "Installed but nothing pulled" must not read as "not installed".
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.providers[0].models, []);
  } finally {
    server.close();
  }
});

test('parseLocalModels caps the model list and the id length', () => {
  // Nothing existing exercised either cap, so a local server reporting a
  // million models would have been formatted into a million rows.
  const many = parseLocalModels('openai', {
    data: Array.from({ length: 500 }, (_, i) => ({ id: `m${i}` })),
  });
  assert.equal(many.length, 200);
  const longId = parseLocalModels('openai', { data: [{ id: 'x'.repeat(500) }] });
  assert.equal(longId[0].length, 200);
});

test('an oversized response body is cut off at the cap instead of buffered whole', async () => {
  // A hostile/broken local server must not get to stream megabytes into the
  // process before the 512 KB slice runs. The body is deliberately unbounded
  // (no content-length) so a client-side cap is the only defence.
  const oversized = 4 * 1024 * 1024;
  let sent = 0;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const chunk = 'x'.repeat(64 * 1024);
    const idle = setInterval(() => {
      if (sent >= oversized || res.writableEnded || res.destroyed) {
        clearInterval(idle);
        try {
          res.end();
        } catch {
          /* client hung up */
        }
        return;
      }
      try {
        res.write(chunk);
        sent += chunk.length;
      } catch {
        clearInterval(idle);
      }
    }, 1);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const flooder: LocalProviderProbe = {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/v1/models`,
    dialect: 'openai',
  };
  try {
    const started = Date.now();
    const result = await probeLocalProviders({ providers: [flooder], timeoutMs: 2_000 });
    // Whatever the outcome (a parse failure is a fine error entry), it must be
    // bounded and must not have read the whole stream — and the probe must
    // actually report on this provider rather than throwing or dropping it:
    // `xxxx…` is not JSON, so the entry has to be an error, not a discovery.
    assert.deepEqual(result.providers, [], 'a truncated body cannot yield models');
    assert.equal(result.errors.length, 1, 'the provider is reported as an error, not dropped');
    assert.equal(result.errors[0].id, 'lmstudio');
    assert.ok(result.errors[0].reason, 'the error carries a reason for the UI');
    assert.ok(Date.now() - started < 2_000 + 1_000, 'oversized body must be rejected promptly');
    assert.ok(
      sent < oversized,
      `the client must hang up at the 512 KB cap, server sent ${sent} of ${oversized} bytes`
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('the content-length header is trusted to reject an oversized body up front', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': String(8 * 1024 * 1024),
    });
    res.write('{');
    // Never finishes: a naive client would wait for the promised 8 MB.
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const liar: LocalProviderProbe = {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/v1/models`,
    dialect: 'openai',
  };
  try {
    const started = Date.now();
    const result = await probeLocalProviders({ providers: [liar], timeoutMs: 5_000 });
    assert.equal(result.providers.length, 0);
    assert.equal(result.errors.length, 1);
    // Rejected from the header, not by waiting out the 5 s timeout: an
    // announced 8 MB body is refused before a single byte is buffered.
    assert.ok(
      Date.now() - started < 1_000,
      `content-length must reject up front (waited ${Date.now() - started} ms)`
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('a redirect is refused rather than followed', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://example.invalid/v1/models' }).end();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const redirector: LocalProviderProbe = {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/v1/models`,
    dialect: 'openai',
  };
  try {
    const result = await probeLocalProviders({ providers: [redirector] });
    assert.equal(result.providers.length, 0);
    assert.match(result.errors[0].reason, /302/);
  } finally {
    server.close();
  }
});

test('a server that never answers is cut off by the timeout', async () => {
  const server = createServer(() => {
    // Accept the connection and never respond.
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = (server.address() as AddressInfo).port;
  const stalled: LocalProviderProbe = {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    probeUrl: `http://127.0.0.1:${port}/api/tags`,
    dialect: 'ollama',
  };
  try {
    const started = Date.now();
    const result = await probeLocalProviders({ providers: [stalled], timeoutMs: 250 });
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].reason, '连接超时');
    // Bounded: a hung server must not hold the request open.
    assert.ok(Date.now() - started < 3_000);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createApp } from '../src/app.js';
import { dshRouter } from '../src/routes/dsh.js';
import { getDshStatus } from '../src/services/dsh.js';
import { getAgentRemoteToken } from '../src/utils/agent-auth.js';
import { _test as outboundTest } from '../src/utils/outbound.js';

/**
 * Every validation branch of the chat and memory API entry points.
 *
 * `src/routes/chat.ts` is the main API surface and sat at ~11% branch coverage:
 * the global floor was satisfied by the well-tested helpers it calls, so none of
 * the rejection paths below were ever executed. A branch that never runs is a
 * status code nobody has checked.
 */
async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

async function post(
  baseUrl: string,
  path: string,
  body: unknown
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON body
  }
  return { status: res.status, json };
}

const VALID = {
  messages: [{ role: 'user', content: 'hi' }],
  thinkingDepth: 'high',
  model: 'test-model',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'k',
};

test('POST /api/chat rejects each malformed field with 400 and a specific reason', async () => {
  await withServer(async (baseUrl) => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['no messages', { ...VALID, messages: undefined }, /messages/],
      ['empty messages', { ...VALID, messages: [] }, /messages/],
      ['bad role', { ...VALID, messages: [{ role: 'wizard', content: 'x' }] }, /messages/],
      ['bad thinkingDepth', { ...VALID, thinkingDepth: 'galaxy' }, /thinkingDepth|model/],
      ['bad model', { ...VALID, model: '' }, /thinkingDepth|model/],
      ['bad baseUrl', { ...VALID, baseUrl: 'not-a-url' }, /provider configuration/],
      ['bad apiKey', { ...VALID, apiKey: 'x'.repeat(5_000) }, /provider configuration/],
      ['bad personalization', { ...VALID, personalization: 'nope' }, /personalization/],
      ['bad searchApiKey', { ...VALID, searchApiKey: 42 }, /search configuration/],
      ['bad attachments', { ...VALID, attachments: 'nope' }, /attachments/],
      ['bad retrieved', { ...VALID, retrieved: 'nope' }, /retrieved/],
      ['bad researchDepth', { ...VALID, researchDepth: 'turbo' }, /research depth/],
      ['bad clarifications', { ...VALID, clarifications: 'nope' }, /clarifications/],
      [
        'too many clarifications',
        {
          ...VALID,
          clarifications: Array.from({ length: 4 }, () => ({ question: 'q', answer: 'a' })),
        },
        /clarifications/,
      ],
      ['bad image payload', { ...VALID, images: [{ data: 123 }] }, /image payload/],
    ];
    for (const [label, body, pattern] of cases) {
      const { status, json } = await post(baseUrl, '/api/chat', body);
      assert.equal(status, 400, `${label}: expected 400, got ${status}`);
      assert.match(String(json?.error), pattern, `${label}: unexpected error text`);
    }
  });
});

test('POST /api/chat rejects an invalid JSON body with 400', async () => {
  await withServer(async (baseUrl) => {
    const { status, json } = await post(baseUrl, '/api/chat', '{not json');
    assert.equal(status, 400);
    assert.match(String(json?.error), /Invalid JSON/);
  });
});

test('POST /api/chat rejects too many or too-large images with 413', async () => {
  await withServer(async (baseUrl) => {
    // MAX_IMAGES is 4; a 5th must be refused before any upstream call.
    const img = (data: string) => ({ data, mimeType: 'image/png' });
    const { status, json } = await post(baseUrl, '/api/chat', {
      ...VALID,
      images: [1, 2, 3, 4, 5].map((n) => img(`AAAAAAAA${n}`)),
    });
    assert.equal(status, 413);
    assert.match(String(json?.error), /too many or too-large/);
  });
});

test('POST /api/memory/decide validates its input', async () => {
  await withServer(async (baseUrl) => {
    const valid = {
      message: '我住在上海',
      existingMemories: [],
      model: 'test-model',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
    };
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['no message', { ...valid, message: undefined }, /message must be/],
      ['blank message', { ...valid, message: '   ' }, /message must be/],
      ['message too long', { ...valid, message: 'x'.repeat(2_001) }, /message must be/],
      ['memories not an array', { ...valid, existingMemories: 'nope' }, /existingMemories/],
      [
        'too many memories',
        { ...valid, existingMemories: Array(51).fill('m') },
        /existingMemories/,
      ],
      ['memory too long', { ...valid, existingMemories: ['x'.repeat(501)] }, /existingMemories/],
      ['bad model', { ...valid, model: '' }, /provider configuration/],
      ['bad baseUrl', { ...valid, baseUrl: 'nope' }, /provider configuration/],
    ];
    for (const [label, body, pattern] of cases) {
      const { status, json } = await post(baseUrl, '/api/memory/decide', body);
      assert.equal(status, 400, `${label}: expected 400, got ${status}`);
      assert.match(String(json?.error), pattern, `${label}: unexpected error text`);
    }
  });
});

test('POST /api/memory/decide degrades instead of failing when the model is unreachable', async () => {
  // Hermetic: the route runs the SSRF gate before calling the model, so DNS is
  // injected rather than resolved (the suite must pass offline / in CI).
  outboundTest.setLookup(async () => ['8.8.8.8']);
  try {
    await withServer(async (baseUrl) => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: any, init: any) => {
        // Only the PROVIDER call fails; the test's own HTTP calls to the local
        // server must still go through.
        if (String(url).includes('api.example.com')) throw new Error('upstream unreachable');
        return original(url, init);
      }) as typeof fetch;
      try {
        // A baseUrl that passes the SSRF gate so the route reaches the call.
        const { status, json } = await post(baseUrl, '/api/memory/decide', {
          message: '我住在上海',
          existingMemories: [],
          model: 'test-model',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k',
        });
        assert.equal(status, 200, 'memory is best-effort and must not 5xx');
        assert.equal(json.shouldRemember, false);
        assert.equal(json.degraded, true, 'the caller must be able to tell it degraded');
      } finally {
        globalThis.fetch = original;
      }
    });
  } finally {
    outboundTest.setLookup(null);
  }
});

/**
 * A server mounting only the dsh router, with an optionally faked peer address.
 *
 * `POST /api/dsh/team` gates on `isLoopbackRequest`, which reads `req.ip`; the
 * app never enables `trust proxy`, so a proxy header alone leaves `req.ip` at
 * 127.0.0.1 (verified) and cannot reach the non-loopback branch. The bearer is
 * always sent, so an ambient ALLOW_REMOTE / TRUST_LOOPBACK cannot change the
 * outcome.
 */
async function withDshRoute<T>(
  remoteIp: string | undefined,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = express();
  app.use(express.json());
  if (remoteIp) {
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: remoteIp, configurable: true });
      next();
    });
  }
  app.use(dshRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

/** POST /api/dsh/team with the agent bearer, returning the status and the body. */
async function postTeam(baseUrl: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/dsh/team`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getAgentRemoteToken()}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/**
 * A refusal must carry the truth, not just an error string.
 *
 * The 403 used to be `{ ok: false, error }` only. `public/app.js` repaints the
 * row from `payload?.status`, so a refused press erased the real state and
 * re-enabled the button: a remote client saw "已关闭 · 点击开启" after every
 * attempt and could never learn that this origin may not switch at all. The
 * status here is what the front-end paints, and `agentTeamSwitchable` is the
 * origin gate it needs to mark the row unavailable.
 */
test('POST /api/dsh/team refuses a non-loopback origin with the real status', async () => {
  await withDshRoute('192.168.1.5', async (baseUrl) => {
    const { status, json } = await postTeam(baseUrl, { enabled: true });
    assert.equal(status, 403);
    assert.equal(json?.ok, false);
    assert.match(String(json?.error), /仅本机/);
    assert.equal(json?.agentTeamSwitchable, false, 'this origin may not switch at all');
    assert.ok(json?.status, 'the refusal must carry the status the caller repaints from');
    assert.equal(typeof json.status.agentTeam, 'boolean');
    assert.equal(json.status.agentTeam, getDshStatus().agentTeam, 'and it must be the live status');
    assert.ok(['disabled', 'starting', 'ready', 'error'].includes(String(json.status.state)));
  });
});

test('POST /api/dsh/team keeps the status on its other refusals too', async () => {
  await withDshRoute(undefined, async (baseUrl) => {
    const { status, json } = await postTeam(baseUrl, { enabled: 'yes' });
    assert.equal(status, 400);
    assert.match(String(json?.error), /enabled/);
    assert.equal(json?.agentTeamSwitchable, true, 'a malformed body is retryable from here');
    assert.equal(typeof json?.status?.agentTeam, 'boolean');
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type express from 'express';
import { originAllowed, originGuard } from '../src/app.js';

function makeReq(headers: Record<string, string>, method = 'POST', reqPath = '/api/memory') {
  return { method, path: reqPath, headers } as unknown as express.Request;
}

interface Sent {
  status?: number;
  body?: unknown;
}

function makeRes(): { res: express.Response; sent: Sent } {
  const sent: Sent = {};
  const res = {
    status(code: number) {
      sent.status = code;
      return res;
    },
    json(body: unknown) {
      sent.body = body;
      return res;
    },
  };
  return { res: res as unknown as express.Response, sent };
}

/** Run fn with env overrides applied, restoring the previous values after. */
function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Invoke originGuard; returns whether next() ran and what was sent. */
function runGuard(headers: Record<string, string>): { passed: boolean; sent: Sent } {
  const { res, sent } = makeRes();
  let passed = false;
  originGuard(makeReq(headers), res, () => {
    passed = true;
  });
  return { passed, sent };
}

const PROXY = { 'x-forwarded-for': '203.0.113.7' };

test('allowRemote=1: mutating + proxy headers + no Origin/Referer → 403', () => {
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    const { passed, sent } = runGuard({ ...PROXY, host: '127.0.0.1:3000' });
    assert.equal(passed, false);
    assert.equal(sent.status, 403);
    assert.deepEqual(sent.body, { error: 'Forbidden origin' });
  });
});

test('allowRemote=1: no proxy headers + no Origin → allowed', () => {
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    const { passed, sent } = runGuard({ host: '127.0.0.1:3000' });
    assert.equal(passed, true);
    assert.equal(sent.status, undefined);
  });
});

test('allowRemote=1: proxy headers + Origin matching Host → allowed', () => {
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    const { passed, sent } = runGuard({
      ...PROXY,
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
    });
    assert.equal(passed, true);
    assert.equal(sent.status, undefined);
  });
});

test('allowRemote unset: proxy headers + no Origin still allowed (curl unchanged)', () => {
  withEnv({ HLABS_ALLOW_REMOTE: undefined }, () => {
    const { passed, sent } = runGuard({ ...PROXY, host: '127.0.0.1:3000' });
    assert.equal(passed, true);
    assert.equal(sent.status, undefined);
  });
});

test('foreign Origin is still rejected regardless of proxy headers', () => {
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    const { passed, sent } = runGuard({
      ...PROXY,
      host: '127.0.0.1:3000',
      origin: 'http://evil.example',
    });
    assert.equal(passed, false);
    assert.equal(sent.status, 403);
  });
});

test('GET /api requests bypass originGuard entirely', () => {
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    const { res, sent } = makeRes();
    let passed = false;
    originGuard(makeReq({ ...PROXY }, 'GET'), res, () => {
      passed = true;
    });
    assert.equal(passed, true);
    assert.equal(sent.status, undefined);
  });
});

/* ─── originAllowed unit checks ─── */

test('originAllowed: empty headers policy follows allowRemote + proxy headers', () => {
  const req = makeReq({ ...PROXY, host: '127.0.0.1:3000' });
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    assert.equal(originAllowed(req), false);
  });
  withEnv({ HLABS_ALLOW_REMOTE: undefined }, () => {
    assert.equal(originAllowed(req), true);
  });
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    assert.equal(originAllowed(makeReq({ host: '127.0.0.1:3000' })), true);
  });
});

test('originAllowed: Referer matching Host counts as a matching origin', () => {
  withEnv({ HLABS_ALLOW_REMOTE: '1' }, () => {
    const req = makeReq({
      ...PROXY,
      host: '127.0.0.1:3000',
      referer: 'http://127.0.0.1:3000/chat/abc',
    });
    assert.equal(originAllowed(req), true);
  });
});

/**
 * Cross-site reads must be refused for every /api path that returns user data.
 *
 * The guard originally whitelisted only /api/dsh and /api/health, so
 * `GET /api/sync/changes` with `Sec-Fetch-Site: cross-site` answered 200 with the
 * whole conversation/memory/settings dataset while the same request to
 * /api/health answered 403. Same-origin policy and CORS do block a cross-origin
 * read, so this was defence-in-depth rather than a proven exfiltration path —
 * but the guard should not rely on the browser behaving.
 */
test('a cross-site GET is refused on every data-bearing /api path', () => {
  const paths = [
    '/api/sync/changes',
    '/api/sync/changes?since=5',
    '/api/dsh/status',
    '/api/health',
    '/api/chat',
    '/api/memory/decide',
    '/api/providers',
    '/api/title',
    '/api/embeddings',
  ];
  for (const reqPath of paths) {
    const { res, sent } = makeRes();
    let passed = false;
    originGuard(
      makeReq({ host: '127.0.0.1:3001', 'sec-fetch-site': 'cross-site' }, 'GET', reqPath),
      res,
      (() => {
        passed = true;
      }) as never
    );
    assert.equal(passed, false, `${reqPath} must not pass a cross-site GET`);
    assert.equal(sent.status, 403, `${reqPath} must answer 403`);
  }
});

test('a same-origin or absent Sec-Fetch-Site read still passes', () => {
  const cases: Array<Record<string, string>> = [
    { host: '127.0.0.1:3001', 'sec-fetch-site': 'same-origin' },
    { host: '127.0.0.1:3001' },
    // Non-browser clients (curl) send no Sec-Fetch-Site at all.
    { host: '127.0.0.1:3001', 'sec-fetch-site': 'none' },
  ];
  for (const headers of cases) {
    const { res } = makeRes();
    let passed = false;
    originGuard(makeReq(headers, 'GET', '/api/sync/changes'), res, (() => {
      passed = true;
    }) as never);
    assert.equal(passed, true, `expected a pass for ${JSON.stringify(headers)}`);
  }
});

test('a mixed-case /API path is still guarded (routing must not be more lenient than the guard)', async () => {
  // Express routing defaults to case-insensitive, so `/API/...` used to reach
  // the routers while this guard — comparing `/api` case-sensitively — skipped
  // every check. `createApp` now enables `case sensitive routing`, and the guard
  // lowercases as well; assert the guard half so a future refactor cannot make
  // the two disagree again.
  for (const reqPath of ['/API/sync/changes', '/Api/dsh/start', '/API/chat']) {
    const { res, sent } = makeRes();
    let passed = false;
    originGuard(
      makeReq({ origin: 'https://evil.example', host: '127.0.0.1:3001' }, 'POST', reqPath),
      res,
      (() => {
        passed = true;
      }) as never
    );
    assert.equal(passed, false, `${reqPath} must not pass originGuard`);
    assert.equal(sent.status, 403, `${reqPath} must answer 403`);
  }
});

test('a mixed-case /API path is still treated as an API read', () => {
  const { res } = makeRes();
  let passed = false;
  originGuard(
    makeReq({ 'sec-fetch-site': 'cross-site', host: '127.0.0.1:3001' }, 'GET', '/API/sync/changes'),
    res,
    (() => {
      passed = true;
    }) as never
  );
  assert.equal(passed, false, 'a cross-site read of /API/... must be rejected too');
});

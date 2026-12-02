# HLabs 安全审查修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 v1.1 分支审查发现的 1 Critical + 6 High + 4 Medium + 4 Should-fix 问题，保持本地回环零摩擦。

**Architecture:** 远程访问需 Bearer token（agent 端点中间件）；workspaceRoot 白名单化（配置根 + pick-directory 登记）；originGuard 改为 Host 匹配；abort/SSE 写入链补全兜底；工具层敏感过滤与脚本白名单收紧；rate-limit 前置 + CSP 头。

**Tech Stack:** Node >=18 · Express 4 · ESM · `tsx --test`（node:test）· 无新依赖

## Global Constraints

- 测试运行器：`npm test`（= `tsx --test tests/*.test.ts`，node:test + `node:assert/strict`）
- 所有 fetch mock 用 `globalThis.fetch` 替换模式（参考 tests/openai-compatible.test.ts 的 `mockFetchQueue`）
- 本地回环（127.0.0.1 / ::1 / ::ffff:127.0.0.1）永不要求 token
- 不新增 npm 依赖；代码风格跟随 eslint/prettier（`npm run lint`、`npm run format:check` 必须通过）
- 所有新消息文案沿用现有中文风格
- 每任务结束跑 `npm run typecheck && npm run lint && npm test`（可只跑受影响测试文件加速，最终 Task 8 全量）

---

### Task 0: 提交前 housekeeping（未跟踪文件入索引）

**Files:**
- Modify: 无（git index 操作）

**Interfaces:** 无

- [ ] **Step 1: 把构建依赖的两个未跟踪文件加入 git 索引**

```bash
cd 仓库根目录
git add src/utils/rate-limit.ts tests/openai-compatible.test.ts
```

- [ ] **Step 2: 验证索引状态**

```bash
git status --short
```

Expected: 两个文件从 `??` 变为 `A `（其余 `M` 不变）。**不 commit。**

---

### Task 1: agent-auth 远程鉴权中间件

**Files:**
- Create: `src/utils/agent-auth.ts`
- Create: `tests/agent-auth.test.ts`
- Modify: `src/server.ts`（启动时打印 token）

**Interfaces:**
- Consumes: 无
- Produces: `agentAuth(req, res, next)` — express 中间件；`getAgentRemoteToken(): string` — 供 server.ts 日志与测试使用

- [ ] **Step 1: 写失败测试** — Create `tests/agent-auth.test.ts`

```ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { agentAuth, getAgentRemoteToken } from '../src/utils/agent-auth.js';

function makeApp(remoteIp: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as { socket: { remoteAddress?: string } }).socket.remoteAddress = remoteIp;
    next();
  });
  app.use(agentAuth);
  app.get('/', (_req, res) => res.json({ ok: true }));
  return app;
}

async function withServer(remoteIp: string, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = makeApp(remoteIp).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('loopback requests pass without a token', async () => {
  await withServer('127.0.0.1', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
  });
});

test('non-loopback requests are rejected without a token', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  });
});

test('non-loopback requests pass with the correct bearer token', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Authorization: `Bearer ${getAgentRemoteToken()}` },
    });
    assert.equal(res.status, 200);
  });
});

test('non-loopback requests are rejected with a wrong token', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(res.status, 401);
  });
});

test('non-loopback requests are rejected with a malformed auth header', async () => {
  await withServer('192.168.1.5', async (baseUrl) => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Authorization: 'Basic abc' },
    });
    assert.equal(res.status, 401);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test tests/agent-auth.test.ts`
Expected: FAIL — `Cannot find module '../src/utils/agent-auth.js'`

- [ ] **Step 3: 实现中间件** — Create `src/utils/agent-auth.ts`

```ts
import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';

const LOCALHOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function resolveToken(): string {
  const env = (process.env.HLABS_AGENT_TOKEN || '').trim();
  if (env.length >= 16) return env;
  return crypto.randomBytes(24).toString('hex');
}

const agentToken = resolveToken();

/** The agent remote-access token (HLABS_AGENT_TOKEN or a startup random). */
export function getAgentRemoteToken(): string {
  return agentToken;
}

/**
 * Agent-endpoint auth: loopback requests pass (local-first), anything else
 * must present the bearer token. Timing-safe comparison, no token oracles.
 */
export function agentAuth(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  if (LOCALHOSTS.has(ip)) {
    next();
    return;
  }
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const supplied = match?.[1]?.trim() ?? '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(agentToken);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}
```

- [ ] **Step 4: 挂载到 agent 路由** — Modify `src/routes/agent.ts`

在第 9 行 import 区新增：

```ts
import { agentAuth } from '../utils/agent-auth.js';
```

在 `export const agentRouter = Router();`（第 21 行）后新增：

```ts
// Remote (non-loopback) callers need the bearer token; local stays frictionless.
agentRouter.use(agentAuth);
```

- [ ] **Step 5: server 启动日志** — Modify `src/server.ts`

```ts
import { createApp } from './app.js';
import { config, isProviderConfigured } from './config.js';
import { getAgentRemoteToken } from './utils/agent-auth.js';
import { log } from './utils/logger.js';
```

在 listen 回调（第 16-28 行）的 `if (!loopbackHosts.has(config.host))` 块内：

```ts
if (!loopbackHosts.has(config.host)) {
  log.warn('server is reachable beyond this machine; agent endpoints require a bearer token');
  log.info(`HLabs agent remote token: ${getAgentRemoteToken()}`);
}
```

- [ ] **Step 6: 运行确认通过**

Run: `npm test tests/agent-auth.test.ts`
Expected: PASS（6/6）

- [ ] **Step 7: 提交**

```bash
git add src/utils/agent-auth.ts tests/agent-auth.test.ts src/routes/agent.ts src/server.ts
git commit -m "fix(security): agent 端点非回环请求要求 Bearer token"
```

---

### Task 2: workspaceRoot 白名单

**Files:**
- Modify: `src/config.ts`（新增 `agent.allowedRoots`）
- Modify: `src/routes/agent.ts`（`resolveWorkspaceRoot` 白名单 + pick-directory 登记）
- Test: `tests/app.test.ts`

**Interfaces:**
- Consumes: `config.agent.allowedRoots: string[]`
- Produces: `registerPickedRoot(dir: string): Promise<boolean>`（导出，pick-directory 处理器与测试共用）

- [ ] **Step 1: 写失败测试** — 在 `tests/app.test.ts` 的 agent 测试区追加

```ts
test('agent chat refuses an existing directory outside the workspace allowlist', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        workspaceRoot: process.cwd() === '/' ? '/tmp' : '/', // 根目录必然不在白名单
        model: 'm',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
      }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /不在允许列表/);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test tests/app.test.ts`
Expected: FAIL — 该请求当前会通过（200），断言 400 失败

- [ ] **Step 3: 实现** — Modify `src/config.ts`

接口（第 33-37 行）新增字段：

```ts
agent: {
  enabled: boolean;
  /** Default workspace root; requests may override with a validated path. */
  workspaceRoot: string;
  /** Extra client-selectable roots (HLABS_ALLOWED_ROOTS, ':'-separated). */
  allowedRoots: string[];
};
```

buildConfig（第 84-87 行）改为：

```ts
agent: {
  enabled: parseBool(env('HLABS_WORK_AGENT_ENABLED'), true),
  workspaceRoot: env('HLABS_WORKSPACE_ROOT') || process.cwd(),
  allowedRoots: env('HLABS_ALLOWED_ROOTS')
    .split(':')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && path.isAbsolute(s)),
},
```

（config.ts 已 import path，无需新增。）

- [ ] **Step 4: 实现** — Modify `src/routes/agent.ts`

`resolveWorkspaceRoot`（第 36-50 行）整体替换为：

```ts
/** Roots chosen through the native folder picker — server-endorsed for agent runs. */
const pickedRoots = new Set<string>();

/** Register a directory chosen via the native picker (also a test hook). */
export async function registerPickedRoot(dir: string): Promise<boolean> {
  try {
    pickedRoots.add(await fs.realpath(dir));
    return true;
  } catch {
    return false;
  }
}

/** Validate a client-supplied workspace root against the allowlist. */
async function resolveWorkspaceRoot(
  requested: unknown
): Promise<{ root: string } | { error: string }> {
  const raw = requested === undefined ? config.agent.workspaceRoot : requested;
  if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.length > 1_000) {
    return { error: 'workspaceRoot must be an existing absolute directory path' };
  }
  try {
    const resolved = path.resolve(raw);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      return { error: 'workspaceRoot must be an existing absolute directory path' };
    }
    // Canonicalize so symlink roots match tool realpath boundary checks.
    const real = await fs.realpath(resolved);
    const allowed = new Set([
      await fs.realpath(config.agent.workspaceRoot),
      ...config.agent.allowedRoots,
      ...pickedRoots,
    ]);
    if (!allowed.has(real)) {
      return { error: 'workspaceRoot 不在允许列表（请使用项目目录选择器选择）' };
    }
    return { root: real };
  } catch {
    return { error: 'workspaceRoot must be an existing absolute directory path' };
  }
}
```

chat 路由（第 69-73 行）改为：

```ts
const workspace = await resolveWorkspaceRoot(body.workspaceRoot);
if (!('root' in workspace)) {
  res.status(400).json({ error: workspace.error });
  return;
}
const workspaceRoot = workspace.root;
```

pick-directory 处理器（第 240-246 行）成功后登记：

```ts
const chosen = path.resolve(result.stdout.trim());
const stat = await fs.stat(chosen);
if (!stat.isDirectory()) {
  res.json({ ok: false, error: '所选路径不是目录' });
  return;
}
await registerPickedRoot(chosen);
res.json({ ok: true, path: chosen });
```

- [ ] **Step 5: 补充通过路径测试** — 在 `tests/app.test.ts` 追加

```ts
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
// 顶部 import 区追加（与既有 import 风格一致）

test('agent chat accepts the default workspace root', async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        workspaceRoot: config.agent.workspaceRoot, // 默认根（.env 可覆盖）
        model: 'm',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
      }),
    });
    // 默认根在白名单内 → 通过校验进入运行（无 provider → SSE error，200）
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
  });
});

test('agent chat accepts a root registered via registerPickedRoot', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-picked-'));
  await registerPickedRoot(dir);
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        workspaceRoot: dir,
        model: 'm',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
      }),
    });
    assert.equal(response.status, 200);
  });
});
```

注意：现有测试「chat accepts agent-style assistant messages…」断言原错误消息 `workspaceRoot must be an existing absolute directory path`，本任务保持该消息不变，无需修改。

- [ ] **Step 6: 运行确认通过**

Run: `npm test tests/app.test.ts`
Expected: PASS（含既有测试）

- [ ] **Step 7: 提交**

```bash
git add src/config.ts src/routes/agent.ts tests/app.test.ts
git commit -m "fix(security): workspaceRoot 白名单化，移除客户端任意绝对路径"
```

---

### Task 3: originGuard 改为 Host 匹配

**Files:**
- Modify: `src/app.ts`
- Test: `tests/app.test.ts`

**Interfaces:** 无（内部函数）

- [ ] **Step 1: 写失败测试** — 在 `tests/app.test.ts` 追加

```ts
test('origin guard rejects foreign origins and port mismatches but allows the matching host', async () => {
  await withApp(async (baseUrl) => {
    const { port } = new URL(baseUrl);
    const raw = (origin: string) =>
      new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/title',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Host: `127.0.0.1:${port}`,
              ...(origin ? { Origin: origin } : {}),
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode || 0);
          }
        );
        request.on('error', reject);
        request.end('{}');
      });

    assert.equal(await raw('http://evil.example'), 403);
    assert.equal(await raw(`http://127.0.0.1:${Number(port) + 1}`), 403);
    assert.equal(await raw(`http://127.0.0.1:${port}`), 400); // 到达处理器（title 空消息）
    assert.equal(await raw(''), 400); // 无 Origin（curl 风格）放行
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test tests/app.test.ts`
Expected: FAIL — 第 3 个断言（同端口 Origin 当前会 403，因 `localApiOrigins()` 端口集合不含临时端口）

- [ ] **Step 3: 实现** — Modify `src/app.ts`

删除 `localApiOrigins()`（第 36-43 行），`originGuard`（第 49-80 行）替换为：

```ts
/**
 * Whether a mutating /api/* browser request carries a matching Origin.
 * The Origin's host must equal the request Host header (hostGuard already
 * validated Host), so loopback, LAN-IP and custom-host deployments all work
 * while foreign pages stay blocked. Missing both Origin and Referer is
 * allowed (curl / non-browser).
 */
function originAllowed(req: express.Request): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
  let source = origin;
  if (!source && referer) {
    try {
      source = new URL(referer).origin;
    } catch {
      return false;
    }
  }
  if (!source) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    return new URL(source).host === host;
  } catch {
    return false;
  }
}

/**
 * For mutating /api/* requests from browsers, require Origin/Referer to match
 * the request Host. Missing both headers is allowed (curl / non-browser).
 */
function originGuard(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  if (!req.path.startsWith('/api')) {
    next();
    return;
  }
  if (originAllowed(req)) {
    next();
    return;
  }
  res.status(403).json({ error: 'Forbidden origin' });
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npm test tests/app.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/app.ts tests/app.test.ts
git commit -m "fix(security): originGuard 按 Host 匹配，修复远程访问 403"
```

---

### Task 4: abort 链（流读取阶段）+ sse 写入兜底

**Files:**
- Modify: `src/providers/openai-compatible.ts`（`chatStream` watchdog + `sleep` clearTimeout）
- Modify: `src/utils/sse.ts`（`sendEvent` 写失败兜底）
- Test: `tests/openai-compatible.test.ts`、Create `tests/sse.test.ts`

**Interfaces:**
- Consumes: 现有 `ChatApiError`、`STREAM_TIMEOUT_MS`
- Produces: 无新导出；`chatStream` 行为：abort/超时期间 reject

- [ ] **Step 1: 写失败测试** — 追加到 `tests/openai-compatible.test.ts`

```ts
test('chatComplete rejects promptly when aborted during retry backoff', async () => {
  const controller = new AbortController();
  const queue = mockFetchQueue([
    new Response('slow down', { status: 429, headers: { 'Retry-After': '30' } }),
  ]);
  try {
    const promise = chatComplete([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('stop waiting')), 30);
    await assert.rejects(promise, /stop waiting/);
  } finally {
    queue.restore();
  }
});

test('chatStream rejects promptly when aborted mid-stream', { timeout: 2_000 }, async () => {
  const controller = new AbortController();
  const open = new ReadableStream({
    start() {
      // never enqueue, never close — the stream stays open until cancelled
    },
  });
  const queue = mockFetchQueue([new Response(open, { status: 200 })]);
  try {
    const promise = chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('stop reading')), 30);
    await assert.rejects(promise, /stop reading/);
  } finally {
    queue.restore();
  }
});
```

- [ ] **Step 2: 写失败测试（sse）** — Create `tests/sse.test.ts`

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { initSSE } from '../src/utils/sse.js';

function makeBrokenRes() {
  return {
    writableEnded: false,
    setHeader() {},
    flushHeaders() {},
    write() {
      throw new Error('write EPIPE');
    },
    on() {},
  };
}

test('sendEvent swallows write errors after the client disconnects', () => {
  const res = makeBrokenRes() as never;
  const send = initSSE(res as never);
  assert.doesNotThrow(() => send('agent_delta', { token: 'x' }));
  assert.doesNotThrow(() => send('tool_result', { status: 'ok' }));
});
```

- [ ] **Step 3: 运行确认失败**

Run: `npm test tests/openai-compatible.test.ts tests/sse.test.ts`
Expected: FAIL — chatStream 中流 abort 测试超时（当前读循环不响应 abort，2s 超时触发）；sse 测试 FAIL（sendEvent 抛错）。backoff abort 测试在修复前即通过（既有行为正确，仅缺 clearTimeout），作为回归护栏。

- [ ] **Step 4: 实现 `sleep` clearTimeout** — Modify `src/providers/openai-compatible.ts`（第 122-136 行）

```ts
/** Wait for `ms`, rejecting early when the request is aborted. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(signal?.reason ?? new Error('Request aborted'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
```

- [ ] **Step 5: 实现 `chatStream` 流阶段 watchdog + abort** — Modify `src/providers/openai-compatible.ts`（第 274-302 行）

```ts
  const reader = response.body?.getReader();
  if (!reader) throw new ChatApiError('No response body stream');

  const decoder = new TextDecoder();
  const parser = new SSEDataParser();
  const assembler = new ChatStreamAssembler({
    onDelta: options.onDelta,
    onReasoning: options.onReasoning,
  });

  // The initial fetch timeout ends once headers arrive; the body phase needs
  // its own watchdog and abort wiring so a stalled or cancelled stream cannot
  // hang the agent loop forever.
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const stopReading = () => {
    void reader.cancel().catch(() => {});
  };
  const onAbort = () => stopReading();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const armWatchdog = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      timedOut = true;
      stopReading();
    }, STREAM_TIMEOUT_MS);
  };
  armWatchdog();

  try {
    while (!assembler.done) {
      const { done, value } = await reader.read();
      if (done) break;
      armWatchdog();
      for (const payload of parser.push(decoder.decode(value, { stream: true }))) {
        assembler.consume(payload);
        if (assembler.done) break;
      }
    }
    if (!assembler.done) {
      for (const payload of parser.push(decoder.decode())) assembler.consume(payload);
      for (const payload of parser.flush()) assembler.consume(payload);
    }
  } finally {
    if (watchdog) clearTimeout(watchdog);
    options.signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  if (timedOut) throw new ChatApiError('Chat stream timed out');
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw new Error(reason instanceof Error ? reason.message : 'Request aborted');
  }

  return assembler.result();
```

- [ ] **Step 6: 实现 sse 写入兜底** — Modify `src/utils/sse.ts`（第 24-27 行）

```ts
  return (event: string, data: unknown) => {
    if (res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Socket already gone — the close listener aborts the run; nothing to do.
    }
  };
```

- [ ] **Step 7: 运行确认通过**

Run: `npm test tests/openai-compatible.test.ts tests/sse.test.ts tests/agent-engine.test.ts`
Expected: PASS（agent-engine 依赖 chatStream 的 mock 流，需确认不回归）

- [ ] **Step 8: 提交**

```bash
git add src/providers/openai-compatible.ts src/utils/sse.ts tests/openai-compatible.test.ts tests/sse.test.ts
git commit -m "fix: abort 链补全流读取阶段，sse 断开写入兜底"
```

---

### Task 5: 工具层 — git_diff 敏感过滤 / search 敏感跳过 / 脚本白名单

**Files:**
- Modify: `src/agent/tools/git.ts`
- Modify: `src/agent/tools/fs.ts`
- Modify: `src/agent/tools/script.ts`
- Test: `tests/agent-tools.test.ts`

**Interfaces:**
- Produces: `filterSensitiveDiff(output: string): string`（git.ts 导出）

- [ ] **Step 1: 写失败测试** — 追加到 `tests/agent-tools.test.ts`

```ts
import { filterSensitiveDiff } from '../src/agent/tools/git.js';
// 顶部 import 区追加（与既有 import 合并）

test('filterSensitiveDiff drops diff sections for sensitive paths', () => {
  const diff = [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 111..222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '+export const x = 1;',
    'diff --git a/.env b/.env',
    'index 333..444 100644',
    '--- a/.env',
    '+++ b/.env',
    '+API_KEY=secret',
  ].join('\n');
  const filtered = filterSensitiveDiff(diff);
  assert.ok(filtered.includes('src/app.ts'));
  assert.ok(!filtered.includes('.env'));
  assert.ok(!filtered.includes('API_KEY'));
});

test('run_project_script enforces the whitelist even in full mode', async () => {
  const tool = getAgentTools().find((t) => t.definition.function.name === 'run_project_script')!;
  const result = await tool.execute(
    { script: 'evil' },
    { workspaceRoot: process.cwd(), signal: undefined, permissionMode: 'full' } as never
  );
  assert.match(result, /不允许运行 "evil"/);
});

test('search_text skips sensitive files like .env', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-search-'));
  await writeFile(path.join(root, 'note.txt'), 'secret word here');
  await writeFile(path.join(root, '.env'), 'secret word here');
  try {
    const tool = getAgentTools().find((t) => t.definition.function.name === 'search_text')!;
    const result = await tool.execute(
      { pattern: 'secret word' },
      { workspaceRoot: root, signal: undefined, permissionMode: 'full' } as never
    );
    assert.ok(result.includes('note.txt'));
    assert.ok(!result.includes('.env'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test tests/agent-tools.test.ts`
Expected: FAIL — `filterSensitiveDiff` 未定义；full 模式 `evil` 被放行（会真的跑 npm run evil，注意：失败表现为报错但非白名单文案）；`.env` 出现在搜索结果

- [ ] **Step 3: 实现 git_diff 过滤** — Modify `src/agent/tools/git.ts`

import 区新增（第 2-4 行附近）：

```ts
import { isSensitiveRelativePath } from '../permission.js';
```

新增导出函数（放在 `gitDiff` 之前）：

```ts
/**
 * Drop diff sections for sensitive paths (e.g. .env) so git_diff cannot leak
 * credentials. Sections are split at "diff --git " header lines; a section
 * whose target path is sensitive is removed wholesale.
 */
export function filterSensitiveDiff(output: string): string {
  const sections: string[][] = [];
  let current: string[] = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (current.length > 0) sections.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current);

  return sections
    .filter((section) => {
      const header = section[0] ?? '';
      // "diff --git a/old b/new" — the workspace-relative path is after "b/".
      const match = /^diff --git .* b\/(.+)$/.exec(header);
      if (!match) return true;
      return !isSensitiveRelativePath(match[1].replace(/^"|"$/g, '').replace(/\\/g, '/'));
    })
    .flat()
    .join('\n');
}
```

`gitDiff`（第 106-126 行）改为：

```ts
async function gitDiff(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const filePath = args.path ? String(args.path) : undefined;
  const cached = args.cached === true;

  if (filePath && isSensitiveRelativePath(filePath.replace(/\\/g, '/'))) {
    return `错误：不允许查看敏感文件的差异: ${filePath}`;
  }

  const cmdArgs = ['diff', '--no-color', '--no-ext-diff', '--no-renames'];
  if (cached) cmdArgs.splice(1, 0, '--cached');
  if (filePath) cmdArgs.push('--', filePath);

  const result = await git(cmdArgs, context);
  if (!result.ok) {
    return `Git diff 获取失败: ${result.stderr || result.error || `exit ${result.code}`}`;
  }
  const output = filterSensitiveDiff(result.stdout.trim());
  if (!output) return '没有差异';

  const lines = output.split('\n');
  if (lines.length > 200) {
    return `${lines.slice(0, 200).join('\n')}\n\n... (差异较大，仅显示前 200 行，共 ${lines.length} 行)`;
  }
  return `📊 差异:\n\`\`\`diff\n${output}\n\`\`\``;
}
```

- [ ] **Step 4: 实现 search 敏感跳过** — Modify `src/agent/tools/fs.ts`（`searchInDir`，第 176-196 行之间）

在 `if (!dirent.isFile()) continue;` 之后、`state.scanned++` 之前插入：

```ts
    const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
    if (isSensitiveRelativePath(rel)) continue;
```

（`isSensitiveRelativePath` 已 import，第 4 行。）

- [ ] **Step 5: 实现脚本白名单** — Modify `src/agent/tools/script.ts`（第 19-22 行）

```ts
  const scriptName = String(args.script ?? '').trim();
  if (!scriptName) return '请提供脚本名称（script 参数）';

  // Whitelist applies in every permission mode — full mode never bypasses it.
  if (!ALLOWED_SCRIPTS.has(scriptName)) {
    return `错误：不允许运行 "${scriptName}"。允许的脚本: ${[...ALLOWED_SCRIPTS].join(', ')}`;
  }
```

- [ ] **Step 6: 运行确认通过**

Run: `npm test tests/agent-tools.test.ts`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add src/agent/tools/git.ts src/agent/tools/fs.ts src/agent/tools/script.ts tests/agent-tools.test.ts
git commit -m "fix(security): git_diff 敏感段过滤、search 跳过敏感文件、脚本白名单全模式生效"
```

---

### Task 6: rate-limit 前置 + CSP + /stop token + providers/test 重定向

**Files:**
- Modify: `src/app.ts`
- Modify: `src/agent/engine.ts`（`stopSession` 加 token）
- Modify: `src/routes/agent.ts`（/stop 处理器）
- Modify: `src/routes/providers.ts`（fetch `redirect: 'manual'`）
- Test: `tests/app.test.ts`、`tests/agent-engine.test.ts`

**Interfaces:**
- Produces: `stopSession(taskId: string, decisionToken?: string): boolean`（engine 导出；token 缺省时仅按 taskId 停止——兼容内部调用，路由层强制要求 token）

- [ ] **Step 1: 写失败测试** — 追加到 `tests/app.test.ts`

```ts
test('agent stop requires a decisionToken', async () => {
  await withApp(async (baseUrl) => {
    const noToken = await fetch(`${baseUrl}/api/agent/nope/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noToken.status, 400);

    const response = await fetch(`${baseUrl}/api/agent/nope/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decisionToken: 'test-token-xx' }),
    });
    assert.equal(response.status, 404);
  });
});

test('serves security headers including CSP', async () => {
  await withApp(async (baseUrl) => {
    const res = await fetch(baseUrl);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  });
});

test('provider test endpoint never forwards credentials on redirects', async () => {
  let captured = false;
  const target = http.createServer((req, res) => {
    captured = true; // should never be reached after the fix
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const redirector = http.createServer((_req, res) => {
    const targetPort = (target.address() as AddressInfo).port;
    res.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/v1/chat/completions` });
    res.end();
  });
  await Promise.all([once(redirector, 'listening'), once(target, 'listening')]);
  const baseUrl = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
  try {
    await withApp(async (appBase) => {
      const response = await fetch(`${appBase}/api/providers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl, apiKey: 'secret-key-123' }),
      });
      const body = (await response.json()) as { success: boolean; error?: string };
      assert.equal(body.success, false);
      assert.match(body.error || '', /重定向/);
    });
  } finally {
    redirector.close();
    target.close();
  }
  assert.equal(captured, false); // 目标服务器从未被请求 → 凭据未被转发
});
```

追加到 `tests/agent-engine.test.ts`（import 行加 `stopSession`）：

```ts
test('stopSession requires the matching decisionToken', async () => {
  const counter = { calls: [] as Array<Record<string, unknown>> };
  const tool = makeCountingTool('writer', 'risky', counter);
  const events: CapturedEvent[] = [];
  let token = '';
  const restore = mockFetchQueue([toolCallResponse([{ id: 'c1', name: 'writer', args: {} }])]);
  try {
    const running = runAgentSession({
      messages: [{ role: 'user', content: '测试' }],
      tools: [tool],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        events.push({ event, data });
        if (event === 'agent_start') token = data.decisionToken as string;
      },
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const taskId = events.find((e) => e.event === 'agent_start')!.data.taskId as string;

    assert.equal(stopSession(taskId, 'wrong-token-xx'), false);
    assert.equal(activeSessionCount(), 1);
    assert.equal(stopSession(taskId, token), true);
    await running;
    assert.equal(activeSessionCount(), 0);
    assert.ok(events.some((e) => e.event === 'agent_stopped'));
  } finally {
    restore();
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test tests/app.test.ts tests/agent-engine.test.ts`
Expected: FAIL — /stop 无 token 仍 200；CSP 头缺失；`stopSession` 第二参不存在（类型/行为）

- [ ] **Step 3: 实现 engine.stopSession** — Modify `src/agent/engine.ts`（第 116-125 行）

```ts
/** Abort a running session (token must match) and cascade to children. */
export function stopSession(taskId: string, decisionToken?: string): boolean {
  const session = sessions.get(taskId);
  if (!session) return false;
  if (decisionToken && decisionToken !== session.decisionToken) return false;
  for (const childId of [...session.children]) {
    stopSession(childId, decisionToken);
  }
  session.controller.abort();
  return true;
}
```

- [ ] **Step 4: 实现 /stop 处理器** — Modify `src/routes/agent.ts`（第 178-194 行）

```ts
/** POST /api/agent/:taskId/stop — abort a running agent task server-side. */
agentRouter.post('/api/agent/:taskId/stop', (req, res) => {
  const { taskId } = req.params;

  // Validate taskId
  if (!taskId || typeof taskId !== 'string' || taskId.length === 0) {
    res.status(400).json({ error: 'taskId is required' });
    return;
  }

  const body = (req.body ?? {}) as { decisionToken?: string };
  if (typeof body.decisionToken !== 'string' || body.decisionToken.length < 8) {
    res.status(400).json({ error: 'decisionToken is required' });
    return;
  }

  const stopped = stopSession(taskId, body.decisionToken);
  if (!stopped) {
    res.status(404).json({ ok: false, taskId, status: 'not_found' });
    return;
  }
  res.json({ ok: true, taskId, status: 'stopped' });
});
```

- [ ] **Step 5: 实现 rate-limit 前置 + CSP** — Modify `src/app.ts`

`createApp` 内（原第 87-97 行，`express.json` 之前）顺序调整为：

```ts
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'"
    );
    next();
  });
  // Rate limit before body parsing so oversized payloads cannot bypass it.
  app.use('/api', rateLimit());
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
```

- [ ] **Step 6: 实现 providers/test 重定向防护** — Modify `src/routes/providers.ts`（第 64-66 行）

```ts
  const timeout = withTimeout(undefined, TEST_TIMEOUT_MS);
  try {
    // redirect: 'manual' — never follow 3xx, so Authorization / x-api-key
    // cannot be forwarded to a redirect target (307/308 would replay headers).
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: timeout.signal,
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      res.json({ success: false, error: `HTTP ${response.status}: 重定向不被允许` });
      return;
    }
    if (response.ok) {
      res.json({ success: true });
      return;
    }
    const text = await readErrorBody(response);
    res.json({ success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` });
  } catch (err) {
    res.json({ success: false, error: err instanceof Error ? err.message : '请求失败' });
  } finally {
    timeout.cleanup();
  }
```

- [ ] **Step 7: 运行确认通过**

Run: `npm test tests/app.test.ts tests/agent-engine.test.ts`
Expected: PASS（含重定向测试；修复前该测试因 307 转发 Authorization 而失败——目标服务器被请求、`captured === true`）

- [ ] **Step 8: 提交**

```bash
git add src/app.ts src/agent/engine.ts src/routes/agent.ts src/routes/providers.ts tests/app.test.ts tests/agent-engine.test.ts
git commit -m "fix(security): rate-limit 前置、CSP 头、/stop 校验 decisionToken、providers/test 禁重定向"
```

---

### Task 7: 前端 — 远程令牌 UI + Authorization 头 + 批量拒绝可见性

**Files:**
- Modify: `public/app.js`（设置弹窗 models 面板加令牌输入）
- Modify: `public/app-agent.js`（`agentHeaders` 助手 + 4 处 fetch + stop body + `updateToolResultInDOM` 补建行）
- Verify: `public/ui-agent.css`（如需要，令牌字段复用 `.settings-field` 通常无需新样式）

**Interfaces:**
- Produces: `agentHeaders(): Record<string, string>`（app-agent.js 模块内函数）
- Consumes: `localStorage['hlabs_agent_remote_token']`

- [ ] **Step 1: 实现令牌输入** — Modify `public/app.js`（`initSettingsPopover`）

models 面板（第 1067-1073 行）末尾、`</section>` 前追加：

```html
            <label class="settings-field" style="margin-top:14px"><span>远程访问令牌（可选）</span><input id="agent-remote-token" type="password" autocomplete="off" placeholder="非本机访问 Work Agent 时需要"></label>
```

`modal.querySelectorAll('.tone-option')...`（第 1091-1093 行）之后追加：

```js
    const remoteTokenInput = modal.querySelector('#agent-remote-token');
    remoteTokenInput.value = localStorage.getItem('hlabs_agent_remote_token') || '';
    remoteTokenInput.addEventListener('input', () => {
      localStorage.setItem('hlabs_agent_remote_token', remoteTokenInput.value.trim());
    });
```

- [ ] **Step 2: 实现 agentHeaders 助手** — Modify `public/app-agent.js`（放在 `escapeHtml` 定义附近，第 1795 行后）

```js
  // Remote agent access: bearer token required for non-loopback requests.
  const AGENT_TOKEN_KEY = 'hlabs_agent_remote_token';

  function agentHeaders() {
    const token = (localStorage.getItem(AGENT_TOKEN_KEY) || '').trim();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }
```

- [ ] **Step 3: 应用到 4 处 fetch**

- chat（约第 660-665 行）：`headers: { 'Content-Type': 'application/json' }` → `headers: agentHeaders()`
- decision（第 1616 行、第 1703 行附近）：同样替换为 `headers: agentHeaders()`
- stop（第 1816-1820 行）：

```js
  function stopAgent() {
    const taskId = agentState.taskId;
    if (taskId) {
      fetch(`/api/agent/${encodeURIComponent(taskId)}/stop`, {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({ decisionToken: agentState.decisionToken || '' }),
      }).catch(() => {});
    }
    ...
```

- pick-directory（第 1964 行附近）：`fetch('/api/agent/pick-directory', { method: 'POST' })` → `fetch('/api/agent/pick-directory', { method: 'POST', headers: agentHeaders() })`

- [ ] **Step 4: 实现批量拒绝可见性** — Modify `public/app-agent.js`（`updateToolResultInDOM`，第 1419 行附近）

```js
  function updateToolResultInDOM(data) {
    let line = document.getElementById(`tool-step-${data.toolCallId}`);
    if (!line) {
      // Late/out-of-order results (e.g. a rejected spawn batch that never
      // emitted tool_call): create the row so the outcome stays visible.
      addToolCallToTimelineInternal(data.toolName, data.args || {}, data.toolCallId);
      line = document.getElementById(`tool-step-${data.toolCallId}`);
    }
    if (!line) return;

    line.classList.remove('tool-line-running');
    ...（其余不变）
```

- [ ] **Step 5: 浏览器验证**

```bash
cd 仓库根目录 && npm run dev
```

浏览器（Playwright）验证清单：
1. 打开 `http://127.0.0.1:3001` → Work 模式设置弹窗「模型设置」页出现「远程访问令牌」输入框
2. 本地发送一条 agent 消息 → 正常 SSE 流式回复（无 401）
3. 在服务器设置 `HLABS_AGENT_TOKEN=testtoken`（或省略）时，本地操作不受影响

- [ ] **Step 6: 提交**

```bash
git add public/app.js public/app-agent.js
git commit -m "feat(ui): 远程访问令牌输入与 agent 请求鉴权头，批量拒绝可见"
```

---

### Task 8: 补测试（plan continue + spawn 批量拒绝事件）+ 全量验证

**Files:**
- Test: `tests/agent-engine.test.ts`

- [ ] **Step 1: 写测试** — 追加到 `tests/agent-engine.test.ts`

```ts
test('plan mode keeps executing later steps after a step fails', async () => {
  const events: CapturedEvent[] = [];
  const failingTool = defineTool({
    name: 'failing',
    description: 'always fails',
    risk: 'risky',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async () => {
      throw new Error('boom');
    },
  });
  const okCounter = { calls: [] as Array<Record<string, unknown>> };
  const okTool = makeCountingTool('oktool', 'routine', okCounter);
  const planJson = JSON.stringify([
    { step: 1, tool: 'failing', args: {} },
    { step: 2, tool: 'oktool', args: {} },
  ]);
  const restore = mockFetchQueue([textResponse('```json\n' + planJson + '\n```')]);
  let token = '';
  try {
    const running = runPlanSession({
      messages: [{ role: 'user', content: '计划' }],
      tools: [failingTool, okTool],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        events.push({ event, data });
        if (event === 'agent_start') token = data.decisionToken as string;
      },
    });
    await waitFor(() => events.some((e) => e.event === 'plan_proposed'));
    const taskId = events.find((e) => e.event === 'agent_start')!.data.taskId as string;
    submitDecision(taskId, { action: 'approve', decisionToken: token });
    await running;
  } finally {
    restore();
  }

  const failed = events.filter((e) => e.event === 'step_failed');
  const results = events.filter((e) => e.event === 'step_result');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.step, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0].data.step, 2);
  assert.ok(events.some((e) => e.event === 'agent_done'));
  assert.deepEqual(okCounter.calls, [{}]);
});

test('rejected spawn batch emits rejected tool_results for every call', async () => {
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string' } },
      required: ['task'],
    },
    execute: async () => JSON.stringify({ status: 'error', summary: 'unused' }),
  });
  const calls = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i}`,
    name: 'spawn_agent',
    args: { task: `task ${i}` },
  }));
  const restore = mockFetchQueue([toolCallResponse(calls), textResponse('ok')]);
  let token = '';
  try {
    const running = runAgentSession({
      messages: [{ role: 'user', content: 'spawn' }],
      tools: [spawnTool],
      permissionMode: 'auto',
      cluster: true,
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        events.push({ event, data });
        if (event === 'agent_start') token = data.decisionToken as string;
      },
    });
    await waitFor(() =>
      events.some((e) => e.event === 'approval_required' && e.data.type === 'spawn_confirm')
    );
    const taskId = events.find((e) => e.event === 'agent_start')!.data.taskId as string;
    const batchId = events.find((e) => e.event === 'approval_required')!.data.toolCallId as string;
    submitDecision(taskId, { action: 'reject', decisionToken: token, toolCallId: batchId });
    await running;
  } finally {
    restore();
  }

  const rejected = events.filter((e) => e.event === 'tool_result' && e.data.rejected);
  assert.equal(rejected.length, 5);
  assert.ok(events.some((e) => e.event === 'agent_done'));
});
```

（import 行更新为：`import { activeSessionCount, runAgentSession, runPlanSession, stopSession, submitDecision } from '../src/agent/engine.js';`）

- [ ] **Step 2: 运行确认通过**

Run: `npm test tests/agent-engine.test.ts`
Expected: PASS

- [ ] **Step 3: 提交**

```bash
git add tests/agent-engine.test.ts
git commit -m "test: plan 失败继续执行、spawn 批量拒绝事件覆盖"
```

- [ ] **Step 4: 全量验证**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

Expected: 全部通过；`npm run build` 产出 dist/ 无报错

- [ ] **Step 5: 检查遗漏项**

- 确认 `git status` 无未跟踪的源码文件（`docs/` 与 `.reasonix/` 除外）
- `npm run format:check` 通过（如不通过：`npm run format` 后重跑验证）
- 核对报告 Should-fix ①（已 git add）③（Task 7 Step 4）④（本任务）均已落地

- [ ] **Step 6: 提交剩余 + 汇总**

```bash
git add -A
git status --short
```

将最终提交留给用户确认（展示 `git status` 与 `git log --oneline -8` 后征询是否 push/合并）。

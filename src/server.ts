import { createApp, isAllowedHost } from './app.js';
import { config, isProviderConfigured } from './config.js';
import { setGlobalDispatcher, Agent } from 'undici';
import { getAgentRemoteToken, isAgentAuthorized } from './utils/agent-auth.js';
import { getDshInternalUrl, getDshStatus, startDshServer, stopDshServer } from './services/dsh.js';
import { flushSyncStore } from './services/sync-store.js';
import { log } from './utils/logger.js';
import { proxyWsUpgrade } from './utils/ws-proxy.js';
import type { Socket } from 'node:net';

// Upstream LLM/gateway calls are bursty and long-lived: keep connections warm
// well past Node's 4s default so the natural pause between a user's turns
// doesn't pay a fresh TCP+TLS handshake, with a per-origin connection bound.
setGlobalDispatcher(
  new Agent({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 600_000, connections: 128 })
);

const envToken = (process.env.HLABS_AGENT_TOKEN || '').trim();
if (envToken && envToken.length < 16) {
  log.error(
    `HLABS_AGENT_TOKEN must be at least 16 characters (got ${envToken.length}); refusing to start`
  );
  process.exit(1);
}

// A failed createApp() used to surface as a bare unhandled exception, which the
// desktop shell could only report as "the app did nothing" — the user double
// clicks the icon and no window, no log, no explanation appears. Name the phase
// and exit non-zero so the supervisor has something to show.
let app: ReturnType<typeof createApp>;
try {
  app = createApp();
} catch (err) {
  log.error(
    `failed to assemble the HTTP app: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
  );
  process.exit(1);
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const allowRemote = process.env.HLABS_ALLOW_REMOTE === '1';
if (!loopbackHosts.has(config.host) && !allowRemote) {
  log.error(
    `refusing to bind non-loopback host "${config.host}" without HLABS_ALLOW_REMOTE=1 (local-first app has no auth)`
  );
  process.exit(1);
}

const server = app.listen(config.port, config.host, () => {
  log.info(`HLabs v${config.version} running at http://${config.host}:${config.port}`);
  if (!loopbackHosts.has(config.host)) {
    log.warn('server is reachable beyond this machine; agent endpoints require a bearer token');
    const token = getAgentRemoteToken();
    log.info(`HLabs agent remote token: ${token ? 'set' : 'unset'} (${token.length} chars)`);
  }
  if (allowRemote && process.env.HLABS_TRUST_LOOPBACK === '1') {
    log.warn(
      'HLABS_ALLOW_REMOTE=1 with HLABS_TRUST_LOOPBACK=1: tightened automatically — requests forwarded by a reverse proxy (X-Forwarded-For/X-Real-IP) still require the bearer token'
    );
  }
  log.info(
    `default provider: ${isProviderConfigured(config.defaultProvider) ? config.defaultProvider.model : 'not configured (frontend custom providers only)'}`
  );
  log.info(`web search: ${config.tavilyApiKey ? 'configured' : 'not configured'}`);
  if (config.agent.dsh.disabled || !config.agent.codeModeEnabled) {
    log.info('code mode (embedded DeepSeek Harness): disabled');
  } else {
    log.info('code mode (embedded DeepSeek Harness): eager (branch /harness)');
    startDshServer();
  }
});

// Inbound timeouts. Node's defaults are too loose for a local-first app
// (headers 60s, request 300s, keep-alive 5s), which lets a slow client hold
// resources for minutes. `server.timeout` is deliberately left disabled: an SSE
// reply that legitimately produces no bytes while the model thinks would
// otherwise be cut off mid-stream.
server.headersTimeout = 15_000;
server.requestTimeout = 60_000; // receiving the request only — not the response
server.keepAliveTimeout = 65_000; // must exceed headersTimeout for reuse

// Without a listener, a failed listen (port taken, permission denied) is an
// unhandled 'error' event: Node prints a stack and exits, and the desktop shell
// sees only "the server stopped". Say what actually went wrong, and exit
// non-zero so the supervisor can surface it instead of silently retrying.
//
// A `net.Server` also emits 'error' AFTER it is listening (accept failures such
// as EMFILE). Those are not a failed listen: exiting here would report "server
// failed to listen" for a running server and drop the sync store's tail on the
// way out (the uncaughtException path below flushes first; this one did not).
server.on('error', (err: NodeJS.ErrnoException) => {
  if (server.listening) {
    log.error(`server accept error: ${err.code || ''} ${err.message}`.trim());
    return;
  }
  const detail =
    err.code === 'EADDRINUSE'
      ? `port ${config.port} on ${config.host} is already in use — another HLabs instance or app is bound to it`
      : err.code === 'EACCES'
        ? `not allowed to bind ${config.host}:${config.port} (privileged port or sandbox restriction)`
        : err.message;
  log.error(`server failed to listen: ${detail}`);
  try {
    flushSyncStore();
  } catch {
    // nothing to flush is not a reason to skip the exit
  }
  process.exit(1);
});

// WebSocket upgrade透传至 Harness（同源分支下 Harness 的 WS 也走 /harness）
// 与 HTTP 中间件栈同策略：Host 守卫 + Origin==Host + Bearer 鉴权，缺一即 destroy。
server.on('upgrade', (req, socket, head) => {
  const url = req.url || '';
  const hostHeader = String(req.headers.host || '');
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const referer = (req.headers.referer || req.headers.referrer) as string | undefined;
  const isHarness =
    /^\/harness(?=\/|$)/.test(url) ||
    // Harness 的所有 WS 端点都在 /api/ 下(如 remote.mux),且浏览器对 WS
    // 升级请求不携带 Referer——HLabs 自身没有任何 WS 端点,一律透传
    url.startsWith('/api/') ||
    (typeof referer === 'string' && referer.includes('/harness'));
  if (!isHarness) {
    log.warn(
      `[ws-proxy] rejected non-harness upgrade: ${url} referer=${referer ?? '-'} origin=${origin || '-'}`
    );
    socket.destroy();
    return;
  }
  // Host 必须存在且在白名单内（DNS-rebinding 守卫；与 HTTP 侧 HostGuard
  // 同一判定——rebinding 场景 Origin 天然等于 Host，仅靠 Origin 校验拦不住）。
  if (!hostHeader || !isAllowedHost(hostHeader)) {
    log.warn(`[ws-proxy] rejected upgrade with disallowed Host: ${url} host=${hostHeader}`);
    socket.destroy();
    return;
  }
  // 浏览器 WS 必带 Origin：必须与 Host 一致，否则为跨站劫持。
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== hostHeader) {
        log.warn(
          `[ws-proxy] rejected cross-site WS: origin=${origin} host=${hostHeader} url=${url}`
        );
        socket.destroy();
        return;
      }
    } catch {
      log.warn(`[ws-proxy] rejected malformed Origin: ${origin}`);
      socket.destroy();
      return;
    }
  }
  // Bearer 鉴权：与 /api 一致（loopback 免，远端/转发必须带 token）。
  const authorized = isAgentAuthorized({
    headers: req.headers as unknown as Record<string, unknown>,
    socket: req.socket as unknown as { remoteAddress?: string },
  });
  if (!authorized) {
    log.warn(`[ws-proxy] rejected unauthorized WS upgrade: ${url} origin=${origin || '-'}`);
    socket.destroy();
    return;
  }
  const status = getDshStatus();
  const internal = getDshInternalUrl();
  if (!internal || status.state !== 'ready') {
    log.warn(`[ws-proxy] upgrade for ${url} rejected: harness state=${status.state}`);
    socket.destroy();
    return;
  }
  proxyWsUpgrade(req, socket, head, {
    internalUrl: internal,
    publicHost: config.host,
    publicPort: config.port,
  });
});

let shuttingDown = false;
const openSockets = new Set<Socket>();
server.on('connection', (socket) => {
  openSockets.add(socket);
  socket.on('close', () => openSockets.delete(socket));
});
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`received ${signal}, shutting down`);
  stopDshServer();
  flushSyncStore();
  server.close(() => process.exit(0));
  // Give SSE/proxy streams a chance to abort via res close, then destroy
  // lingering sockets so inflight LLM billing doesn't continue.
  setTimeout(() => {
    for (const socket of openSockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }, 3_000).unref();
  // Open SSE streams can hold the server; force-exit after a grace period.
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection', reason);
});
// 同步代码里逃逸的异常意味着进程状态不可信（SSE/账单/落盘都可能带病继续），
// 直接 fail-fast 让外部探活/重启机制接管，而不是静默跑在半损坏状态。
process.on('uncaughtException', (err) => {
  log.error('uncaught exception, exiting', err);
  try {
    stopDshServer();
    flushSyncStore();
  } catch {
    // shutdown best-effort — exiting is the point
  }
  process.exit(1);
});

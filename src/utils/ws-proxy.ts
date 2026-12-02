import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { log } from './logger.js';

export interface WsProxyOptions {
  /** Internal upstream base URL, e.g. http://127.0.0.1:50087. */
  internalUrl: string;
  /** Public host:port written into the forwarded Host header (trusted-host checks). */
  publicHost: string;
  publicPort: number;
}

/** An upstream that accepts the connect but never answers the upgrade must
 *  not hold the browser socket forever (upgrade bypasses express timeouts). */
const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * Bridge a WebSocket upgrade from the public server to the internal upstream.
 *
 * The upstream must see `Connection: Upgrade` — a node:http server only emits
 * its 'upgrade' event when that header is present, so dropping it (as generic
 * header pass-throughs tend to do) turns the handshake into a plain GET the
 * browser reads as a dead connection.
 */
export function proxyWsUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: WsProxyOptions
): void {
  // node:http removes its own temporary 'error' listener from the socket right
  // before it emits 'upgrade', and the handshake below may take up to
  // HANDSHAKE_TIMEOUT_MS. Without a listener, a client reset inside that window
  // raises an unhandled 'error' → uncaughtException → process exit, so closing a
  // tab mid-handshake could take the whole server down. Destroy-only is enough:
  // the real bridge handlers are attached once the upstream answers 101.
  socket.on('error', () => socket.destroy());

  const startedAt = Date.now();
  let target: URL;
  try {
    target = new URL(opts.internalUrl);
  } catch {
    socket.destroy();
    return;
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (k === 'host' || k === 'connection') continue;
    if (typeof v === 'string') headers[k] = v;
    else if (Array.isArray(v)) headers[k] = v.join(', ');
  }
  headers.connection = req.headers.connection || 'Upgrade';
  // Forward the browser's Host verbatim, exactly as the HTTP proxy does
  // (app.ts:278). The harness's /api fence requires Origin === Host, and the
  // browser's Origin carries the authority the user actually typed; overriding
  // Host with the bind address turned every upgrade into a 403 whenever HOST was
  // not 127.0.0.1 (e.g. 0.0.0.0). server.ts already allowlisted this Host.
  const publicAuthority = req.headers.host || `${opts.publicHost}:${opts.publicPort}`;
  headers.host = publicAuthority;

  const lib = target.protocol === 'https:' ? https : http;
  // 同源分支把 Harness 挂在 /harness 下，上游不认识该前缀。断言边界避免
  // /harnessXYZ 这类无关路径被误剥成 /XYZ。
  const targetPath = (req.url || '/').replace(/^\/harness(?=\/|$)/, '') || '/';
  const proxyReq = lib.request({
    hostname: target.hostname,
    port: target.port,
    path: targetPath,
    method: req.method,
    headers,
  });
  const handshakeTimer = setTimeout(() => {
    log.warn(`[ws-proxy] ${targetPath} handshake timed out after ${Date.now() - startedAt}ms`);
    socket.destroy();
    proxyReq.destroy();
  }, HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref();
  const disarm = () => clearTimeout(handshakeTimer);

  /**
   * Run an upgrade callback so a throw can never escape into the process.
   *
   * These run inside `lib.request(...)` socket callbacks, i.e. outside Express'
   * error handling. An exception there reaches the `uncaughtException` handler in
   * server.ts, which exits the process — so a malformed upstream handshake
   * response or a write to an already-destroyed socket would take down the whole
   * local server instead of failing this one upgrade.
   */
  const guard =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args);
      } catch (err) {
        log.warn(`[ws-proxy] ${targetPath} callback failed`, err);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        try {
          proxyReq.destroy();
        } catch {
          // ignore
        }
      }
    };

  proxyReq.on(
    'upgrade',
    guard((upgradeRes: IncomingMessage, upstream: Duplex, upstreamHead: Buffer) => {
      disarm();
      log.debug(
        `[ws-proxy] ${targetPath} upgraded in ${Date.now() - startedAt}ms (upstream ${target.port})`
      );
      socket.write('HTTP/1.1 101 Switching Protocols\r\n');
      for (const [k, v] of Object.entries(upgradeRes.headers)) {
        const lk = k.toLowerCase();
        if (lk === 'location' && typeof v === 'string') {
          try {
            const loc = new URL(v);
            if (loc.hostname === target.hostname && String(loc.port) === String(target.port)) {
              const rewritten = `http://${publicAuthority}/harness${loc.pathname}${loc.search}${loc.hash}`;
              socket.write(`${k}: ${rewritten}\r\n`);
              continue;
            }
          } catch {
            // 透传原值
          }
        }
        if (v) socket.write(`${k}: ${v}\r\n`);
      }
      socket.write('\r\n');
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      const kill = () => {
        socket.destroy();
        upstream.destroy();
      };
      socket.on('error', kill);
      upstream.on('error', kill);
      socket.on('close', kill);
      upstream.on('close', kill);
    })
  );

  // Upstream answered without upgrading (e.g. 404 while it restarts): the
  // handshake is dead either way — release the browser socket so it can retry.
  proxyReq.on(
    'response',
    guard((res: IncomingMessage) => {
      disarm();
      log.warn(
        `[ws-proxy] ${targetPath} upstream answered HTTP ${res.statusCode} instead of 101 after ${Date.now() - startedAt}ms`
      );
      res.resume();
      socket.destroy();
    })
  );
  proxyReq.on(
    'error',
    guard((err: Error) => {
      disarm();
      log.warn(
        `[ws-proxy] ${targetPath} upstream error after ${Date.now() - startedAt}ms: ${err.message}`
      );
      socket.destroy();
    })
  );
  proxyReq.end();
}

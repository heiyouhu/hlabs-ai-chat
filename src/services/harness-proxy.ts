/**
 * The `/harness` reverse proxy: everything that makes the embedded DeepSeek
 * Harness look like part of HLabs rather than a second site.
 *
 * It mints the one-shot launch token, rewrites upstream redirects back onto the
 * HLabs origin, replaces the harness favicon with the HLabs logo, injects the
 * exit button / team switch / overlay stylesheet into the harness document, and
 * keeps the response inside the same-origin CSP the rest of the app uses.
 *
 * Split out of app.ts, where it was a 459-line arrow function inside createApp —
 * roughly 40% of the file, and the part whose ordering against originGuard and
 * the JSON parsers is load-bearing. `faviconCache` used to be a closure variable
 * of createApp; it is a factory parameter here so the proxy can be built (and
 * exercised) without assembling the whole app.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type express from 'express';
import { config } from '../config.js';
import { getDshInternalUrl, getDshLaunchToken, getDshStatus } from './dsh.js';
import { escapeAttr } from '../utils/text.js';
import { log } from '../utils/logger.js';

/** Body cap for a proxied harness request; see HARNESS_PROXY_TIMEOUT_MS below. */
const HARNESS_PROXY_BODY_LIMIT = 2 * 1024 * 1024;
/**
 * Upstream read timeout. The harness streams SSE over this path, so the timeout
 * has to clear a long model turn rather than a typical HTTP request.
 */
const HARNESS_PROXY_TIMEOUT_MS = 15 * 60_000;

export interface HarnessProxyOptions {
  /** HLabs logo bytes, or null when public/assets/logo.png could not be read. */
  faviconCache: Buffer | null;
}

export function createHarnessProxy({ faviconCache }: HarnessProxyOptions) {
  return (req: express.Request, res: express.Response, targetPath: string) => {
    const status = getDshStatus();
    const target = getDshInternalUrl();
    if (!target || status.state !== 'ready') {
      const isError = status.state === 'error';
      // Child stderr is untrusted text — escape before interpolating into HTML.
      const errMsg = escapeAttr((status as unknown as { error?: string })?.error || '');
      const logTail = escapeAttr((status as unknown as { logTail?: string })?.logTail || '');
      // This page is served from the /harness branch, which bypasses the app's
      // CSP middleware. It therefore sets its own policy, and the inline script
      // is authorised by a per-response nonce instead of 'unsafe-inline'.
      //
      // Two fixes live here:
      //  - the retry button's `onclick` was an HTML attribute containing
      //    `body:'{"confirm":true}'`. Per the HTML attribute state machine the
      //    value ended at the first `"`, so the handler compiled to invalid JS
      //    and the button did nothing: a recovery page with a dead recovery
      //    button. The handler is now a real script block.
      //  - without a CSP, an XSS in any proxied harness response would run with
      //    full access to this origin (IndexedDB history, the agent bearer in
      //    localStorage). A nonce policy restores that boundary.
      const nonce = crypto.randomBytes(16).toString('base64');
      const script = isError
        ? `<script nonce="${nonce}">
(function(){
  var btn=document.getElementById('retry');
  var out=document.getElementById('retry-status');
  if(!btn)return;
  btn.addEventListener('click',function(){
    btn.disabled=true;
    if(out)out.textContent='正在重启…';
    fetch('/api/dsh/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:true})})
      .then(function(r){return r.ok?location.reload():r.text().then(function(t){throw new Error(t||('HTTP '+r.status));});})
      .catch(function(e){btn.disabled=false;if(out)out.textContent='重启失败：'+(e&&e.message?e.message:String(e));});
  });
})();
</script>`
        : `<script nonce="${nonce}">
(function(){
  var n=1.5;
  var el=document.getElementById('harness-count');
  var timer=setInterval(function(){n-=0.1;if(el)el.textContent=n.toFixed(1);},100);
  setTimeout(function(){clearInterval(timer);location.reload();},1500);
})();
</script>`;
      const detail = isError
        ? `<div style="margin-top:12px;padding:12px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;text-align:left;max-width:640px;word-break:break-all"><div style="font-weight:600;color:#dc2626">启动失败: ${errMsg || '未知错误'}</div>${logTail ? `<pre style="margin-top:8px;white-space:pre-wrap;font-size:12px;color:#7f1d1d">${logTail.slice(-2000)}</pre>` : ''}<div style="margin-top:8px;font-size:13px;color:#475569">请检查 .env 配置或查看服务端日志。 <button id="retry" type="button" style="padding:6px 10px;border:1px solid #cbd5e1;border-radius:6px;background:white;cursor:pointer">重试启动</button> <span id="retry-status" style="font-size:12px;color:#94a3b8"></span></div></div>`
        : `<p style="color:#64748b">首次启动需数秒，已触发后台拉起，稍后自动刷新。</p><p style="font-size:12px;color:#94a3b8">状态: ${status.state} · <span id="harness-count">1.5</span>s 后刷新</p>`;
      const csp = [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        "style-src 'unsafe-inline'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; ');
      res
        .status(503)
        .type('html')
        .setHeader('Content-Security-Policy', csp)
        .setHeader('X-Content-Type-Options', 'nosniff')
        .setHeader('Referrer-Policy', 'no-referrer')
        .send(
          `<!doctype html><meta charset="utf-8"><title>HLabs Harness</title><link rel="icon" type="image/png" href="/assets/logo.png"><style>body{font-family:system-ui;padding:40px;color:#475569;text-align:center}</style><h3>${isError ? 'HLabs Harness 启动失败' : 'HLabs Harness 正在启动…'}</h3>${detail}${script}`
        );
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(target);
    } catch {
      res.status(502).send('Bad harness URL');
      return;
    }
    const isHttps = targetUrl.protocol === 'https:';
    const lib = isHttps ? https : http;
    const headers: Record<string, string> = {};
    // Same hop-by-hop set the response path strips: passing these through lets a
    // caller smuggle framing headers (TE / Transfer-Encoding) into the harness,
    // and a forwarded Content-Length could disagree with the piped body. Node
    // re-derives Content-Length from the stream.
    const HOP_BY_HOP = new Set([
      'host',
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
      'content-length',
    ]);
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase())) continue;
      if (typeof v === 'string') headers[k] = v;
      else if (Array.isArray(v)) headers[k] = v.join(', ');
    }
    // 用 HLabs 的 Host（已在 --trusted-host 白名单），直连 harness 端口的 Host 为随机端口不会被信任
    headers.host = (req.headers.host as string) || targetUrl.host;
    headers['x-forwarded-for'] = req.ip || req.socket.remoteAddress || '';
    headers['x-forwarded-host'] = (req.headers.host as string) || '';
    headers['x-forwarded-proto'] = req.protocol;
    // HTML 响应需做 favicon/退出按钮注入,禁止上游压缩(回环链路无压缩收益)
    headers['accept-encoding'] = 'identity';

    // ── 新版 dsh web 的浏览器信任围栏(RPC 也在围栏内,浏览器必须持有 cookie)──
    // 首页(GET /)无 cookie 时附带一次性 launch token:上游 303 铸 cookie 并
    // 由下方 Location 重写引导浏览器回 /harness/,cookie 就位后所有请求放行。
    // 失效 cookie(如 harness 重启换密)会收到 401,此时带 token 重试一次
    // 强制换新。token 不能无条件附加——带 token 的首页请求即使 cookie 有效
    // 也会再次 303,造成重定向循环。
    const isIndexGet =
      (req.method === 'GET' || req.method === 'HEAD') &&
      (targetPath === '/' || targetPath.startsWith('/?'));
    const hasAuthCookie = /\bdsh-auth-/.test(String(req.headers.cookie || ''));
    const needsMint = isIndexGet && !hasAuthCookie && !!getDshLaunchToken();

    const appendToken = (p: string): string => {
      const launchToken = getDshLaunchToken();
      if (!launchToken) return p;
      return p.includes('?')
        ? `${p}&token=${encodeURIComponent(launchToken)}`
        : `${p}?token=${encodeURIComponent(launchToken)}`;
    };

    /**
     * Terminal failure for one proxied request: answer 502 if the response is
     * still writable, otherwise just tear the socket down. Never throws — it is
     * the handler of last resort for errors raised inside socket callbacks.
     */
    const failRelay = (err: unknown): void => {
      log.warn('[harness-proxy] request failed', err);
      try {
        if (!res.headersSent) {
          res.status(502).type('text').send('Harness proxy error');
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch {
        // Response already unusable — fall through to the socket teardown.
      }
      try {
        res.destroy();
      } catch {
        // ignore
      }
    };

    /**
     * Run a proxy callback so a throw can never escape into the process.
     *
     * Everything in the proxy path runs inside `lib.request(...)`/stream
     * callbacks, which are OUTSIDE Express' error handling. An exception there
     * reaches the `uncaughtException` handler in server.ts, which exits the
     * process — so one malformed upstream response, header race, or a write to
     * an already-destroyed socket used to take down the entire local server
     * (the ERR_HTTP_HEADERS_SENT favicon bug was one instance of this class).
     * Degrading to a 502 for the single affected request is the correct blast
     * radius for a local-first single-process app.
     */
    const guard =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A): void => {
        try {
          fn(...args);
        } catch (err) {
          failRelay(err);
        }
      };

    const relayAndRespond = (proxyRes: http.IncomingMessage, allowTokenRetry: boolean): void => {
      // An 'error' event with no listener is re-thrown by Node as an uncaught
      // exception — i.e. it would exit the process. Both sockets can fail after
      // the response has already started (client abort, upstream reset), which is
      // normal for a proxy and must never be fatal.
      res.on('error', () => {
        try {
          proxyRes.destroy();
        } catch {
          // ignore
        }
      });
      proxyRes.on('error', () => {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      });
      // 幂等护栏:认证握手/竞态下同一 res 可能收到第二个上游响应,
      // 写头之后再 setHeader 会直接崩掉进程
      if (res.headersSent) {
        proxyRes.resume();
        return;
      }
      // 失效 cookie 场景:401 后带 token 重试一次,强制上游换新 cookie
      if (proxyRes.statusCode === 401 && allowTokenRetry && isIndexGet && getDshLaunchToken()) {
        proxyRes.resume();
        issue(appendToken(targetPath), false);
        return;
      }
      const hop = new Set([
        'connection',
        'keep-alive',
        'proxy-authenticate',
        'proxy-authorization',
        'te',
        'trailer',
        'transfer-encoding',
        'upgrade',
      ]);
      // Read the upstream type BEFORE any rewrite: the favicon branch below
      // replaces the whole body, and the HTML detection has to stay based on
      // what the upstream actually sent.
      const upstreamContentType = String(proxyRes.headers['content-type'] || '');
      // Harness 分支的标签页图标统一为 HLabs logo
      if (targetPath === '/favicon.svg' || targetPath === '/favicon.ico') {
        proxyRes.headers['content-type'] = 'image/png';
        proxyRes.headers['cache-control'] = 'no-cache';
        // The body is replaced wholesale a few lines below, so the upstream's
        // length and encoding no longer describe what is sent. Forwarding a
        // `content-length` that does not match the bytes desynchronizes the
        // keep-alive connection for every later request on it.
        delete proxyRes.headers['content-length'];
        delete proxyRes.headers['content-encoding'];
      }
      // The /harness branch is mounted before the app's CSP middleware and the
      // harness itself sends no CSP at all, so proxied harness HTML had NO
      // policy — a vendored-UI XSS would have run with full access to this
      // origin (chat history in IndexedDB, the agent bearer in localStorage).
      //
      // The policy is deliberately permissive: the harness ships its own CSS-in-JS
      // and inline bootstrap, and a policy tight enough to be interesting would
      // white-screen the embedded UI. These directives are the ones that cannot
      // break a normal app while still killing the sharpest edges (plugin/object
      // embedding, base-tag hijacking, cross-origin framing).
      if (!proxyRes.headers['content-security-policy']) {
        proxyRes.headers['content-security-policy'] = [
          "object-src 'none'",
          "base-uri 'self'",
          "frame-ancestors 'self'",
        ].join('; ');
      }
      if (!proxyRes.headers['x-content-type-options']) {
        proxyRes.headers['x-content-type-options'] = 'nosniff';
      }
      const isHtml = upstreamContentType.includes('text/html');
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lk = k.toLowerCase();
        if (hop.has(lk)) continue;
        if (v === undefined) continue;
        if (lk === 'content-length' && isHtml) continue;
        // 重写 Location: http://127.0.0.1:<random>/... → http://127.0.0.1:3001/harness/...
        if (lk === 'location' && typeof v === 'string') {
          // 认证铸造的 303 → /:引导浏览器带着新 cookie 回 /harness/ 重取首页
          if (proxyRes.statusCode === 303 && v === '/' && isIndexGet) {
            res.setHeader(k, '/harness/');
            continue;
          }
          try {
            const loc = new URL(v);
            if (
              loc.hostname === targetUrl.hostname &&
              String(loc.port) === String(targetUrl.port)
            ) {
              const rewritten = `http://${req.headers.host || `${config.host}:${config.port}`}/harness${loc.pathname}${loc.search}${loc.hash}`;
              res.setHeader(k, rewritten);
              continue;
            }
          } catch {
            // 非绝对 URL，直接透传
          }
        }
        res.setHeader(k, v as string);
      }
      // Harness tab icon is always the HLabs logo. This branch serves our own
      // cached bytes, so it must NOT inherit the upstream status: a harness that
      // has no /favicon.svg answers 404, and passing that through while sending a
      // valid PNG body is contradictory (browsers do render it, but caches,
      // devtools and `curl -f` all read it as a failure).
      //
      // Everything here must happen BEFORE res.writeHead(): calling
      // res.setHeader() afterwards throws ERR_HTTP_HEADERS_SENT, and because
      // this runs inside the upstream socket callback — outside Express' error
      // handling — that throw reaches the uncaughtException handler in
      // server.ts and exits the process. A single unauthenticated
      // GET /harness/favicon.svg used to kill the whole server exactly that way.
      if ((targetPath === '/favicon.svg' || targetPath === '/favicon.ico') && faviconCache) {
        res.writeHead(200);
        res.end(faviconCache);
        proxyRes.destroy();
        return;
      }
      res.writeHead(proxyRes.statusCode || 200);
      if (isHtml) {
        const chunks: Buffer[] = [];
        proxyRes.on('data', (c: Buffer) => chunks.push(c));
        proxyRes.on(
          'end',
          guard(() => {
            try {
              let html = Buffer.concat(chunks).toString('utf-8');
              html = html.replace(
                /<link[^>]*rel=["']icon["'][^>]*>/gi,
                '<link rel="icon" type="image/png" href="/assets/logo.png?v=3" />'
              );
              html = html.replace(/<link[^>]*href=["']\/favicon\.(svg|ico)["'][^>]*>/gi, '');
              if (!/rel=["']icon["']/.test(html)) {
                html = html.replace(
                  '</head>',
                  '<link rel="icon" type="image/png" href="/assets/logo.png?v=3" /></head>'
                );
              }
              html = html.replace(
                '</head>',
                '<link rel="shortcut icon" href="/assets/logo.png?v=3" /></head>'
              );
              // chat⇄code 线性过渡:两侧页面共用 mode-transition.css(@view-transition 声明
              // 必须存在于双方文档)与 mode-bridge.js(方向握手 + 退出按钮委托,页面
              // 已在 3001 源上,'self' 放行;head 注入保证首帧前生效)
              //
              // code-mode-overlay.css 是退出按钮 / 团队开关 / toast 三个控件的样式,
              // 原先以约 2 kB 的内联 <style> 字符串写在这里 —— 无法折行、无法高亮、
              // 只能横向滚动阅读。现在它是 public/ 下的同源样式表,可在 <head> 里
              // 正常引入(内联 <style> 还额外依赖 CSP 的 'unsafe-inline')。
              //
              // harness-usage-panel.css 是设置对话框内「用量与成本」分区的布局
              // 样式(颜色由脚本挂载时从对话框计算样式复制,不写死)。
              //
              // theme-boot.js + theme.css 让 Code 模式覆盖层跟随 Chat 侧的主题:
              // 没有它们,harness iframe 在深色下是纯白画布上漂几个白底控件。
              // theme-boot.js 必须排在样式表之前(首帧即定 data-theme)。
              html = html.replace(
                '</head>',
                '<script src="/theme-boot.js?v=1"></script>' +
                  '<link rel="stylesheet" href="/mode-transition.css?v=4" />' +
                  '<link rel="stylesheet" href="/theme.css?v=8" />' +
                  '<link rel="stylesheet" href="/code-mode-overlay.css?v=2" />' +
                  '<link rel="stylesheet" href="/harness-usage-panel.css?v=2" />' +
                  '<script src="/mode-bridge.js?v=4"></script></head>'
              );
              // 退出按钮不带内联 onclick——HLabs 全局 CSP(script-src 'self')会拦截
              // 内联事件处理器,点击改由 mode-bridge.js 事件委托发起;文案用"‹ 对话"
              // 给返回推入过渡一个方向暗示。
              //
              // 团队开关和退出按钮注入在同一层而非外层覆盖层:退出按钮的 z-index 是
              // 9999,覆盖层里任何控件都会被它压住(踩过)。三者的样式见上面 <head> 里
              // 引入的 code-mode-overlay.css,由 harness-team-control.js 挂载团队开关
              // 并轮询状态。
              //
              // harness-usage-panel.js 在 harness 自己的设置对话框里追加「用量与
              // 成本」分区(导航行 + 内容表),数据来自 /api/dsh/usage——它注入的是
              // 对话框内部的 DOM,与上面两个 fixed 定位控件同一处注入、同一 CSP 约束。
              html = html.replace(
                '</body>',
                '<button id="hlabs-harness-exit" type="button">‹ 对话</button>' +
                  '<script src="/harness-team-control.js?v=1"></script>' +
                  '<script src="/harness-usage-panel.js?v=1"></script></body>'
              );
              res.end(html);
            } catch {
              res.end(Buffer.concat(chunks));
            }
          })
        );
        proxyRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        // Downstream gone mid-HTML-buffer: drop the upstream so sockets don't leak.
        // res 'close' fires on normal completion too — writableEnded distinguishes
        // a real client abort (same idiom as createRequestAbort in utils/sse.ts).
        res.on('close', () => {
          if (res.writableEnded) return;
          try {
            proxyRes.destroy();
          } catch {
            // ignore
          }
        });
      } else {
        proxyRes.pipe(res);
        // Downstream gone: unpipe + destroy upstream to avoid游荡 sockets.
        // NOTE: res 'close' also fires on normal completion — only destroy when
        // the response never finished (same idiom as utils/sse.ts).
        res.on('close', () => {
          if (res.writableEnded) return;
          try {
            proxyRes.unpipe(res);
            proxyRes.destroy();
          } catch {
            // ignore
          }
        });
      }
    };

    const issue = (upstreamPath: string, allowTokenRetry: boolean): void => {
      const proxyReq = lib.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: upstreamPath,
          method: req.method,
          headers,
          timeout: HARNESS_PROXY_TIMEOUT_MS,
        },
        guard((proxyRes: http.IncomingMessage) => relayAndRespond(proxyRes, allowTokenRetry))
      );
      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error(`harness proxy socket idle > ${HARNESS_PROXY_TIMEOUT_MS}ms`));
      });
      proxyReq.on(
        'error',
        guard((err: unknown) => {
          if (!res.headersSent)
            res
              .status(502)
              .type('text')
              .send(`Harness proxy error: ${String((err as Error).message || err)}`);
          else if (!res.writableEnded) res.end();
        })
      );
      // Client-abort → destroy upstream so sockets don't leak.
      // NOTE: do NOT use req.on('close') here — IncomingMessage emits 'close'
      // as soon as the request body is fully read, even when the client is
      // still waiting for the response. Destroying proxyReq there aborts
      // every proxied GET/POST with a 502 whenever the upstream is slower
      // than the body read (see createRequestAbort in utils/sse.ts).
      // res 'close' + !writableEnded is the correct "client went away
      // mid-response" signal; req 'aborted' only fires on a real abort.
      res.on('close', () => {
        if (res.writableEnded) return;
        try {
          proxyReq.destroy();
        } catch {
          // ignore
        }
      });
      req.on('aborted', () => {
        try {
          proxyReq.destroy();
        } catch {
          // ignore
        }
      });
      if (req.method === 'GET' || req.method === 'HEAD') proxyReq.end();
      else {
        // Piped bodies bypass express.json (raw passthrough) — cap total size
        // here so a single client cannot stream unbounded bytes upstream.
        let piped = 0;
        req.on('data', (chunk: Buffer) => {
          piped += chunk.length;
          if (piped > HARNESS_PROXY_BODY_LIMIT && !res.headersSent) {
            req.unpipe(proxyReq);
            proxyReq.destroy();
            res.status(413).type('text').send('Harness proxy body too large');
            // Stop reading the rest of the body. Without this the client can keep
            // streaming into a handler that discards the bytes, and the request
            // only ends at the 60 s request timeout. The socket is destroyed
            // once the 413 has flushed, so the answer still reaches the client.
            res.once('finish', () => req.destroy());
          }
        });
        req.pipe(proxyReq);
      }
    };

    issue(needsMint ? appendToken(targetPath) : targetPath, !needsMint);
  };
}

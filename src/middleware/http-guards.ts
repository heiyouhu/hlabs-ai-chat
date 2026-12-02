import type express from 'express';
import { hasProxyHeaders } from '../utils/agent-auth.js';
import { config } from '../config.js';
/**
 * The request-trust boundary: which Host authorities and Origins may reach
 * this server at all.
 *
 * Split out of app.ts so the harness proxy can use `originAllowed` without
 * importing app.ts back — app.ts imports the proxy, so keeping the guard there
 * would have made the two mutually dependent.
 *
 * The rules are deliberately two-sided. The Host guard is what stops DNS
 * rebinding (a name the attacker controls resolving to 127.0.0.1 — in that
 * scenario Origin equals Host, so an Origin check alone cannot see it), and the
 * Origin guard is what stops a page on another site issuing cross-site requests
 * with the user's cookies. Neither subsumes the other.
 */

/** Strip :port without breaking unbracketed IPv6 (e.g. ::1). */
function stripHostPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end !== -1 ? host.slice(0, end + 1) : host;
  }
  const colon = host.lastIndexOf(':');
  if (colon !== -1 && host.indexOf(':') === colon) return host.slice(0, colon);
  return host;
}

/** Loopback or RFC1918 / link-local Host values safe for LAN access. */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function isLocalOrPrivateHost(host: string): boolean {
  const normalized = normalizeHost(stripHostPort(host));
  const inner = normalized.replace(/^\[|\]$/g, '');
  if (inner.startsWith('::ffff:')) return isLocalOrPrivateHost(inner.slice(7));
  if (inner === 'localhost' || inner === '127.0.0.1' || inner === '::1') {
    return true;
  }
  // Browsers resolve *.localhost to 127.0.0.1 — treat explicitly.
  if (inner === '*.localhost' || inner.endsWith('.localhost')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(inner)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(inner)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(inner)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(inner)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(inner)) return true;
  return false;
}

interface HostPolicy {
  allowRemote: boolean;
  bindHost: string;
  publicHosts: Set<string>;
}

/**
 * Parse Host-guard policy once per app instance. Creating the public-host set
 * is string splitting + normalization and does not need to run for every
 * request; process.env is still read per createApp so tests and embedders can
 * create an app with a different environment.
 */
export function readHostPolicy(): HostPolicy {
  const allowRemote = process.env.HLABS_ALLOW_REMOTE === '1';
  const bindHost = normalizeHost((config.host || '').replace(/^\[|\]$/g, ''));
  const publicHosts = new Set(
    (process.env.HLABS_PUBLIC_HOSTS || '')
      .split(',')
      .map((item) => normalizeHost(stripHostPort(item.trim())))
      .filter(Boolean)
  );
  return { allowRemote, bindHost, publicHosts };
}

/**
 * Reject requests whose Host header is not a local/configured origin.
 * Defends a localhost-bound server against DNS-rebinding attacks, where a
 * remote page resolves its own domain to 127.0.0.1 to bypass same-origin.
 *
 * Even with HLABS_ALLOW_REMOTE + wildcard bind, arbitrary public Host values
 * (e.g. evil.com rebinding to 127.0.0.1) are rejected — only loopback, private
 * LAN IPs, and the configured bind host are accepted.
 */
/**
 * Host allowlist shared by the HTTP guard and the WS upgrade path. The WS
 * handshake needs the same rebinding defense: in a rebinding scenario Origin
 * naturally equals Host, so Origin equality alone proves nothing.
 */
/**
 * Host allowlist check against an already-parsed policy.
 *
 * Taking the policy as a parameter (rather than calling `readHostPolicy()` here)
 * is what makes the per-app-instance caching real: the previous version re-read
 * `process.env`, re-split the public-host list and rebuilt a Set on EVERY
 * request and every WebSocket upgrade, which is pure overhead on the hot path.
 * `readHostPolicy` also stays cheap for the WS path in server.ts, which has no
 * app instance to hold the cache.
 */
export function isAllowedHostWithPolicy(policy: HostPolicy, rawHost: string): boolean {
  if (!rawHost) return false;
  const host = normalizeHost(stripHostPort(rawHost));
  const configuredHost = normalizeHost(config.host || '');
  const configured =
    (configuredHost && host === configuredHost) ||
    (policy.bindHost &&
      host === policy.bindHost &&
      policy.bindHost !== '0.0.0.0' &&
      policy.bindHost !== '::' &&
      policy.bindHost !== '*');

  return (
    isLocalOrPrivateHost(host) ||
    (policy.allowRemote && (configured || policy.publicHosts.has(host)))
  );
}

/** Standalone check (WS upgrade path, tests). Parses the policy per call. */
export function isAllowedHost(rawHost: string): boolean {
  return isAllowedHostWithPolicy(readHostPolicy(), rawHost);
}

export function createHostGuard(policy: HostPolicy) {
  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    if (!isAllowedHostWithPolicy(policy, req.headers.host || '')) {
      res.status(403).json({ error: 'Forbidden host' });
      return;
    }
    next();
  };
}

/**
 * Whether a mutating /api/* browser request carries a matching Origin.
 * The Origin's host must equal the request Host header (hostGuard already
 * validated Host), so loopback, LAN-IP and custom-host deployments all work
 * while foreign pages stay blocked. Missing both Origin and Referer is
 * allowed (curl / non-browser) — except under HLABS_ALLOW_REMOTE=1 when the
 * request carries reverse-proxy headers, since a proxy could otherwise
 * forward unauthenticated non-browser traffic.
 */
export function originAllowed(req: express.Request): boolean {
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
  if (!source) {
    return !(process.env.HLABS_ALLOW_REMOTE === '1' && hasProxyHeaders(req));
  }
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
 * the request Host. Missing both headers is allowed (curl / non-browser),
 * unless proxy-forwarded under HLABS_ALLOW_REMOTE=1 (see originAllowed).
 */
export function originGuard(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  const isRead = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
  // Lowercased because Express routing is case-insensitive by default: `/API/…`
  // matched the routers while this guard — comparing case-sensitively — skipped
  // every check and let the request through. `createApp` now enables
  // `case sensitive routing`, and this normalization is the second lock so the
  // two can never drift apart again.
  const isApi = req.path.toLowerCase().startsWith('/api');
  if (!isApi) {
    next();
    return;
  }
  // Sensitive reads still need cross-site protection: a browser cross-site
  // fetch carries `Sec-Fetch-Site: cross-site`. This covers every /api path that
  // RETURNS USER DATA — not just /api/dsh and /api/health. /api/sync/changes
  // serves the whole conversation/memory/settings dataset, and it used to answer
  // 200 to a cross-site GET (verified) while /api/health answered 403.
  // Same-origin policy and CORS do block a cross-origin *read*, so this was
  // defence-in-depth rather than a proven exfiltration path — but the guard
  // should not depend on the browser doing the right thing.
  if (isRead) {
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.status(403).json({ error: 'Forbidden fetch site' });
      return;
    }
  }
  if (originAllowed(req)) {
    next();
    return;
  }
  if (isRead) {
    // 读请求允许无 Origin 的 curl/非浏览器，但已拦 cross-site
    next();
    return;
  }
  res.status(403).json({ error: 'Forbidden origin' });
}

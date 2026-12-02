import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { isLoopbackRequest } from './net.js';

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

/** Timing-safe string equality for secrets (length mismatch short-circuits). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Whether the request appears forwarded by a reverse proxy.
 * Fail-closed: presence of any proxy-indicative header counts as forwarded,
 * even when its value is empty/malformed ("unknown", ","). Only XFF/X-Real-IP
 * were checked before, which let RFC7239 `Forwarded:` / CDN headers bypass
 * TRUST_LOOPBACK gating.
 */
export function hasProxyHeaders(req: Request): boolean {
  const headers = (req as unknown as { headers?: Record<string, unknown> }).headers ?? {};
  const rawHeader = (name: string): unknown => (headers as Record<string, unknown>)[name];
  const asString = (value: unknown): string => {
    if (Array.isArray(value)) return typeof value[0] === 'string' ? (value[0] as string) : '';
    return typeof value === 'string' ? value : '';
  };
  // X-Forwarded-For: header present at all => forwarded (even ",","unknown").
  const xffRaw = rawHeader('x-forwarded-for');
  if (xffRaw !== undefined) {
    const xff = asString(xffRaw);
    if (xff.trim() !== '') return true;
    // Header present but empty: still a proxy signal (fail-closed).
    return true;
  }
  for (const name of [
    'x-real-ip',
    'forwarded',
    'cf-connecting-ip',
    'true-client-ip',
    'x-forwarded-host',
  ]) {
    const value = asString(rawHeader(name)).trim();
    if (value !== '' && value.toLowerCase() !== 'unknown') return true;
  }
  return false;
}

function ipv4InCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  const toInt = (value: string): number | null => {
    const parts = value.split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (const part of parts) {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 0 || n > 255) return null;
      out = (out << 8) | n;
    }
    return out >>> 0;
  };
  const baseInt = toInt(base);
  const ipInt = toInt(ip);
  if (baseInt === null || ipInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return false;
  }
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (baseInt & mask) >>> 0 === (ipInt & mask) >>> 0;
}

/**
 * Explicit reverse-proxy trust list (HLABS_TRUSTED_PROXIES: comma-separated
 * IPs / IPv4 CIDRs). When set, the frictionless local pass under
 * HLABS_ALLOW_REMOTE=1 + HLABS_TRUST_LOOPBACK=1 only applies to sockets
 * dialing from these addresses — a transparent forwarder that adds no proxy
 * headers can no longer dress remote traffic up as loopback. Unset keeps the
 * legacy socket/header heuristic.
 */
export function isTrustedLoopbackSocket(remoteAddress: string | undefined): boolean {
  const raw = (process.env.HLABS_TRUSTED_PROXIES || '').trim();
  if (!raw) return true; // no list configured → legacy behavior
  const ip = (remoteAddress || '').replace(/^::ffff:/, '');
  if (!ip) return false;
  return raw.split(',').some((entry) => {
    const item = entry.trim();
    if (!item) return false;
    if (item.includes('/')) return ipv4InCidr(ip, item);
    return item.replace(/^::ffff:/, '') === ip;
  });
}

/**
 * Agent-endpoint auth: loopback requests pass (local-first), anything else
 * must present the bearer token. Timing-safe comparison, no token oracles.
 *
 * With HLABS_ALLOW_REMOTE=1 the server is explicitly reachable beyond this
 * machine; a local reverse proxy would make every remote client look like
 * 127.0.0.1, so loopback requests then also require the bearer unless
 * HLABS_TRUST_LOOPBACK=1 restores the frictionless local behavior. Even
 * then, proxy-forwarded requests (X-Forwarded-For/X-Real-IP) still require
 * the bearer, so HLABS_TRUST_LOOPBACK cannot be combined with a reverse
 * proxy to serve unauthenticated remote clients. HLABS_TRUSTED_PROXIES
 * additionally pins the loopback pass to an explicit proxy address list.
 */
export function isAgentAuthorized(req: {
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
}): boolean {
  const allowRemote = process.env.HLABS_ALLOW_REMOTE === '1';
  const trustLoopback = process.env.HLABS_TRUST_LOOPBACK === '1';
  const forwarded = hasProxyHeaders(req as unknown as Request);
  if (isLoopbackRequest(req) && !forwarded && (!allowRemote || trustLoopback)) {
    if (!allowRemote || !trustLoopback || isTrustedLoopbackSocket(req.socket?.remoteAddress)) {
      return true;
    }
    // allowRemote + trustLoopback with HLABS_TRUSTED_PROXIES set: this socket
    // is not on the trust list — fall through to the bearer check below.
  }
  const headers = (req.headers ?? {}) as Record<string, unknown>;
  const rawAuth = headers.authorization;
  const header = typeof rawAuth === 'string' ? rawAuth : Array.isArray(rawAuth) ? rawAuth[0] : '';
  const match = /^Bearer\s+(.+)$/i.exec(header ?? '');
  const supplied = match?.[1]?.trim() ?? '';
  return timingSafeEqualStr(supplied, agentToken);
}

export function agentAuth(req: Request, res: Response, next: NextFunction): void {
  if (isAgentAuthorized(req)) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized' });
}

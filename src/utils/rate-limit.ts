import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { hasProxyHeaders } from './agent-auth.js';
import { isLoopbackIp, isLoopbackRequest } from './net.js';

const WINDOW_MS = 60_000;
const DEFAULT_MAX_REQUESTS = 300;
/** 上限保护：超出的新桶全部并入溢出桶，攻击者不能靠换键把 Map 打爆。 */
const MAX_BUCKETS = 10_000;
const OVERFLOW_BUCKET = '*';

export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
}

function parseMax(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Drop timestamps older than `cutoff`. Timestamps are appended in order, so a
 * binary search finds the first fresh entry; the common no-expiry case returns
 * the original array without allocating a filtered copy on every request.
 */
function pruneTimestamps(times: number[], cutoff: number): number[] {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < cutoff) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? times : times.slice(lo);
}

/**
 * In-memory sliding-window rate limiter keyed by client IP.
 *
 * Tracks one timestamp per request; entries older than the window are pruned
 * lazily on access and periodically by a background sweep (unref'd so it never
 * keeps the process alive). Localhost requests pass through untouched.
 */
export function rateLimit(
  options: RateLimitOptions = {}
): (req: Request, res: Response, next: NextFunction) => void {
  const windowMs = options.windowMs ?? WINDOW_MS;
  const max = options.max ?? parseMax(process.env.RATE_LIMIT_MAX, DEFAULT_MAX_REQUESTS);
  const hits = new Map<string, number[]>();

  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, times] of hits) {
      const recent = pruneTimestamps(times, cutoff);
      if (recent.length === 0) hits.delete(ip);
      else if (recent !== times) hits.set(ip, recent);
    }
  }, windowMs);
  sweep.unref();

  return (req, res, next) => {
    // Localhost is exempt only when not forwarded and (not allowRemote or trustLoopback) — mirrors agentAuth
    const allowRemote = process.env.HLABS_ALLOW_REMOTE === '1';
    const trustLoopback = process.env.HLABS_TRUST_LOOPBACK === '1';
    const forwarded = hasProxyHeaders(req);
    if (isLoopbackRequest(req) && !forwarded && (!allowRemote || trustLoopback)) {
      next();
      return;
    }
    // Behind a proxy every remote looks like 127.0.0.1 — key by first XFF hop
    // so one client cannot exhaust the shared bucket. 转发头只在直连方为回环
    // （本机反代）时可信：远端客户端自带的 X-Forwarded-For / CF-Connecting-IP
    // 完全可控，逐请求换值即可绕过限流。转发头还必须是合法 IP，格式随意的
    // 伪造值直接忽略。
    const headers = (req.headers ?? {}) as Record<string, unknown>;
    const headerStr = (name: string): string => {
      const value = headers[name];
      if (Array.isArray(value)) return typeof value[0] === 'string' ? (value[0] as string) : '';
      return typeof value === 'string' ? value : '';
    };
    const peer = req.ip || req.socket?.remoteAddress || '';
    // Use the RIGHTMOST hop. A reverse proxy using the conventional
    // `$proxy_add_x_forwarded_for` appends the peer it actually saw, so the
    // leftmost entry is whatever the caller sent — keying on it would let one
    // client mint a fresh bucket per request by rotating that header.
    const xffParts = headerStr('x-forwarded-for')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const fwdIp = isLoopbackIp(peer)
      ? [
          xffParts[xffParts.length - 1],
          headerStr('cf-connecting-ip').trim(),
          headerStr('x-real-ip').trim(),
        ].find((value) => value && isIP(value) !== 0) || ''
      : '';
    const auth = headerStr('authorization');
    // 分桶优先级：可信转发头 > 直连地址 > （仅在拿不到对端地址时的测试场景）
    // Authorization 摘要。Bearer 值可任意伪造，不能放在直连地址之前。
    const bucket =
      fwdIp || peer || (auth ? `auth:${auth.length}:${auth.slice(-8)}` : '') || 'unknown';
    const effectiveBucket = hits.has(bucket) || hits.size < MAX_BUCKETS ? bucket : OVERFLOW_BUCKET;
    const now = Date.now();
    const cutoff = now - windowMs;
    const times = pruneTimestamps(hits.get(effectiveBucket) ?? [], cutoff);
    if (times.length >= max) {
      try {
        (res as unknown as { setHeader?: (name: string, value: string) => void }).setHeader?.(
          'Retry-After',
          String(Math.ceil(windowMs / 1000))
        );
      } catch {
        // ignore — test doubles may not implement setHeader
      }
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    times.push(now);
    hits.set(effectiveBucket, times);
    next();
  };
}

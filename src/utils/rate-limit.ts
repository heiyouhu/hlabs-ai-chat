import type { NextFunction, Request, Response } from 'express';

const WINDOW_MS = 60_000;
const DEFAULT_MAX_REQUESTS = 300;
/** Localhost is exempt so local development is never throttled. */
const LOCALHOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
}

function parseMax(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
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
      const recent = times.filter((t) => t >= cutoff);
      if (recent.length === 0) hits.delete(ip);
      else if (recent.length !== times.length) hits.set(ip, recent);
    }
  }, windowMs);
  sweep.unref();

  return (req, res, next) => {
    const ip = req.ip ?? req.socket.remoteAddress ?? '';
    if (!ip || LOCALHOSTS.has(ip)) {
      next();
      return;
    }
    const now = Date.now();
    const cutoff = now - windowMs;
    const times = (hits.get(ip) ?? []).filter((t) => t >= cutoff);
    if (times.length >= max) {
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    times.push(now);
    hits.set(ip, times);
    next();
  };
}

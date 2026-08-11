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

/** Timing-safe string equality for secrets (length mismatch short-circuits). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Agent-endpoint auth factory: loopback passes, non-loopback needs the bearer. */
export function createAgentAuth(): (req: Request, res: Response, next: NextFunction) => void {
  return agentAuth;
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

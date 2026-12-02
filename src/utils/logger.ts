/**
 * Minimal leveled logger.
 *
 * - Levels: debug < info < warn < error; filtered via LOG_LEVEL (default "info").
 * - Every line carries an ISO timestamp and level tag so output is grep-able
 *   and usable under process managers (pm2/systemd) without extra tooling.
 * - Errors are serialized with stack traces instead of "[object Object]".
 * - Every line is masked by utils/redact.ts before it is written.
 */

import { redactLogLine } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function resolveLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL || '').toLowerCase();
  return raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error' ? raw : 'info';
}

const currentLevel: LogLevel = resolveLevel();

function serialize(value: unknown): string {
  if (value instanceof Error) {
    return value.stack || `${value.name}: ${value.message}`;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function write(level: LogLevel, args: unknown[]): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[currentLevel]) return;
  // Redact AFTER joining, not per argument. Redacting each serialized argument
  // separately missed every secret split across arguments — `log.info('api_key=',
  // key)` keeps the keyword and the value in different strings, so no pair
  // pattern ever saw them together and the key was printed verbatim.
  const message = redactLogLine(args.map(serialize).join(' '));
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const log = {
  debug: (...args: unknown[]) => write('debug', args),
  info: (...args: unknown[]) => write('info', args),
  warn: (...args: unknown[]) => write('warn', args),
  error: (...args: unknown[]) => write('error', args),
};

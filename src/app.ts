import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import { chatRouter } from './routes/chat.js';
import { healthRouter } from './routes/health.js';
import { providersRouter } from './routes/providers.js';
import { memoryRouter } from './routes/memory.js';
import { titleRouter } from './routes/title.js';
import { agentRouter } from './routes/agent.js';
import { log } from './utils/logger.js';
import { rateLimit } from './utils/rate-limit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Body limit large enough for base64 images (validated again per field). */
const JSON_BODY_LIMIT = '50mb';

/** Loopback or RFC1918 / link-local Host values safe for LAN access. */
function isLocalOrPrivateHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
    return true;
  }
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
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
function hostGuard(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  const allowRemote = process.env.HLABS_ALLOW_REMOTE === '1';
  const bindHost = (config.host || '').replace(/^\[|\]$/g, '');
  const configured =
    (config.host && host === config.host) ||
    (bindHost && host === bindHost && bindHost !== '0.0.0.0' && bindHost !== '::' && bindHost !== '*');

  const allowed =
    isLocalOrPrivateHost(host) || (allowRemote && configured);

  if (!allowed) {
    res.status(403).json({ error: 'Forbidden host' });
    return;
  }
  next();
}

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
function originGuard(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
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

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(hostGuard);
  app.use(originGuard);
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
  app.use(express.static(path.resolve(__dirname, '..', 'public')));

  app.use(healthRouter);
  app.use(providersRouter);
  app.use(memoryRouter);
  app.use(titleRouter);
  app.use(chatRouter);
  if (config.agent.enabled) {
    app.use(agentRouter);
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use(
    (err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (err instanceof SyntaxError) {
        res.status(400).json({ error: 'Invalid JSON body' });
        return;
      }
      if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.too.large') {
        res.status(413).json({ error: 'Request body too large' });
        return;
      }
      if (req.path.startsWith('/api')) {
        log.error('api error', err);
        res.status(500).json({ error: 'Internal server error' });
        return;
      }
      next(err);
    }
  );

  // SPA fallback: serve the shell only for navigation routes the app owns.
  const indexHtml = path.resolve(__dirname, '..', 'public', 'index.html');
  app.get(['/', '/c/:id'], (_req, res) => {
    res.sendFile(indexHtml);
  });
  app.use((_req, res) => {
    res.status(404).send('Not found');
  });

  return app;
}

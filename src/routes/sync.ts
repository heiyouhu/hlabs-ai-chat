import { Router } from 'express';
import type { SyncStore } from '../services/sync-store.js';
import { agentAuth } from '../utils/agent-auth.js';
import { wrapAsync } from '../utils/async-handler.js';
import { log } from '../utils/logger.js';

/**
 * Cross-version Chat-data sync endpoints.
 *
 * - `GET  /api/sync/changes?since=<rev>` → changes after the client revision
 *   (or a full snapshot when the journal no longer covers it).
 * - `POST /api/sync/changes` `{ changes: { <table>: { puts, deletes } } }` →
 *   per-record LWW merge; returns the new revision plus how many entries were
 *   rejected (`rejected`) and whether the merge reached the disk (`persisted`).
 *   A merge that could not be persisted answers 503 so the client retries
 *   instead of advancing its cursor past data the server may lose.
 *
 * Loopback is frictionless (same policy as the other /api routes); remote
 * requests need the bearer token.
 */
/**
 * Maximum accepted sync body. Equal to the parser's own limit in app.ts and to
 * the store's MAX_CHANGES_BYTES budget: the parser is the outermost gate (it
 * refuses while the body is still being read), so a value above it could never
 * fire, and a value below it would reject bodies the store would have accepted.
 */
const MAX_SYNC_BODY_BYTES = 25 * 1024 * 1024;

export function createSyncRouter(store: SyncStore): Router {
  const router = Router();
  router.use(agentAuth);

  /**
   * Second line of defence on the sync body size.
   *
   * The first one is the `syncJson` parser mounted on `/api/sync` in `app.ts`,
   * which refuses an oversized body (chunked included) while it is still being
   * read. This declared-length check stays because it is cheaper still — it
   * rejects on the header alone, without touching the socket — and because a
   * route should not depend on where its parser happens to be mounted.
   */
  router.use('/api/sync', (req, res, next) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_SYNC_BODY_BYTES) {
      res.status(413).json({ error: 'sync payload too large' });
      return;
    }
    next();
  });

  router.get(
    '/api/sync/changes',
    wrapAsync(async (req, res) => {
      const raw = Number.parseInt(String(req.query.since ?? '0'), 10);
      const result = store.pull(Number.isInteger(raw) && raw > 0 ? raw : 0);
      res.json(result);
    })
  );

  router.post(
    '/api/sync/changes',
    wrapAsync(async (req, res) => {
      const body = req.body as { changes?: unknown } | undefined;
      const changes = body?.changes ?? body ?? {};
      if (store.loadFailed) {
        // The on-disk store exists but could not be read. Accepting the push
        // would overwrite the user's only copy with just this batch, so refuse
        // with a server error (clients retry) rather than a 4xx, which clients
        // would read as "your payload is bad".
        log.error('[sync] push refused: store failed to load and is read-only');
        res.status(503).json({ error: 'sync store is unavailable (unreadable data file)' });
        return;
      }
      try {
        const result = store.push(changes);
        // The merge is only valid once it survives a restart. It is still in
        // memory and will be retried, so the client must not treat this as a
        // successful push: 503 keeps its cursor where it was.
        if (!result.persisted) {
          log.warn('[sync] push merged but could not be persisted; asking the client to retry');
          res.status(503).json(result);
          return;
        }
        res.json(result);
      } catch (err) {
        log.warn('[sync] push failed', err);
        res.status(400).json({ error: 'invalid sync payload' });
      }
    })
  );

  return router;
}

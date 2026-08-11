import type { Response, Request } from 'express';

export type SendSSE = (event: string, data: unknown) => void;

/**
 * Best-effort heartbeat ping. Returns true when the write succeeded; returns
 * false (without throwing) when the socket is already gone, so the caller can
 * stop the heartbeat instead of crashing on a dead connection.
 */
export function writePing(res: Response): boolean {
  try {
    res.write(': ping\n\n');
    return true;
  } catch {
    return false;
  }
}

/** Write SSE headers immediately and return a typed send helper. */
export function initSSE(res: Response): SendSSE {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Keep proxies/browsers from dropping idle streams (e.g. during long approvals).
  const heartbeat = setInterval(() => {
    if (res.writableEnded) {
      clearInterval(heartbeat);
      return;
    }
    if (!writePing(res)) {
      clearInterval(heartbeat);
    }
  }, 15_000);
  heartbeat.unref?.();
  res.on('close', () => clearInterval(heartbeat));
  res.on('error', () => clearInterval(heartbeat));

  return (event: string, data: unknown) => {
    if (res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Socket already gone — the close listener aborts the run; nothing to do.
    }
  };
}

/**
 * AbortController that fires only when the *client disconnects mid-response*.
 *
 * Important: do NOT listen to `req.on('close')` for POST requests. After
 * Express finishes reading the request body, IncomingMessage emits 'close',
 * which would abort the upstream model stream immediately and produce empty
 * SSE output.
 */
export function createRequestAbort(_req: Request, res: Response): AbortController {
  const controller = new AbortController();

  res.on('close', () => {
    // Normal completion: res.end() already ran → writableEnded is true.
    // Client gone while still streaming → writableEnded is still false.
    if (res.writableEnded) return;
    if (!controller.signal.aborted) controller.abort();
  });

  return controller;
}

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

export interface InitSSEOptions {
  /** Fired when backpressure forces the stream closed (slow downstream). The
   *  close-based abort cannot fire here — end() sets writableEnded — so the
   *  caller must cancel the upstream request itself. */
  onBackpressureDrop?: () => void;
}

/** Write SSE headers immediately and return a typed send helper. */
export function initSSE(res: Response, options: InitSSEOptions = {}): SendSSE {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  try {
    (res as unknown as { flush?: () => void }).flush?.();
  } catch {
    // ignore — no compression middleware in the default stack
  }

  // Keep proxies/browsers from dropping idle streams (e.g. during long approvals).
  const heartbeat = setInterval(() => {
    if (res.writableEnded) {
      clearInterval(heartbeat);
      return;
    }
    if (!writePing(res)) {
      clearInterval(heartbeat);
    } else {
      try {
        (res as unknown as { flush?: () => void }).flush?.();
      } catch {
        // ignore
      }
    }
  }, 15_000);
  heartbeat.unref?.();
  res.on('close', () => clearInterval(heartbeat));
  res.on('error', () => clearInterval(heartbeat));

  let pendingBytes = 0;
  let drainHooked = false;
  const MAX_PENDING_BYTES = 512 * 1024;
  return (event: string, data: unknown) => {
    if (res.writableEnded) return;
    try {
      const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      pendingBytes += Buffer.byteLength(line);
      // Backpressure: slow downstream would otherwise grow kernel buffers unbounded.
      // Drop to a terminal error + close instead of OOMing the server.
      if (pendingBytes > MAX_PENDING_BYTES) {
        try {
          res.write(
            `event: error\ndata: ${JSON.stringify({ message: '下游消费过慢，已断开流' })}\n\n`
          );
        } catch {
          // ignore
        }
        try {
          res.end();
        } catch {
          // ignore
        }
        // end() already set writableEnded, so the close-based abort in
        // createRequestAbort is skipped — notify the caller to cancel upstream.
        try {
          options.onBackpressureDrop?.();
        } catch {
          // ignore
        }
        return;
      }
      const ok = res.write(line);
      if (!ok) {
        // Let the kernel drain before more writes; pendingBytes resets on drain.
        // One listener at a time: attaching one per write piled up thousands of
        // closures on a single stalled stream and tripped the EventEmitter leak
        // warning long before the 512 KB ceiling could end the stream.
        if (!drainHooked) {
          drainHooked = true;
          res.once('drain', () => {
            drainHooked = false;
            pendingBytes = 0;
          });
        }
      } else if (pendingBytes > 64 * 1024) {
        pendingBytes = 0;
      }
      try {
        (res as unknown as { flush?: () => void }).flush?.();
      } catch {
        // ignore
      }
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

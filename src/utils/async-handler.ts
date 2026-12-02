import type { NextFunction, Request, RequestHandler, Response } from 'express';

type AsyncRequestHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

/**
 * Express 4 never forwards a rejected promise from an async handler to the
 * error middleware — the request just hangs until the client gives up.
 * Wrapping every async handler closes that gap (Express 5 makes this the
 * default; until then this is the shim).
 */
export function wrapAsync(handler: AsyncRequestHandler): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

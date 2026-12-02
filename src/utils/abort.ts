/** Create a child signal that follows the request and aborts after a timeout. */
export function withTimeout(
  parent: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Upstream request timed out')),
    timeoutMs
  );

  const onAbort = () => {
    controller.abort(parent?.reason ?? new Error('Request aborted'));
  };

  if (parent?.aborted) onAbort();
  else parent?.addEventListener('abort', onAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

export async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 2000);
  } catch {
    return '';
  }
}

// The masking itself lives in utils/redact.ts, where the log direction consumes
// the same list; re-exported here so callers (routes/chat.ts, providers/*) keep
// their existing import path.
export { sanitizeErrorMessage } from './redact.js';

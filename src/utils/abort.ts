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

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /x-api-key:\s*\S+/gi,
  /(?:api[_-]?key|token|secret)["']?\s*[:=]\s*"?[A-Za-z0-9._-]{8,}/gi,
];

/**
 * Redact credentials from an upstream error message before it reaches the
 * browser (SSE). Truncates to `max` chars; every key-like substring becomes ***.
 */
export function sanitizeErrorMessage(raw: string, max = 500): string {
  let out = raw.slice(0, max);
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '***');
  }
  return out;
}

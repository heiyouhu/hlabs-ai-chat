import { Router } from 'express';
import { embedTexts } from '../providers/openai-compatible.js';
import { normalizeEmbeddingsUrl } from '../providers/credentials.js';
import { sanitizeErrorMessage } from '../utils/abort.js';
import { createRequestAbort } from '../utils/sse.js';
import { assertUrlAllowedWithPin } from '../utils/outbound.js';
import { agentAuth } from '../utils/agent-auth.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';
import { wrapAsync } from '../utils/async-handler.js';

export const embeddingsRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
embeddingsRouter.use(agentAuth);

const EMBEDDINGS_TIMEOUT_MS = 30_000;
const MAX_EMBED_INPUTS = 64;
const MAX_EMBED_INPUT_CHARS = 6_000;
const MAX_EMBED_TOTAL_CHARS = 300_000;

/** Validate the batch of texts to embed; null → 400. */
export function normalizeEmbedInputs(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EMBED_INPUTS) return null;
  const inputs: string[] = [];
  let total = 0;
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_EMBED_INPUT_CHARS) {
      return null;
    }
    total += raw.length;
    if (total > MAX_EMBED_TOTAL_CHARS) return null;
    inputs.push(raw);
  }
  return inputs;
}

/**
 * POST /api/embeddings — proxy an /embeddings call to the provider configured
 * in the browser (same credentials flow as every other model endpoint). The
 * knowledge-base UI batches chunk indexing and per-turn query embedding
 * through here so keys never leave the local server boundary.
 */
embeddingsRouter.post(
  '/api/embeddings',
  wrapAsync(async (req, res) => {
    const { baseUrl, apiKey, model, input } = (req.body ?? {}) as {
      baseUrl?: string;
      apiKey?: string;
      model?: string;
      input?: unknown;
    };

    if (!isProviderBaseUrl(baseUrl) || !isApiKey(apiKey) || !isModelId(model)) {
      res.status(400).json({ error: 'invalid provider configuration' });
      return;
    }
    const inputs = normalizeEmbedInputs(input);
    if (!inputs) {
      res.status(400).json({ error: 'invalid embedding input' });
      return;
    }

    const gate = await assertUrlAllowedWithPin(baseUrl ?? '');
    if (gate.error) {
      res.status(400).json({ error: gate.error });
      return;
    }

    const abort = createRequestAbort(req, res);
    try {
      // Explicit override when the request carries one; otherwise embedTexts
      // falls back to the server-side default provider (same rule as chat).
      const credentials = baseUrl
        ? {
            url: normalizeEmbeddingsUrl(baseUrl),
            model: model || 'default',
            apiKey: apiKey || '',
          }
        : undefined;
      const result = await embedTexts(inputs, {
        credentials,
        signal: abort.signal,
        timeoutMs: EMBEDDINGS_TIMEOUT_MS,
        dispatcher: gate.dispatcher,
      });
      res.json({ model: result.model, embeddings: result.embeddings });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Embedding 请求失败';
      res.status(502).json({ error: sanitizeErrorMessage(message) });
    }
  })
);

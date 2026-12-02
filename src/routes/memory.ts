import { Router } from 'express';
import { decideMemory } from '../services/memory.js';
import { resolveCredentials } from '../providers/credentials.js';
import { log } from '../utils/logger.js';
import { assertUrlAllowedWithPin } from '../utils/outbound.js';
import { agentAuth } from '../utils/agent-auth.js';
import { createRequestAbort } from '../utils/sse.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';
import { wrapAsync } from '../utils/async-handler.js';

export const memoryRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
memoryRouter.use(agentAuth);

memoryRouter.post(
  '/api/memory/decide',
  wrapAsync(async (req, res) => {
    const { message, existingMemories, model, baseUrl, apiKey } = (req.body ?? {}) as {
      message?: string;
      existingMemories?: unknown;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
    };
    if (
      !message ||
      typeof message !== 'string' ||
      message.trim().length === 0 ||
      message.length > 2_000
    ) {
      res
        .status(400)
        .json({ error: 'message must be a non-empty string of at most 2000 characters' });
      return;
    }
    if (
      existingMemories !== undefined &&
      (!Array.isArray(existingMemories) ||
        existingMemories.length > 50 ||
        !existingMemories.every((item) => typeof item === 'string' && item.length <= 500))
    ) {
      res
        .status(400)
        .json({ error: 'existingMemories must be an array of at most 50 short strings' });
      return;
    }
    if (!isModelId(model) || !isProviderBaseUrl(baseUrl) || !isApiKey(apiKey)) {
      res.status(400).json({ error: 'invalid provider configuration' });
      return;
    }

    const gate = await assertUrlAllowedWithPin(baseUrl ?? '');
    if (gate.error) {
      res.status(400).json({ error: gate.error });
      return;
    }

    try {
      const abort = createRequestAbort(req, res);
      const credentials = resolveCredentials(model, { baseUrl, apiKey });
      const decision = await decideMemory(
        message,
        (existingMemories as string[] | undefined) || [],
        credentials,
        abort.signal,
        gate.dispatcher
      );
      // Pass the decision through verbatim: it carries `degraded` when the
      // failure happened inside the best-effort helper (which is the normal
      // path — it catches its own errors and never throws).
      res.json(decision);
    } catch (err) {
      log.warn('memory decide failed', err);
      res.json({ shouldRemember: false, degraded: true });
    }
  })
);

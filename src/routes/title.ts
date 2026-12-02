import { Router } from 'express';
import { generateTitle } from '../services/title.js';
import { resolveCredentials } from '../providers/credentials.js';
import { log } from '../utils/logger.js';
import { assertUrlAllowedWithPin } from '../utils/outbound.js';
import { agentAuth } from '../utils/agent-auth.js';
import { createRequestAbort } from '../utils/sse.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';
import { wrapAsync } from '../utils/async-handler.js';

export const titleRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
titleRouter.use(agentAuth);

titleRouter.post(
  '/api/title',
  wrapAsync(async (req, res) => {
    const { message, model, baseUrl, apiKey } = (req.body ?? {}) as {
      message?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
    };
    if (
      !message ||
      typeof message !== 'string' ||
      message.trim().length === 0 ||
      message.length > 10_000
    ) {
      res
        .status(400)
        .json({ error: 'message must be a non-empty string of at most 10000 characters' });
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
      res.json({
        title: await generateTitle(message, credentials, abort.signal, gate.dispatcher),
      });
    } catch (err) {
      log.warn('title route failed', err);
      // Explicit degraded flag so clients can distinguish fallback from real titles.
      res.json({ title: message.slice(0, 40), degraded: true });
    }
  })
);

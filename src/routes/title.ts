import { Router } from 'express';
import { generateTitle } from '../services/title.js';
import { resolveCredentials } from '../providers/credentials.js';
import { log } from '../utils/logger.js';
import { assertUrlAllowed } from '../utils/outbound.js';
import { createAgentAuth } from '../utils/agent-auth.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';

export const titleRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
titleRouter.use(createAgentAuth());

titleRouter.post('/api/title', async (req, res) => {
  const { message, model, baseUrl, apiKey } = (req.body ?? {}) as {
    message?: string;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  };
  if (!message || typeof message !== 'string' || message.length > 10_000) {
    res
      .status(400)
      .json({ error: 'message must be a non-empty string of at most 10000 characters' });
    return;
  }
  if (!isModelId(model) || !isProviderBaseUrl(baseUrl) || !isApiKey(apiKey)) {
    res.status(400).json({ error: 'invalid provider configuration' });
    return;
  }

  const allowed = await assertUrlAllowed(baseUrl ?? '');
  if (allowed) {
    res.status(400).json({ error: allowed });
    return;
  }

  try {
    const credentials = resolveCredentials(model, { baseUrl, apiKey });
    res.json({ title: await generateTitle(message, credentials) });
  } catch (err) {
    log.warn('title route failed', err);
    res.json({ title: message.slice(0, 40) });
  }
});

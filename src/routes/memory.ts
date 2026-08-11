import { Router } from 'express';
import { decideMemory } from '../services/memory.js';
import { resolveCredentials } from '../providers/credentials.js';
import { log } from '../utils/logger.js';
import { assertUrlAllowed } from '../utils/outbound.js';
import { createAgentAuth } from '../utils/agent-auth.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';

export const memoryRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
memoryRouter.use(createAgentAuth());

memoryRouter.post('/api/memory/decide', async (req, res) => {
  const { message, existingMemories, model, baseUrl, apiKey } = (req.body ?? {}) as {
    message?: string;
    existingMemories?: unknown;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  };
  if (!message || typeof message !== 'string' || message.length > 2_000) {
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

  const allowed = await assertUrlAllowed(baseUrl ?? '');
  if (allowed) {
    res.status(400).json({ error: allowed });
    return;
  }

  try {
    const credentials = resolveCredentials(model, { baseUrl, apiKey });
    res.json(
      await decideMemory(message, (existingMemories as string[] | undefined) || [], credentials)
    );
  } catch (err) {
    log.warn('memory decide failed', err);
    res.json({ shouldRemember: false });
  }
});

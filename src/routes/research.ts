import { Router } from 'express';
import { generateClarifyQuestions } from '../services/research-agent.js';
import { resolveCredentials } from '../providers/credentials.js';
import { log } from '../utils/logger.js';
import { assertUrlAllowedWithPin } from '../utils/outbound.js';
import { agentAuth } from '../utils/agent-auth.js';
import { createRequestAbort } from '../utils/sse.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';
import { wrapAsync } from '../utils/async-handler.js';

export const researchRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
researchRouter.use(agentAuth);

/**
 * POST /api/research/clarify — the pre-research clarification step.
 *
 * Non-streaming and cheap (small max_tokens, 20s cap). The response is always
 * `{ questions: [...] }`: an empty array is the normal "already clear enough,
 * go research" answer and also what every failure path degrades to, so the
 * frontend never blocks the research on this endpoint.
 */
researchRouter.post(
  '/api/research/clarify',
  wrapAsync(async (req, res) => {
    const { question, conversationContext, model, baseUrl, apiKey } = (req.body ?? {}) as {
      question?: string;
      conversationContext?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
    };
    if (
      !question ||
      typeof question !== 'string' ||
      question.trim().length === 0 ||
      question.length > 10_000
    ) {
      res
        .status(400)
        .json({ error: 'question must be a non-empty string of at most 10000 characters' });
      return;
    }
    if (
      conversationContext !== undefined &&
      (typeof conversationContext !== 'string' || conversationContext.length > 10_000)
    ) {
      res.status(400).json({ error: 'invalid conversationContext' });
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
      const questions = await generateClarifyQuestions(
        question,
        credentials,
        abort.signal,
        gate.dispatcher,
        conversationContext
      );
      res.json({ questions });
    } catch (err) {
      log.warn('research clarify route failed', err);
      // Same degraded contract as the agent helper: no questions, keep going.
      res.json({ questions: [] });
    }
  })
);

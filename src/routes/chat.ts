import { Router } from 'express';
import { runChatPipeline } from '../services/chat-pipeline.js';
import type { ChatRequest, ImageInput } from '../types.js';
import { assertUrlAllowed } from '../utils/outbound.js';
import { sanitizeErrorMessage } from '../utils/abort.js';
import { createRequestAbort, initSSE } from '../utils/sse.js';
import { createAgentAuth } from '../utils/agent-auth.js';
import { log } from '../utils/logger.js';
import {
  isApiKey,
  isModelId,
  isPersonalization,
  isProviderBaseUrl,
  isThinkingDepth,
  isValidMessageList,
  MAX_IMAGES,
  MAX_TOTAL_IMAGE_CHARS,
  normalizeImage,
  normalizeTextAttachments,
} from '../utils/validation.js';

export const chatRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
chatRouter.use(createAgentAuth());

chatRouter.post('/api/chat', async (req, res) => {
  const body = (req.body ?? {}) as Partial<ChatRequest>;

  if (!isValidMessageList(body.messages)) {
    res.status(400).json({ error: 'messages must be a non-empty array of valid messages' });
    return;
  }
  if (!isThinkingDepth(body.thinkingDepth) || !isModelId(body.model)) {
    res.status(400).json({ error: 'invalid thinkingDepth or model' });
    return;
  }
  if (!isProviderBaseUrl(body.baseUrl) || !isApiKey(body.apiKey)) {
    res.status(400).json({ error: 'invalid provider configuration' });
    return;
  }
  if (!isPersonalization(body.personalization)) {
    res.status(400).json({ error: 'invalid personalization settings' });
    return;
  }
  const attachments = normalizeTextAttachments(body.attachments);
  if (!attachments) {
    res.status(400).json({ error: 'invalid text attachments' });
    return;
  }

  const images: ImageInput[] = [];
  if (Array.isArray(body.images)) {
    for (const img of body.images) {
      const normalized = normalizeImage(img);
      if (!normalized) {
        res.status(400).json({ error: 'invalid image payload' });
        return;
      }
      images.push(normalized);
    }
  }
  if (
    images.length > MAX_IMAGES ||
    images.reduce((sum, image) => sum + image.data.length, 0) > MAX_TOTAL_IMAGE_CHARS
  ) {
    res.status(413).json({ error: 'too many or too-large images' });
    return;
  }

  const allowed = await assertUrlAllowed(body.baseUrl ?? '');
  if (allowed) {
    res.status(400).json({ error: allowed });
    return;
  }

  // Only switch to SSE after all synchronous validation has passed, so
  // malformed requests stay ordinary JSON 4xx responses.
  const sendEvent = initSSE(res);
  const controller = createRequestAbort(req, res);

  try {
    await runChatPipeline({
      messages: body.messages,
      images,
      thinkingDepth: body.thinkingDepth,
      model: body.model,
      personalization: body.personalization,
      attachments,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      signal: controller.signal,
      sendEvent,
    });
  } catch (err) {
    if (!controller.signal.aborted) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      log.warn('chat pipeline failed', err);
      sendEvent('error', { message: sanitizeErrorMessage(msg) });
    }
  }

  if (!res.writableEnded) res.end();
});

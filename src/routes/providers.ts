import { Router } from 'express';
import { normalizeChatUrl } from '../providers/credentials.js';
import { withTimeout, readErrorBody } from '../utils/abort.js';
import { assertUrlAllowed } from '../utils/outbound.js';
import { createAgentAuth } from '../utils/agent-auth.js';
import { isApiKey, isProviderBaseUrl } from '../utils/validation.js';

export const providersRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
providersRouter.use(createAgentAuth());

const TEST_TIMEOUT_MS = 10_000;

/**
 * POST /api/providers/test — verify a custom provider configuration by
 * issuing a minimal completion request against it.
 */
providersRouter.post('/api/providers/test', async (req, res) => {
  const { baseUrl, apiKey, apiFormat, model } = (req.body ?? {}) as {
    baseUrl?: string;
    apiKey?: string;
    apiFormat?: string;
    model?: string;
  };

  if (!baseUrl || !apiKey) {
    res.status(400).json({ success: false, error: '缺少 Base URL 或 API Key' });
    return;
  }
  if (!isProviderBaseUrl(baseUrl)) {
    res.status(400).json({ success: false, error: 'Base URL 必须是合法的 http(s) 地址' });
    return;
  }
  if (!isApiKey(apiKey)) {
    res.status(400).json({ success: false, error: 'API Key 无效' });
    return;
  }

  const allowed = await assertUrlAllowed(baseUrl);
  if (allowed) {
    res.status(400).json({ success: false, error: allowed });
    return;
  }

  let url: string;
  let headers: Record<string, string>;
  let body: string;

  if (apiFormat === 'anthropic-messages') {
    url = baseUrl.replace(/\/+$/, '') + '/v1/messages';
    headers = {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    body = JSON.stringify({
      model: model || 'claude-3-haiku-20240307',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'Hi' }],
    });
  } else {
    url = normalizeChatUrl(baseUrl);
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    body = JSON.stringify({
      model: model || 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 1,
    });
  }

  const timeout = withTimeout(undefined, TEST_TIMEOUT_MS);
  try {
    // redirect: 'manual' — never follow 3xx, so Authorization / x-api-key
    // cannot be forwarded to a redirect target (307/308 would replay headers).
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: timeout.signal,
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      res.json({ success: false, error: `HTTP ${response.status}: 重定向不被允许` });
      return;
    }
    if (response.ok) {
      res.json({ success: true });
      return;
    }
    const text = await readErrorBody(response);
    res.json({ success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` });
  } catch (err) {
    res.json({ success: false, error: err instanceof Error ? err.message : '请求失败' });
  } finally {
    timeout.cleanup();
  }
});

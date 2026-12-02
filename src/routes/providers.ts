import { Router } from 'express';
import { config } from '../config.js';
import { normalizeChatUrl } from '../providers/credentials.js';
import { withTimeout, readErrorBody, sanitizeErrorMessage } from '../utils/abort.js';
import { createRequestAbort } from '../utils/sse.js';
import { assertUrlAllowedWithPin, outboundFetch } from '../utils/outbound.js';
import { providerHeadersForUrl } from '../utils/provider-headers.js';
import { agentAuth } from '../utils/agent-auth.js';
import { probeLocalProviders } from '../services/local-models.js';
import { catalogMetaFor, fetchProviderModels } from '../services/provider-models.js';
import { getModelCatalog } from '../services/dsh.js';
import { log } from '../utils/logger.js';
import { isApiKey, isModelId, isProviderBaseUrl } from '../utils/validation.js';
import { wrapAsync } from '../utils/async-handler.js';

export const providersRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
providersRouter.use(agentAuth);

const TEST_TIMEOUT_MS = 10_000;
// Frontend sends these three; openai-chat/openai kept as legacy aliases.
const ALLOWED_API_FORMATS = new Set([
  'chat-completions',
  'anthropic-messages',
  'responses',
  'openai-chat',
  'openai',
]);

/**
 * GET /api/providers/local — probe the known local inference servers
 * (Ollama, LM Studio) and report the models they are serving.
 *
 * Read-only and unparameterized on purpose: the probe targets come from a
 * fixed table of loopback endpoints, so this cannot be pointed at an arbitrary
 * host. Answers 200 with an empty list when nothing is running — "no local
 * server" is a normal state, not an error.
 */
providersRouter.get(
  '/api/providers/local',
  wrapAsync(async (_req, res) => {
    const result = await probeLocalProviders();
    res.json(result);
  })
);

const MAX_META_IDS = 40;
const MAX_META_ID_CHARS = 120;

/** One id, trimmed and capped. Blank after trim is dropped by the caller. */
function clipModelId(value: string): string {
  return value.trim().slice(0, MAX_META_ID_CHARS);
}

/**
 * `?ids=a,b` (batch, used when the composer back-fills models that were saved
 * before their catalog metadata existed) or the legacy `?id=` (one model, the
 * add-model form). Deduped, capped, never a guess about what the caller meant.
 */
function metaIdsFromQuery(query: { id?: unknown; ids?: unknown }): {
  batch: boolean;
  ids: string[];
} {
  if (typeof query.ids === 'string') {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const part of query.ids.split(',')) {
      const id = clipModelId(part);
      if (!id || seen.has(id) || ids.length >= MAX_META_IDS) continue;
      seen.add(id);
      ids.push(id);
    }
    return { batch: true, ids };
  }
  const id = typeof query.id === 'string' ? clipModelId(query.id) : '';
  return { batch: false, ids: id ? [id] : [] };
}

/**
 * GET /api/providers/model-meta?id=<modelId> — public-catalog metadata for one
 * model id (context window / output cap / modalities / thinking levels),
 * powering the 智能配置 toggle in the add-model form: type an id, the fields
 * fill themselves. `?ids=a,b` returns `{ metas }` for the same lookup, so a
 * page load can back-fill every configured model in one round trip. Numeric
 * `contextWindow`/`maxTokens` and the pi-ai `reasoningEfforts` map ride along
 * for consumers that store counts and wire maps (the Code-mode 模型设置页)
 * rather than displaying them.
 *
 * Best-effort by contract: an unknown id or a catalog outage answers 200 with
 * an empty object ("nothing known"), never an error and never a guess.
 */
providersRouter.get(
  '/api/providers/model-meta',
  wrapAsync(async (req, res) => {
    const { batch, ids } = metaIdsFromQuery(req.query);
    if (!batch && ids.length === 0) {
      res.json({ id: '', meta: {} });
      return;
    }
    let catalog: Record<string, Record<string, unknown>> = {};
    // Same hermeticity rule as the chat path (config.chatModelCatalog): under
    // NODE_ENV=test the lookup is skipped so a test run never resolves real DNS
    // for metadata it does not assert on.
    if (config.chatModelCatalog && ids.length > 0) {
      try {
        catalog = await getModelCatalog();
      } catch (err) {
        log.debug(
          `[providers] model-meta catalog unavailable: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (batch) {
      const metas: Record<string, ReturnType<typeof catalogMetaFor>> = {};
      for (const id of ids) metas[id] = catalogMetaFor(catalog, id);
      res.json({ metas });
      return;
    }
    res.json({ id: ids[0], meta: catalogMetaFor(catalog, ids[0]) });
  })
);

/**
 * POST /api/providers/models — fetch the model list of a provider the user
 * configured themselves (`GET {baseUrl}/models` with the provider's own key).
 *
 * The counterpart to 发现本地模型 for non-loopback gateways: the user fills in a
 * Base URL and key once, and the model list — plus whatever metadata the gateway
 * or the public catalog publishes — lands in settings. Same SSRF gate, same
 * "never follow a redirect with the key" rule and same error mapping as the
 * connection test below.
 */
providersRouter.post(
  '/api/providers/models',
  wrapAsync(async (req, res) => {
    const { baseUrl, apiKey, apiFormat } = (req.body ?? {}) as {
      baseUrl?: string;
      apiKey?: string;
      apiFormat?: string;
    };

    if (!baseUrl) {
      res.status(400).json({ success: false, error: '缺少 Base URL' });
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
    if (apiFormat !== undefined && !ALLOWED_API_FORMATS.has(apiFormat)) {
      res.status(400).json({
        success: false,
        error: 'apiFormat 无效（仅支持 chat-completions / anthropic-messages / responses）',
      });
      return;
    }

    const result = await fetchProviderModels({ baseUrl, apiKey, apiFormat });
    if (!result.ok) {
      // A vetted-host refusal is the caller's bad input (400); a transport
      // failure is ours (502); an upstream answer — 401, 404, a redirect — is
      // reported as data (200), exactly like the connection test.
      const status = result.kind === 'blocked' ? 400 : result.kind === 'network' ? 502 : 200;
      res.status(status).json({ success: false, error: result.error });
      return;
    }
    res.json({ success: true, baseUrl, models: result.models });
  })
);

/**
 * POST /api/providers/test — verify a custom provider configuration by
 * issuing a minimal completion request against it.
 */
providersRouter.post(
  '/api/providers/test',
  wrapAsync(async (req, res) => {
    const { baseUrl, apiKey, apiFormat, model } = (req.body ?? {}) as {
      baseUrl?: string;
      apiKey?: string;
      apiFormat?: string;
      model?: string;
    };

    if (!baseUrl) {
      res.status(400).json({ success: false, error: '缺少 Base URL' });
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
    // Cap `model` like every other route: unbounded strings would be forwarded
    // verbatim into the upstream request body.
    if (!isModelId(model)) {
      res.status(400).json({ success: false, error: '模型 ID 无效' });
      return;
    }
    if (apiFormat !== undefined && !ALLOWED_API_FORMATS.has(apiFormat)) {
      res.status(400).json({
        success: false,
        error: 'apiFormat 无效（仅支持 chat-completions / anthropic-messages / responses）',
      });
      return;
    }

    const gate = await assertUrlAllowedWithPin(baseUrl);
    if (gate.error) {
      res.status(400).json({ success: false, error: gate.error });
      return;
    }

    let url: string;
    let headers: Record<string, string>;
    let body: string;

    const key = apiKey || '';
    if (apiFormat === 'anthropic-messages') {
      url = baseUrl.replace(/\/+$/, '') + '/v1/messages';
      headers = {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(key ? { 'x-api-key': key } : {}),
      };
      body = JSON.stringify({
        model: model || 'claude-3-haiku-20240307',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'Hi' }],
      });
    } else if (apiFormat === 'responses') {
      url = baseUrl.replace(/\/+$/, '') + '/responses';
      headers = {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      };
      // Keep the probe minimal: no token-cap params. Providers disagree on the
      // name/minimum (max_output_tokens vs max_tokens, min 1 vs 16+), and a
      // reasoning model rejects max_output_tokens:1 outright — a bare 'Hi'
      // costs almost nothing even uncapped.
      body = JSON.stringify({
        model: model || 'gpt-4o-mini',
        input: 'Hi',
        store: false,
      });
    } else {
      url = normalizeChatUrl(baseUrl);
      headers = {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      };
      body = JSON.stringify({
        model: model || 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Hi' }],
        max_tokens: 1,
      });
    }

    const abort = createRequestAbort(req, res);
    const timeout = withTimeout(abort.signal, TEST_TIMEOUT_MS);
    // Operator-configured per-host extras; explicit auth/content headers win.
    headers = { ...providerHeadersForUrl(config.providerHeaders, url), ...headers };
    try {
      // redirect: 'manual' — never follow 3xx, so Authorization / x-api-key
      // cannot be forwarded to a redirect target (307/308 would replay headers).
      const response = await outboundFetch(url, {
        method: 'POST',
        headers,
        body,
        signal: timeout.signal,
        redirect: 'manual',
        dispatcher: gate.dispatcher,
      } as RequestInit);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        res.json({ success: false, error: `HTTP ${response.status}: 重定向不被允许` });
        return;
      }
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        res.json({ success: true });
        return;
      }
      const text = await readErrorBody(response);
      // Upstream bodies are untrusted text — strip key-looking material before
      // echoing any of it back to the browser.
      const safe = sanitizeErrorMessage(text).slice(0, 200);
      res.json({ success: false, error: `HTTP ${response.status}: ${safe}` });
    } catch (err) {
      const message = sanitizeErrorMessage(err instanceof Error ? err.message : '请求失败');
      res.status(502).json({ success: false, error: message });
    } finally {
      timeout.cleanup();
    }
  })
);

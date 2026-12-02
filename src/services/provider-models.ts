/**
 * Pull the model list of a provider the user configured themselves.
 *
 * "发现本地模型" probes a fixed table of loopback servers; this is the same idea
 * for any OpenAI-compatible endpoint the user typed in: GET {baseUrl}/models
 * with the provider's own key, and read back whatever the gateway publishes —
 * ids always, and context window / output cap / input modalities when it
 * bothers to. Most gateways publish a bare id list, so the gaps are filled from
 * the public models.dev catalog (the same one Code mode and the cost panel
 * already use, fetched once and cached).
 *
 * The request goes through the same SSRF gate as chat (`assertUrlAllowedWithPin`)
 * and carries the pinned dispatcher (`outboundFetch`) for the same reason: a
 * browser page must not be able to aim this endpoint at an internal address,
 * and the key must never be sent anywhere the gate did not vet.
 *
 * Best-effort by contract: a blocked host, an upstream error and an empty list
 * are all answers, never exceptions. The caller maps them to HTTP.
 */
import { config } from '../config.js';
import { assertUrlAllowedWithPin, outboundFetch } from '../utils/outbound.js';
import { sanitizeErrorMessage } from '../utils/abort.js';
import { readCapped } from './local-models.js';
import { getModelCatalog } from './dsh.js';
import { reasoningEffortsForEntry, thinkingLevelsForEntry } from './dsh/catalog.js';

/** Bound one discovery: a hung gateway must not park the settings panel. */
const MODELS_TIMEOUT_MS = 8_000;
/** A hostile gateway must not be able to stream an unbounded model list at us. */
const MAX_MODELS = 200;
const MAX_MODEL_ID_CHARS = 200;

/** One model as the frontend settings store it (see renderCustomDetail). */
export interface ProviderModelInfo {
  id: string;
  displayName: string;
  /** Free-text window for the settings field ("128K" or "200000"). */
  contextLength?: string;
  maxOutputTokens?: string;
  /** ['text'] or ['text', 'image']. */
  inputTypes?: string[];
  /**
   * Composer depths from the public catalog (`none` plus the model's effort
   * values). Absent when the catalog does not say.
   */
  thinkingLevels?: string[];
  /** False only when the catalog explicitly says the model cannot reason. */
  thinking?: boolean;
}

export type ProviderModelsResult =
  | { ok: true; models: ProviderModelInfo[] }
  | { ok: false; kind: 'blocked' | 'upstream' | 'network'; error: string };

export interface FetchProviderModelsInput {
  baseUrl: string;
  apiKey?: string;
  apiFormat?: string;
}

export interface FetchProviderModelsOptions {
  /** Injected for tests; defaults to the pinned outbound fetch. */
  fetchImpl?: typeof fetch;
  /** Public-catalog enrichment (default: `config.chatModelCatalog`). */
  enrich?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function positiveInt(value: unknown): number | undefined {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Walk dotted paths (`limit.context`) and return the first positive integer. */
function numberAt(entry: Record<string, unknown>, paths: string[]): number | undefined {
  for (const path of paths) {
    let node: unknown = entry;
    for (const key of path.split('.')) {
      node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined;
    }
    const num = positiveInt(node);
    if (num !== undefined) return num;
  }
  return undefined;
}

/**
 * Render a token count the way the settings field speaks it: clean thousands as
 * "128K" (what `parseContextLength` reads back losslessly), anything else as
 * digits. Never round: the context budget is computed from this number.
 */
function formatWindow(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  return tokens >= 1000 && tokens % 1000 === 0 ? `${tokens / 1000}K` : String(tokens);
}

/** Where gateways have been seen to publish the context window. */
const CONTEXT_PATHS = [
  'context_length',
  'context_window',
  'context_size',
  'max_context_length',
  'limit.context',
  'top_provider.context_length',
];

/** …and the output cap. */
const OUTPUT_PATHS = [
  'max_output_tokens',
  'max_completion_tokens',
  'limit.output',
  'top_provider.max_completion_tokens',
];

/** Where input modalities are published, when they are published at all. */
const MODALITY_PATHS = ['input_modalities', 'modalities.input', 'architecture.input_modalities'];

function modalityList(entry: Record<string, unknown>): string[] | undefined {
  for (const path of MODALITY_PATHS) {
    let node: unknown = entry;
    for (const key of path.split('.')) {
      node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined;
    }
    if (!Array.isArray(node)) continue;
    const filtered = node.filter((m): m is string => m === 'text' || m === 'image');
    if (filtered.length === 0) continue;
    return filtered.includes('image') ? ['text', 'image'] : ['text'];
  }
  return undefined;
}

/**
 * Read the OpenAI list shape (`{ data: [{ id, … }] }`) plus the per-entry
 * metadata variants above. Pure: the payload is untrusted JSON and nothing here
 * touches the network.
 */
export function parseProviderModels(payload: unknown): ProviderModelInfo[] {
  if (!payload || typeof payload !== 'object') return [];
  const list = (payload as Record<string, unknown>).data;
  if (!Array.isArray(list)) return [];
  const models: ProviderModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (models.length >= MAX_MODELS) break;
    const entry = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const id = str(entry?.id).slice(0, MAX_MODEL_ID_CHARS);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model: ProviderModelInfo = {
      id,
      displayName: str(entry?.display_name ?? entry?.name) || id,
    };
    const context = entry ? numberAt(entry, CONTEXT_PATHS) : undefined;
    if (context !== undefined) model.contextLength = formatWindow(context);
    const maxOut = entry ? numberAt(entry, OUTPUT_PATHS) : undefined;
    if (maxOut !== undefined) model.maxOutputTokens = String(maxOut);
    const inputTypes = entry ? modalityList(entry) : undefined;
    if (inputTypes) model.inputTypes = inputTypes;
    models.push(model);
  }
  return models;
}

/**
 * The models.dev entry for a model id, with the same provider-preference order
 * as the price lookup (model-pricing.ts) and the chat-path window resolver
 * (model-limits.ts): opencode siblings first, then a deterministic full scan, so
 * a model only one provider lists still gets its metadata.
 */
function catalogEntryFor(
  catalog: Record<string, Record<string, unknown>>,
  modelId: string
): Record<string, unknown> | undefined {
  const modelsOf = (pid: string): Record<string, unknown> => {
    const entry = catalog[pid];
    if (!entry || typeof entry !== 'object') return {};
    const models = entry.models;
    return models && typeof models === 'object' ? (models as Record<string, unknown>) : {};
  };
  for (const pid of ['opencode', 'opencode-go']) {
    const entry = modelsOf(pid)[modelId];
    if (entry && typeof entry === 'object') return entry as Record<string, unknown>;
  }
  for (const pid of Object.keys(catalog)) {
    if (pid === 'opencode' || pid === 'opencode-go') continue;
    const entry = modelsOf(pid)[modelId];
    if (entry && typeof entry === 'object') return entry as Record<string, unknown>;
  }
  return undefined;
}

/**
 * The public-catalog metadata for ONE model id — the "智能配置" behind the
 * manual add-model form: the user types an id and the window / output cap /
 * modalities arrive from the catalog instead of from memory.
 *
 * Returns only what the catalog actually knows; an unknown model is an empty
 * object, never a guess.
 */
export interface CatalogModelMeta {
  displayName?: string;
  contextLength?: string;
  /** Token count behind contextLength — for surfaces storing counts, not text. */
  contextWindow?: number;
  maxOutputTokens?: string;
  /** Token count behind maxOutputTokens (the harness draft's `maxTokens`). */
  maxTokens?: number;
  inputTypes?: string[];
  thinkingLevels?: string[];
  thinking?: boolean;
  /**
   * pi-ai effort→wire map (the harness's per-model 思考等级), absent when the
   * catalog knows no reasoning levels — never a guess.
   */
  reasoningEfforts?: Record<string, string | null>;
}

export function catalogMetaFor(
  catalog: Record<string, Record<string, unknown>>,
  modelId: string
): CatalogModelMeta {
  // A null/broken catalog is "nothing known", not a crash: the caller is a
  // settings form, and the user typing an id must never produce a 500.
  if (!catalog || typeof catalog !== 'object') return {};
  const id = modelId.trim();
  const entry = catalogEntryFor(catalog, id);
  if (!entry) return {};
  const meta: CatalogModelMeta = {};
  const name = str(entry.name);
  if (name) meta.displayName = name;
  const context = numberAt(entry, ['limit.context']);
  if (context !== undefined) {
    meta.contextLength = formatWindow(context);
    meta.contextWindow = context;
  }
  const output = numberAt(entry, ['limit.output']);
  if (output !== undefined) {
    meta.maxOutputTokens = String(output);
    meta.maxTokens = output;
  }
  const modalities = entry.modalities;
  if (modalities && typeof modalities === 'object') {
    const input = (modalities as Record<string, unknown>).input;
    if (Array.isArray(input)) {
      const filtered = input.filter((m): m is string => m === 'text' || m === 'image');
      if (filtered.length > 0) {
        meta.inputTypes = filtered.includes('image') ? ['text', 'image'] : ['text'];
      }
    }
  }
  const thinking = thinkingLevelsForEntry(catalog, entry, id);
  if (thinking) {
    meta.thinking = thinking.thinking;
    meta.thinkingLevels = thinking.thinkingLevels;
  }
  const efforts = reasoningEffortsForEntry(catalog, entry, id);
  if (efforts) meta.reasoningEfforts = efforts;
  return meta;
}

/**
 * Fill the metadata gaps from the public catalog. Gateway-provided values win:
 * the operator's own endpoint is the authority on its own models, the catalog is
 * only the fallback for the (common) bare list.
 */
export function enrichFromCatalog(
  models: ProviderModelInfo[],
  catalog: Record<string, Record<string, unknown>>
): ProviderModelInfo[] {
  if (!catalog || typeof catalog !== 'object') return models;
  for (const model of models) {
    const entry = catalogEntryFor(catalog, model.id);
    if (!entry) continue;
    if (model.contextLength === undefined) {
      const context = numberAt(entry, ['limit.context']);
      if (context !== undefined) model.contextLength = formatWindow(context);
    }
    if (model.maxOutputTokens === undefined) {
      const output = numberAt(entry, ['limit.output']);
      if (output !== undefined) model.maxOutputTokens = String(output);
    }
    if (model.inputTypes === undefined) {
      const modalities = entry.modalities;
      if (modalities && typeof modalities === 'object') {
        const input = (modalities as Record<string, unknown>).input;
        if (Array.isArray(input)) {
          const filtered = input.filter((m): m is string => m === 'text' || m === 'image');
          if (filtered.length > 0) {
            model.inputTypes = filtered.includes('image') ? ['text', 'image'] : ['text'];
          }
        }
      }
    }
    if (model.thinkingLevels === undefined || model.thinking === undefined) {
      const thinking = thinkingLevelsForEntry(catalog, entry, model.id);
      if (thinking) {
        if (model.thinkingLevels === undefined) model.thinkingLevels = thinking.thinkingLevels;
        if (model.thinking === undefined) model.thinking = thinking.thinking;
      }
    }
  }
  return models;
}

/**
 * The models endpoint for a base URL, mirroring how the chat URL is derived
 * (`normalizeChatUrl`): the path is kept and the suffix appended. The Anthropic
 * dialect keeps its `/v1` segment, exactly like the `/v1/messages` probe.
 */
export function normalizeModelsUrl(baseUrl: string, apiFormat?: string): string {
  const suffix = apiFormat === 'anthropic-messages' ? '/v1/models' : '/models';
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.toLowerCase().endsWith(suffix) ? path : path + suffix;
  return url.toString();
}

/** Auth headers per dialect — the same split as POST /api/providers/test. */
function modelsHeaders(apiKey: string, apiFormat?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (!apiKey) return headers; // keyless local providers (Ollama, LM Studio)
  if (apiFormat === 'anthropic-messages') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

/**
 * Fetch one provider's model list. Never throws: every failure comes back as a
 * typed result the route maps to a status code.
 */
export async function fetchProviderModels(
  input: FetchProviderModelsInput,
  options: FetchProviderModelsOptions = {}
): Promise<ProviderModelsResult> {
  const gate = await assertUrlAllowedWithPin(input.baseUrl);
  if (gate.error) return { ok: false, kind: 'blocked', error: gate.error };

  const url = normalizeModelsUrl(input.baseUrl, input.apiFormat);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const init: RequestInit & { dispatcher?: unknown } = {
    method: 'GET',
    headers: modelsHeaders(input.apiKey || '', input.apiFormat),
    // redirect: 'manual' — never follow 3xx, so the key cannot be replayed to a
    // redirect target (same rule as the connection test).
    redirect: 'manual',
    signal,
  };

  let response: Response;
  try {
    response = options.fetchImpl
      ? await options.fetchImpl(url, init as RequestInit)
      : await outboundFetch(url, { ...init, dispatcher: gate.dispatcher } as RequestInit);
  } catch (err) {
    // Timeouts land here too (the signal aborts the fetch): both are transport
    // failures the caller reports as 502, never as a wrong model list.
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, kind: 'network', error: sanitizeErrorMessage(message) };
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, kind: 'upstream', error: `HTTP ${response.status}: 重定向不被允许` };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, kind: 'upstream', error: `HTTP ${response.status}` };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await readCapped(response));
  } catch {
    return { ok: false, kind: 'upstream', error: '响应不是有效的 JSON' };
  }
  const models = parseProviderModels(payload);

  // Catalog enrichment is metadata only: a catalog outage must cost the user
  // nothing, so it runs after the list is already known-good.
  const enrich = options.enrich ?? config.chatModelCatalog;
  if (enrich) {
    try {
      enrichFromCatalog(models, await getModelCatalog());
    } catch {
      /* unknown model is a normal outcome, not a failure */
    }
  }
  return { ok: true, models };
}

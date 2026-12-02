/**
 * Per-model context/output limits, extracted from the models.dev catalog.
 *
 * The catalog is already fetched, cached and SSRF-gated in `services/dsh.ts`
 * (where it lights up the Code-mode model picker) and reused by
 * `services/model-pricing.ts` for the cost panel. This module reuses it once
 * more for the chat path: the character budget a turn is trimmed to is derived
 * from the selected model's context window instead of a fixed constant.
 *
 * Same shape and provider-preference order as `model-pricing`, and the same
 * best-effort contract: an unknown model, a missing `limit` block or a catalog
 * outage must degrade to "unknown", never to a wrong number.
 */

import { getModelCatalog } from './dsh.js';

export interface ModelLimits {
  /** Total context window in tokens (`limit.context`). */
  context?: number;
  /** Output cap in tokens (`limit.output`), when published. */
  output?: number;
}

/** Providers whose entries are preferred when the same id appears several times. */
const PREFERRED_PROVIDERS = ['opencode', 'opencode-go'];

type Catalog = Record<string, Record<string, unknown>>;

function positiveNumber(value: unknown): number | undefined {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

/** Extract `{context, output}` from one catalog model entry. */
function limitsOf(entry: unknown): ModelLimits | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const limit = (entry as Record<string, unknown>).limit;
  if (!limit || typeof limit !== 'object') return undefined;
  const record = limit as Record<string, unknown>;
  const context = positiveNumber(record.context);
  const output = positiveNumber(record.output);
  if (context === undefined && output === undefined) return undefined;
  // Only present fields: a half-published entry must not carry `output:
  // undefined` around, which reads as "known to be unlimited" at a glance.
  return {
    ...(context !== undefined ? { context } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

function modelsOfProvider(catalog: Catalog, providerId: string): Record<string, unknown> {
  const entry = catalog[providerId];
  if (!entry || typeof entry !== 'object') return {};
  const models = (entry as Record<string, unknown>).models;
  return models && typeof models === 'object' ? (models as Record<string, unknown>) : {};
}

/**
 * Limits for one model id.
 *
 * A model id can be listed by several providers; the same preference order as
 * the metadata merge in dsh.ts and the price lookup in model-pricing.ts is
 * used, so the window the budget is computed from matches the entry the rest of
 * the app already trusts for that model.
 */
export function extractModelLimits(
  catalog: Catalog,
  modelId: string,
  providerId?: string
): ModelLimits | undefined {
  const id = typeof modelId === 'string' ? modelId.trim() : '';
  if (!id || !catalog || typeof catalog !== 'object') return undefined;
  const skip = new Set<string>();
  const tryProvider = (pid: string): ModelLimits | undefined => {
    if (skip.has(pid)) return undefined;
    skip.add(pid);
    return limitsOf(modelsOfProvider(catalog, pid)[id]);
  };
  if (providerId) {
    const hit = tryProvider(providerId);
    if (hit) return hit;
  }
  for (const preferred of PREFERRED_PROVIDERS) {
    const hit = tryProvider(preferred);
    if (hit) return hit;
  }
  for (const pid of Object.keys(catalog)) {
    const hit = tryProvider(pid);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * How long the chat path is willing to wait for the catalog before answering
 * with the fallback budget. The client normally supplies the window itself, so
 * this only covers clients that did not (and a slow catalog must never delay a
 * turn's first token beyond this).
 */
const CATALOG_WAIT_MS = 1_500;

/**
 * Model id → context window, so the ~1 MB catalog is parsed once per model.
 *
 * Only a conclusive lookup is stored: a model the catalog ANSWERED about (with
 * or without a window). A failed/timed-out fetch is not an answer, and caching
 * it as `undefined` used to pin that model to the 80 000-char fallback for the
 * life of the process after a single blip — a 128 K model then lost ~3x of its
 * budget until restart.
 */
const windowCache = new Map<string, number | undefined>();

/** Test seam: the resolver memoizes per process, exactly like the catalog itself. */
export function _resetContextWindowCache(): void {
  windowCache.clear();
}

export interface ResolveContextWindowInput {
  /** Model id from the request. */
  model?: string;
  /** Window already supplied by the client — preferred, and skips the catalog. */
  requested?: number;
  /** Set false to never touch the network (tests, hermetic deployments). */
  allowCatalog: boolean;
}

/**
 * The context window (in tokens) to budget this turn against.
 *
 * Order: the client's own value (it knows the model's configured length) →
 * the models.dev catalog → `undefined`, which makes the caller fall back to the
 * historical constant budget. The catalog lookup is best-effort by design: it
 * is capped by `CATALOG_WAIT_MS`, swallows every failure, and treats "unknown
 * model" as a normal outcome — a metadata miss must cost the user nothing.
 */
export async function resolveContextWindow(
  input: ResolveContextWindowInput
): Promise<number | undefined> {
  if (typeof input.requested === 'number' && Number.isFinite(input.requested)) {
    return input.requested;
  }
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!model || !input.allowCatalog) return undefined;
  if (windowCache.has(model)) return windowCache.get(model);

  let timedOut = false;
  let resolved: number | undefined;
  try {
    const catalog = await Promise.race([
      getModelCatalog(),
      new Promise<Record<string, Record<string, unknown>>>((resolve) => {
        setTimeout(() => {
          timedOut = true;
          resolve({});
        }, CATALOG_WAIT_MS).unref?.();
      }),
    ]);
    // An empty catalog means "no answer" (the race fired, or dsh.ts swallowed a
    // transport error), never "catalog says this model is unknown". Caching it
    // would make one blip permanent.
    if (!timedOut && Object.keys(catalog).length === 0) return undefined;
    resolved = extractModelLimits(catalog, model)?.context;
  } catch {
    return undefined;
  }
  if (timedOut) return undefined;
  windowCache.set(model, resolved);
  return resolved;
}

/**
 * Per-model pricing, sourced from the public models.dev catalog.
 *
 * The chat client captures token usage per turn (see `done.usage`) and needs a
 * unit price to turn that into money. models.dev publishes `cost.input` /
 * `cost.output` in USD per million tokens for most models, and the catalog is
 * already fetched (and cached, and SSRF-gated) in services/dsh.ts for Code mode
 * — so this module only has to extract, not fetch.
 *
 * Everything here is best-effort: an unknown model, a missing cost block or a
 * catalog outage must degrade to "tokens, no cost" rather than to a wrong number.
 */

/** USD per 1,000,000 tokens. */
export interface ModelPrice {
  input: number;
  output: number;
}

/** Providers whose entries are preferred when the same id appears several times. */
const PREFERRED_PROVIDERS = ['opencode', 'opencode-go'];

type Catalog = Record<string, Record<string, unknown>>;

function positiveNumber(value: unknown): number | undefined {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/** Extract `{input, output}` from one catalog model entry, if it carries costs. */
function priceOf(entry: unknown): ModelPrice | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const cost = (entry as Record<string, unknown>).cost;
  if (!cost || typeof cost !== 'object') return undefined;
  const record = cost as Record<string, unknown>;
  const input = positiveNumber(record.input);
  const output = positiveNumber(record.output);
  // Require both: a half-known price would silently under-report the total.
  if (input === undefined || output === undefined) return undefined;
  return { input, output };
}

function modelsOfProvider(catalog: Catalog, providerId: string): Record<string, unknown> {
  const entry = catalog[providerId];
  if (!entry || typeof entry !== 'object') return {};
  const models = (entry as Record<string, unknown>).models;
  return models && typeof models === 'object' ? (models as Record<string, unknown>) : {};
}

/**
 * Prices for the requested model ids.
 *
 * A model id can be listed by several providers with different prices. The same
 * preference order as the metadata merge in dsh.ts is used (the caller's gateway
 * family first, then a deterministic scan), so the price shown matches the entry
 * the rest of the app already trusts for that model.
 */
export function extractModelPrices(
  catalog: Catalog,
  modelIds: string[],
  providerId?: string
): Record<string, ModelPrice> {
  const wanted = [...new Set(modelIds.filter((id) => typeof id === 'string' && id.trim()))];
  const prices: Record<string, ModelPrice> = {};
  if (wanted.length === 0) return prices;
  const remaining = new Set(wanted);

  const take = (models: Record<string, unknown>): void => {
    for (const id of [...remaining]) {
      const price = priceOf(models[id]);
      if (price) {
        prices[id] = price;
        remaining.delete(id);
      }
    }
  };

  if (providerId) take(modelsOfProvider(catalog, providerId));
  for (const preferred of PREFERRED_PROVIDERS) {
    if (remaining.size === 0) break;
    if (preferred !== providerId) take(modelsOfProvider(catalog, preferred));
  }
  for (const id of Object.keys(catalog)) {
    if (remaining.size === 0) break;
    if (id === providerId || PREFERRED_PROVIDERS.includes(id)) continue;
    take(modelsOfProvider(catalog, id));
  }
  return prices;
}

import { Router } from 'express';
import { getModelCatalog } from '../services/dsh.js';
import { extractModelPrices } from '../services/model-pricing.js';
import { agentAuth } from '../utils/agent-auth.js';
import { log } from '../utils/logger.js';
import { wrapAsync } from '../utils/async-handler.js';

export const pricingRouter = Router();

// Loopback passes; non-loopback (remote deployment) requires the bearer token.
pricingRouter.use(agentAuth);

/** Bound the request: the client asks about its own model list, not the world. */
export const MAX_PRICING_MODELS = 50;

/**
 * Parse `?models=a,b,c` into a deduplicated, bounded list.
 * Exported for tests — the query string is untrusted input.
 */
export function normalizePricingModels(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const seen = new Set<string>();
  for (const raw of value.split(',')) {
    const id = raw.trim().slice(0, 120);
    if (id) seen.add(id);
    if (seen.size >= MAX_PRICING_MODELS) break;
  }
  return [...seen];
}

/**
 * GET /api/pricing?models=<id,id>&provider=<id>
 *
 * Unit prices for the models the caller names, in USD per million tokens. Only
 * models with a published cost are returned: a model missing from the response
 * means "unknown", and the client shows tokens without inventing a price.
 */
pricingRouter.get(
  '/api/pricing',
  wrapAsync(async (req, res) => {
    const models = normalizePricingModels(req.query.models);
    if (models.length === 0) {
      res.json({ prices: {}, source: 'models.dev' });
      return;
    }
    const provider = typeof req.query.provider === 'string' ? req.query.provider.slice(0, 80) : '';
    let prices = {};
    try {
      const catalog = await getModelCatalog();
      prices = extractModelPrices(catalog, models, provider || undefined);
    } catch (err) {
      // The catalog is fetched from the public internet: a failure here must not
      // fail the request, it just means no cost readout this session.
      log.debug(
        `[pricing] catalog unavailable: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    res.json({ prices, source: 'models.dev' });
  })
);

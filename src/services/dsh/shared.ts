/**
 * The few pieces dsh/catalog.ts and dsh/llm-sync.ts both need.
 *
 * This module exists to break a cycle, not for tidiness: the catalog needs the
 * LLM request timeout and the DiscoveredModel shape, and the sync needs the
 * catalog's effort resolution. Importing either from the other would make the two
 * mutually dependent, so the shared surface lives here instead.
 */

export const LLM_FETCH_TIMEOUT_MS = 10_000;
/** Sanity cap for gateways that enumerate hundreds of ids. */
export const LLM_MAX_MODELS = 300;
export const LLM_DEFAULT_ID = 'hlabs-gateway';

export interface DiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** Request modalities (pi-ai 只认 text/image,parse 时已过滤)。 */
  input?: string[];
  /** 推理档位表:键为 pi-ai thinking level,值为线上参数(null=不发送,仅 off)。 */
  reasoningEfforts?: Record<string, string | null>;
}

/** First positive integer among OpenAI / OpenRouter style metadata fields. */
export function positiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

/**
 * The public model catalog (models.dev) and the reasoning-effort metadata it
 * supplies for the harness's provider entries.
 *
 * Split out of services/dsh.ts. The catalog is fetched once per TTL, cached in
 * module state, and merged into the harness config by dsh/llm-sync.ts; keeping
 * the fetch, the cache and the effort mapping together is what makes the TTL and
 * the "catalog unreachable" fallbacks reviewable in one place.
 *
 * Every function is pure apart from `catalogCache`, which is module-local, so
 * this module has no dependency on DshService and cannot form an import cycle
 * with it.
 */
import { assertUrlAllowedWithPin, outboundFetch } from '../../utils/outbound.js';
import { log } from '../../utils/logger.js';
import { type DiscoveredModel, LLM_FETCH_TIMEOUT_MS, positiveInt } from './shared.js';

/** pi-ai thinking level 词表(models.dev 的 effort 值与它同词表,'none' 除外)。 */
const THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
/** YAML 渲染顺序:off 在前,其余按 pi-ai 的档位递进。 */
export const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * models.dev 公开目录:按 provider id 索引的模型元数据(名称/上下文/模态/
 * reasoning_options 档位)。网关自身的 /v1/models 是裸 OpenAI 列表,不含任何
 * 能力字段,harness 的思考等级选择器靠这份目录点亮。
 */
const MODEL_CATALOG_URL = 'https://models.dev/api.json';
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
let catalogCache: { at: number; data: Record<string, Record<string, unknown>> } | null = null;

/**
 * The cached models.dev catalog, shared with the pricing endpoint so the ~1 MB
 * document is fetched once per process rather than once per feature.
 */
export async function getModelCatalog(): Promise<Record<string, Record<string, unknown>>> {
  return fetchModelCatalog();
}

export async function fetchModelCatalog(): Promise<Record<string, Record<string, unknown>>> {
  if (catalogCache && Date.now() - catalogCache.at < MODEL_CATALOG_TTL_MS) return catalogCache.data;
  if (process.env.HLABS_DSH_NO_CATALOG === '1') return catalogCache?.data ?? {};
  try {
    const gate = await assertUrlAllowedWithPin(MODEL_CATALOG_URL);
    if (gate.error) throw new Error(`catalog URL blocked: ${gate.error}`);
    const response = await outboundFetch(MODEL_CATALOG_URL, {
      signal: AbortSignal.timeout(LLM_FETCH_TIMEOUT_MS),
      redirect: 'manual',
      dispatcher: gate.dispatcher,
    } as RequestInit);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    if (!response.ok) {
      // Release the socket instead of leaving an unconsumed body parked in the
      // keep-alive pool.
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as Record<string, Record<string, unknown>>;
    if (!data || typeof data !== 'object') throw new Error('unexpected payload');
    catalogCache = { at: Date.now(), data };
  } catch (err) {
    // 目录拉取失败只损失元数据,同步本身继续(裸模型列表照常写入)。
    log.debug(
      `[dsh] 拉取模型元数据目录失败(不影响同步): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return catalogCache?.data ?? {};
}

/** Test seam: hermetic tests must not inherit a prior test's catalog cache. */
export function _resetModelCatalogCache(): void {
  catalogCache = null;
}

/**
 * 从 models.dev 条目的 reasoning_options 提取 pi-ai reasoningEfforts 表。
 * effort 字符串与 pi-ai thinking level 同词表,'none' 映射为 off(空值=不发送
 * 参数);toggle / budget_tokens / 无档位的模型给不出可表达的线格式,返回
 * undefined(与现状一致:不出现思考等级选择器)。
 */
function catalogReasoningEfforts(
  entry: Record<string, unknown>
): Record<string, string | null> | undefined {
  if (entry.reasoning !== true) return undefined;
  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options : [];
  const efforts: Record<string, string | null> = {};
  for (const opt of options) {
    if (!opt || typeof opt !== 'object') continue;
    if ((opt as Record<string, unknown>).type !== 'effort') continue;
    const values = (opt as Record<string, unknown>).values;
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value !== 'string') continue;
      if (value === 'none') efforts.off = null;
      else if (THINKING_LEVELS.has(value)) efforts[value] = value;
    }
  }
  // dsh 校验要求至少一个非 off 档位;只有 off 等于没有可调档位。
  if (!EFFORT_ORDER.some((level) => level !== 'off' && level in efforts)) return undefined;
  return efforts;
}

/**
 * 跨 provider 的思考档位兜底。目录里部分推理模型（如 opencode-go 的
 * minimax 系）只声明 toggle/budget_tokens，无法直接映射成 pi-ai 的 effort
 * 线格式，导致 Harness 里这些模型不显示思考等级。此时从目录中其他 provider
 * 的同 id 模型收集 effort 值:
 * - 优先取所有 provider 档位集合的交集（只保留被普遍声明的档位）；
 * - 交集为空时取并集中最高的一档；
 * - 完全没有 effort 数据（纯 toggle/budget）时退化为 off + high，等价于
 *   「思考开/关」。
 * 仅由调用方对 reasoning: true 的模型启用。
 */
function catalogFallbackEfforts(
  catalog: Record<string, Record<string, unknown>>,
  modelId: string
): Record<string, string | null> | undefined {
  const sets: Set<string>[] = [];
  for (const provider of Object.values(catalog)) {
    if (!provider || typeof provider !== 'object') continue;
    const models = (provider as Record<string, unknown>).models;
    if (!models || typeof models !== 'object') continue;
    const entry = (models as Record<string, unknown>)[modelId];
    if (!entry || typeof entry !== 'object') continue;
    const options = Array.isArray((entry as Record<string, unknown>).reasoning_options)
      ? ((entry as Record<string, unknown>).reasoning_options as unknown[])
      : [];
    const values = new Set<string>();
    for (const option of options) {
      if (!option || typeof option !== 'object') continue;
      if ((option as Record<string, unknown>).type !== 'effort') continue;
      const list = (option as Record<string, unknown>).values;
      if (!Array.isArray(list)) continue;
      for (const value of list) {
        if (typeof value === 'string' && THINKING_LEVELS.has(value)) values.add(value);
      }
    }
    if (values.size > 0) sets.push(values);
  }

  let levels: string[];
  if (sets.length === 0) {
    levels = ['high'];
  } else {
    const intersection = [...sets[0]].filter((level) => sets.every((set) => set.has(level)));
    levels =
      intersection.length > 0
        ? intersection
        : [
            EFFORT_ORDER.filter(
              (level) => level !== 'off' && sets.some((set) => set.has(level))
            ).pop() ?? 'high',
          ];
  }

  const efforts: Record<string, string | null> = { off: null };
  for (const level of EFFORT_ORDER) {
    if (level !== 'off' && levels.includes(level)) efforts[level] = level;
  }
  return efforts;
}

/**
 * Chat-composer thinking levels for one catalog entry.
 *
 * `none` is always offered when the model can reason, so the user can turn
 * thinking off. A model the catalog marks `reasoning: false` is off-only.
 * Unknown (no entry, or no reasoning flag) is undefined — callers must not
 * invent levels. Effort values stay in {@link EFFORT_ORDER}; `none` in the
 * catalog maps to the composer's `none`, not pi-ai's `off`.
 */
export function thinkingLevelsForEntry(
  catalog: Record<string, Record<string, unknown>>,
  entry: Record<string, unknown> | undefined,
  modelId: string
): { thinking: boolean; thinkingLevels: string[] } | undefined {
  if (!entry) return undefined;
  if (entry.reasoning === false) return { thinking: false, thinkingLevels: ['none'] };
  if (entry.reasoning !== true) return undefined;
  const efforts = reasoningEffortsForEntry(catalog, entry, modelId);
  const levels = ['none'];
  if (efforts) {
    for (const level of EFFORT_ORDER) {
      if (level !== 'off' && level in efforts) levels.push(level);
    }
  }
  if (levels.length === 1) levels.push('high');
  return { thinking: true, thinkingLevels: levels };
}

/**
 * pi-ai 线格式档位表(effort → wire spelling)for one catalog entry — the map
 * {@link thinkingLevelsForEntry} spells into chat levels, exported for a
 * surface that WRITES settings instead of rendering them (model-meta → the
 * Code-mode 设置页模型行). Same resolution as `applyCatalogMeta`: the entry's
 * own efforts first, the cross-provider fallback for a reasoning model that
 * only spells them elsewhere. undefined means "the catalog says nothing";
 * callers must not invent a map.
 */
export function reasoningEffortsForEntry(
  catalog: Record<string, Record<string, unknown>>,
  entry: Record<string, unknown> | undefined,
  modelId: string
): Record<string, string | null> | undefined {
  if (!entry || entry.reasoning !== true) return undefined;
  return catalogReasoningEfforts(entry) ?? catalogFallbackEfforts(catalog, modelId);
}

/**
 * 用 models.dev 目录填补模型元数据空缺(网关 /models 与用户手填之后的最后
 * 一层):显示名 / 上下文与输出上限 / 输入模态(裁剪到 pi-ai 认可的
 * text|image)/ 推理档位表。已存在的字段一律不覆盖。
 */
function providerModelsOf(
  catalog: Record<string, Record<string, unknown>>,
  pid: string
): Record<string, Record<string, unknown>> {
  const entry = catalog[pid];
  if (!entry || typeof entry !== 'object') return {};
  const models = (entry as Record<string, unknown>).models;
  return models && typeof models === 'object'
    ? (models as Record<string, Record<string, unknown>>)
    : {};
}

/**
 * 按优先级合并目录元数据:本次 provider id → opencode 系兄弟 →
 * 全目录同 id 扫描。网关 /models 是裸 id 列表,目录里缺失的 id(如只有别家
 * provider 收录的 hy3-preview)若无 fallback 将永远拿不到名称/上下文/思考档位。
 */
export function resolveCatalogModels(
  catalog: Record<string, Record<string, unknown>>,
  id: string,
  modelIds: string[]
): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = {};
  const needed = new Set(modelIds);
  const take = (models: Record<string, Record<string, unknown>>): void => {
    for (const mid of needed) {
      if (!(mid in merged) && models[mid] && typeof models[mid] === 'object') {
        merged[mid] = models[mid];
      }
    }
  };
  take(providerModelsOf(catalog, id));
  for (const sibling of ['opencode', 'opencode-go']) {
    if (sibling !== id) take(providerModelsOf(catalog, sibling));
  }
  if (Object.keys(merged).length < needed.size) {
    for (const pid of Object.keys(catalog)) {
      if (pid === id || pid === 'opencode' || pid === 'opencode-go') continue;
      take(providerModelsOf(catalog, pid));
      if (Object.keys(merged).length >= needed.size) break;
    }
  }
  return merged;
}

export function applyCatalogMeta(
  models: DiscoveredModel[],
  providerModels: Record<string, Record<string, unknown>>,
  fullCatalog: Record<string, Record<string, unknown>>
): void {
  for (const model of models) {
    const entry = providerModels[model.id];
    if (entry && typeof entry === 'object') {
      if (!model.name && typeof entry.name === 'string' && entry.name) model.name = entry.name;
      const limit = (entry.limit ?? {}) as Record<string, unknown>;
      if (!model.contextWindow) model.contextWindow = positiveInt(limit.context);
      if (!model.maxTokens) model.maxTokens = positiveInt(limit.output);
      if (!model.input || model.input.length === 0) {
        const modalities = (entry.modalities ?? {}) as Record<string, unknown>;
        if (Array.isArray(modalities.input)) {
          const input = modalities.input.filter((m): m is string => m === 'text' || m === 'image');
          if (input.length > 0) model.input = input;
        }
      }
      if (!model.reasoningEfforts) model.reasoningEfforts = catalogReasoningEfforts(entry);
      // The model's own provider marks it as reasoning-capable but publishes
      // no effort values (toggle/budget only): derive levels from the other
      // providers' entries for the same id.
      if (!model.reasoningEfforts && (entry as Record<string, unknown>).reasoning === true) {
        model.reasoningEfforts = catalogFallbackEfforts(fullCatalog, model.id);
      }
    }
  }
}

/** Render the managed provider entry (indented under `llm-pi-ai.providers`). */

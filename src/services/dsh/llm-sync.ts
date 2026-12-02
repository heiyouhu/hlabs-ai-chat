// ─── Model-source sync (Code 模式模型自动发现) ───

/**
 * The harness never auto-refreshes a provider's model catalog — settings.yaml
 * is the only thing a route serves. When HLABS_DSH_LLM_BASE_URL points at an
 * OpenAI-compatible gateway, HLabs fetches `{baseURL}/models` itself and
 * rewrites the provider entry named by HLABS_DSH_LLM_ID in the harness
 * settings on every boot / manual restart, so the Code-mode model picker
 * stays current without touching the harness UI. Only that one entry is
 * managed — sibling providers (hand-configured or inherited from a standalone
 * harness install) are preserved verbatim; fetch failures keep whatever
 * settings.yaml already has.
 *
 * Split out of services/dsh.ts, which had grown to ~2 400 lines and mixed this
 * sync with process supervision, workspace seeding and the model catalog.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../../utils/logger.js';
import { assertUrlAllowedWithPin, outboundFetch } from '../../utils/outbound.js';
import {
  applyCatalogMeta,
  EFFORT_ORDER,
  fetchModelCatalog,
  resolveCatalogModels,
} from './catalog.js';
import {
  type DiscoveredModel,
  LLM_DEFAULT_ID,
  LLM_FETCH_TIMEOUT_MS,
  LLM_MAX_MODELS,
  positiveInt,
} from './shared.js';
import { readCredentialRef, upsertCredentialRef } from './credentials.js';
import {
  inheritModelMeta,
  MANAGED_BLOCK_MARKER,
  parseExistingModelMeta,
  providerEntryText,
  upsertManagedProvider,
  yamlString,
} from './yaml-config.js';

/**
 * Extra request headers for the managed provider, as a JSON object
 * (`HLABS_DSH_LLM_HEADERS`, e.g. `{"x-opencode-session":"<uuid>"}`).
 *
 * Some gateways refuse a generic OpenAI-compatible client without a
 * proprietary header — opencode.ai's "Go" endpoint answers
 * `400 MissingSessionID` unless `x-opencode-session` is present. Because the
 * managed entry is rebuilt on every sync, adding such a header by hand to
 * settings.yaml would not survive the next boot, so it has to be emitted here.
 * Invalid input is reported and ignored rather than failing the sync.
 */
function llmProviderHeaders(): Record<string, string> {
  const raw = (process.env.HLABS_DSH_LLM_HEADERS || '').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.warn('[dsh] HLABS_DSH_LLM_HEADERS 不是合法 JSON，已忽略');
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log.warn('[dsh] HLABS_DSH_LLM_HEADERS 需要是 JSON 对象，已忽略');
    return {};
  }
  const headers: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(parsed as Record<string, unknown>)) {
    const name = rawName.trim();
    // Newline injection would let a header split the request; an empty name or
    // a non-string value is a configuration mistake, not a header.
    if (!name || typeof value !== 'string' || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      log.warn(`[dsh] HLABS_DSH_LLM_HEADERS 中 "${rawName}" 非法，已忽略该项`);
      continue;
    }
    headers[name] = value;
  }
  return headers;
}




export interface LlmSyncResult {
  ok: boolean;
  /** Number of models written (present when a managed block was stored). */
  models?: number;
  error?: string;
}


function parseDiscoveredModels(payload: unknown): DiscoveredModel[] {
  const container = payload as { data?: unknown; models?: unknown } | unknown[] | null;
  const list = Array.isArray(container)
    ? container
    : Array.isArray(container?.data)
      ? container.data
      : Array.isArray(container?.models)
        ? container.models
        : [];
  const out: DiscoveredModel[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.id !== 'string' || entry.id.length === 0) continue;
    const top = (entry.top_provider ?? {}) as Record<string, unknown>;
    const model: DiscoveredModel = { id: entry.id };
    const name =
      typeof entry.name === 'string'
        ? entry.name
        : typeof entry.display_name === 'string'
          ? entry.display_name
          : undefined;
    if (name) model.name = name;
    const ctx = positiveInt(
      entry.context_window,
      entry.context_length,
      top.context_length,
      top.context_window
    );
    if (ctx) model.contextWindow = ctx;
    const max = positiveInt(
      entry.max_output_tokens,
      entry.max_tokens,
      top.max_output_tokens,
      top.max_tokens
    );
    if (max) model.maxTokens = max;
    out.push(model);
  }
  return out;
}




function renderProviderEntry(
  id: string,
  ref: string,
  baseUrl: string,
  models: DiscoveredModel[],
  useDisplayName: boolean,
  headers: Readonly<Record<string, string>> = {}
): string[] {
  const lines = [
    `    ${id}: # ${MANAGED_BLOCK_MARKER}`,
    // Taking over an existing provider keeps its id as the picker label.
    ...(useDisplayName ? ['      displayName: "HLabs Models"'] : []),
    `      apiKeyEnv: ${ref}`,
    '      api: openai-completions',
    `      baseURL: ${yamlString(baseUrl)}`,
    // Provider-level request headers (llm-pi-ai `headers`), for gateways that
    // require their own header on every call. Emitted before `models:` so the
    // per-model list keeps its place at the end of the entry.
    ...(Object.keys(headers).length > 0
      ? [
          '      headers:',
          ...Object.entries(headers).map(
            ([name, value]) => `        ${name}: ${yamlString(value)}`
          ),
        ]
      : []),
    '      models:',
  ];
  for (const m of models) {
    lines.push(`        - id: ${yamlString(m.id)}`);
    if (m.name) lines.push(`          name: ${yamlString(m.name)}`);
    if (m.contextWindow) lines.push(`          contextWindow: ${m.contextWindow}`);
    if (m.maxTokens) lines.push(`          maxTokens: ${m.maxTokens}`);
    if (m.input && m.input.length > 0) {
      lines.push('          input:');
      for (const item of m.input) lines.push(`            - ${item}`);
    }
    if (m.reasoningEfforts && Object.keys(m.reasoningEfforts).length > 0) {
      lines.push('          reasoningEfforts:');
      for (const level of EFFORT_ORDER) {
        if (!(level in m.reasoningEfforts)) continue;
        const wire = m.reasoningEfforts[level];
        // off 的空值 = "支持,但不发送参数"(dsh 约定);键加引号避开
        // YAML 1.1 把裸 off 解析成布尔
        lines.push(
          `            ${level === 'off' ? '"off":' : `${level}:`}${wire === null ? '' : ` ${wire}`}`
        );
      }
    }
  }
  return lines;
}


/**
 * Fetch the model list from the configured OpenAI-compatible endpoint and
 * sync it into the harness settings + credentials. Never throws: failures
 * are reported through the result so harness boot is never blocked.
 *
 * start() 与 restart() 都会触发同步；settings.yaml 是读-改-写，并发执行会
 * 互相覆盖丢配置，这里串行排队，写侧再配合 tmp+rename 原子替换。
 */
let syncChain: Promise<unknown> = Promise.resolve();

export function syncDshLlmProvider(home: string): Promise<LlmSyncResult> {
  const run = syncChain.then(() => syncDshLlmProviderOnce(home));
  syncChain = run.catch(() => undefined);
  return run;
}


async function syncDshLlmProviderOnce(home: string): Promise<LlmSyncResult> {
  const baseUrl = (process.env.HLABS_DSH_LLM_BASE_URL || '').trim();
  if (!baseUrl) return { ok: true }; // feature not configured
  const apiKeyEnv = (process.env.HLABS_DSH_LLM_API_KEY || '').trim();
  const idFromEnv = (process.env.HLABS_DSH_LLM_ID || '').trim();
  let id = idFromEnv || LLM_DEFAULT_ID;
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
    log.warn(
      `[dsh] HLABS_DSH_LLM_ID "${id}" 非法（小写字母/数字/连字符），回退为 ${LLM_DEFAULT_ID}`
    );
    id = LLM_DEFAULT_ID;
  }
  const ref = `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;

  const gate = await assertUrlAllowedWithPin(baseUrl);
  if (gate.error) return { ok: false, error: `模型源 baseUrl 被拒绝：${gate.error}` };

  const settingsPath = path.join(home, 'settings.yaml');
  const current = await readFile(settingsPath, 'utf-8').catch(() => '');
  // Prefer the env key; otherwise reuse the credential the harness home
  // already stores for this provider (e.g. an inherited standalone key).
  const apiKey = apiKeyEnv || (await readCredentialRef(home, ref));

  let payload: unknown;
  // userinfo 在日志里也要剥掉（fetch 前已剥，但日志行用原始 baseUrl）。
  let cleanBase = baseUrl;
  try {
    // Strip userinfo (defense-in-depth: isProviderBaseUrl already rejects it,
    // but string-concat fetch would otherwise replay it) + never follow 3xx
    // with Authorization attached (would leak the server key to redirect targets).
    try {
      const parsed = new URL(baseUrl);
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
        cleanBase = parsed.toString();
      }
    } catch {
      // assertUrlAllowed already rejected malformed URLs above
    }
    const response = await outboundFetch(`${cleanBase.replace(/\/+$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(LLM_FETCH_TIMEOUT_MS),
      redirect: 'manual',
      dispatcher: gate.dispatcher,
    } as RequestInit);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: `模型源重定向不被允许（HTTP ${response.status}，防凭据泄漏）` };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: `模型源返回 HTTP ${response.status}` };
    }
    payload = await response.json();
  } catch (err) {
    return {
      ok: false,
      error: `拉取模型列表失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const models = parseDiscoveredModels(payload);
  if (models.length === 0) return { ok: false, error: '模型源未返回任何模型' };
  const trimmed = models.slice(0, LLM_MAX_MODELS);

  try {
    const prior = inheritModelMeta(trimmed, parseExistingModelMeta(current, id));
    // models.dev 目录做最后一层元数据补充(推理档位/名称/上下文/输入模态),
    // 已有值不覆盖;目录不可达时静默降级为裸列表。目录结构:providerId →
    // { models: { modelId → 元数据 } }
    const catalog = await fetchModelCatalog();
    const providerModels = resolveCatalogModels(
      catalog,
      id,
      prior.map((m) => m.id)
    );
    applyCatalogMeta(prior, providerModels, catalog);
    const entry = renderProviderEntry(
      id,
      ref,
      baseUrl,
      prior,
      id === LLM_DEFAULT_ID,
      llmProviderHeaders()
    );
    // Destructive-takeover guard: taking over a hand-configured provider id
    // discards its models — keep a timestamped backup. The marker is judged on
    // the TARGET entry alone: every sync stamps our own entries with it, so a
    // whole-file search called any home that already has a managed entry "ours"
    // and skipped the backup exactly when the user points HLABS_DSH_LLM_ID at a
    // hand-written provider — the takeover this guard exists for.
    const existingEntry = providerEntryText(current, id);
    if (existingEntry !== undefined && !existingEntry.includes(MANAGED_BLOCK_MARKER)) {
      try {
        const backupPath = `${settingsPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await mkdir(home, { recursive: true });
        await writeFile(backupPath, current, { encoding: 'utf-8', mode: 0o600 });
        log.warn(`[dsh] 接管既有 provider "${id}"，原配置已备份至 ${backupPath}`);
      } catch {
        // backup best-effort; sync continues
      }
    }
    // 写前重读：settings.yaml 另有一个未串行化的写者——harness 子进程自身
    // （设置 UI、退出落盘）。同步链里的两次 fetch（最长 ~20s）期间用户的
    // 改动若基于旧快照落盘会被静默回滚；重读把竞态窗口缩到毫秒级。
    const fresh = await readFile(settingsPath, 'utf-8').catch(() => current);
    const updated = upsertManagedProvider(fresh, id, entry);
    await mkdir(home, { recursive: true });
    // 原子替换：直写 settings.yaml 会在崩溃/并发读时暴露半截配置；
    // mode 随创建给出，避免「先写后 chmod」窗口里的 0644 明文残留。
    const tmpSettingsPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmpSettingsPath, updated, { encoding: 'utf-8', mode: 0o600 });
    await rename(tmpSettingsPath, settingsPath);
    await chmod(settingsPath, 0o600).catch(() => {});
    // Only the env-configured key is written back; a credential reused from
    // the harness home stays exactly where the harness settings UI put it.
    if (apiKeyEnv) await upsertCredentialRef(home, ref, apiKeyEnv);
  } catch (err) {
    return {
      ok: false,
      error: `写入 harness 配置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  log.info(`[dsh] 从 ${cleanBase} 同步了 ${trimmed.length} 个模型（provider: ${id}）`);
  return { ok: true, models: trimmed.length };
}

/** Records the running child so the next server start can reap stale ones. */

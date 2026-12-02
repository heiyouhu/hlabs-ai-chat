/**
 * Local model discovery: ask a running Ollama / LM Studio server which models
 * it is serving, so the user does not have to type a base URL and a model id
 * from memory.
 *
 * Scope is deliberately a FIXED TABLE of loopback endpoints. Taking a host or
 * port from the request would turn this route into an internal-network scanner
 * driven by whatever page the browser happens to be sitting on — the same
 * class of exposure the `/harness` proxy and the SSRF gate exist to prevent.
 * Local inference servers are loopback-only by definition, so nothing is lost.
 *
 * Every probe is independent and best-effort: a machine without Ollama must
 * still report LM Studio's models, and "nothing found" is a normal answer, not
 * an error.
 */

export interface LocalProviderProbe {
  /** Stable id used by the frontend to merge into its custom providers. */
  id: string;
  /** Display name. */
  name: string;
  /** OpenAI-compatible base URL to store on the provider. */
  baseUrl: string;
  /** Endpoint queried for discovery (differs from baseUrl for Ollama). */
  probeUrl: string;
  /** Response dialect: OpenAI `/v1/models` vs Ollama `/api/tags`. */
  dialect: 'openai' | 'ollama';
}

export interface LocalProviderResult {
  id: string;
  name: string;
  baseUrl: string;
  /**
   * Models the server reported. May be empty: a running server with no pulled
   * models is found-but-empty, which is different from not installed.
   */
  models: { id: string; displayName: string }[];
}

export interface LocalDiscoveryResult {
  providers: LocalProviderResult[];
  /** Probed but unreachable/refused — reported so the UI can explain an empty list. */
  errors: { id: string; name: string; reason: string }[];
}

/**
 * The endpoints we are willing to probe. Both servers listen on loopback by
 * default; 127.0.0.1 rather than `localhost` because a resolver that maps
 * localhost to ::1 first would otherwise report the server as absent.
 */
export const LOCAL_PROVIDERS: readonly LocalProviderProbe[] = [
  {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    probeUrl: 'http://127.0.0.1:11434/api/tags',
    dialect: 'ollama',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    probeUrl: 'http://127.0.0.1:1234/v1/models',
    dialect: 'openai',
  },
];

const PROBE_TIMEOUT_MS = 1_500;
/** A hostile/broken local server must not be able to stream megabytes at us. */
const MAX_BODY_CHARS = 512 * 1024;
const MAX_MODELS = 200;
const MAX_MODEL_ID_CHARS = 200;

/**
 * Read at most `MAX_BODY_CHARS` characters of `response`, cancelling the stream
 * once the cap is reached.
 *
 * `await response.text()` buffers the WHOLE body first, so the cap was only
 * applied after a loopback server had already streamed any amount of data into
 * memory — at loopback speed, megabytes in milliseconds. The cap is enforced
 * during the read now; a body that overruns it is truncated (and then almost
 * certainly fails JSON.parse) instead of being buffered.
 *
 * Exported for provider-models.ts, which reads a user-configured gateway's
 * `/models` with the same "never buffer an unbounded body" rule.
 */
export async function readCapped(response: Response): Promise<string> {
  const body = response.body;
  if (!body) {
    // No streamable body (a synthetic Response in a test double): fall back to
    // the plain read, still sliced afterwards.
    const text = await response.text();
    return text.slice(0, MAX_BODY_CHARS);
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length >= MAX_BODY_CHARS) break;
    }
  } finally {
    // Releases the socket immediately when we stopped early; a no-op on EOF.
    await reader.cancel().catch(() => undefined);
  }
  return text.slice(0, MAX_BODY_CHARS);
}

function trimId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return id.length > MAX_MODEL_ID_CHARS ? id.slice(0, MAX_MODEL_ID_CHARS) : id;
}

/**
 * Pull model ids out of either dialect.
 *
 * OpenAI: `{ data: [{ id }] }`. Ollama: `{ models: [{ name, model }] }`, where
 * `model` is the canonical id and `name` the same thing with a tag — prefer
 * `name` so `llama3.2:latest` round-trips exactly as the server reported it.
 */
export function parseLocalModels(dialect: 'openai' | 'ollama', payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Record<string, unknown>;
  const list = dialect === 'ollama' ? record.models : record.data;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (ids.length >= MAX_MODELS) break;
    const item =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : null;
    const id =
      trimId(item?.name ?? item?.id ?? item?.model) ||
      (typeof entry === 'string' ? trimId(entry) : '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export interface ProbeOptions {
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests (a real listen port) — never taken from a request. */
  providers?: readonly LocalProviderProbe[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function probeOne(
  provider: LocalProviderProbe,
  fetcher: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string[]> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetcher(provider.probeUrl, {
    method: 'GET',
    redirect: 'manual',
    signal: combined,
  });
  if (!response.ok) {
    // Drain before throwing so a refused probe cannot park a socket.
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  // An honest (or hostile) content-length lets us refuse without reading at
  // all; the streaming cap below covers servers that understate or omit it.
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_CHARS) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status} (body too large)`);
  }
  return parseLocalModels(provider.dialect, JSON.parse(await readCapped(response)));
}

/**
 * Probe every known local server and collect the models it reports.
 *
 * Never throws: each probe resolves to either a provider (possibly with an
 * empty model list) or an error entry carrying a short reason.
 */
export async function probeLocalProviders(
  options: ProbeOptions = {}
): Promise<LocalDiscoveryResult> {
  const fetcher = options.fetchImpl ?? fetch;
  const providers = options.providers ?? LOCAL_PROVIDERS;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;

  type ProbeOutcome =
    | { provider: LocalProviderProbe; models: string[] }
    | { provider: LocalProviderProbe; reason: string };

  const settled = await Promise.all(
    providers.map(async (provider): Promise<ProbeOutcome> => {
      try {
        const models = await probeOne(provider, fetcher, timeoutMs, options.signal);
        return { provider, models: [...new Set(models)] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          provider,
          reason: /timeout|aborted/i.test(message) ? '连接超时' : message,
        };
      }
    })
  );

  const providers_: LocalProviderResult[] = [];
  const errors: LocalDiscoveryResult['errors'] = [];
  for (const entry of settled) {
    if ('reason' in entry) {
      errors.push({ id: entry.provider.id, name: entry.provider.name, reason: entry.reason });
      continue;
    }
    providers_.push({
      id: entry.provider.id,
      name: entry.provider.name,
      baseUrl: entry.provider.baseUrl,
      models: entry.models.map((id) => ({ id, displayName: id })),
    });
  }
  return { providers: providers_, errors };
}

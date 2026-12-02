import type { ChatMessage, ThinkingDepth, ToolCall, ToolDefinition } from '../types.js';
import type { Dispatcher } from 'undici';
import { config } from '../config.js';
import { parseYesNoPreferContent } from '../utils/text.js';
import { outboundFetch } from '../utils/outbound.js';
import { providerHeadersForUrl } from '../utils/provider-headers.js';
import { readErrorBody, sanitizeErrorMessage, withTimeout } from '../utils/abort.js';
import { log } from '../utils/logger.js';
import {
  getThinkingParams,
  hasCredentials,
  resolveCredentials,
  type ChatCredentials,
} from './credentials.js';
import {
  ChatStreamAssembler,
  SSEDataParser,
  type AssembledStream,
  type StreamUsage,
} from './sse-stream.js';

export const NO_PROVIDER_MESSAGE = '未配置 API 供应商。请在设置 → 模型设置中添加自定义供应商。';

const COMPLETE_TIMEOUT_MS = 45_000;
const STREAM_TIMEOUT_MS = 180_000;

/** Abort a chat stream after this long without any delta/reasoning token.
 *  Override (ms) with HLABS_STREAM_IDLE_MS: models that think without
 *  streaming their reasoning back can legitimately sit silent past the
 *  default on hard problems, and a fixed cap kills exactly the queries most
 *  worth waiting for. */
export const CHAT_STREAM_IDLE_TIMEOUT_MS = 120_000;

export function streamIdleTimeoutMs(): number {
  const raw = Number(process.env.HLABS_STREAM_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : CHAT_STREAM_IDLE_TIMEOUT_MS;
}

/**
 * Absolute wall-clock budget for one streaming response. Both the byte
 * watchdog and the idle timer renew, so a chatty-but-never-useful upstream
 * could otherwise hold a concurrency slot forever. Override (ms) with
 * HLABS_STREAM_MAX_MS.
 */
export function streamTotalTimeoutMs(): number {
  const raw = Number(process.env.HLABS_STREAM_MAX_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 60_000;
}

const RETRY_MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 1_000;
const RETRY_JITTER_RATIO = 0.2;

/** Hard cap for draining a failed response's body (never more than the request budget). */
const ERROR_BODY_MAX_MS = 15_000;

export class ChatApiError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'ChatApiError';
  }
}

export interface ChatCompleteOptions {
  credentials?: ChatCredentials;
  max_tokens?: number;
  temperature?: number;
  reasoning_effort?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** DNS-pinned dispatcher from the SSRF gate (assertUrlAllowedWithPin). */
  dispatcher?: Dispatcher;
}

export interface ChatCompleteResult {
  content: string;
  reasoning: string;
}

export interface ChatStreamOptions {
  credentials?: ChatCredentials;
  thinkingDepth?: ThinkingDepth;
  tools?: ToolDefinition[];
  tool_choice?: 'auto' | 'none' | 'required';
  onDelta?: (token: string) => void;
  onReasoning?: (token: string) => void;
  /**
   * Retraction notice paired with `onReasoning`: reasoning shown so far belongs
   * to an attempt whose answer is being discarded, so the caller must clear it.
   * Fires at most once per turn, immediately before `retryOnEmpty` re-runs.
   */
  onReasoningReset?: () => void;
  signal?: AbortSignal;
  /** Default max_tokens when thinking params do not set one. */
  defaultMaxTokens?: number;
  /** Override the no-delta inactivity timeout (tests use small values). */
  idleTimeoutMs?: number;
  /** DNS-pinned dispatcher from the SSRF gate (assertUrlAllowedWithPin). */
  dispatcher?: Dispatcher;
  /**
   * Retry once (on a fresh connection) when the upstream ends the stream
   * without a single content token — reasoning-only completions observed on
   * thinking models (deepseek-v4.1-flash behind a gateway) would otherwise be
   * accepted as a "successful" empty answer and rendered as a blank reply.
   * Fires only when no CONTENT was streamed, so a retry can never duplicate or
   * interleave answer text already shown to the user. Reasoning is a different
   * matter — it streams live, so the retry retracts it first through
   * `onReasoningReset` rather than withholding it up front.
   */
  retryOnEmpty?: boolean;
  /**
   * Internal flag for that retry: the caller's own callbacks are wrapped so
   * `onEmptyAnswer` can decide what to do instead of silently rendering blank.
   */
  onEmptyAnswer?: (recovered: EmptyAnswerRecovery) => void;
}

/** Outcome handed to `onEmptyAnswer` after an empty stream could not be recovered. */
export interface EmptyAnswerRecovery {
  /** Reasoning the upstream DID produce (chain of thought) — the only real text. */
  reasoning: string;
  /** True when the stream was retried once and still yielded no content. */
  retried: boolean;
  /**
   * Why the retry produced nothing, when it failed outright (undefined when the
   * retry itself completed with an empty stream). Without it a rate limit or an
   * expired key looks exactly like "the model had nothing to say".
   */
  retryError?: unknown;
}

interface StreamEntry {
  content: string;
  reasoning: string;
  /** The upstream stopped at its output cap — the answer is incomplete. */
  truncated: boolean;
  /** Token usage, when the upstream reported it. */
  usage?: StreamUsage;
  /**
   * Tool calls the upstream asked for. Carried through the forwarding layer
   * because the empty-answer wrapper inspects them: a stream whose entire
   * delta was tool_calls produced NO content but is a complete, valid turn.
   * Dropping them here would make that turn look empty (retried, then thrown
   * away) even though the model answered correctly.
   */
  toolCalls: ToolCall[];
  /** Fragments cut mid-call (no naming chunk ever arrived). */
  droppedToolFragments: number;
}

/** Sinks a stream run reports into (the caller's real callbacks). */
interface StreamSinks {
  onDelta?: (token: string) => void;
  onReasoning?: (token: string) => void;
  /** Reasoning already shown describes a turn that will never be delivered. */
  onReasoningReset?: () => void;
}

/**
 * Run one stream, forwarding EVERYTHING to the caller as it arrives —
 * content and reasoning alike — while accumulating a copy.
 *
 * Reasoning used to be buffered until the stream ended, so that an
 * empty-answer retry could drop it unshown. Measured against a gateway that
 * spends its wall time in reasoning first, that buffering *was* the dead air:
 * with `thinkingDepth: max` the browser saw nothing at all for the whole
 * thought phase and then received every reasoning token in one frame. A
 * thinking model is not a model that answers late; it is a model whose output
 * the user should watch from the first token.
 *
 * The retry path keeps its invariant the other way round: it calls
 * `onReasoningReset` before re-running, so the caller retracts the dead
 * attempt's thoughts instead of the provider quietly withholding them.
 *
 * This replaced a `captureStream` that withheld everything until the upstream
 * finished, which made time-to-first-token equal to total generation time and
 * defeated the downstream backpressure guard in utils/sse.ts — a stream that
 * arrives in one frame has nothing for backpressure to act on.
 */
async function streamForwarding(
  messages: ChatMessage[],
  options: ChatStreamOptions,
  sinks: StreamSinks
): Promise<StreamEntry> {
  let content = '';
  let reasoning = '';
  const result = await chatStreamOnce(messages, {
    ...options,
    onDelta: (token) => {
      content += token;
      sinks.onDelta?.(token);
    },
    onReasoning: (token) => {
      reasoning += token;
      sinks.onReasoning?.(token);
    },
  });
  return {
    content: content || result.content,
    reasoning: reasoning || result.reasoning,
    // A [DONE]-terminated stream can still be truncated (the upstream hit its
    // output cap). The assembler detects it; dropping the flag here is what made
    // `truncated` a dead field, so a cut-off answer was delivered as complete.
    truncated: result.truncated === true,
    // Same trap for usage: it only ever arrives on the final chunk, so a
    // forwarding layer that drops it makes the whole cost panel empty.
    usage: result.usage,
    // And the same trap for tool calls: they arrive as fragments on the final
    // chunks, so a forwarding layer that keeps only content silently discards
    // the one reason the turn existed.
    toolCalls: result.toolCalls ?? [],
    droppedToolFragments: result.droppedToolFragments ?? 0,
  };
}

/**
 * Stream with a single empty-answer recovery. Returns the assembled stream so
 * callers keep using `content` / `reasoning` / `toolCalls` exactly as before.
 *
 * Empty is only "no content" — a tool-call-only stream is a legitimate result
 * and is never retried.
 *
 * Recovery is safe precisely because content is forwarded live: if the model
 * produced reasoning but no content, no content token ever reached the caller,
 * so the retry cannot duplicate output. Reasoning is also forwarded live now —
 * for the retry to be safe it is retracted through `onReasoningReset` instead,
 * which costs the user nothing while the stream is still running.
 */
async function chatStreamWithEmptyRetry(
  messages: ChatMessage[],
  options: ChatStreamOptions
): Promise<AssembledStream> {
  // Resolve the sinks once: the retry below must reach the caller's real
  // callbacks and must never re-enter this wrapper.
  const sinks: StreamSinks = {
    onDelta: options.onDelta,
    onReasoning: options.onReasoning,
    onReasoningReset: options.onReasoningReset,
  };
  const runOptions: ChatStreamOptions = { ...options };
  delete runOptions.onDelta;
  delete runOptions.onReasoning;
  delete runOptions.onReasoningReset;
  delete runOptions.onEmptyAnswer;

  const first = await streamForwarding(messages, runOptions, sinks);
  // A tool-call-only stream produced no content but is a COMPLETE turn — the
  // model answered by asking for tools. The doc comment above always said so;
  // this check is what actually enforces it (it used to test `content` alone,
  // so a tool-only stream was retried and then discarded as empty).
  if (first.content || first.toolCalls.length > 0) {
    // Normal answer — content and reasoning both already went out live.
    return {
      content: first.content,
      reasoning: first.reasoning,
      toolCalls: first.toolCalls,
      droppedToolFragments: first.droppedToolFragments,
      truncated: first.truncated,
      usage: first.usage,
    };
  }

  const retryMessages: ChatMessage[] = [
    ...messages,
    {
      role: 'user',
      content:
        '（系统提示）上一次生成只产生了内部思考、没有输出任何正文。请直接输出对用户问题的完整最终回答，不要重复思考过程。',
    },
  ];
  // The dead attempt's thoughts were streamed live; the turn they belonged to
  // is being thrown away, so take them back before the retry adds its own.
  // Without this the timeline ends up holding two attempts' reasoning run
  // together, attributed to one answer.
  sinks.onReasoningReset?.();
  log.warn(
    `upstream returned reasoning without any content (${first.reasoning.length} chars of reasoning) — retrying once`
  );
  // The retry's reasoning streams live like any other turn: nothing is held for
  // a decision anymore, because a second empty answer is not retried again.
  const retrySinks: StreamSinks = { onDelta: sinks.onDelta, onReasoning: sinks.onReasoning };
  let retryError: unknown;
  try {
    const second = await streamForwarding(retryMessages, runOptions, retrySinks);
    if (second.content || second.toolCalls.length > 0) {
      return {
        content: second.content,
        reasoning: second.reasoning || first.reasoning,
        toolCalls: second.toolCalls.length > 0 ? second.toolCalls : first.toolCalls,
        droppedToolFragments:
          second.droppedToolFragments > 0
            ? second.droppedToolFragments
            : first.droppedToolFragments,
        truncated: second.truncated,
        // Both attempts were billed; the retry's report is the one that
        // corresponds to the answer the user actually sees.
        usage: second.usage ?? first.usage,
      };
    }
  } catch (err) {
    if (options.signal?.aborted) throw err;
    retryError = err;
    log.warn('empty-answer retry failed', err);
  }

  // Still nothing. Hand the reasoning back to the caller (it is the only text
  // the model produced) instead of reporting an empty success — along with the
  // error that ended the retry, when there was one.
  options.onEmptyAnswer?.({ reasoning: first.reasoning, retried: true, retryError });
  return {
    content: '',
    reasoning: first.reasoning,
    toolCalls: [],
    droppedToolFragments: 0,
    truncated: first.truncated,
    usage: first.usage,
  };
}

function buildHeaders(creds: ChatCredentials): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    // Operator-configured per-host extras (e.g. x-opencode-session). Explicit
    // auth/content headers below win if a map entry collides with them.
    ...providerHeadersForUrl(config.providerHeaders, creds.url),
  };
  if (creds.apiKey) headers.Authorization = `Bearer ${creds.apiKey}`;
  return headers;
}

function requireCredentials(credentials?: ChatCredentials): ChatCredentials {
  const creds = credentials ?? resolveCredentials();
  if (!hasCredentials(creds)) {
    throw new ChatApiError(NO_PROVIDER_MESSAGE);
  }
  return creds;
}

async function postChat(
  creds: ChatCredentials,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  dispatcher?: Dispatcher
): Promise<Response> {
  const timeout = withTimeout(signal, timeoutMs);
  try {
    const init: RequestInit = {
      method: 'POST',
      headers: buildHeaders(creds),
      body: JSON.stringify(body),
      signal: timeout.signal,
      redirect: 'manual',
    };
    // DNS-pinned dispatcher from the SSRF gate. It must ride on undici's own
    // fetch: Node's built-in fetch rejects a per-request dispatcher from another
    // undici copy, which made every pinned call fail as "fetch failed".
    const response = await outboundFetch(
      creds.url,
      (dispatcher ? { ...init, dispatcher } : init) as RequestInit
    );
    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore — socket already being torn down
      }
      throw new ChatApiError(
        `重定向不被允许（为防止凭据泄漏已禁用重定向跟随）(${response.status})`,
        response.status
      );
    }
    return response;
  } finally {
    timeout.cleanup();
  }
}

/** Whether a status is worth retrying: rate limit or transient server error. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Drain an error response body under a hard deadline. postChat() retires its
 * fetch-level timeout as soon as headers land, so without this bound a
 * stalled upstream (a proxy that never finishes the error body) hangs the
 * turn indefinitely — immune to both the request timeout and cancellation.
 */
async function readBoundedErrorBody(response: Response, boundMs: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(1, boundMs));
    });
    const text = await Promise.race([readErrorBody(response), deadline]);
    return text ?? '';
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await response.body?.cancel();
    } catch {
      // ignore — socket already being torn down
    }
  }
}

/** Honor the Retry-After header (delta-seconds or HTTP-date) when present.
 * Capped so an odd or hostile upstream cannot stall a run for minutes. */
export function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const seconds = Number.parseInt(header, 10);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_MAX_HEADER_MS);
  }
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), RETRY_MAX_HEADER_MS);
  return null;
}

/** Maximum wait honored from a Retry-After header (safety cap). */
export const RETRY_MAX_HEADER_MS = 30_000;

/** Exponential backoff with ±20% jitter: base * 2^attempt. */
function retryDelayMs(response: Response, attempt: number): number {
  const fromHeader = retryAfterMs(response);
  if (fromHeader != null) return fromHeader;
  const jitter = 1 + (Math.random() * 2 - 1) * RETRY_JITTER_RATIO;
  return Math.round(RETRY_BASE_MS * 2 ** attempt * jitter);
}

/** Wait for `ms`, rejecting early when the request is aborted. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Request aborted'));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * POST with single-attempt degradations for optional request fields.
 *
 * Two extensions are worth sending but are not universally supported, and a 400
 * is the only signal a gateway gives:
 *
 *   1. `stream_options.include_usage` — OpenAI's way of getting a trailing usage
 *      chunk. Dropping it costs the cost readout, not the answer.
 *   2. `reasoning_effort` — dropped so thinking-capable requests degrade to a
 *      plain completion instead of failing outright.
 *
 * Each is retried at most once, in that order, and the request body is mutated
 * in place so the retry within `postChatWithRetry` does not re-send a field the
 * provider already rejected. Returns the response as-is; the caller decides how
 * to handle a non-ok status.
 */
async function postChatWithFieldFallbacks(
  creds: ChatCredentials,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  dispatcher?: Dispatcher
): Promise<Response> {
  let response = await postChat(creds, body, signal, timeoutMs, dispatcher);
  /** Drain/cancel a rejected response body before retrying to avoid socket leaks. */
  const discard = async () => {
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
  };
  if (!response.ok && response.status === 400 && body.stream_options) {
    log.debug(`provider rejected stream_options, retrying without usage [model:${creds.model}]`);
    await discard();
    delete body.stream_options;
    response = await postChat(creds, body, signal, timeoutMs, dispatcher);
  }
  if (!response.ok && response.status === 400 && body.reasoning_effort) {
    log.debug(`provider rejected reasoning_effort, retrying without it [model:${creds.model}]`);
    await discard();
    delete body.reasoning_effort;
    // Do not clobber an explicit temperature chosen by the caller.
    if (body.temperature == null) body.temperature = 0.7;
    response = await postChat(creds, body, signal, timeoutMs, dispatcher);
  }
  return response;
}

/**
 * POST with retry: 429 and 5xx responses are retried with exponential backoff
 * (Retry-After honored, otherwise base * 2^attempt with ±20% jitter). Other
 * statuses (400 / 401 / 403 / …) are not retried — credentials and request
 * errors would only fail again. Resolves with an ok response or throws
 * ChatApiError with the failing status.
 */
async function postChatWithRetry(
  creds: ChatCredentials,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  dispatcher?: Dispatcher
): Promise<Response> {
  for (let attempt = 0; attempt < RETRY_MAX_ATTEMPTS; attempt++) {
    const response = await postChatWithFieldFallbacks(creds, body, signal, timeoutMs, dispatcher);
    if (response.ok) return response;

    if (isRetryableStatus(response.status) && attempt < RETRY_MAX_ATTEMPTS - 1) {
      // Drain/cancel the response body before waiting to avoid socket leaks.
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      const delayMs = retryDelayMs(response, attempt);
      log.debug(
        `provider returned ${response.status}, retrying in ${delayMs}ms (attempt ${attempt + 1}/${RETRY_MAX_ATTEMPTS}) [model:${creds.model}]`
      );
      await sleep(delayMs, signal);
      continue;
    }

    const text = await readBoundedErrorBody(response, Math.min(timeoutMs, ERROR_BODY_MAX_MS));
    throw new ChatApiError(
      `Chat API error (${response.status}) [model:${creds.model}]${text ? `: ${sanitizeErrorMessage(text, 500)}` : ''}`,
      response.status
    );
  }
  // Unreachable: RETRY_MAX_ATTEMPTS is always > 0.
  throw new ChatApiError('Unexpected retry loop exit');
}

/** Non-streaming chat completion. */
export async function chatComplete(
  messages: ChatMessage[],
  options: ChatCompleteOptions = {}
): Promise<ChatCompleteResult> {
  const creds = requireCredentials(options.credentials);
  const body: Record<string, unknown> = {
    model: creds.model,
    messages,
    stream: false,
    max_tokens: options.max_tokens ?? 500,
    temperature: options.temperature ?? 0.3,
  };
  if (options.reasoning_effort) body.reasoning_effort = options.reasoning_effort;

  const timeoutMs = options.timeoutMs ?? COMPLETE_TIMEOUT_MS;
  // One timeout covers headers + body. postChatWithRetry uses the same parent
  // signal; body read is raced against the timer so a stalled JSON stream cannot
  // hang title/memory/vision after headers already arrived.
  const overall = withTimeout(options.signal, timeoutMs);
  try {
    const response = await postChatWithRetry(
      creds,
      body,
      overall.signal,
      timeoutMs,
      options.dispatcher
    );
    let settled = false;
    const data = (await Promise.race([
      response.json().then(
        (value) => {
          settled = true;
          return value as {
            choices?: { message?: { content?: string; reasoning_content?: string } }[];
          };
        },
        () => {
          if (!settled) throw new ChatApiError('上游响应体读取失败');
          return { choices: [] };
        }
      ),
      new Promise<never>((_, reject) => {
        const fail = () => {
          if (settled) return;
          settled = true;
          void response.body?.cancel().catch(() => undefined);
          reject(new ChatApiError('上游响应体读取超时或已中止'));
        };
        if (overall.signal.aborted) {
          fail();
          return;
        }
        overall.signal.addEventListener('abort', fail, { once: true });
      }),
    ])) as {
      choices?: { message?: { content?: string; reasoning_content?: string } }[];
    };
    const message = data.choices?.[0]?.message;
    return {
      content: message?.content || '',
      reasoning: message?.reasoning_content || '',
    };
  } finally {
    overall.cleanup();
  }
}

export interface EmbedTextsOptions {
  credentials?: ChatCredentials;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** DNS-pinned dispatcher from the SSRF gate (assertUrlAllowedWithPin). */
  dispatcher?: Dispatcher;
}

export interface EmbedTextsResult {
  embeddings: number[][];
  model: string;
}

/**
 * Non-streaming /embeddings call (OpenAI-compatible `{data:[{embedding}]}`).
 * Reuses the chat POST machinery (headers, 3xx refusal, 429/5xx backoff) and
 * orders the results by `index` when the provider supplies it, falling back
 * to response order otherwise.
 */
export async function embedTexts(
  texts: string[],
  options: EmbedTextsOptions = {}
): Promise<EmbedTextsResult> {
  const creds = requireCredentials(options.credentials);
  const body: Record<string, unknown> = { model: creds.model, input: texts };
  const timeoutMs = options.timeoutMs ?? COMPLETE_TIMEOUT_MS;
  const overall = withTimeout(options.signal, timeoutMs);
  try {
    const response = await postChatWithRetry(
      creds,
      body,
      overall.signal,
      timeoutMs,
      options.dispatcher
    );
    let bodySettled = false;
    let data: { model?: string; data?: { index?: number; embedding?: unknown }[] };
    try {
      // Same guard as chatComplete: postChat cleans up its own timer once the
      // headers arrive, so without racing the body read against `overall` a
      // stalled JSON stream would hang until undici's default bodyTimeout.
      data = (await Promise.race([
        response.json().then((value) => {
          bodySettled = true;
          return value;
        }),
        new Promise<never>((_, reject) => {
          const fail = () => {
            if (bodySettled) return;
            bodySettled = true;
            void response.body?.cancel().catch(() => undefined);
            reject(new ChatApiError('上游响应体读取超时或已中止'));
          };
          if (overall.signal.aborted) {
            fail();
            return;
          }
          overall.signal.addEventListener('abort', fail, { once: true });
        }),
      ])) as typeof data;
    } catch (err) {
      if (err instanceof ChatApiError) throw err;
      throw new ChatApiError('上游响应体读取失败');
    }
    const list = Array.isArray(data?.data) ? data.data : [];
    if (
      list.length !== texts.length ||
      list.some((item) => !item || !Array.isArray(item.embedding))
    ) {
      throw new ChatApiError('Embedding API 返回格式异常');
    }
    const embeddings = list.map((item) => item.embedding as number[]);
    const ordered = list.every((item) => typeof item.index === 'number')
      ? embeddings
          .map((embedding, order) => ({ embedding, index: list[order].index as number }))
          .sort((a, b) => a.index - b.index)
          .map((item) => item.embedding)
      : embeddings;
    return { embeddings: ordered, model: data.model || creds.model };
  } finally {
    overall.cleanup();
  }
}

/**
 * Streaming chat completion (optionally with tools).
 *
 * Streams tokens through `onDelta` / `onReasoning` and resolves with the fully
 * assembled message, including tool calls accumulated across chunks.
 *
 * With `retryOnEmpty` the stream is buffered and restarted once when the
 * upstream returns reasoning but no content at all (see `chatStreamOnce`).
 */
export async function chatStream(
  messages: ChatMessage[],
  options: ChatStreamOptions = {}
): Promise<AssembledStream> {
  if (options.retryOnEmpty && !options.tools?.length) {
    return chatStreamWithEmptyRetry(messages, options);
  }
  return chatStreamOnce(messages, options);
}

/** One streaming attempt; see `chatStream` for the buffering wrapper. */
async function chatStreamOnce(
  messages: ChatMessage[],
  options: ChatStreamOptions = {}
): Promise<AssembledStream> {
  const creds = requireCredentials(options.credentials);
  const thinking = getThinkingParams(options.thinkingDepth);

  const body: Record<string, unknown> = {
    model: creds.model,
    messages,
    stream: true,
    max_tokens: thinking.max_tokens ?? options.defaultMaxTokens ?? 4096,
  };
  if (thinking.thinkingEnabled) {
    body.reasoning_effort = thinking.reasoning_effort ?? 'high';
  } else {
    body.temperature = 0.7;
  }
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
    // Send tool_choice ONLY when the caller named one. The OpenAI default is
    // 'auto', so omitting it is spec-equivalent for compliant providers — but
    // some (Ollama, several gateways) reject the FIELD outright and fail the
    // whole request. Defaulting to 'auto' here made "don't send it"
    // inexpressible, which is exactly what the capability matrix needs.
    if (options.tool_choice) body.tool_choice = options.tool_choice;
  }
  // Ask for the trailing usage chunk so a turn can be costed. Not every
  // OpenAI-compatible gateway knows `stream_options`, so a rejection falls back
  // to the same request without it (see postChatWithFieldFallbacks) — a missing
  // cost readout must never break a chat.
  body.stream_options = { include_usage: true };

  // Same POST machinery as the non-streaming paths: 429/5xx are retried before
  // a single byte of body is read (safe: nothing was streamed to the caller
  // yet), and any other non-2xx is reported with its status and the upstream's
  // own error text. Reading such a response as if it were a stream turned every
  // expired key, rate limit and bad request into the same
  // "上游未返回SSE流（网关忽略了 stream:true）", with no status to act on.
  const response = await postChatWithRetry(
    creds,
    body,
    options.signal,
    STREAM_TIMEOUT_MS,
    options.dispatcher
  );
  const reader = response.body?.getReader();
  if (!reader) throw new ChatApiError('No response body stream');

  const decoder = new TextDecoder();
  const parser = new SSEDataParser();

  // The initial fetch timeout ends once headers arrive; the body phase needs
  // its own watchdog and abort wiring so a stalled or cancelled stream cannot
  // hang the agent loop forever.
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const stopReading = () => {
    void reader.cancel().catch(() => {});
  };
  const onAbort = () => stopReading();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  // Already-aborted signals never fire 'abort'; handle the race here.
  if (options.signal?.aborted) onAbort();
  const armWatchdog = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      timedOut = true;
      stopReading();
    }, STREAM_TIMEOUT_MS);
  };

  // Inactivity timeout: the chunk watchdog above resets on any network byte
  // (keep-alives included), so an upstream that holds the connection open but
  // never emits a token would still hang the stream forever. This timer is
  // armed when the body starts and resets ONLY on actual model output
  // (delta / reasoning); firing it aborts the upstream read with a distinct
  // error. A caller-supplied abort is never misreported as this timeout.
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimedOut = false;
  const idleTimeoutMs = options.idleTimeoutMs ?? streamIdleTimeoutMs();
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (options.signal?.aborted) return;
      idleTimedOut = true;
      stopReading();
    }, idleTimeoutMs);
  };

  const assembler = new ChatStreamAssembler({
    onDelta: (token) => {
      armIdleTimer();
      options.onDelta?.(token);
    },
    onReasoning: (token) => {
      armIdleTimer();
      options.onReasoning?.(token);
    },
    // 纯 tool_calls 流没有 content/reasoning：模型仍在输出工具调用碎片，
    // 必须同样重置空闲超时，否则会被误判"上游无响应"中止。
    onToolCallFragment: () => {
      armIdleTimer();
    },
  });

  armWatchdog();
  armIdleTimer();

  let totalTimedOut = false;
  const totalTimer = setTimeout(() => {
    if (options.signal?.aborted) return;
    totalTimedOut = true;
    stopReading();
  }, streamTotalTimeoutMs());
  totalTimer.unref?.();

  let payloadCount = 0;
  try {
    while (!assembler.done) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await reader.read();
      } catch (err) {
        if (options.signal?.aborted) {
          const reason = options.signal.reason;
          throw new Error(reason instanceof Error ? reason.message : 'Request aborted');
        }
        if (totalTimedOut) throw new ChatApiError('Chat stream exceeded total time budget');
        if (idleTimedOut) throw new ChatApiError('上游模型长时间无响应');
        if (timedOut) throw new ChatApiError('Chat stream timed out');
        throw err;
      }
      if (chunk.done) break;
      armWatchdog();
      for (const payload of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        payloadCount += 1;
        assembler.consume(payload);
        if (assembler.done) break;
      }
    }
    if (!assembler.done) {
      for (const payload of parser.push(decoder.decode())) {
        payloadCount += 1;
        assembler.consume(payload);
      }
      for (const payload of parser.flush()) {
        payloadCount += 1;
        assembler.consume(payload);
      }
    }
    if (!assembler.done) {
      const partial = assembler.result();
      // Partial tool calls must never be treated as a complete message.
      if (partial.toolCalls.length > 0 || partial.droppedToolFragments > 0) {
        throw new ChatApiError('Chat stream ended unexpectedly（工具调用不完整）');
      }
      // Abort/idle/watchdog take precedence over the empty-stream diagnosis:
      // a stalled upstream that never yielded a payload must still report its
      // real cause, not "gateway ignored stream:true".
      if (options.signal?.aborted) {
        const reason = options.signal.reason;
        throw new Error(reason instanceof Error ? reason.message : 'Request aborted');
      }
      if (totalTimedOut) throw new ChatApiError('Chat stream exceeded total time budget');
      if (idleTimedOut) throw new ChatApiError('上游模型长时间无响应');
      if (timedOut) throw new ChatApiError('Chat stream timed out');
      // Gateway ignored stream:true and returned plain JSON (or empty): never
      // masquerade as a successful empty answer — surface it so callers retry/fallback.
      if (payloadCount === 0) {
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json') || !partial.content) {
          throw new ChatApiError('上游未返回SSE流（网关忽略了 stream:true）');
        }
      }
      // Providers that omit [DONE] for plain text: accept the partial text.
      assembler.done = true;
    }
  } finally {
    if (watchdog) clearTimeout(watchdog);
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }

  if (totalTimedOut) throw new ChatApiError('Chat stream exceeded total time budget');
  if (idleTimedOut) throw new ChatApiError('上游模型长时间无响应');
  if (timedOut) throw new ChatApiError('Chat stream timed out');
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw new Error(reason instanceof Error ? reason.message : 'Request aborted');
  }

  const assembled = assembler.result();
  // A [DONE]-terminated stream can still be truncated mid-tool-call: the
  // fragment has arguments but never received its name. Dropping it silently
  // would make the agent loop misread "no tools" as a final empty answer.
  if (assembled.droppedToolFragments > 0) {
    throw new ChatApiError('Chat stream ended with an incomplete tool call（上游截断）');
  }
  return assembled;
}

/**
 * Output budget for a YES/NO classification.
 *
 * Reasoning models spend tokens on `reasoning_content` before emitting the
 * answer. With a tiny budget (this used to be 20) the whole allowance went to
 * reasoning, `content` came back EMPTY, no verdict could be parsed and every
 * caller silently fell back to heuristics — i.e. "auto search never triggers".
 * The cap is a ceiling, not a target: low-effort reasoning usually needs far
 * less, so this costs nothing on models that answer immediately.
 */
export const CLASSIFY_MAX_TOKENS = 1_024;

/** YES/NO classification helper; returns null when the call fails or is unparseable. */
export async function classifyYesNo(
  messages: ChatMessage[],
  options: {
    credentials?: ChatCredentials;
    max_tokens?: number;
    signal?: AbortSignal;
    dispatcher?: Dispatcher;
  } = {}
): Promise<boolean | null> {
  try {
    const result = await chatComplete(messages, {
      credentials: options.credentials,
      max_tokens: options.max_tokens ?? CLASSIFY_MAX_TOKENS,
      temperature: 0,
      reasoning_effort: 'low',
      signal: options.signal,
      dispatcher: options.dispatcher,
    });
    return parseYesNoPreferContent(result.content, result.reasoning);
  } catch (err) {
    log.warn('classifyYesNo failed', err);
    return null;
  }
}

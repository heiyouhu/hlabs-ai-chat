import type { ChatMessage, ThinkingDepth, ToolDefinition } from '../types.js';
import { parseYesNo } from '../utils/text.js';
import { readErrorBody, withTimeout } from '../utils/abort.js';
import { log } from '../utils/logger.js';
import {
  getThinkingParams,
  hasCredentials,
  resolveCredentials,
  type ChatCredentials,
} from './credentials.js';
import { ChatStreamAssembler, SSEDataParser, type AssembledStream } from './sse-stream.js';

export const NO_PROVIDER_MESSAGE = '未配置 API 供应商。请在设置 → 模型设置中添加自定义供应商。';

const COMPLETE_TIMEOUT_MS = 45_000;
const STREAM_TIMEOUT_MS = 180_000;

const RETRY_MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 1_000;
const RETRY_JITTER_RATIO = 0.2;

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
  signal?: AbortSignal;
  /** Default max_tokens when thinking params do not set one. */
  defaultMaxTokens?: number;
}

function buildHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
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
  timeoutMs: number
): Promise<Response> {
  const timeout = withTimeout(signal, timeoutMs);
  try {
    const response = await fetch(creds.url, {
      method: 'POST',
      headers: buildHeaders(creds.apiKey),
      body: JSON.stringify(body),
      signal: timeout.signal,
      redirect: 'manual',
    });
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
 * POST with a single retry: some providers reject `reasoning_effort` with 400;
 * retry once without it so thinking-capable requests degrade gracefully.
 * Returns the response as-is; the caller decides how to handle a non-ok status.
 */
async function postChatWithReasoningFallback(
  creds: ChatCredentials,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<Response> {
  let response = await postChat(creds, body, signal, timeoutMs);
  if (!response.ok && response.status === 400 && body.reasoning_effort) {
    log.debug(`provider rejected reasoning_effort, retrying without it [model:${creds.model}]`);
    // Drain/cancel the first response body before retrying to avoid socket leaks.
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    delete body.reasoning_effort;
    // Do not clobber an explicit temperature chosen by the caller.
    if (body.temperature == null) body.temperature = 0.7;
    response = await postChat(creds, body, signal, timeoutMs);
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
  timeoutMs: number
): Promise<Response> {
  for (let attempt = 0; attempt < RETRY_MAX_ATTEMPTS; attempt++) {
    const response = await postChatWithReasoningFallback(creds, body, signal, timeoutMs);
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

    const text = await readErrorBody(response);
    throw new ChatApiError(
      `Chat API error (${response.status}) [model:${creds.model}]${text ? `: ${text}` : ''}`,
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
    const response = await postChatWithRetry(creds, body, overall.signal, timeoutMs);
    const data = (await Promise.race([
      response.json() as Promise<{
        choices?: { message?: { content?: string; reasoning_content?: string } }[];
      }>,
      new Promise<never>((_, reject) => {
        const fail = () => {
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

/**
 * Streaming chat completion (optionally with tools).
 *
 * Streams tokens through `onDelta` / `onReasoning` and resolves with the fully
 * assembled message, including tool calls accumulated across chunks.
 */
export async function chatStream(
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
    body.tool_choice = options.tool_choice ?? 'auto';
  }

  const response = await postChatWithRetry(creds, body, options.signal, STREAM_TIMEOUT_MS);
  const reader = response.body?.getReader();
  if (!reader) throw new ChatApiError('No response body stream');

  const decoder = new TextDecoder();
  const parser = new SSEDataParser();
  const assembler = new ChatStreamAssembler({
    onDelta: options.onDelta,
    onReasoning: options.onReasoning,
  });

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
  armWatchdog();

  try {
    while (!assembler.done) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await reader.read();
      } catch (err) {
        if (timedOut) throw new ChatApiError('Chat stream timed out');
        throw err;
      }
      if (chunk.done) break;
      armWatchdog();
      for (const payload of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        assembler.consume(payload);
        if (assembler.done) break;
      }
    }
    if (!assembler.done) {
      for (const payload of parser.push(decoder.decode())) assembler.consume(payload);
      for (const payload of parser.flush()) assembler.consume(payload);
    }
    if (!assembler.done) {
      const partial = assembler.result();
      // Partial tool calls must never be treated as a complete message.
      if (partial.toolCalls.length > 0) {
        throw new ChatApiError('Chat stream ended unexpectedly（工具调用不完整）');
      }
      // Providers that omit [DONE] for plain text: accept the partial text.
      assembler.done = true;
    }
  } finally {
    if (watchdog) clearTimeout(watchdog);
    options.signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  if (timedOut) throw new ChatApiError('Chat stream timed out');
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw new Error(reason instanceof Error ? reason.message : 'Request aborted');
  }

  return assembler.result();
}

/** YES/NO classification helper; returns null when the call fails. */
export async function classifyYesNo(
  messages: ChatMessage[],
  options: { credentials?: ChatCredentials; max_tokens?: number; signal?: AbortSignal } = {}
): Promise<boolean | null> {
  try {
    const result = await chatComplete(messages, {
      credentials: options.credentials,
      max_tokens: options.max_tokens ?? 300,
      temperature: 0,
      reasoning_effort: 'low',
      signal: options.signal,
    });
    return parseYesNo(`${result.content} ${result.reasoning}`);
  } catch (err) {
    log.warn('classifyYesNo failed', err);
    return null;
  }
}

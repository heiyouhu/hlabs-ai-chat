import type { ToolCall } from '../types.js';

/**
 * Incremental parser for `text/event-stream` payloads in the OpenAI
 * chat-completions dialect (`data: {json}` lines, `data: [DONE]` terminator).
 *
 * Pure and network-free so stream handling is unit-testable; the HTTP client
 * feeds decoded chunks in and consumes complete data payloads.
 *
 * Memory-DoS guard: a single line without a newline is capped. A malicious
 * or corrupted provider feeding a newline-free stream would otherwise grow
 * `buffer` unbounded (and the idle watchdog never fires on an active
 * connection). push() throws once the cap is exceeded so the caller aborts
 * the upstream read instead of OOMing the process.
 */
export class SSEDataParser {
  private buffer = '';
  /** Max chars held for one unterminated line — far above any legit payload. */
  static readonly MAX_LINE_CHARS = 256 * 1024;

  /** Feed a decoded chunk; returns the complete `data:` payloads found. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    // The cap guards a single UNTERMINATED line, so it applies to the remainder
    // left after the split — not to the whole buffer. A buffered gateway
    // flushing an entire response in one read is many complete lines, and the
    // old pre-split check mislabeled that as one endless line.
    this.buffer = lines.pop() || '';
    if (this.buffer.length > SSEDataParser.MAX_LINE_CHARS) {
      const err = new Error(
        `SSE line exceeds ${SSEDataParser.MAX_LINE_CHARS} chars without a newline — aborting stream`
      );
      (err as unknown as { status?: number }).status = 502;
      (err as unknown as { name?: string }).name = 'ChatApiError';
      throw err;
    }
    return this.extract(lines);
  }

  /** Flush any trailing buffered line at end of stream. */
  flush(): string[] {
    const rest = this.buffer;
    this.buffer = '';
    return rest.trim() ? this.extract([rest]) : [];
  }

  private extract(lines: string[]): string[] {
    const payloads: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      payloads.push(trimmed.slice(5).trimStart());
    }
    return payloads;
  }
}

interface StreamDelta {
  content?: string;
  reasoning_content?: string;
  reasoning?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

/**
 * Token accounting as reported by the upstream.
 *
 * Only present when the provider was asked for it (`stream_options.include_usage`)
 * and supports it — every field is optional because gateways differ, and some
 * report only the totals. Never synthesized locally: a made-up number in a cost
 * panel is worse than a missing one.
 */
export interface StreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** Some providers bill cached prompt tokens at a different rate. */
  prompt_cache_hit_tokens?: number;
  cached_tokens?: number;
}

interface StreamChunk {
  choices?: Array<{ delta?: StreamDelta; finish_reason?: string | null }>;
  error?: { message?: string } | string;
  usage?: StreamUsage | null;
}

export interface AssembledStream {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  /**
   * Tool-call fragments that never received a function name — the stream was
   * truncated mid-tool-call. Non-zero means the result is NOT a complete
   * message and callers must treat it as an upstream error, not an answer.
   */
  droppedToolFragments: number;
  /** True when the upstream signaled truncation (finish_reason=length). */
  truncated?: boolean;
  /** Token usage, when the upstream reported it. */
  usage?: StreamUsage;
}

export interface StreamCallbacks {
  onDelta?: (token: string) => void;
  onReasoning?: (token: string) => void;
  /**
   * 工具调用分片到达（模型仍在输出 tool_calls，通常无 content/reasoning）。
   * 供调用方把"上游活跃"信号接进空闲超时，避免仅 tool_calls 的流被误判无响应。
   */
  onToolCallFragment?: (fragmentCount: number) => void;
}

/**
 * Assembles streamed chat deltas into the final message: text content,
 * reasoning, and tool calls accumulated across chunks by index.
 */
export class ChatStreamAssembler {
  private content = '';
  private reasoning = '';
  private toolCallsByIndex = new Map<number, { id?: string; name?: string; arguments: string }>();
  done = false;
  truncated = false;
  /**
   * Usage arrives on a final chunk with an empty `choices` array (and, for the
   * OpenAI dialect, only when `stream_options.include_usage` was requested).
   * A later report wins: gateways that emit interim usage send the final totals
   * last.
   */
  private usage: StreamUsage | undefined;
  /**
   * Cap on all accumulated stream text (content + reasoning + tool arguments).
   * Without it a hostile provider can grow one process's memory without bound
   * while looking "active" to the idle watchdog. Throws once exceeded.
   */
  static readonly MAX_ACCUMULATED_CHARS = 4 * 1024 * 1024;
  private accumulatedChars = 0;

  constructor(private callbacks: StreamCallbacks = {}) {}

  private charge(chars: number): void {
    this.accumulatedChars += chars;
    if (this.accumulatedChars > ChatStreamAssembler.MAX_ACCUMULATED_CHARS) {
      const err = new Error(
        `Chat stream exceeds ${ChatStreamAssembler.MAX_ACCUMULATED_CHARS} accumulated chars — aborting`
      );
      (err as unknown as { status?: number }).status = 502;
      (err as unknown as { name?: string }).name = 'ChatApiError';
      throw err;
    }
  }

  /**
   * Consume one `data:` payload. Throws on in-stream error payloads;
   * silently skips malformed JSON (some providers emit keep-alive noise).
   */
  consume(payload: string): void {
    if (payload === '[DONE]' || payload === 'DONE') {
      this.done = true;
      return;
    }

    let parsed: StreamChunk;
    try {
      parsed = JSON.parse(payload) as StreamChunk;
    } catch {
      return;
    }

    if (parsed.error) {
      const detail = typeof parsed.error === 'string' ? parsed.error : parsed.error.message;
      const err = new Error(`Chat API stream error${detail ? `: ${detail}` : ''}`);
      (err as unknown as { status?: number }).status = 502;
      (err as unknown as { name?: string }).name = 'ChatApiError';
      throw err;
    }

    const choice = parsed.choices?.[0];
    if (choice?.finish_reason === 'length') {
      this.truncated = true;
    }
    // Capture usage before the early return below: the chunk that carries it has
    // no delta at all, so anything after that guard would never see it.
    this.captureUsage(parsed.usage);
    const delta = choice?.delta;
    if (!delta) return;

    if (typeof delta.content === 'string' && delta.content) {
      this.charge(delta.content.length);
      this.content += delta.content;
      this.callbacks.onDelta?.(delta.content);
    }

    const reasoningToken = delta.reasoning_content || delta.reasoning || '';
    if (typeof reasoningToken === 'string' && reasoningToken) {
      this.charge(reasoningToken.length);
      this.reasoning += reasoningToken;
      this.callbacks.onReasoning?.(reasoningToken);
    }

    if (delta.tool_calls && delta.tool_calls.length > 0) {
      this.callbacks.onToolCallFragment?.(delta.tool_calls.length);
      for (const tc of delta.tool_calls) {
        let acc = this.toolCallsByIndex.get(tc.index);
        if (!acc) {
          acc = { arguments: '' };
          this.toolCallsByIndex.set(tc.index, acc);
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = tc.function.name;
        if (tc.function?.arguments) {
          this.charge(tc.function.arguments.length);
          acc.arguments += tc.function.arguments;
        }
      }
    }
  }

  /**
   * Keep the last well-formed usage report.
   *
   * Values are coerced to finite non-negative integers (a hostile or buggy
   * provider must not be able to put `NaN` or a negative number into the cost
   * display) and at least one field must survive, so an empty `{}` cannot erase
   * a real earlier report.
   */
  private captureUsage(raw: StreamUsage | null | undefined): void {
    if (!raw || typeof raw !== 'object') return;
    const pick = (value: unknown): number | undefined => {
      // Only numbers and non-empty numeric strings. `Number(null)` and
      // `Number('')` are both 0, so a loose coercion would turn a missing field
      // into a real "0 tokens" reading — and a later chunk would then overwrite
      // a genuine report with that zero.
      if (typeof value === 'number') {
        return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
      }
      if (typeof value === 'string' && value.trim() !== '') {
        const num = Number(value);
        return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
      }
      return undefined;
    };
    const next: StreamUsage = {};
    const prompt = pick(raw.prompt_tokens);
    const completion = pick(raw.completion_tokens);
    const total = pick(raw.total_tokens);
    const cacheHit = pick(raw.prompt_cache_hit_tokens);
    const cached = pick(raw.cached_tokens);
    if (prompt !== undefined) next.prompt_tokens = prompt;
    if (completion !== undefined) next.completion_tokens = completion;
    if (total !== undefined) next.total_tokens = total;
    if (cacheHit !== undefined) next.prompt_cache_hit_tokens = cacheHit;
    if (cached !== undefined) next.cached_tokens = cached;
    if (Object.keys(next).length > 0) this.usage = next;
  }

  result(): AssembledStream {
    const toolCalls: ToolCall[] = [];
    let dropped = 0;
    for (const index of [...this.toolCallsByIndex.keys()].sort((a, b) => a - b)) {
      const acc = this.toolCallsByIndex.get(index)!;
      if (!acc.name) {
        // A fragment without a name arrived but its naming chunk never did —
        // the stream was cut mid-tool-call.
        dropped += 1;
        continue;
      }
      toolCalls.push({
        // Spec-violating providers omit the id; synthesize one so the call is
        // still routable (truncated arguments will fail schema validation in
        // the engine and surface as a visible tool error instead of silence).
        id: acc.id || `call_synth_${index}`,
        type: 'function',
        function: { name: acc.name, arguments: acc.arguments || '{}' },
      });
    }
    return {
      content: this.content,
      reasoning: this.reasoning,
      toolCalls,
      droppedToolFragments: dropped,
      truncated: this.truncated || undefined,
      usage: this.usage,
    };
  }
}

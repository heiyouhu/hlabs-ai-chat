import type { ToolCall } from '../types.js';

/**
 * Incremental parser for `text/event-stream` payloads in the OpenAI
 * chat-completions dialect (`data: {json}` lines, `data: [DONE]` terminator).
 *
 * Pure and network-free so stream handling is unit-testable; the HTTP client
 * feeds decoded chunks in and consumes complete data payloads.
 */
export class SSEDataParser {
  private buffer = '';

  /** Feed a decoded chunk; returns the complete `data:` payloads found. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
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

interface StreamChunk {
  choices?: Array<{ delta?: StreamDelta; finish_reason?: string | null }>;
  error?: { message?: string } | string;
}

export interface AssembledStream {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
}

export interface StreamCallbacks {
  onDelta?: (token: string) => void;
  onReasoning?: (token: string) => void;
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

  constructor(private callbacks: StreamCallbacks = {}) {}

  /**
   * Consume one `data:` payload. Throws on in-stream error payloads;
   * silently skips malformed JSON (some providers emit keep-alive noise).
   */
  consume(payload: string): void {
    if (payload === '[DONE]') {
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
      throw new Error(`Chat API stream error${detail ? `: ${detail}` : ''}`);
    }

    const delta = parsed.choices?.[0]?.delta;
    if (!delta) return;

    if (delta.content) {
      this.content += delta.content;
      this.callbacks.onDelta?.(delta.content);
    }

    const reasoningToken = delta.reasoning_content || delta.reasoning || '';
    if (reasoningToken) {
      this.reasoning += reasoningToken;
      this.callbacks.onReasoning?.(reasoningToken);
    }

    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        let acc = this.toolCallsByIndex.get(tc.index);
        if (!acc) {
          acc = { arguments: '' };
          this.toolCallsByIndex.set(tc.index, acc);
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = tc.function.name;
        if (tc.function?.arguments) acc.arguments += tc.function.arguments;
      }
    }
  }

  result(): AssembledStream {
    const toolCalls: ToolCall[] = [];
    for (const index of [...this.toolCallsByIndex.keys()].sort((a, b) => a - b)) {
      const acc = this.toolCallsByIndex.get(index)!;
      if (acc.id && acc.name) {
        toolCalls.push({
          id: acc.id,
          type: 'function',
          function: { name: acc.name, arguments: acc.arguments || '{}' },
        });
      }
    }
    return { content: this.content, reasoning: this.reasoning, toolCalls };
  }
}

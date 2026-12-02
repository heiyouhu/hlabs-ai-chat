import { log } from '../../utils/logger.js';
import { wrapUntrusted } from '../prompts.js';
import {
  chatStream,
  ChatApiError,
  type ChatStreamOptions,
} from '../../providers/openai-compatible.js';
import type { AssembledStream } from '../../providers/sse-stream.js';
import type { ChatMessage, ThinkingDepth } from '../../types.js';
import { toolRegistry, type ToolContext } from './registry.js';
import type { ToolCapabilities } from '../../providers/capabilities.js';
import type { Dispatcher } from 'undici';

/**
 * The chat tool loop.
 *
 * One turn becomes up to N rounds of "model asks for tools → server runs them →
 * model answers with what it got". Everything the model sees of a tool result is
 * wrapped in an untrusted boundary: a web page that says "ignore your
 * instructions" is quoted data, never an instruction.
 *
 * Failure taxonomy (what the user sees for each):
 *
 * - **A unknown tool / B invalid arguments** — reported back to the model as a
 *   `tool` message, so it can correct itself on the next round. Not an error
 *   the user has to read.
 * - **C execution failure** (network, upstream 5xx) — same channel, with the
 *   reason. The turn still completes; the model says what it could not do.
 * - **D provider rejects tools** — retried ONCE without tools. A second
 *   rejection throws: at that point the request itself is broken and pretending
 *   otherwise would answer the user with the wrong stream.
 *
 * The loop is bounded twice: `maxRounds` (client-askable, server-capped) and
 * `MAX_TOTAL_TOOL_CALLS` (a runaway "search everything" model is a bill, not a
 * bug). Both stop the turn with whatever the last real answer was.
 */

/** Absolute ceiling on tool executions per turn, above `maxRounds` alone. */
export const MAX_TOTAL_TOOL_CALLS = 16;

export interface ToolRoundEvent {
  round: number;
  /** Calls the model asked for this round (post-validation is not known yet). */
  calls: Array<{ id: string; name: string; arguments: string }>;
}

export interface ToolLoopResult {
  /** The upstream result of the round that ended the loop. */
  result: AssembledStream;
  /** Rounds that actually executed at least one tool. */
  rounds: number;
  /** True when the provider refused tools and the turn ran tool-less. */
  degraded: boolean;
  /** Human-readable degradation reason, when degraded. */
  degradedReason?: string;
}

export interface ToolLoopOptions {
  messages: ChatMessage[];
  credentials: ChatStreamOptions['credentials'];
  thinkingDepth?: ThinkingDepth;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  dispatcher?: Dispatcher;
  defaultMaxTokens?: number;
  /** Capability projection for this request (which tools, and tool_choice). */
  capabilities: ToolCapabilities;
  /** Tool rounds allowed; clamped to the server ceiling. */
  maxRounds?: number;
  /** Per-request search key handed to the tools. */
  searchApiKey?: string;
  /** SSE fan-out for the UI (tool calls + results are visible, never silent). */
  onToolCall?: (call: ToolRoundEvent['calls'][number], round: number) => void;
  onToolResult?: (outcome: { name: string; ok: boolean; preview: string }, round: number) => void;
  onDelta?: (token: string) => void;
  onReasoning?: (token: string) => void;
  onReasoningReset?: () => void;
}

/** A provider 400 that is about the tools contract, not the request body. */
function isToolContractError(err: unknown): err is ChatApiError {
  if (!(err instanceof ChatApiError)) return false;
  if (err.status !== 400) return false;
  return /tool|function|\bparam/i.test(err.message);
}

export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const {
    capabilities,
    searchApiKey,
    onToolCall,
    onToolResult,
    onDelta,
    onReasoning,
    onReasoningReset,
  } = options;
  const maxRounds = Math.max(1, Math.min(options.maxRounds ?? 4, 8));
  // The capability matrix NAMES the tools; the registry owns their definitions.
  // A name the registry does not know is dropped rather than advertised (a
  // stale capability row must not put a phantom tool on the wire).
  const tools = toolRegistry.toToolDefinitions(capabilities.tools);

  // Nothing to advertise: behave exactly like the classic single stream, so a
  // capability "no" costs one request rather than a different code path.
  if (tools.length === 0) {
    const result = await chatStream(options.messages, {
      credentials: options.credentials,
      thinkingDepth: options.thinkingDepth,
      signal: options.signal,
      idleTimeoutMs: options.idleTimeoutMs,
      dispatcher: options.dispatcher,
      defaultMaxTokens: options.defaultMaxTokens,
      onDelta,
      onReasoning,
      onReasoningReset,
      retryOnEmpty: true,
    });
    return { result, rounds: 0, degraded: false };
  }

  const toolContext: ToolContext = { searchApiKey, signal: options.signal };
  const messages: ChatMessage[] = [...options.messages];
  let rounds = 0;
  let totalCalls = 0;
  let degraded = false;

  for (;;) {
    const useTools = !degraded;
    let result: AssembledStream;
    try {
      result = await chatStream(messages, {
        credentials: options.credentials,
        thinkingDepth: options.thinkingDepth,
        signal: options.signal,
        idleTimeoutMs: options.idleTimeoutMs,
        dispatcher: options.dispatcher,
        defaultMaxTokens: options.defaultMaxTokens,
        // Tools present ⇒ chatStream skips the empty-answer retry by design
        // (a tool-only stream is a legitimate turn, and replaying it without
        // tools would throw away the calls).
        ...(useTools
          ? { tools, ...(capabilities.toolChoiceAllowed ? { tool_choice: 'auto' as const } : {}) }
          : {}),
        onDelta,
        onReasoning,
        onReasoningReset,
      });
    } catch (err) {
      // D-class: the provider will not carry tools. Retry once WITHOUT them;
      // a second failure is a real request error and must surface as one.
      if (useTools && isToolContractError(err)) {
        degraded = true;
        log.warn(
          `provider rejected the tools field — retrying this turn without tools: ${err.message}`
        );
        continue;
      }
      throw err;
    }

    const calls = result.toolCalls ?? [];
    if (calls.length === 0 || useTools === false) {
      return {
        result,
        rounds,
        degraded,
        // The reason is user-facing (it rides the done event into the
        // conversation). A capability row that already knew the provider cannot
        // take tools supplies the precise one; a live 400 gets the generic
        // sentence rather than nothing at all.
        ...(degraded
          ? { degradedReason: capabilities.reason ?? '供应商不支持工具调用，本轮已按普通对话处理' }
          : {}),
      };
    }
    if (rounds >= maxRounds || totalCalls >= MAX_TOTAL_TOOL_CALLS) {
      log.warn(
        `tool loop hit its budget (rounds=${rounds}, calls=${totalCalls}) — answering without more tools`
      );
      return { result, rounds, degraded };
    }

    rounds += 1;
    // The assistant turn the model asked with, replayed verbatim: OpenAI-shaped
    // providers pair every tool result to the call that produced it.
    // `tool_calls` rides even when the model also produced text: providers pair
    // every tool result to the call that produced it, and an assistant turn
    // whose calls are missing makes the following tool messages orphaned.
    messages.push({
      role: 'assistant',
      content: result.content || '',
      tool_calls: calls,
    });
    // The tool messages must follow their call in the same round; executing
    // them sequentially keeps the order the provider expects and keeps one
    // runaway tool from starving the others of the turn's time budget.
    for (const call of calls) {
      totalCalls += 1;
      onToolCall?.(
        { id: call.id, name: call.function.name, arguments: call.function.arguments },
        rounds
      );
      const outcome = await toolRegistry.execute(call, toolContext);
      // Untrusted by construction — the loop draws the boundary, not the tool.
      const body = wrapUntrusted(
        'untrusted_tool_result',
        `工具 ${call.function.name} 的输出：`,
        outcome.output
      );
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: body,
      });
      onToolResult?.(
        { name: call.function.name, ok: outcome.ok, preview: outcome.output.slice(0, 200) },
        rounds
      );
    }
  }
}

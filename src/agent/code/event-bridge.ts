import type { SendSSE } from '../../utils/sse.js';

const TOOL_RESULT_PREVIEW = 2_000;

export interface EventBridgeState {
  fullText: string;
  reasoningText: string;
  stepCount: number;
  lastError?: string;
}

export function createEventBridgeState(): EventBridgeState {
  return { fullText: '', reasoningText: '', stepCount: 0 };
}

/**
 * Map Pi AgentSession events onto the HLabs Work SSE contract so the existing
 * app-agent.js timeline/approval UI keeps working unchanged.
 */
export function handlePiEvent(
  event: { type: string; [key: string]: unknown },
  sendEvent: SendSSE,
  state: EventBridgeState
): void {
  switch (event.type) {
    case 'message_update': {
      const ame = event.assistantMessageEvent as
        | { type?: string; delta?: string }
        | undefined;
      if (!ame) break;
      if (ame.type === 'text_delta' && typeof ame.delta === 'string') {
        state.fullText += ame.delta;
        sendEvent('agent_delta', { token: ame.delta });
      } else if (ame.type === 'thinking_delta' && typeof ame.delta === 'string') {
        state.reasoningText += ame.delta;
        sendEvent('agent_thinking', { token: ame.delta });
      }
      break;
    }

    case 'message_end': {
      const message = event.message as { role?: string } | undefined;
      if (message?.role === 'assistant') {
        sendEvent('agent_complete', {});
      }
      break;
    }

    case 'tool_execution_start': {
      state.stepCount += 1;
      sendEvent('tool_call', {
        toolCallId: event.toolCallId,
        tool: event.toolName,
        toolName: event.toolName,
        name: event.toolName,
        args: event.args ?? event.input ?? {},
        step: state.stepCount,
      });
      break;
    }

    case 'tool_execution_end': {
      const isError = event.isError === true;
      const resultText = extractToolResultText(event.result);
      sendEvent('tool_result', {
        toolCallId: event.toolCallId,
        tool: event.toolName,
        toolName: event.toolName,
        name: event.toolName,
        status: isError ? 'error' : 'ok',
        result: resultText.slice(0, TOOL_RESULT_PREVIEW),
        preview: resultText.slice(0, TOOL_RESULT_PREVIEW),
        isError,
      });
      break;
    }

    case 'bash_execution_update': {
      if (typeof event.delta === 'string' && event.delta) {
        sendEvent('tool_progress', {
          toolCallId: event.id,
          delta: event.delta,
        });
      }
      break;
    }

    case 'compaction_start': {
      sendEvent('context_compacted', {
        phase: 'start',
        reason: event.reason,
      });
      break;
    }

    case 'compaction_end': {
      sendEvent('context_compacted', {
        phase: 'end',
        reason: event.reason,
        aborted: event.aborted === true,
        errorMessage: event.errorMessage,
      });
      break;
    }

    case 'auto_retry_start': {
      sendEvent('agent_thinking', {
        token: `\n[重试 ${String(event.attempt)}/${String(event.maxAttempts)}] ${String(event.errorMessage || '')}\n`,
      });
      break;
    }

    default:
      break;
  }

  // Surface hard errors carried on assistant messages
  if (event.type === 'message_end') {
    const message = event.message as
      | { role?: string; stopReason?: string; errorMessage?: string }
      | undefined;
    if (
      message?.role === 'assistant' &&
      (message.stopReason === 'error' || message.stopReason === 'aborted') &&
      message.errorMessage
    ) {
      state.lastError = message.errorMessage;
    }
  }
}

function extractToolResultText(result: unknown): string {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (typeof result !== 'object') return String(result);

  const obj = result as {
    content?: Array<{ type?: string; text?: string }>;
    text?: string;
    details?: unknown;
  };

  if (Array.isArray(obj.content)) {
    return obj.content
      .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof obj.text === 'string') return obj.text;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function lastAssistantTextFromMessages(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as {
      role?: string;
      content?: unknown;
    };
    if (m?.role !== 'assistant') continue;
    const text = contentToText(m.content);
    if (text.trim()) return text.trim();
  }
  return '';
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const p = part as { type?: string; text?: string };
      if (p.type === 'text' && typeof p.text === 'string') return p.text;
      return '';
    })
    .join('');
}

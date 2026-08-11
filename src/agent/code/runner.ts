import type { ChatMessage } from '../../types.js';
import type { PermissionMode } from '../types.js';
import { MAX_STEPS } from '../types.js';
import type { SendSSE } from '../../utils/sse.js';
import { sanitizeErrorMessage } from '../../utils/abort.js';
import { log } from '../../utils/logger.js';
import { isPrivateIp } from '../../utils/validation.js';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { createHlabsModel } from './provider.js';
import { createPermissionBridge } from './permission-ext.js';
import {
  createEventBridgeState,
  handlePiEvent,
  lastAssistantTextFromMessages,
} from './event-bridge.js';
import {
  createCodeSession,
  deleteCodeSession,
} from './sessions.js';

const PI_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const;
const CODE_MAX_STEPS = MAX_STEPS;

/**
 * Process-wide redirect guard for Pi code sessions.
 * Ref-counted so concurrent sessions share one stable wrapper and only the
 * last release restores the true original fetch (avoids A/B restore races).
 */
const fetchGuard = {
  depth: 0,
  original: null as typeof fetch | null,
  wrapped: null as typeof fetch | null,
};

function installNoRedirectFetch(): () => void {
  if (fetchGuard.depth === 0) {
    // Keep the exact function reference currently on globalThis so restore is identity-equal.
    const previous = globalThis.fetch;
    fetchGuard.original = previous;
    const callOriginal = previous.bind(globalThis);
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const nextInit: RequestInit = { ...init, redirect: 'manual' };
      const response = await callOriginal(input, nextInit);
      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get('location') || '';
        try {
          await response.body?.cancel();
        } catch {
          /* ignore */
        }
        try {
          const base =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : (input as Request).url;
          const target = new URL(loc, base);
          if (isPrivateIp(target.hostname)) {
            throw new Error(`blocked redirect to private host: ${target.hostname}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('blocked redirect')) throw err;
        }
        throw new Error(
          `redirect blocked (Pi code session; status ${response.status}${loc ? ` → ${loc.slice(0, 120)}` : ''})`
        );
      }
      return response;
    }) as typeof fetch;
    fetchGuard.wrapped = wrapped;
    globalThis.fetch = wrapped;
  }
  fetchGuard.depth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fetchGuard.depth = Math.max(0, fetchGuard.depth - 1);
    if (fetchGuard.depth === 0 && fetchGuard.original) {
      globalThis.fetch = fetchGuard.original;
      fetchGuard.original = null;
      fetchGuard.wrapped = null;
    }
  };
}

/** Test hooks for concurrent restore semantics. */
export function _fetchGuardDepthForTests(): number {
  return fetchGuard.depth;
}
export function _installNoRedirectFetchForTests(): () => void {
  return installNoRedirectFetch();
}

export interface CodeRunInput {
  messages: ChatMessage[];
  permissionMode: PermissionMode;
  workspaceRoot: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
  sendEvent: SendSSE;
  conversationId?: string;
}

/**
 * Run one Code-mode turn powered by the Pi coding-agent SDK.
 * Emits the same SSE event names as the Work agent so the HLabs UI works as-is.
 */
export async function runCodeSession(input: CodeRunInput): Promise<void> {
  const { sendEvent, signal } = input;
  const baseUrl = (input.baseUrl || '').trim();
  const modelId = (input.model || '').trim();
  const apiKey = input.apiKey ?? '';

  if (!baseUrl || !modelId) {
    sendEvent('error', { message: 'Code 模式需要有效的模型与 Base URL' });
    return;
  }

  const session = createCodeSession({ parentSignal: signal });
  const bridge = createEventBridgeState();

  sendEvent('agent_start', {
    taskId: session.taskId,
    decisionToken: session.decisionToken,
    mode: 'code',
    tools: [...PI_TOOLS],
    workspaceRoot: input.workspaceRoot,
  });

  let piSession: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  let unsub: (() => void) | undefined;
  let stepLimitHit = false;

  const finishStepLimit = () => {
    const messages = (piSession?.messages || []) as unknown[];
    const finalReply =
      lastAssistantTextFromMessages(messages) ||
      bridge.fullText ||
      `已达到最大步数 ${CODE_MAX_STEPS}，已停止。`;
    sendEvent('agent_done', {
      taskId: session.taskId,
      stepCount: bridge.stepCount,
      finalReply,
    });
  };

  const onAbort = () => {
    void piSession?.abort().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  session.controller.signal.addEventListener('abort', onAbort, { once: true });
  // Already-aborted parent (client disconnect during setup) must still stop.
  if (signal?.aborted || session.controller.signal.aborted) onAbort();

  const restoreFetch = installNoRedirectFetch();
  try {
    const { modelRuntime, model, agentDir } = await createHlabsModel({
      baseUrl,
      apiKey,
      model: modelId,
    });

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true },
      retry: { enabled: true, maxRetries: 2 },
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd: input.workspaceRoot,
      agentDir,
      settingsManager,
      // Skip loading host ~/.pi extensions in the web server process.
      noExtensions: true,
      extensionFactories: [
        createPermissionBridge({
          session,
          permissionMode: input.permissionMode,
          workspaceRoot: input.workspaceRoot,
          sendEvent,
        }),
      ],
    });
    await resourceLoader.reload();

    const created = await createAgentSession({
      cwd: input.workspaceRoot,
      agentDir,
      model,
      thinkingLevel: 'off',
      modelRuntime,
      resourceLoader,
      tools: [...PI_TOOLS],
      sessionManager: SessionManager.inMemory(input.workspaceRoot),
      settingsManager,
    });
    piSession = created.session;

    unsub = piSession.subscribe((event) => {
      try {
        handlePiEvent(event as { type: string; [key: string]: unknown }, sendEvent, bridge);
        if (bridge.stepCount >= CODE_MAX_STEPS) {
          stepLimitHit = true;
          void piSession?.abort().catch(() => undefined);
        }
      } catch (err) {
        log.warn('code event bridge error', err);
      }
    });

    if (signal?.aborted || session.controller.signal.aborted) {
      sendEvent('agent_stopped', { taskId: session.taskId });
      return;
    }

    const promptText = extractLastUserText(input.messages);
    if (!promptText) {
      sendEvent('error', { message: '没有可用的用户消息' });
      return;
    }

    await piSession.prompt(promptText);

    if (stepLimitHit) {
      finishStepLimit();
      return;
    }

    if (signal?.aborted || session.controller.signal.aborted) {
      sendEvent('agent_stopped', { taskId: session.taskId });
      return;
    }

    const messages = (piSession.messages || []) as unknown[];
    const finalReply =
      lastAssistantTextFromMessages(messages) || bridge.fullText || '';

    if (bridge.lastError && !finalReply) {
      sendEvent('agent_error', {
        taskId: session.taskId,
        message: sanitizeErrorMessage(bridge.lastError),
      });
      return;
    }

    sendEvent('agent_done', {
      taskId: session.taskId,
      stepCount: bridge.stepCount,
      finalReply,
    });
  } catch (err) {
    if (stepLimitHit) {
      finishStepLimit();
      return;
    }
    if (signal?.aborted || session.controller.signal.aborted) {
      sendEvent('agent_stopped', { taskId: session.taskId });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Code session failed';
    log.error('code session error', err);
    sendEvent('agent_error', {
      taskId: session.taskId,
      message: sanitizeErrorMessage(msg),
    });
  } finally {
    restoreFetch();
    signal?.removeEventListener('abort', onAbort);
    unsub?.();
    try {
      piSession?.dispose();
    } catch {
      // ignore dispose errors
    }
    deleteCodeSession(session.taskId);
  }
}

function extractLastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string' && m.content.trim()) return m.content.trim();
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (text) return text;
    }
  }
  return '';
}

import { randomUUID } from 'crypto';
import type { AgentDecision } from '../types.js';
import { timingSafeEqualStr } from '../../utils/agent-auth.js';

interface PendingApproval {
  toolCallId: string;
  resolve: (decision: AgentDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
}

export interface CodeSession {
  taskId: string;
  decisionToken: string;
  controller: AbortController;
  pendingApprovals: Map<string, PendingApproval>;
}

const sessions = new Map<string, CodeSession>();

let approvalTimeoutMs = 10 * 60 * 1000;

export function __setCodeApprovalTimeout(ms: number): void {
  approvalTimeoutMs = ms;
}

export function activeCodeSessionCount(): number {
  return sessions.size;
}

export function createCodeSession(opts?: {
  taskId?: string;
  decisionToken?: string;
  parentSignal?: AbortSignal;
}): CodeSession {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (opts?.parentSignal) {
    if (opts.parentSignal.aborted) controller.abort();
    else opts.parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const session: CodeSession = {
    taskId: opts?.taskId || randomUUID(),
    decisionToken: opts?.decisionToken || randomUUID(),
    controller,
    pendingApprovals: new Map(),
  };
  sessions.set(session.taskId, session);
  return session;
}

export function getCodeSession(taskId: string): CodeSession | undefined {
  return sessions.get(taskId);
}

export function deleteCodeSession(taskId: string): void {
  const session = sessions.get(taskId);
  if (!session) return;
  // Settle leftover approvals so waitForCodeDecision never hangs forever.
  for (const [toolCallId, pending] of [...session.pendingApprovals.entries()]) {
    clearPending(session, toolCallId);
    try {
      pending.resolve({ action: 'reject', toolCallId });
    } catch {
      // ignore double-settle
    }
  }
  sessions.delete(taskId);
}

function clearPending(session: CodeSession, toolCallId: string): void {
  const pending = session.pendingApprovals.get(toolCallId);
  if (!pending) return;
  clearTimeout(pending.timer);
  session.controller.signal.removeEventListener('abort', pending.onAbort);
  session.pendingApprovals.delete(toolCallId);
}

export function waitForCodeDecision(
  session: CodeSession,
  toolCallId: string,
  onTimeout?: () => void
): Promise<AgentDecision> {
  return new Promise<AgentDecision>((resolve, reject) => {
    const timer = setTimeout(() => {
      clearPending(session, toolCallId);
      onTimeout?.();
      resolve({ action: 'reject', toolCallId });
    }, approvalTimeoutMs);

    const onAbort = () => {
      clearPending(session, toolCallId);
      reject(new Error('code session aborted'));
    };

    session.controller.signal.addEventListener('abort', onAbort, { once: true });
    session.pendingApprovals.set(toolCallId, {
      toolCallId,
      timer,
      onAbort,
      resolve: (decision) => {
        clearPending(session, toolCallId);
        resolve(decision);
      },
    });
  });
}

export function submitCodeDecision(taskId: string, decision: AgentDecision): boolean {
  const session = sessions.get(taskId);
  if (!session || session.pendingApprovals.size === 0) return false;
  if (
    !decision.decisionToken ||
    !timingSafeEqualStr(decision.decisionToken, session.decisionToken)
  ) {
    return false;
  }

  let pending: PendingApproval | undefined;
  if (decision.toolCallId) {
    pending = session.pendingApprovals.get(decision.toolCallId);
  } else if (session.pendingApprovals.size === 1) {
    pending = session.pendingApprovals.values().next().value;
  }
  if (!pending) return false;

  clearPending(session, pending.toolCallId);
  pending.resolve(decision);
  return true;
}

export function stopCodeSession(taskId: string, decisionToken?: string): boolean {
  const session = sessions.get(taskId);
  if (!session) return false;
  if (decisionToken && !timingSafeEqualStr(decisionToken, session.decisionToken)) {
    return false;
  }
  session.controller.abort();
  return true;
}

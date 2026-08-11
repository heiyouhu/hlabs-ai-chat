import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { PermissionMode } from '../types.js';
import type { SendSSE } from '../../utils/sse.js';
import { riskDescription } from '../permission.js';
import {
  blockOutsideWorkspace,
  shouldApprove,
  toolRisk,
} from './risk.js';
import {
  type CodeSession,
  waitForCodeDecision,
} from './sessions.js';

export interface PermissionBridgeOptions {
  session: CodeSession;
  permissionMode: PermissionMode;
  workspaceRoot: string;
  sendEvent: SendSSE;
}

/**
 * Pi extension that bridges tool_call preflight into HLabs HITL approvals.
 * - Hard-blocks workspace escape / sensitive writes
 * - Suspends via await until POST /api/agent/:taskId/decision
 * - Supports approve / reject / modify (mutates event.input)
 */
export function createPermissionBridge(opts: PermissionBridgeOptions) {
  return (pi: ExtensionAPI): void => {
    pi.on('tool_call', async (event) => {
      const toolName = String(event.toolName || '');
      const toolCallId = String(event.toolCallId || '');
      const input = (event.input && typeof event.input === 'object'
        ? event.input
        : {}) as Record<string, unknown>;

      const hardBlock = blockOutsideWorkspace(toolName, input, opts.workspaceRoot);
      if (hardBlock) {
        return { block: true, reason: hardBlock };
      }

      const risk = toolRisk(toolName, input, opts.workspaceRoot);
      if (!shouldApprove(opts.permissionMode, risk)) {
        return undefined;
      }

      const riskLabel = riskDescription(risk);
      opts.sendEvent('approval_required', {
        taskId: opts.session.taskId,
        toolCallId,
        tool: toolName,
        toolName,
        name: toolName,
        args: { ...input },
        risk,
        riskLabel,
        riskDescription: riskLabel,
        decisionToken: opts.session.decisionToken,
        mode: opts.permissionMode,
      });

      let decision;
      try {
        decision = await waitForCodeDecision(opts.session, toolCallId, () => {
          opts.sendEvent('approval_timeout', {
            taskId: opts.session.taskId,
            toolCallId,
          });
        });
      } catch {
        return { block: true, reason: '会话已中止', terminate: true };
      }

      if (decision.action === 'reject') {
        return { block: true, reason: '用户拒绝了该操作' };
      }

      if (decision.action === 'modify' && decision.modifiedArgs) {
        // Re-validate modified args against hard blocks before mutating input.
        const modified = { ...decision.modifiedArgs } as Record<string, unknown>;
        const reblock = blockOutsideWorkspace(toolName, modified, opts.workspaceRoot);
        if (reblock) {
          return { block: true, reason: reblock };
        }
        // event.input is mutable per Pi extension contract
        const target = event.input as Record<string, unknown>;
        for (const key of Object.keys(target)) {
          delete target[key];
        }
        Object.assign(target, modified);
      }

      return undefined;
    });
  };
}

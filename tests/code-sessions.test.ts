import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  __setCodeApprovalTimeout,
  activeCodeSessionCount,
  createCodeSession,
  deleteCodeSession,
  stopCodeSession,
  submitCodeDecision,
  waitForCodeDecision,
} from '../src/agent/code/sessions.js';

describe('code sessions', () => {
  it('resolves multi-slot approvals with decisionToken', async () => {
    __setCodeApprovalTimeout(5_000);
    const session = createCodeSession();
    assert.equal(activeCodeSessionCount(), 1);

    const pending = waitForCodeDecision(session, 'tc-1');
    const ok = submitCodeDecision(session.taskId, {
      action: 'approve',
      toolCallId: 'tc-1',
      decisionToken: session.decisionToken,
    });
    assert.equal(ok, true);
    const decision = await pending;
    assert.equal(decision.action, 'approve');

    deleteCodeSession(session.taskId);
    assert.equal(activeCodeSessionCount(), 0);
  });

  it('rejects wrong decisionToken and supports stop', async () => {
    const session = createCodeSession();
    assert.equal(
      submitCodeDecision(session.taskId, {
        action: 'approve',
        toolCallId: 'x',
        decisionToken: 'wrong-token-value',
      }),
      false
    );

    const p = waitForCodeDecision(session, 'tc-2').then(
      () => 'resolved',
      () => 'aborted'
    );
    assert.equal(stopCodeSession(session.taskId, session.decisionToken), true);
    assert.equal(await p, 'aborted');
    deleteCodeSession(session.taskId);
  });
});

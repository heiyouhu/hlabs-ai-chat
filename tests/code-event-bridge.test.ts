import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEventBridgeState,
  handlePiEvent,
  lastAssistantTextFromMessages,
} from '../src/agent/code/event-bridge.js';

describe('code event-bridge', () => {
  it('maps text deltas and tool lifecycle to HLabs SSE names', () => {
    const events: Array<{ event: string; data: unknown }> = [];
    const send = (event: string, data: unknown) => events.push({ event, data });
    const state = createEventBridgeState();

    handlePiEvent(
      {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'hi' },
      },
      send,
      state
    );
    handlePiEvent(
      {
        type: 'tool_execution_start',
        toolCallId: 'tc1',
        toolName: 'read',
        args: { path: 'a.ts' },
      },
      send,
      state
    );
    handlePiEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'tc1',
        toolName: 'read',
        result: { content: [{ type: 'text', text: 'file body' }] },
        isError: false,
      },
      send,
      state
    );
    handlePiEvent(
      { type: 'compaction_end', reason: 'threshold', aborted: false },
      send,
      state
    );

    assert.equal(state.fullText, 'hi');
    assert.equal(state.stepCount, 1);
    assert.deepEqual(
      events.map((e) => e.event),
      ['agent_delta', 'tool_call', 'tool_result', 'context_compacted']
    );
    const toolResult = events.find((e) => e.event === 'tool_result')!.data as {
      status: string;
      result: string;
    };
    assert.equal(toolResult.status, 'ok');
    assert.equal(toolResult.result, 'file body');
  });

  it('extracts last assistant text from pi messages', () => {
    const text = lastAssistantTextFromMessages([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ]);
    assert.equal(text, 'done');
  });
});

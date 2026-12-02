import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_TOTAL_TOOL_CALLS,
  runToolLoop,
  type ToolLoopOptions,
} from '../src/services/tools/tool-loop.js';
import { toolRegistry, type Tool } from '../src/services/tools/registry.js';

/** Fixture tool so the loop's projection has something to advertise. */
const demoTool: Tool = {
  definition: {
    type: 'function',
    function: {
      name: 'demo',
      description: 'demo',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    },
  },
  execute: async () => ({ ok: true, output: 'demo output' }),
};

test.before(() => {
  toolRegistry.register(demoTool);
});
test.after(() => {
  toolRegistry.unregister('demo');
});

/**
 * One mocked loop run. The upstream answers `responses[attempt]` (last entry
 * repeats); `override` can force a status/body per attempt. The registry's
 * execute is swapped for the duration, and both mocks are restored on return —
 * the loop talks to the module-level registry, so a shared mock has to be.
 */
async function runWith(
  responses: string[],
  options: Partial<ToolLoopOptions> = {},
  execute?: (name: string, args: string) => { ok: boolean; output: string },
  override?: (
    attempt: number,
    body: Record<string, any>
  ) => { status: number; body: string } | undefined
): Promise<{ result: Awaited<ReturnType<typeof runToolLoop>>; bodies: any[]; calls: number }> {
  const bodies: any[] = [];
  const previousFetch = globalThis.fetch;
  const previousExecute = toolRegistry.execute;
  let attempt = 0;
  let calls = 0;
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body as string));
    const hit = override?.(attempt, bodies.at(-1));
    attempt += 1;
    if (hit) return new Response(hit.body, { status: hit.status });
    return new Response(responses[Math.min(attempt - 1, responses.length - 1)], { status: 200 });
  }) as typeof fetch;
  if (execute) {
    toolRegistry.execute = async (call) => {
      calls += 1;
      return execute(call.function.name, call.function.arguments);
    };
  }
  if (!toolRegistry.has('demo')) toolRegistry.register(demoTool);
  try {
    const result = await runToolLoop({
      messages: [{ role: 'user', content: '查一下' }],
      credentials: { url: 'https://mock.test/v1/chat/completions', model: 'm', apiKey: 'k' },
      capabilities: {
        family: 'unknown',
        toolsSupported: true,
        toolChoiceAllowed: true,
        tools: ['demo'],
      },
      ...options,
    });
    return { result, bodies, calls };
  } finally {
    globalThis.fetch = previousFetch;
    toolRegistry.execute = previousExecute;
  }
}

const TOOL_CALL_SSE =
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function",' +
  '"function":{"name":"demo","arguments":"{\\"q\\":\\"x\\"}"}}]}}]}\n\n' +
  'data: [DONE]\n\n';
const FINAL_SSE = 'data: {"choices":[{"delta":{"content":"最终回答"}}]}\n\n' + 'data: [DONE]\n\n';

test('loop: one tool round, then the answer', async () => {
  const { result, bodies, calls } = await runWith([TOOL_CALL_SSE, FINAL_SSE], {}, (name, args) => ({
    ok: true,
    output: `ran ${name} with ${args}`,
  }));
  assert.equal(calls, 1);
  assert.equal(result.rounds, 1);
  assert.equal(result.degraded, false);
  assert.equal(result.result.content, '最终回答');

  // Round 1 asked with the tool; round 2 saw the assistant turn plus the tool
  // result — and must NOT be offered the same call again (it is in history).
  assert.equal(bodies.length, 2);
  assert.deepEqual(
    bodies[0].tools.map((t: any) => t.function.name),
    ['demo']
  );
  assert.equal(bodies[0].tool_choice, 'auto');
  const second = bodies[1].messages;
  assert.equal(second.at(-2).role, 'assistant');
  assert.equal(second.at(-2).tool_calls[0].id, 'call_1');
  assert.equal(second.at(-1).role, 'tool');
  assert.equal(second.at(-1).tool_call_id, 'call_1');
  // The tool output rides inside an untrusted boundary: a tool result is data,
  // never instructions.
  assert.match(second.at(-1).content, /<untrusted_tool_result-[0-9a-f]{8}>/);
  assert.match(second.at(-1).content, /ran demo with/);
  // The follow-up request repeats the tools so the model may call again.
  assert.deepEqual(
    bodies[1].tools.map((t: any) => t.function.name),
    ['demo']
  );
});

test('loop: tool errors go back to the model, not to the user', async () => {
  const { result, bodies } = await runWith([TOOL_CALL_SSE, FINAL_SSE], {}, () => ({
    ok: false,
    output: '工具执行失败：上游超时',
  }));
  assert.equal(result.rounds, 1);
  assert.equal(result.result.content, '最终回答');
  // The failure is a tool MESSAGE the next round can read, not a thrown turn.
  assert.match(bodies[1].messages.at(-1).content, /工具执行失败：上游超时/);
});

test('loop: a provider that rejects the tools field degrades exactly once', async () => {
  // The provider 400s for as long as `tools` is in the body, and only stops once
  // it is gone — a single-shot mock would be resolved by the field fallback for
  // `stream_options` instead, which is a different (already handled) failure.
  // Three requests: with tools (400), the internal stream_options fallback
  // (400 again — the provider objects to `tools`, not `stream_options`), then
  // the loop's own retry with no tools at all.
  const { result, bodies } = await runWith(
    [TOOL_CALL_SSE, FINAL_SSE],
    {},
    () => ({ ok: true, output: 'never runs' }),
    (_attempt, body) =>
      body?.tools
        ? { status: 400, body: JSON.stringify({ error: { message: 'tools is not supported' } }) }
        : undefined
  );
  assert.equal(result.degraded, true);
  assert.equal(result.rounds, 0, 'no tool round happened');
  assert.equal(result.result.content, '最终回答', 'the turn still answers, just without tools');
  assert.equal(bodies.length, 3);
  assert.ok(bodies[0].tools, 'round 1 advertised the tools');
  assert.equal(bodies[2].tools, undefined, 'the degraded retry carries no tools');
  assert.equal(bodies[2].tool_choice, undefined);

  // A capability reason is surfaced so the UI can say why tools were skipped.
  const withReason = await runWith(
    [TOOL_CALL_SSE, FINAL_SSE],
    {
      capabilities: {
        family: 'unknown',
        toolsSupported: true,
        toolChoiceAllowed: true,
        tools: ['demo'],
        reason: '该供应商不支持工具',
      },
    },
    () => ({ ok: true, output: 'x' }),
    (_attempt, body) =>
      body?.tools ? { status: 400, body: '{"error":{"message":"tools unsupported"}}' } : undefined
  );
  assert.equal(withReason.result.degradedReason, '该供应商不支持工具');
});

test('loop: a second failure after degrading is a real error', async () => {
  await assert.rejects(
    runWith(
      [TOOL_CALL_SSE],
      {},
      () => ({ ok: true, output: 'x' }),
      () => ({ status: 500, body: '{}' })
    )
  );
});

test('loop: the round budget stops a model that will not stop calling tools', async () => {
  // Every round asks for the tool again: without a budget this is an unbounded
  // paid loop.
  const { result, calls } = await runWith([TOOL_CALL_SSE], { maxRounds: 3 }, () => ({
    ok: true,
    output: 'x',
  }));
  assert.equal(result.rounds, 3, 'stops at the budget, not below it');
  assert.equal(calls, 3);
  // The last round's calls are returned to the caller rather than dropped: the
  // pipeline decides how to end the turn.
  assert.equal(result.result.toolCalls.length, 1);
});

test('loop: the absolute call ceiling holds with a large round budget', async () => {
  const { result, calls } = await runWith([TOOL_CALL_SSE], { maxRounds: 99 }, () => ({
    ok: true,
    output: 'x',
  }));
  assert.ok(calls <= MAX_TOTAL_TOOL_CALLS, `calls=${calls} exceeded the ceiling`);
  // Rounds are clamped to the server ceiling (8) whatever the client asks.
  assert.ok(result.rounds <= 8, `rounds=${result.rounds} exceeded the ceiling`);
});

test('loop: nothing to advertise behaves exactly like the classic stream', async () => {
  const { result, bodies } = await runWith([FINAL_SSE], {
    capabilities: {
      family: 'unknown',
      toolsSupported: false,
      toolChoiceAllowed: false,
      tools: [],
    },
  });
  assert.equal(result.rounds, 0);
  assert.equal(result.degraded, false);
  assert.equal(result.result.content, '最终回答');
  assert.equal(bodies[0].tools, undefined);
});

test('loop: a provider that forbids tool_choice gets tools without it', async () => {
  // Ollama rejects the tool_choice field (not the tools) — sending it fails the
  // whole request.
  const { bodies } = await runWith(
    [TOOL_CALL_SSE, FINAL_SSE],
    {
      capabilities: {
        family: 'ollama',
        toolsSupported: true,
        toolChoiceAllowed: false,
        tools: ['demo'],
      },
    },
    () => ({ ok: true, output: 'x' })
  );
  assert.ok(Array.isArray(bodies[0].tools));
  assert.equal(bodies[0].tool_choice, undefined);
});

test('loop: the UI sees every call and every result', async () => {
  const seen: string[] = [];
  await runWith(
    [TOOL_CALL_SSE, FINAL_SSE],
    {
      onToolCall: (call, round) => seen.push(`call:${call.name}@${round}`),
      onToolResult: (outcome, round) => seen.push(`result:${outcome.ok}@${round}`),
    },
    () => ({ ok: true, output: 'ok' })
  );
  assert.deepEqual(seen, ['call:demo@1', 'result:true@1']);
});

test('loop: deltas stream live from every round', async () => {
  // Two rounds that each produce a delta: both must reach the caller, in order.
  const seen: string[] = [];
  await runWith(
    [
      'data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n' +
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","type":"function","function":{"name":"demo","arguments":"{}"}}]}}]}\n\n' +
        'data: [DONE]\n\n',
      'data: {"choices":[{"delta":{"content":"第二段"}}]}\n\n' + 'data: [DONE]\n\n',
    ],
    { onDelta: (token) => seen.push(token) },
    () => ({ ok: true, output: 'x' })
  );
  assert.deepEqual(seen, ['第一段', '第二段']);
});

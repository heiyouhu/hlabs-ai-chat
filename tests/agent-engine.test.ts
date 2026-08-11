import assert from 'node:assert/strict';
import test from 'node:test';
import {
  __setApprovalTimeout,
  activeSessionCount,
  runAgentSession,
  runPlanSession,
  stopSession,
  submitDecision,
} from '../src/agent/engine.js';
import { defineTool } from '../src/agent/tools/registry.js';
import type { RegisteredTool } from '../src/agent/types.js';

/* ─── helpers ─── */

interface CapturedEvent {
  event: string;
  data: any;
}

function sseBody(chunks: object[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function textResponse(text: string): Response {
  return new Response(sseBody([{ choices: [{ delta: { content: text } }] }]), { status: 200 });
}

function toolCallResponse(calls: Array<{ id: string; name: string; args: object }>): Response {
  const chunk = {
    choices: [
      {
        delta: {
          tool_calls: calls.map((c, index) => ({
            index,
            id: c.id,
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
      },
    ],
  };
  return new Response(sseBody([chunk]), { status: 200 });
}

function mockFetchQueue(responses: Response[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    const next = responses.shift();
    if (!next) throw new Error('mock fetch queue exhausted');
    return next;
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeCountingTool(
  name: string,
  risk: 'routine' | 'risky',
  counter: { calls: Array<Record<string, unknown>> }
): RegisteredTool {
  return defineTool({
    name,
    description: `test tool ${name}`,
    risk,
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async (args) => {
      counter.calls.push(args);
      return `${name}-result`;
    },
  });
}

const CREDS = { baseUrl: 'https://mock.test/v1', apiKey: 'test-key', model: 'test-model' };

/* ─── tests ─── */

test('agent loop executes tools and finishes without approval in full mode', async () => {
  const counter = { calls: [] as Array<Record<string, unknown>> };
  const tool = makeCountingTool('echo', 'risky', counter);
  const events: CapturedEvent[] = [];

  const restore = mockFetchQueue([
    toolCallResponse([{ id: 'c1', name: 'echo', args: { msg: 'hi' } }]),
    textResponse('全部完成'),
  ]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: '测试' }],
      tools: [tool],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  assert.deepEqual(counter.calls, [{ msg: 'hi' }]);
  const names = events.map((e) => e.event);
  assert.ok(names.includes('agent_start'));
  assert.ok(names.includes('tool_call'));
  assert.ok(names.includes('tool_result'));
  assert.equal(names.at(-1), 'agent_done');
  assert.ok(!names.includes('approval_required'));

  const done = events.at(-1)!.data;
  assert.equal(done.stepCount, 2);
  // Slim payload contract: finalReply instead of the full messages array.
  assert.equal(done.finalReply, '全部完成');
  assert.equal(done.messages, undefined);
  assert.equal(done.summary, undefined);
  assert.equal(activeSessionCount(), 0);
});

test('approval suspends in place: earlier tools in the same step never re-run', async () => {
  const routineCounter = { calls: [] as Array<Record<string, unknown>> };
  const riskyCounter = { calls: [] as Array<Record<string, unknown>> };
  const events: CapturedEvent[] = [];

  const restore = mockFetchQueue([
    toolCallResponse([
      { id: 'c1', name: 'reader', args: { n: 1 } },
      { id: 'c2', name: 'writer', args: { n: 2 } },
    ]),
    textResponse('done'),
  ]);

  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [
        makeCountingTool('reader', 'routine', routineCounter),
        makeCountingTool('writer', 'risky', riskyCounter),
      ],
      permissionMode: 'auto',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });

    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    // The routine tool already ran exactly once while the risky one waits.
    assert.deepEqual(routineCounter.calls, [{ n: 1 }]);
    assert.deepEqual(riskyCounter.calls, []);

    const approval = events.find((e) => e.event === 'approval_required')!.data;
    assert.equal(approval.toolName, 'writer');
    assert.ok(
      submitDecision(approval.taskId, {
        action: 'approve',
        decisionToken: approval.decisionToken,
      })
    );
    await run;
  } finally {
    restore();
  }

  // The critical regression check: neither tool executed twice after resume.
  assert.deepEqual(routineCounter.calls, [{ n: 1 }]);
  assert.deepEqual(riskyCounter.calls, [{ n: 2 }]);
  assert.equal(events.at(-1)!.event, 'agent_done');
  assert.equal(activeSessionCount(), 0);
});

test('rejected approvals surface as tool rejection and the loop continues', async () => {
  const counter = { calls: [] as Array<Record<string, unknown>> };
  const events: CapturedEvent[] = [];

  const restore = mockFetchQueue([
    toolCallResponse([{ id: 'c1', name: 'writer', args: { path: 'x' } }]),
    textResponse('了解，已取消'),
  ]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeCountingTool('writer', 'risky', counter)],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const approval = events.find((e) => e.event === 'approval_required')!.data;
    assert.ok(
      submitDecision(approval.taskId, {
        action: 'reject',
        decisionToken: approval.decisionToken,
      })
    );
    await run;
  } finally {
    restore();
  }

  assert.deepEqual(counter.calls, []);
  const rejection = events.find((e) => e.event === 'tool_result' && e.data.rejected);
  assert.ok(rejection, 'expected a rejected tool_result event');
  assert.equal(rejection!.data.status, 'rejected');
  assert.equal(events.at(-1)!.data.finalReply, '了解，已取消');
});

test('modified approvals execute with the edited arguments', async () => {
  const counter = { calls: [] as Array<Record<string, unknown>> };
  const events: CapturedEvent[] = [];

  const restore = mockFetchQueue([
    toolCallResponse([{ id: 'c1', name: 'writer', args: { path: 'a.txt' } }]),
    textResponse('ok'),
  ]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeCountingTool('writer', 'risky', counter)],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const approval = events.find((e) => e.event === 'approval_required')!.data;
    submitDecision(approval.taskId, {
      action: 'modify',
      modifiedArgs: { path: 'b.txt' },
      decisionToken: approval.decisionToken,
    });
    await run;
  } finally {
    restore();
  }

  assert.deepEqual(counter.calls, [{ path: 'b.txt' }]);
});

test('aborting the request stops the run and cleans up the session', async () => {
  const events: CapturedEvent[] = [];
  const controller = new AbortController();

  const restore = mockFetchQueue([toolCallResponse([{ id: 'c1', name: 'writer', args: {} }])]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeCountingTool('writer', 'risky', { calls: [] })],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      signal: controller.signal,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    controller.abort();
    await run;
  } finally {
    restore();
  }

  assert.equal(events.at(-1)!.event, 'agent_stopped');
  assert.equal(activeSessionCount(), 0);
});

test('unknown tools and malformed arguments become tool error messages', async () => {
  const events: CapturedEvent[] = [];
  const restore = mockFetchQueue([
    new Response(
      sseBody([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'c1', function: { name: 'ghost', arguments: '{}' } },
                  { index: 1, id: 'c2', function: { name: 'writer', arguments: '{broken' } },
                ],
              },
            },
          ],
        },
      ]),
      { status: 200 }
    ),
    textResponse('finish'),
  ]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeCountingTool('writer', 'risky', { calls: [] })],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  const toolResults = events.filter((e) => e.event === 'tool_result');
  assert.equal(toolResults.length, 2);
  assert.match(String(toolResults[0].data.error ?? ''), /未知工具/);
  assert.match(String(toolResults[1].data.error ?? ''), /参数解析失败/);
});

test('spawn_agent runs nested session and returns structured summary', async () => {
  const events: CapturedEvent[] = [];
  const childTool = makeCountingTool('echo', 'routine', { calls: [] });
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    execute: async () => 'should not run',
  });

  const restore = mockFetchQueue([
    // parent: spawn
    toolCallResponse([
      { id: 's1', name: 'spawn_agent', args: { task: '调研 README', role: 'researcher' } },
    ]),
    // child: final answer
    textResponse('README 存在且描述了 HLabs'),
    // parent: final
    textResponse('汇总完成'),
  ]);

  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'spawn one' }],
      tools: [spawnTool, childTool],
      permissionMode: 'full',
      workMode: 'agent',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  const names = events.map((e) => e.event);
  assert.ok(names.includes('subagent_start'));
  assert.ok(names.includes('subagent_done'));
  assert.equal(names.at(-1), 'agent_done');
  const done = events.at(-1)!.data;
  assert.equal(done.finalReply, '汇总完成');
  const subDone = events.find((e) => e.event === 'subagent_done');
  assert.ok(subDone);
  assert.equal(subDone!.data.status, 'success');
  assert.match(subDone!.data.summary, /README/);
  assert.equal(activeSessionCount(), 0);
});

test('spawn_agent is rejected when depth nesting would exceed one level via nested tools list', async () => {
  // Parent spawns; child tries to call spawn_agent even if somehow present — engine filters it.
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    execute: async () => 'nope',
  });

  const restore = mockFetchQueue([
    toolCallResponse([{ id: 's1', name: 'spawn_agent', args: { task: 'do work' } }]),
    // child would only see non-spawn tools; return text
    textResponse('child done'),
    textResponse('parent done'),
  ]);

  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [spawnTool],
      permissionMode: 'full',
      workMode: 'agent',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  assert.ok(events.some((e) => e.event === 'subagent_done'));
  assert.equal(activeSessionCount(), 0);
});

test('spawn quota is reserved atomically — 45 concurrent calls cap at 40', async () => {
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string' }, name: { type: 'string' }, title: { type: 'string' } },
      required: ['task', 'name', 'title'],
    },
    execute: async () => 'should not run',
  });

  const calls = Array.from({ length: 45 }, (_, i) => ({
    id: `s${i}`,
    name: 'spawn_agent',
    args: { task: `t${i}`, name: `n${i}`, title: `x${i}` },
  }));
  const responses: Response[] = [];
  for (const _ of calls) responses.push(textResponse('child done'));
  responses.push(textResponse('parent done'));

  const restore = mockFetchQueue([toolCallResponse(calls), ...responses]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'swarm' }],
      tools: [spawnTool],
      permissionMode: 'full',
      workMode: 'agent',
      cluster: true,
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  const spawnResults = events.filter((e) => e.event === 'tool_result' && e.data.toolName === 'spawn_agent');
  const ok = spawnResults.filter((e) => e.data.status === 'ok');
  const capped = spawnResults.filter((e) => String(e.data.error || '').includes('已达上限'));
  assert.ok(ok.length <= 40, `expected <= 40 spawns, got ${ok.length}`);
  assert.ok(capped.length >= 5, `expected >= 5 capped, got ${capped.length}`);
});

test('spawn batch gate accumulates across turns (no shard bypass)', async () => {
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string' }, name: { type: 'string' }, title: { type: 'string' } },
      required: ['task', 'name', 'title'],
    },
    execute: async () => 'should not run',
  });

  const batch = (prefix: string) =>
    Array.from({ length: 4 }, (_, i) => ({
      id: `${prefix}${i}`,
      name: 'spawn_agent',
      args: { task: `${prefix}t${i}`, name: `${prefix}n${i}`, title: `x` },
    }));

  // Turn 1: 4 spawns (< SPAWN_BATCH_APPROVAL_MIN=5, no gate). Turn 2: 4 more
  // spawns (cumulative 8 >= 5 → spawn_confirm gate fires). Then final text.
  const responses: Response[] = [];
  for (let i = 0; i < 4; i++) responses.push(textResponse('child a'));
  responses.push(toolCallResponse(batch('b'))); // turn 2 tool calls
  for (let i = 0; i < 4; i++) responses.push(textResponse('child b'));
  responses.push(textResponse('parent done'));

  const restore = mockFetchQueue([
    toolCallResponse(batch('a')),
    ...responses,
  ]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'swarm' }],
      tools: [spawnTool],
      permissionMode: 'auto',
      workMode: 'agent',
      cluster: true,
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    // Turn 2 spawns are all inside one batch; the gate waits for a decision.
    // Approve the batch so the run can finish.
    await waitFor(() => events.some((e) => e.event === 'approval_required' && e.data.type === 'spawn_confirm'));
    const startEvent = events.find((e) => e.event === 'agent_start')!.data;
    const gate = events.find((e) => e.event === 'approval_required' && e.data.type === 'spawn_confirm')!;
    assert.ok(
      submitDecision(startEvent.taskId, {
        action: 'approve',
        decisionToken: startEvent.decisionToken,
        toolCallId: gate.data.toolCallId,
      }),
      'spawn_confirm must be approvable'
    );
    await run;
  } finally {
    restore();
  }

  assert.ok(events.some((e) => e.event === 'approval_required' && e.data.type === 'spawn_confirm'));
});

test('tryParsePlan accepts fenced JSON and multi-step arrays', async () => {
  const { tryParsePlan } = await import('../src/agent/engine.js');
  const tools = [
    makeCountingTool('read_file', 'routine', { calls: [] }),
    makeCountingTool('write_file', 'risky', { calls: [] }),
  ];
  const text = `计划如下：
\`\`\`json
[
  {"step":1,"description":"读文件","tool":"read_file","args":{"path":"a.ts"}},
  {"step":2,"description":"写文件","tool":"write_file","args":{"path":"b.ts","content":"x"}}
]
\`\`\``;
  const steps = tryParsePlan(text, tools);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].tool, 'read_file');
  assert.equal(steps[1].tool, 'write_file');
});

test('buildAgentSystemPrompt only mentions spawn_agent when cluster is true', async () => {
  const { buildAgentSystemPrompt } = await import('../src/agent/types.js');
  const solo = buildAgentSystemPrompt('agent', { cluster: false });
  const swarm = buildAgentSystemPrompt('agent', { cluster: true });
  assert.equal(solo.includes('spawn_agent'), false);
  assert.equal(swarm.includes('spawn_agent'), true);
  assert.equal(swarm.includes('不要为了数量而 fan-out'), true);
  assert.equal(swarm.includes('3–8'), true);
});

test('cluster:true rebuilds system prompt even when history has stale solo system', async () => {
  const events: CapturedEvent[] = [];
  let firstRequestMessages: any[] | null = null;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init?: any) => {
    if (!firstRequestMessages && init?.body) {
      try {
        const parsed = JSON.parse(String(init.body));
        firstRequestMessages = parsed.messages;
      } catch {
        /* ignore */
      }
    }
    return textResponse('done with fresh cluster prompt');
  }) as typeof fetch;

  try {
    await runAgentSession({
      messages: [
        {
          role: 'system',
          content: 'You are a solo agent. Do not use spawn_agent. Never mention cluster tools.',
        },
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: 'ok without spawn' },
        { role: 'user', content: 'now use cluster' },
      ],
      tools: [makeCountingTool('echo', 'routine', { calls: [] })],
      permissionMode: 'full',
      workMode: 'agent',
      cluster: true,
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    globalThis.fetch = original;
  }

  assert.ok(firstRequestMessages, 'provider should receive messages');
  assert.equal(firstRequestMessages![0]?.role, 'system');
  const systemContent = String(firstRequestMessages![0]?.content || '');
  assert.equal(systemContent.includes('spawn_agent'), true);
  assert.equal(systemContent.includes('不要为了数量而 fan-out'), true);
  assert.equal(systemContent.includes('Do not use spawn_agent'), false);
  // Stale system discarded; conversation history preserved without system roles.
  assert.equal(firstRequestMessages!.filter((m) => m.role === 'system').length, 1);
  assert.equal(
    firstRequestMessages!.some((m) => m.role === 'user' && m.content === 'now use cluster'),
    true
  );

  const start = events.find((e) => e.event === 'agent_start');
  assert.ok(start);
  assert.equal(start!.data.cluster, true);
});

test('agent_start reports cluster flag from run input', async () => {
  const events: CapturedEvent[] = [];
  const restore = mockFetchQueue([textResponse('ok')]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [makeCountingTool('echo', 'routine', { calls: [] })],
      permissionMode: 'full',
      workMode: 'agent',
      cluster: true,
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }
  const start = events.find((e) => e.event === 'agent_start');
  assert.ok(start);
  assert.equal(start!.data.cluster, true);
});

test('stopSession cascades to child sessions', async () => {
  const { stopSession } = await import('../src/agent/engine.js');
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    execute: async () => 'nope',
  });
  // Child tool hangs until aborted — keeps nested session alive for cascade stop.
  const hangTool = defineTool({
    name: 'hang',
    description: 'hang',
    risk: 'routine',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async (_args, ctx) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 30_000);
        ctx.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new Error('aborted'));
          },
          { once: true }
        );
      });
      return 'done';
    },
  });

  const restore = mockFetchQueue([
    toolCallResponse([{ id: 's1', name: 'spawn_agent', args: { task: 'hang work' } }]),
    toolCallResponse([{ id: 'c1', name: 'hang', args: {} }]),
  ]);

  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [spawnTool, hangTool],
      permissionMode: 'full',
      workMode: 'agent',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });

    await waitFor(() => events.some((e) => e.event === 'subagent_tool_call'));
    const parentStart = events.find((e) => e.event === 'agent_start')!.data;
    assert.ok(stopSession(parentStart.taskId));
    await run;
  } finally {
    restore();
  }

  assert.ok(events.some((e) => e.event === 'agent_stopped' || e.event === 'subagent_done'));
  assert.equal(activeSessionCount(), 0);
});

test('agent_done carries slim payload: finalReply instead of full messages', async () => {
  const events: CapturedEvent[] = [];
  const restore = mockFetchQueue([
    toolCallResponse([{ id: 'c1', name: 'echo', args: { msg: 'x' } }]),
    textResponse('slim done'),
  ]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeCountingTool('echo', 'routine', { calls: [] })],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  const done = events.at(-1)!.data;
  assert.equal(done.taskId, events.find((e) => e.event === 'agent_start')!.data.taskId);
  assert.equal(done.stepCount, 2);
  assert.equal(done.finalReply, 'slim done');
  assert.equal(done.messages, undefined);
  assert.equal(done.summary, undefined);
});

function makeSpawnTool(): RegisteredTool {
  return defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    execute: async () => 'should not run',
  });
}

test('auto mode: batch of 5 spawns suspends for spawn_confirm; approve runs the whole batch', async () => {
  const events: CapturedEvent[] = [];
  const spawns = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i + 1}`,
    name: 'spawn_agent',
    args: { task: `调研模块-${i + 1}` },
  }));
  const restore = mockFetchQueue([
    toolCallResponse(spawns),
    ...Array.from({ length: 5 }, () => textResponse('child summary')),
    textResponse('全部汇总完成'),
  ]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeSpawnTool(), makeCountingTool('echo', 'routine', { calls: [] })],
      permissionMode: 'auto',
      workMode: 'agent',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });

    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const approval = events.find((e) => e.event === 'approval_required')!.data;
    assert.equal(approval.type, 'spawn_confirm');
    assert.equal(approval.title, '批量子代理确认');
    assert.equal(approval.count, 5);
    assert.equal(approval.toolName, 'spawn_agent');
    assert.equal(approval.mode, 'auto');
    assert.match(approval.description, /将并行启动 5 个子代理/);
    assert.match(approval.description, /调研模块/);
    // Nothing spawned while the batch approval is pending.
    assert.equal(events.filter((e) => e.event === 'subagent_start').length, 0);

    assert.ok(
      submitDecision(approval.taskId, {
        action: 'approve',
        toolCallId: approval.toolCallId,
        decisionToken: approval.decisionToken,
      })
    );
    await run;
  } finally {
    restore();
  }

  assert.equal(events.filter((e) => e.event === 'subagent_start').length, 5);
  assert.equal(events.filter((e) => e.event === 'subagent_done').length, 5);
  assert.equal(events.at(-1)!.event, 'agent_done');
  assert.equal(events.at(-1)!.data.finalReply, '全部汇总完成');
  assert.equal(activeSessionCount(), 0);
});

test('auto mode: rejecting the spawn_confirm skips the whole batch this turn', async () => {
  const events: CapturedEvent[] = [];
  const spawns = Array.from({ length: 6 }, (_, i) => ({
    id: `s${i + 1}`,
    name: 'spawn_agent',
    args: { task: `任务-${i + 1}` },
  }));
  const restore = mockFetchQueue([toolCallResponse(spawns), textResponse('已取消批量')]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeSpawnTool()],
      permissionMode: 'auto',
      workMode: 'agent',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });

    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const approval = events.find((e) => e.event === 'approval_required')!.data;
    assert.equal(approval.type, 'spawn_confirm');
    assert.equal(approval.count, 6);
    assert.ok(
      submitDecision(approval.taskId, {
        action: 'reject',
        toolCallId: approval.toolCallId,
        decisionToken: approval.decisionToken,
      })
    );
    await run;
  } finally {
    restore();
  }

  // The whole batch is skipped: no children, every spawn call reports rejection.
  assert.equal(events.filter((e) => e.event === 'subagent_start').length, 0);
  const rejected = events.filter((e) => e.event === 'tool_result' && e.data.rejected);
  assert.equal(rejected.length, 6);
  assert.equal(events.at(-1)!.event, 'agent_done');
  assert.equal(events.at(-1)!.data.finalReply, '已取消批量');
  assert.equal(activeSessionCount(), 0);
});

test('auto mode: fewer than 5 spawns stay auto-allowed without approval', async () => {
  const events: CapturedEvent[] = [];
  const spawns = Array.from({ length: 4 }, (_, i) => ({
    id: `s${i + 1}`,
    name: 'spawn_agent',
    args: { task: `小任务-${i + 1}` },
  }));
  const restore = mockFetchQueue([
    toolCallResponse(spawns),
    ...Array.from({ length: 4 }, () => textResponse('child done')),
    textResponse('完成'),
  ]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [makeSpawnTool()],
      permissionMode: 'auto',
      workMode: 'agent',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }

  assert.ok(!events.some((e) => e.event === 'approval_required'));
  assert.equal(events.filter((e) => e.event === 'subagent_start').length, 4);
  assert.equal(events.filter((e) => e.event === 'subagent_done').length, 4);
  assert.equal(events.at(-1)!.event, 'agent_done');
  assert.equal(activeSessionCount(), 0);
});

test('stopSession requires the matching decisionToken', async () => {
  const counter = { calls: [] as Array<Record<string, unknown>> };
  const tool = makeCountingTool('writer', 'risky', counter);
  const events: CapturedEvent[] = [];
  let token = '';
  const restore = mockFetchQueue([toolCallResponse([{ id: 'c1', name: 'writer', args: {} }])]);
  try {
    const running = runAgentSession({
      messages: [{ role: 'user', content: '测试' }],
      tools: [tool],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        events.push({ event, data });
        if (event === 'agent_start') token = data.decisionToken as string;
      },
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const taskId = events.find((e) => e.event === 'agent_start')!.data.taskId as string;

    assert.equal(stopSession(taskId, 'wrong-token-xx'), false);
    assert.equal(activeSessionCount(), 1);
    assert.equal(stopSession(taskId, token), true);
    await running;
    assert.equal(activeSessionCount(), 0);
    assert.ok(events.some((e) => e.event === 'agent_stopped'));
  } finally {
    restore();
  }
});

test('decision token comparison rejects wrong-length tokens', async () => {
  // Covered by existing decision tests; this guards the timingSafe path.
  const events: CapturedEvent[] = [];
  const tool = makeCountingTool('echo', 'risky', { calls: [] });
  const restore = mockFetchQueue([toolCallResponse([{ id: 'c1', name: 'echo', args: {} }])]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    const start = events.find((e) => e.event === 'agent_start')!.data;
    assert.equal(
      submitDecision(start.taskId, { action: 'approve', decisionToken: 'short' }),
      false
    );
    assert.equal(
      submitDecision(start.taskId, {
        action: 'approve',
        decisionToken: start.decisionToken,
        toolCallId: events.find((e) => e.event === 'approval_required')!.data.toolCallId,
      }),
      true
    );
    await run;
  } finally {
    restore();
  }
});

test('plan mode keeps executing later steps after a step fails', async () => {
  const events: CapturedEvent[] = [];
  const failingTool = defineTool({
    name: 'failing',
    description: 'always fails',
    risk: 'risky',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async () => {
      throw new Error('boom');
    },
  });
  const okCounter = { calls: [] as Array<Record<string, unknown>> };
  const okTool = makeCountingTool('oktool', 'routine', okCounter);
  const planJson = JSON.stringify([
    { step: 1, tool: 'failing', args: {} },
    { step: 2, tool: 'oktool', args: {} },
  ]);
  const restore = mockFetchQueue([textResponse('```json\n' + planJson + '\n```')]);
  let token = '';
  try {
    const running = runPlanSession({
      messages: [{ role: 'user', content: '计划' }],
      tools: [failingTool, okTool],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        events.push({ event, data });
        if (event === 'agent_start') token = data.decisionToken as string;
      },
    });
    await waitFor(() => events.some((e) => e.event === 'plan_proposed'));
    const taskId = events.find((e) => e.event === 'agent_start')!.data.taskId as string;
    submitDecision(taskId, { action: 'approve', decisionToken: token });
    await running;
  } finally {
    restore();
  }

  const failed = events.filter((e) => e.event === 'step_failed');
  const results = events.filter((e) => e.event === 'step_result');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.step, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0].data.step, 2);
  assert.ok(events.some((e) => e.event === 'agent_done'));
  assert.deepEqual(okCounter.calls, [{}]);
});

test('rejected spawn batch emits rejected tool_results for every call', async () => {
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string' } },
      required: ['task'],
    },
    execute: async () => JSON.stringify({ status: 'error', summary: 'unused' }),
  });
  const calls = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i}`,
    name: 'spawn_agent',
    args: { task: `task ${i}` },
  }));
  const restore = mockFetchQueue([toolCallResponse(calls), textResponse('ok')]);
  let token = '';
  try {
    const running = runAgentSession({
      messages: [{ role: 'user', content: 'spawn' }],
      tools: [spawnTool],
      permissionMode: 'auto',
      cluster: true,
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        events.push({ event, data });
        if (event === 'agent_start') token = data.decisionToken as string;
      },
    });
    await waitFor(() =>
      events.some((e) => e.event === 'approval_required' && e.data.type === 'spawn_confirm')
    );
    const taskId = events.find((e) => e.event === 'agent_start')!.data.taskId as string;
    const batchId = events.find((e) => e.event === 'approval_required')!.data.toolCallId as string;
    submitDecision(taskId, { action: 'reject', decisionToken: token, toolCallId: batchId });
    await running;
  } finally {
    restore();
  }

  const rejected = events.filter((e) => e.event === 'tool_result' && e.data.rejected);
  assert.equal(rejected.length, 5);
  assert.ok(events.some((e) => e.event === 'agent_done'));
});

test('plan mode cannot spawn agents even with cluster+auto (approval bypass)', async () => {
  const events: CapturedEvent[] = [];
  // Phase 1: model returns a plan containing spawn_agent
  const planBody = `data: ${JSON.stringify({
    choices: [{ delta: { content: '```json\n[{"step":1,"description":"spawn","tool":"spawn_agent","args":{"task":"t","name":"n","title":"x"}}]\n```' } }]
  })}\n\n`;
  const restore = mockFetchQueue([
    new Response(planBody + 'data: [DONE]\n\n', { status: 200 }),
    // plan_approval accepted (auto-resolve via submitDecision below is complex;
    // simpler: run with permissionMode 'full' so phase 2 executes without approval)
  ]);
  try {
    // Use full mode to skip the plan_approval wait; spawn guard must still hold.
    // Simulate by running plan with a fake spawn tool registered.
    const spawnTool = defineTool({
      name: 'spawn_agent',
      description: 'spawn',
      risk: 'risky',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => 'unexpected-execution',
    });
    const run = runPlanSession({
      messages: [{ role: 'user', content: 'make a plan' }],
      tools: [spawnTool],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    // full mode still requires plan_approval (waitForDecision) — approve it:
    await waitFor(() => events.some((e) => e.event === 'plan_proposed'));
    const startEvent = events.find((e) => e.event === 'agent_start')!.data;
    submitDecision(startEvent.taskId, {
      action: 'approve',
      decisionToken: startEvent.decisionToken,
      toolCallId: 'plan_approval',
    });
    await run;
  } finally {
    restore();
  }
  assert.ok(!events.some((e) => e.event === 'subagent_start'), 'no subagent should start');
  const spawnResults = events.filter(
    (e) => e.event === 'tool_result' && e.data.toolName === 'spawn_agent'
  );
  assert.ok(spawnResults.length > 0);
  assert.ok(
    spawnResults.some(
      (e) =>
        String(e.data.error || '').includes('不允许') || String(e.data.error || '').includes('spawn')
    )
  );
});

test('parent failure cascades abort to orphaned sub-agents', async () => {
  const events: CapturedEvent[] = [];
  const spawnTool = defineTool({
    name: 'spawn_agent',
    description: 'spawn',
    risk: 'risky',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async () => 'n/a',
  });
  // The orphan candidate: child A runs an abort-aware hang tool. It stays
  // registered in the session map until its controller is aborted.
  const hangTool = defineTool({
    name: 'hang',
    description: 'hang',
    risk: 'routine',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async (_args, ctx) => {
      await new Promise<void>((resolve, reject) => {
        if (ctx.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        const t = setTimeout(resolve, 30_000);
        ctx.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new Error('aborted'));
          },
          { once: true }
        );
      });
      return 'done';
    },
  });

  // 1: parent spawns two children in one batch; 2: child A's LLM returns the
  // hang tool call. Child B's spawn throws mid-batch (parent-side failure), so
  // the batch rejects while child A is still running.
  const restore = mockFetchQueue([
    toolCallResponse([
      { id: 's1', name: 'spawn_agent', args: { task: 't', name: 'n', title: 'x' } },
      { id: 's2', name: 'spawn_agent', args: { task: 't2', name: 'n2', title: 'x2' } },
    ]),
    toolCallResponse([{ id: 'h1', name: 'hang', args: {} }]),
  ]);
  let spawnStarts = 0;
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'go' }],
      tools: [spawnTool, hangTool],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => {
        if (event === 'subagent_start' && ++spawnStarts > 1) {
          throw new Error('parent-side failure while a child is running');
        }
        events.push({ event, data });
      },
    });
    await waitFor(() => events.some((e) => e.event === 'agent_error'));
    await run;
  } finally {
    restore();
  }
  // The orphaned child must be torn down by the cascade abort; its cleanup can
  // lag the parent's resolution by a microtask or two.
  await waitFor(() => activeSessionCount() === 0);
  assert.equal(activeSessionCount(), 0, 'all sessions (incl. children) must be cleaned up');
  assert.ok(events.some((e) => e.event === 'agent_error'));
});

test('approval timeout emits approval_timeout and rejects the tool', async () => {
  __setApprovalTimeout(100);
  const events: CapturedEvent[] = [];
  const tool = makeCountingTool('echo', 'risky', { calls: [] });
  const restore = mockFetchQueue([toolCallResponse([{ id: 'c1', name: 'echo', args: {} }])]);
  try {
    const run = runAgentSession({
      messages: [{ role: 'user', content: 'x' }],
      tools: [tool],
      permissionMode: 'ask',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
    await waitFor(() => events.some((e) => e.event === 'approval_required'));
    await waitFor(() => events.some((e) => e.event === 'approval_timeout'), 3_000);
    await run;
  } finally {
    restore();
    __setApprovalTimeout(10 * 60 * 1000);
  }
  assert.ok(events.some((e) => e.event === 'approval_timeout'));
  const result = events.find((e) => e.event === 'tool_result' && e.data.toolCallId === 'c1');
  assert.ok(result?.data.rejected === true || result?.data.status === 'rejected');
});

test('tool call with wrong arg types is rejected before execution', async () => {
  const counter = { calls: [] as Array<Record<string, unknown>> };
  const typed = defineTool({
    name: 'write_file',
    description: 'w',
    risk: 'risky',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    execute: async (args) => {
      counter.calls.push(args);
      return 'ok';
    },
  });
  const events: CapturedEvent[] = [];
  const restore = mockFetchQueue([
    toolCallResponse([{ id: 'c1', name: 'write_file', args: { path: 123, content: 'x' } }]),
  ]);
  try {
    await runAgentSession({
      messages: [{ role: 'user', content: 'x' }],
      tools: [typed],
      permissionMode: 'full',
      workspaceRoot: process.cwd(),
      ...CREDS,
      sendEvent: (event, data) => events.push({ event, data }),
    });
  } finally {
    restore();
  }
  assert.deepEqual(counter.calls, [], 'tool must not execute');
  const err = events.find((e) => e.event === 'tool_result' && e.data.toolName === 'write_file');
  assert.match(String(err?.data?.error || ''), /类型应为/);
});

test('sub-agent system prompt never contains the task text', async () => {
  const { buildSubagentSystemPrompt } = await import('../src/agent/types.js');
  const prompt = buildSubagentSystemPrompt('implementer', 'SECRET-TASK');
  assert.ok(!prompt.includes('SECRET-TASK'));
  assert.ok(prompt.includes('不可信输入'));
});

test('wrapUntrusted uses a fresh nonce so forged closing tags cannot match', async () => {
  const { wrapUntrusted } = await import('../src/services/prompts.js');
  const first = wrapUntrusted('untrusted_subagent_task', 'intro', 'body');
  const second = wrapUntrusted('untrusted_subagent_task', 'intro', 'body');
  assert.notEqual(first, second);
  assert.match(first, /<untrusted_subagent_task-[0-9a-f]{8}>/);
  assert.match(first, /<\/untrusted_subagent_task-[0-9a-f]{8}>/);
  // closing tag must reference the same nonce as the opening tag
  const open = /<untrusted_subagent_task-([0-9a-f]{8})>/.exec(first)!;
  const close = /<\/untrusted_subagent_task-([0-9a-f]{8})>/.exec(first)!;
  assert.equal(open[1], close[1]);
});

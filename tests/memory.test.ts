import assert from 'node:assert/strict';
import test from 'node:test';
import { decideMemory, parseMemoryDecision } from '../src/services/memory.js';

test('memory decision accepts only explicit valid JSON decisions', () => {
  // `parsed` reports whether a decision object was read at all; the caller uses
  // it to tell an explicit "no" from an unreadable answer.
  assert.deepEqual(
    parseMemoryDecision('{"shouldRemember":true,"memory":"用户偏好简洁的中文回答"}'),
    { shouldRemember: true, memory: '用户偏好简洁的中文回答', parsed: true }
  );
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":false,"memory":"临时任务"}'), {
    shouldRemember: false,
    parsed: true,
  });
});

test('memory decision fails closed for malformed or empty responses', () => {
  assert.deepEqual(parseMemoryDecision('不是 JSON'), { shouldRemember: false, parsed: false });
  // Valid JSON but no boolean verdict is not a decision either.
  assert.deepEqual(parseMemoryDecision('{"memory":"x"}'), {
    shouldRemember: false,
    parsed: false,
  });
  // A true verdict with no memory text cannot be stored, but the model DID
  // decide — that is not a parse failure.
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":true,"memory":""}'), {
    shouldRemember: false,
    parsed: true,
  });
});

test('memory decision reads a balanced JSON object, not a greedy span', () => {
  // A thinking model writes braces in its reasoning; the old greedy
  // `/\{[\s\S]*\}/` matched from the answer's `{` to the reasoning's `}`, the
  // parse failed and memory silently stopped recording anything for that model.
  assert.deepEqual(
    parseMemoryDecision('{"shouldRemember":true,"memory":"用户是后端工程师"} 结论 { 记住 }'),
    { shouldRemember: true, memory: '用户是后端工程师', parsed: true }
  );
  // Prose braces BEFORE the decision must not hide it either.
  assert.deepEqual(
    parseMemoryDecision('先看 { 记忆 } 再决定：{"shouldRemember":false,"memory":""}'),
    { shouldRemember: false, parsed: true }
  );
  // Braces inside a JSON string are content, not nesting.
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":true,"memory":"偏好 {简洁} 的回答"}'), {
    shouldRemember: true,
    memory: '偏好 {简洁} 的回答',
    parsed: true,
  });
  // …including escaped quotes and a closing brace inside the string.
  assert.deepEqual(
    parseMemoryDecision('{"shouldRemember":true,"memory":"说 \\"重点\\" 与 } 号"}'),
    {
      shouldRemember: true,
      memory: '说 "重点" 与 } 号',
      parsed: true,
    }
  );
  // A nested object belongs to the same decision.
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":true,"memory":"x","meta":{"n":1}}'), {
    shouldRemember: true,
    memory: 'x',
    parsed: true,
  });
  // An object that never closes is not a decision.
  assert.deepEqual(parseMemoryDecision('{"shouldRemember":true'), {
    shouldRemember: false,
    parsed: false,
  });
});

/**
 * `decideMemory` is the only feature that writes durable user data, and it had
 * no coverage at all — only the pure parser did. These tests drive the real
 * function through a stubbed transport.
 */
function stubFetch(content: string, opts: { fail?: boolean; reasoning?: string } = {}): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    if (opts.fail) throw new Error('upstream unreachable');
    return new Response(
      JSON.stringify({
        choices: [{ message: { content, reasoning_content: opts.reasoning ?? '' } }],
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const CREDS = { url: 'https://mock.test/v1', apiKey: 'k', model: 'm' };

test('a reasoning trace full of braces cannot poison the memory decision', async () => {
  const restore = stubFetch('{"shouldRemember":true,"memory":"用户是后端工程师"}', {
    reasoning: '用户说 { 我是做后端的 }，再判断一下 { 这条信息是否长期有效 }。',
  });
  try {
    assert.deepEqual(await decideMemory('我是做后端的', ['用户在中国'], CREDS), {
      shouldRemember: true,
      memory: '用户是后端工程师',
    });
  } finally {
    restore();
  }
});

test('a decision that only appears in the reasoning is still read', async () => {
  const restore = stubFetch('', {
    reasoning:
      '用户提到 { 长期偏好 }，最终决定 {"shouldRemember":true,"memory":"用户偏好简洁回答"}',
  });
  try {
    assert.deepEqual(await decideMemory('我偏好简洁回答', [], CREDS), {
      shouldRemember: true,
      memory: '用户偏好简洁回答',
    });
  } finally {
    restore();
  }
});

test('decideMemory returns the parsed decision from the model', async () => {
  const restore = stubFetch('{"shouldRemember":true,"memory":"用户是后端工程师"}');
  try {
    const decision = await decideMemory('我是做后端的', ['用户在中国'], CREDS);
    assert.deepEqual(decision, { shouldRemember: true, memory: '用户是后端工程师' });
  } finally {
    restore();
  }
});

test('decideMemory skips the call for empty and oversized messages', async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    assert.deepEqual(await decideMemory('   ', [], CREDS), { shouldRemember: false });
    assert.deepEqual(await decideMemory('x'.repeat(2_001), [], CREDS), { shouldRemember: false });
    assert.equal(calls, 0, 'no model call should be made for skipped input');
  } finally {
    globalThis.fetch = original;
  }
});

test('decideMemory fails closed when the model call fails, and says so', async () => {
  const restore = stubFetch('', { fail: true });
  try {
    // Memory is best-effort: a failure means "do not remember", never a throw —
    // but it must be distinguishable from an actual decision not to remember.
    assert.deepEqual(await decideMemory('记住我喜欢深色主题', [], CREDS), {
      shouldRemember: false,
      degraded: true,
    });
  } finally {
    restore();
  }
});

test('decideMemory fails closed on a malformed model answer, and says so', async () => {
  const restore = stubFetch('我觉得可以记住');
  try {
    assert.deepEqual(await decideMemory('记住我喜欢深色主题', [], CREDS), {
      shouldRemember: false,
      degraded: true,
    });
  } finally {
    restore();
  }
});

test('a genuine "do not remember" verdict is not marked degraded', async () => {
  const restore = stubFetch('{"shouldRemember":false,"memory":""}');
  try {
    assert.deepEqual(await decideMemory('帮我算一下 2+2', [], CREDS), {
      shouldRemember: false,
    });
  } finally {
    restore();
  }
});

test('decideMemory truncates and caps the existing-memory prompt', async () => {
  let sent = '';
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    sent = String(JSON.parse(init.body).messages.at(-1).content);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"shouldRemember":false}' } }] }),
      {
        status: 200,
      }
    );
  }) as typeof fetch;
  try {
    // 60 memories, each 500 chars: the prompt must keep at most 50 x 200.
    const memories = Array.from({ length: 60 }, (_, i) => `m${i}-${'y'.repeat(600)}`);
    await decideMemory('新消息', memories, CREDS);
    assert.ok(sent.includes('新消息'), 'the new message must be present');
    assert.ok(!sent.includes('m55-'), 'memories beyond the 50-item cap must be dropped');
    assert.ok(!sent.includes('y'.repeat(300)), 'each memory must be truncated to 200 characters');
  } finally {
    globalThis.fetch = original;
  }
});

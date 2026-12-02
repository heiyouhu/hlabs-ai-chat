import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatStreamAssembler, SSEDataParser } from '../src/providers/sse-stream.js';

test('SSEDataParser reassembles payloads split across arbitrary chunks', () => {
  const parser = new SSEDataParser();
  const collected: string[] = [];
  collected.push(...parser.push('data: {"a"'));
  collected.push(...parser.push(':1}\n\ndata: {"b":2}\n'));
  collected.push(...parser.push('data: [DO'));
  collected.push(...parser.push('NE]\n'));
  collected.push(...parser.flush());
  assert.deepEqual(collected, ['{"a":1}', '{"b":2}', '[DONE]']);
});

test('SSEDataParser flushes a trailing payload without a newline', () => {
  const parser = new SSEDataParser();
  assert.deepEqual(parser.push('data: {"x":1}'), []);
  assert.deepEqual(parser.flush(), ['{"x":1}']);
});

test('SSEDataParser ignores comments, blank lines, and event lines', () => {
  const parser = new SSEDataParser();
  const payloads = parser.push(': keep-alive\n\nevent: message\ndata: {"ok":true}\n');
  assert.deepEqual(payloads, ['{"ok":true}']);
});

test('assembler accumulates content, reasoning, and callbacks', () => {
  const deltas: string[] = [];
  const reasonings: string[] = [];
  const assembler = new ChatStreamAssembler({
    onDelta: (t) => deltas.push(t),
    onReasoning: (t) => reasonings.push(t),
  });
  assembler.consume('{"choices":[{"delta":{"reasoning_content":"thinking…"}}]}');
  assembler.consume('{"choices":[{"delta":{"content":"Hello"}}]}');
  assembler.consume('{"choices":[{"delta":{"content":" world"}}]}');
  assembler.consume('[DONE]');
  const result = assembler.result();
  assert.equal(result.content, 'Hello world');
  assert.equal(result.reasoning, 'thinking…');
  assert.deepEqual(deltas, ['Hello', ' world']);
  assert.deepEqual(reasonings, ['thinking…']);
  assert.equal(assembler.done, true);
});

test('assembler builds tool calls from fragmented chunks, ordered by index', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume(
    '{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","function":{"name":"tool_b","arguments":""}}]}}]}'
  );
  assembler.consume(
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"tool_a","arguments":"{\\"x\\":"}}]}}]}'
  );
  assembler.consume(
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}'
  );
  const { toolCalls } = assembler.result();
  assert.equal(toolCalls.length, 2);
  assert.deepEqual(toolCalls[0], {
    id: 'a',
    type: 'function',
    function: { name: 'tool_a', arguments: '{"x":1}' },
  });
  assert.equal(toolCalls[1].function.name, 'tool_b');
  assert.equal(toolCalls[1].function.arguments, '{}');
});

test('assembler throws on in-stream error payloads and skips malformed JSON', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume('not-json-at-all'); // silently skipped
  assert.throws(() => assembler.consume('{"error":{"message":"rate limited"}}'), /rate limited/);
});

test('assembler reports nameless tool-call fragments as dropped', () => {
  const assembler = new ChatStreamAssembler();
  // Truncated mid-tool-call: arguments streamed, the naming chunk never came.
  assembler.consume(
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"x","function":{"arguments":"{\\"pa"}}]}}]}'
  );
  assembler.consume('[DONE]');
  const result = assembler.result();
  assert.equal(result.toolCalls.length, 0);
  assert.equal(result.droppedToolFragments, 1);
});

test('assembler synthesizes ids for spec-violating providers (name, no id)', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume(
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"get_weather","arguments":"{}"}}]}}]}'
  );
  assembler.consume('[DONE]');
  const result = assembler.result();
  assert.equal(result.droppedToolFragments, 0);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].id, 'call_synth_0');
  assert.equal(result.toolCalls[0].function.name, 'get_weather');
});

test('parser throws on a newline-free line past the cap (memory-DoS guard)', () => {
  const parser = new SSEDataParser();
  assert.throws(
    () => parser.push(`data: ${'x'.repeat(SSEDataParser.MAX_LINE_CHARS)}`),
    /without a newline/
  );
});

test('a single read carrying many complete lines past the cap is not an error', () => {
  // Buffered gateways flush an entire response in one chunk. The cap guards a
  // single UNTERMINATED line; the old pre-split check measured the whole
  // buffer instead and mislabeled this legitimate traffic as an endless line,
  // 502-ing long answers mid-stream.
  const parser = new SSEDataParser();
  const lines: string[] = [];
  for (let i = 0; i < 6000; i += 1)
    lines.push(`data: {"choices":[{"delta":{"content":"第${i}段"}}]}\n\n`);
  const big = lines.join('');
  assert.ok(big.length > SSEDataParser.MAX_LINE_CHARS, 'the fixture must exceed the cap');
  const payloads = parser.push(big);
  assert.equal(payloads.length, 6000, 'every complete line is extracted');
  payloads.push(...parser.push('data: [DONE]\n'));
  assert.equal(payloads.at(-1), '[DONE]');
});

test('assembler throws once accumulated stream text exceeds the cap', () => {
  const assembler = new ChatStreamAssembler();
  const big = 'y'.repeat(1024 * 1024);
  const payload = (text: string) => `{"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`;
  assembler.consume(payload(big));
  assembler.consume(payload(big));
  assembler.consume(payload(big));
  assembler.consume(payload(big));
  assert.throws(() => assembler.consume(payload(big)), /accumulated chars/);
});

test('assembler captures the trailing usage chunk, which carries no delta', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume('{"choices":[{"delta":{"content":"hi"}}]}');
  // OpenAI sends usage on a final chunk with an empty choices array — the
  // assembler returns early for chunks without a delta, so this must be read
  // before that guard or the cost readout would always be empty.
  assembler.consume(
    '{"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":34,"total_tokens":154}}'
  );
  const result = assembler.result();
  assert.deepEqual(result.usage, {
    prompt_tokens: 120,
    completion_tokens: 34,
    total_tokens: 154,
  });
  assert.equal(result.content, 'hi');
});

test('a stream without usage reports none rather than zeroes', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume('{"choices":[{"delta":{"content":"hi"}}]}');
  assert.equal(assembler.result().usage, undefined);
});

test('usage values are sanitized and the last real report wins', () => {
  const assembler = new ChatStreamAssembler();
  // Interim report, then hostile values, then the authoritative final one.
  assembler.consume('{"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}');
  assembler.consume(
    '{"choices":[],"usage":{"prompt_tokens":-3,"completion_tokens":"abc","total_tokens":null}}'
  );
  // An all-invalid report must not erase the earlier real one.
  assert.deepEqual(assembler.result().usage, { prompt_tokens: 5, completion_tokens: 1 });
  assembler.consume('{"choices":[],"usage":{"prompt_tokens":900.7,"completion_tokens":12}}');
  assert.deepEqual(assembler.result().usage, { prompt_tokens: 900, completion_tokens: 12 });
});

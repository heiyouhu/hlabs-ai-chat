import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolRegistry, type Tool } from '../src/services/tools/registry.js';
import { formatValidationIssues, validateToolArgs } from '../src/services/tools/validate-args.js';
import type { ToolDefinition } from '../src/types.js';

function definition(name = 'demo'): ToolDefinition {
  return {
    type: 'function',
    function: {
      name,
      description: 'demo tool',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 20 },
          count: { type: 'integer' },
          mode: { type: 'string', enum: ['fast', 'deep'] },
          tags: { type: 'array' },
        },
        required: ['query'],
      },
    },
  };
}

function tool(name = 'demo', output = 'ok'): Tool {
  return {
    definition: definition(name),
    execute: async () => ({ output, ok: true }),
  };
}

test('registry: registration, lookup and projection', () => {
  const registry = new ToolRegistry();
  registry.register(tool('beta')).register(tool('alpha'));

  assert.equal(registry.has('alpha'), true);
  assert.equal(registry.has('missing'), false);
  // Sorted, so the wire order (and any UI listing it) is stable across boots.
  assert.deepEqual(registry.names(), ['alpha', 'beta']);
  assert.equal(registry.definitionOf('alpha')?.function.name, 'alpha');
  assert.equal(registry.definitionOf('nope'), undefined);

  const projected = registry.toToolDefinitions();
  assert.deepEqual(
    projected.map((t) => t.function.name),
    ['alpha', 'beta']
  );
});

test('registry: a duplicate name is a programming error, not a silent override', () => {
  const registry = new ToolRegistry();
  registry.register(tool('dup', 'first'));
  // An override would let a request execute code its definition never promised.
  assert.throws(() => registry.register(tool('dup', 'second')), /already registered/);
});

test('registry: a definition without a name is rejected', () => {
  const registry = new ToolRegistry();
  const broken = tool('x');
  broken.definition.function.name = '';
  assert.throws(() => registry.register(broken), /missing function\.name/);
});

test('registry: a projection can only narrow, never invent', () => {
  const registry = new ToolRegistry();
  registry.register(tool('alpha')).register(tool('beta'));

  assert.deepEqual(
    registry.toToolDefinitions(['beta']).map((t) => t.function.name),
    ['beta']
  );
  // An unknown name in the capability list is skipped, not fatal: a stale
  // capability row must not break the turn.
  assert.deepEqual(
    registry.toToolDefinitions(['beta', 'ghost']).map((t) => t.function.name),
    ['beta']
  );
  assert.deepEqual(
    registry.toToolDefinitions([]).map((t) => t.function.name),
    []
  );
});

test('registry: execute reports unknown tools and unparseable arguments', async () => {
  const registry = new ToolRegistry();
  registry.register(tool('alpha', 'alpha ran'));

  const unknown = await registry.execute({
    id: 'c1',
    type: 'function',
    function: { name: 'ghost', arguments: '{}' },
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.output, /未知工具/);

  const broken = await registry.execute({
    id: 'c2',
    type: 'function',
    function: { name: 'alpha', arguments: 'not json' },
  });
  assert.equal(broken.ok, false);
  assert.match(broken.output, /不是合法 JSON/);

  const notObject = await registry.execute({
    id: 'c3',
    type: 'function',
    function: { name: 'alpha', arguments: '[1,2]' },
  });
  assert.equal(notObject.ok, false);
  assert.match(notObject.output, /JSON 对象/);

  const ran = await registry.execute({
    id: 'c4',
    type: 'function',
    function: { name: 'alpha', arguments: '{"query":"hi"}' },
  });
  assert.deepEqual(ran, { ok: true, output: 'alpha ran' });
});

test('registry: a throwing tool becomes a model-visible error, an abort rethrows', async () => {
  const failing: Tool = {
    definition: definition('boom'),
    execute: async () => {
      throw new Error('upstream exploded');
    },
  };
  const registry = new ToolRegistry().register(failing);
  const result = await registry.execute({
    id: 'c1',
    type: 'function',
    function: { name: 'boom', arguments: '{}' },
  });
  // Never crash the turn: the model gets the reason and can retry differently.
  assert.equal(result.ok, false);
  assert.match(result.output, /upstream exploded/);

  const aborting: Tool = {
    definition: definition('cancel'),
    execute: async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  };
  const abortRegistry = new ToolRegistry().register(aborting);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    abortRegistry.execute(
      { id: 'c2', type: 'function', function: { name: 'cancel', arguments: '{}' } },
      { signal: controller.signal }
    )
  );
});

test('validate-args: required, type, enum and length are enforced', () => {
  const params = definition().function.parameters;
  assert.deepEqual(validateToolArgs(params, { query: 'hi' }), []);

  const issues = validateToolArgs(params, {
    count: 'five',
    mode: 'sideways',
    tags: 'not-an-array',
    query: 'x'.repeat(50),
  });
  const byPath = Object.fromEntries(issues.map((i) => [i.path, i.message]));
  assert.match(byPath.query, /长度超过上限 20/);
  assert.match(byPath.count, /类型应为 integer/);
  assert.match(byPath.mode, /fast \/ deep/);
  assert.match(byPath.tags, /类型应为 array/);

  // A missing required key is the one that would silently become "undefined"
  // inside a URL builder.
  const missing = validateToolArgs(params, { count: 1 });
  assert.deepEqual(missing, [{ path: 'query', message: '缺少必填参数' }]);
});

test('validate-args: unknown extras pass, undefined values are ignored', () => {
  const params = definition().function.parameters;
  // Providers routinely add harmless extras; rejecting them would turn a
  // working call into a visible tool error for no gain.
  assert.deepEqual(validateToolArgs(params, { query: 'hi', extra: { anything: true } }), []);
  assert.deepEqual(validateToolArgs(params, { query: 'hi', count: undefined }), []);
});

test('validate-args: no schema means no opinion', () => {
  assert.deepEqual(validateToolArgs(undefined, { anything: 1 }), []);
  assert.equal(formatValidationIssues([]), '');
  const formatted = formatValidationIssues([{ path: 'query', message: '缺少必填参数' }]);
  assert.match(formatted, /^- query: 缺少必填参数$/m);
});

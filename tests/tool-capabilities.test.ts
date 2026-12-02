import assert from 'node:assert/strict';
import test from 'node:test';
import { detectProviderFamily, toolCapabilities } from '../src/providers/capabilities.js';

test('family detection reads host and model signals', () => {
  assert.equal(detectProviderFamily('https://api.deepseek.com/v1', 'deepseek-chat'), 'deepseek');
  assert.equal(detectProviderFamily('https://example.com/v1', 'deepseek-chat'), 'deepseek');
  assert.equal(detectProviderFamily('http://127.0.0.1:11434/v1', 'llama3'), 'ollama');
  assert.equal(detectProviderFamily('http://localhost:1234/v1', 'qwen'), 'ollama');
  assert.equal(detectProviderFamily('https://gateway.example.com/v1', 'gpt-4o-mini'), 'unknown');
});

test('a known tool-incapable model gets no tools at all', () => {
  // deepseek-reasoner rejects the tools field; advertising them costs a 400
  // per turn, and the capability matrix exists to prevent exactly that.
  const caps = toolCapabilities({
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-reasoner',
    availableTools: ['web_search'],
  });
  assert.equal(caps.toolsSupported, false);
  assert.deepEqual(caps.tools, []);
  assert.match(caps.reason ?? '', /deepseek-reasoner/);
});

test('nothing usable this turn means nothing advertised', () => {
  const caps = toolCapabilities({
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    availableTools: [],
  });
  assert.equal(caps.toolsSupported, false);
  assert.match(caps.reason ?? '', /搜索未配置/);
});

test('ollama keeps the tools but drops tool_choice', () => {
  // Ollama rejects the FIELD `tool_choice` (not the tools) — sending it fails
  // the whole request, which is why the matrix has a separate flag.
  const caps = toolCapabilities({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5',
    availableTools: ['web_search'],
  });
  assert.equal(caps.toolsSupported, true);
  assert.equal(caps.toolChoiceAllowed, false);
  assert.deepEqual(caps.tools, ['web_search']);
});

test('an unknown provider is allowed tools with tool_choice', () => {
  const caps = toolCapabilities({
    baseUrl: 'https://gateway.example.com/v1',
    model: 'some-model',
    availableTools: ['web_search'],
  });
  assert.equal(caps.toolsSupported, true);
  assert.equal(caps.toolChoiceAllowed, true);
  assert.deepEqual(caps.tools, ['web_search']);
});

test('the capability list is projected, never invented', () => {
  const caps = toolCapabilities({
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    availableTools: ['web_search'],
  });
  // The registry is the only thing that can turn a name into a definition; the
  // matrix just says which names are allowed.
  assert.deepEqual(caps.tools, ['web_search']);
});

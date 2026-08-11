import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSystemPrompt } from '../src/services/prompts.js';

test('buildSystemPrompt shares model-agnostic rules and applies tone', () => {
  const prompt = buildSystemPrompt('MyModel');
  assert.match(prompt, /MyModel/);
  assert.match(prompt, /回答简洁、准确/);
  assert.match(prompt, /Markdown/);
  const roasted = buildSystemPrompt('MyModel', { tone: 'roast' });
  assert.match(roasted, /机智犀利|吐槽/);
  assert.match(roasted, /不得骚扰|歧视|羞辱/);
});

test('system prompt applies built-in requirements, tone, then custom instructions', () => {
  const prompt = buildSystemPrompt('MyModel', {
    tone: 'efficient',
    customInstructions: '每次给一个示例',
  });
  const builtIn = prompt.indexOf('你是MyModel');
  const tone = prompt.indexOf('高效务实');
  const custom = prompt.indexOf('每次给一个示例');
  assert.equal(builtIn >= 0 && tone > builtIn && custom > tone, true);
});

test('roast tone explicitly preserves safety boundaries', () => {
  const prompt = buildSystemPrompt('MyModel', { tone: 'roast' });
  assert.match(prompt, /不得骚扰、歧视、羞辱/);
});

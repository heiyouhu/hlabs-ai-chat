import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getThinkingParams,
  normalizeChatUrl,
  resolveCredentials,
} from '../src/providers/credentials.js';

test('normalizeChatUrl appends the chat completions path once', () => {
  assert.equal(
    normalizeChatUrl('https://api.example.com/v1'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(
    normalizeChatUrl('https://api.example.com/v1/'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(
    normalizeChatUrl('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(
    normalizeChatUrl('https://api.example.com/v1/messages'),
    'https://api.example.com/v1/messages'
  );
});

test('request overrides win and allow keyless local providers', () => {
  const creds = resolveCredentials('llama3', { baseUrl: 'http://localhost:11434/v1' });
  assert.equal(creds.url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(creds.model, 'llama3');
  assert.equal(creds.apiKey, '');
});

test('override with key carries the key through', () => {
  const creds = resolveCredentials('gpt-4o', {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-x',
  });
  assert.equal(creds.apiKey, 'sk-x');
});

test('thinking params map depth to reasoning effort', () => {
  assert.deepEqual(getThinkingParams('none'), { thinkingEnabled: false });
  assert.deepEqual(getThinkingParams(undefined), { thinkingEnabled: false });
  assert.equal(getThinkingParams('high').reasoning_effort, 'high');
  assert.equal(getThinkingParams('max').max_tokens, 8192);
});

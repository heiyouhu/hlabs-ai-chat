import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getThinkingParams,
  normalizeApiFormat,
  normalizeChatUrl,
  normalizeEmbeddingsUrl,
  resolveCredentials,
  unsupportedChatDialect,
  unsupportedChatDialectMessage,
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
  assert.equal(getThinkingParams('low').reasoning_effort, 'low');
  assert.equal(getThinkingParams('medium').reasoning_effort, 'medium');
  // Budgets must leave room for CONTENT after reasoning: thinking models can
  // spend thousands of tokens on reasoning_content before emitting an answer.
  assert.ok(
    Number(getThinkingParams('max').max_tokens) >= 32_768,
    'max thinking must not starve the answer'
  );
  assert.ok(Number(getThinkingParams('high').max_tokens) >= 16_384);
});

test('normalizeChatUrl preserves query strings and hashes', () => {
  assert.equal(
    normalizeChatUrl('https://api.example.com/v1?key=x'),
    'https://api.example.com/v1/chat/completions?key=x'
  );
  assert.equal(
    normalizeChatUrl('https://api.example.com?key=a&b=2'),
    'https://api.example.com/chat/completions?key=a&b=2'
  );
  assert.equal(
    normalizeChatUrl('https://api.example.com/v1/chat/completions?k=1'),
    'https://api.example.com/v1/chat/completions?k=1'
  );
});

test('normalizeChatUrl keeps ports and non-default schemes', () => {
  assert.equal(
    normalizeChatUrl('http://127.0.0.1:11434/v1'),
    'http://127.0.0.1:11434/v1/chat/completions'
  );
});

test('normalizeEmbeddingsUrl appends /embeddings and keeps an explicit path', () => {
  assert.equal(
    normalizeEmbeddingsUrl('https://api.example.com/v1'),
    'https://api.example.com/v1/embeddings'
  );
  assert.equal(
    normalizeEmbeddingsUrl('https://api.example.com/v1/'),
    'https://api.example.com/v1/embeddings'
  );
  assert.equal(
    normalizeEmbeddingsUrl('https://api.example.com/v1/embeddings'),
    'https://api.example.com/v1/embeddings'
  );
  // Query strings survive (same rebuild-via-URL rule as normalizeChatUrl).
  assert.equal(
    normalizeEmbeddingsUrl('https://api.example.com/v1?key=x'),
    'https://api.example.com/v1/embeddings?key=x'
  );
});

test('normalizeApiFormat maps legacy aliases and rejects unknown values', () => {
  assert.equal(normalizeApiFormat('chat-completions'), 'chat-completions');
  assert.equal(normalizeApiFormat('anthropic-messages'), 'anthropic-messages');
  assert.equal(normalizeApiFormat('responses'), 'responses');
  // Values a client saved before the three-way dialect option shipped.
  assert.equal(normalizeApiFormat('openai'), 'chat-completions');
  assert.equal(normalizeApiFormat('openai-chat'), 'chat-completions');
  assert.equal(normalizeApiFormat('grpc'), undefined);
  assert.equal(normalizeApiFormat(42), undefined);
  assert.equal(normalizeApiFormat(undefined), undefined);
});

test('a provider dialect this version cannot chat with is recognized', () => {
  // The chat link never received the frontend's apiFormat, so the endpoint
  // suffix in the URL is the signal the server actually gets.
  assert.deepEqual(unsupportedChatDialect({ baseUrl: 'https://api.anthropic.com/v1/messages' }), {
    format: 'anthropic-messages',
    source: 'baseUrl',
  });
  assert.deepEqual(unsupportedChatDialect({ baseUrl: 'https://api.openai.com/v1/responses' }), {
    format: 'responses',
    source: 'baseUrl',
  });
  // Query strings / hashes do not hide the suffix.
  assert.deepEqual(
    unsupportedChatDialect({ baseUrl: 'https://api.anthropic.com/v1/messages?key=x#frag' }),
    { format: 'anthropic-messages', source: 'baseUrl' }
  );
  // An explicit apiFormat is honored even when the URL says nothing.
  assert.deepEqual(unsupportedChatDialect({ apiFormat: 'anthropic-messages' }), {
    format: 'anthropic-messages',
    source: 'apiFormat',
  });
  assert.deepEqual(unsupportedChatDialect({ apiFormat: 'responses' }), {
    format: 'responses',
    source: 'apiFormat',
  });
});

test('chat-completions providers are not flagged, whatever spelling they use', () => {
  assert.equal(unsupportedChatDialect({}), null);
  assert.equal(unsupportedChatDialect({ apiFormat: 'chat-completions' }), null);
  assert.equal(unsupportedChatDialect({ apiFormat: 'openai-chat' }), null);
  assert.equal(unsupportedChatDialect({ apiFormat: 'openai' }), null);
  assert.equal(unsupportedChatDialect({ baseUrl: 'https://api.openai.com/v1' }), null);
  assert.equal(
    unsupportedChatDialect({ baseUrl: 'https://api.openai.com/v1/chat/completions' }),
    null
  );
  assert.equal(unsupportedChatDialect({ baseUrl: 'http://localhost:11434/v1' }), null);
});

test('the dialect refusal names the format and how to fix it', () => {
  const message = unsupportedChatDialectMessage({
    format: 'anthropic-messages',
    source: 'baseUrl',
  });
  assert.match(message, /anthropic-messages/, 'the offending dialect must be named');
  assert.match(message, /chat-completions/, 'the working dialect must be named');
  assert.match(message, /Base URL/, 'the signal that triggered the refusal must be named');
  // The message travels the SSE error path and is rendered verbatim, so it
  // cannot rely on the frontend's zh/en dictionaries.
  assert.doesNotMatch(message, /[\u4e00-\u9fff]/, 'the refusal must be English-only');
  assert.match(
    unsupportedChatDialectMessage({ format: 'responses', source: 'apiFormat' }),
    /API Format/
  );
});

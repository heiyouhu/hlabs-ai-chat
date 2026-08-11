import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isChatMessage,
  isModelId,
  isPermissionMode,
  isProviderBaseUrl,
  isThinkingDepth,
  normalizeImage,
  isPersonalization,
  normalizeTextAttachments,
} from '../src/utils/validation.js';

test('accepts valid text and multimodal chat messages', () => {
  assert.equal(isChatMessage({ role: 'user', content: 'hello' }), true);
  assert.equal(
    isChatMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    }),
    true
  );
});

test('validates personalization settings', () => {
  assert.equal(isPersonalization({ tone: 'friendly', customInstructions: '先给结论' }), true);
  assert.equal(isPersonalization({ tone: 'unknown' }), false);
});

test('rejects malformed messages instead of passing them upstream', () => {
  assert.equal(isChatMessage({ role: 'admin', content: 'hello' }), false);
  assert.equal(isChatMessage({ role: 'user', content: [{ type: 'unknown' }] }), false);
  assert.equal(isChatMessage({ role: 'user', content: 42 }), false);
});

test('normalizes legacy and typed images while rejecting invalid MIME types', () => {
  assert.deepEqual(normalizeImage('AAAA'), { data: 'AAAA', mimeType: 'image/jpeg' });
  assert.deepEqual(normalizeImage({ data: 'AAAA', mimeType: 'image/webp' }), {
    data: 'AAAA',
    mimeType: 'image/webp',
  });
  assert.equal(normalizeImage({ data: 'AAAA', mimeType: 'text/html' }), null);
  assert.equal(normalizeImage({ data: '', mimeType: 'image/png' }), null);
});

test('only allows advertised models and thinking depths', () => {
  assert.equal(isModelId('deepseek'), true);
  assert.equal(isModelId('mimo'), true);
  assert.equal(isModelId('gpt-4o'), true); // custom models accepted
  assert.equal(isModelId(undefined), true); // optional
  assert.equal(isModelId(''), false); // empty rejected
  assert.equal(isModelId(123), false); // non-string rejected
  assert.equal(isThinkingDepth(undefined), true);
  assert.equal(isThinkingDepth('high'), true);
  assert.equal(isThinkingDepth('extreme'), false);
});

test('accepts agent assistant messages with tool_calls and null content', () => {
  assert.equal(
    isChatMessage({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    }),
    true
  );
  assert.equal(isChatMessage({ role: 'assistant', content: null }), false);
});

test('provider base URLs must be http(s)', () => {
  assert.equal(isProviderBaseUrl(undefined), true);
  assert.equal(isProviderBaseUrl('https://api.example.com/v1'), true);
  assert.equal(isProviderBaseUrl('http://localhost:11434/v1'), true);
  assert.equal(isProviderBaseUrl('ftp://example.com'), false);
  assert.equal(isProviderBaseUrl('javascript:alert(1)'), false);
  assert.equal(isProviderBaseUrl('not a url'), false);
});

test('permission modes are validated', () => {
  assert.equal(isPermissionMode('ask'), true);
  assert.equal(isPermissionMode('auto'), true);
  assert.equal(isPermissionMode('full'), true);
  assert.equal(isPermissionMode('yolo'), false);
  assert.equal(isPermissionMode(undefined), false);
});

test('provider base URLs reject private/link-local literals but keep loopback', () => {
  const reject = [
    'http://10.0.0.1/v1',
    'http://172.16.1.1/v1',
    'http://172.31.255.255/v1',
    'http://192.168.1.1/v1',
    'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0/v1',
    'http://[::]/v1',
    'http://[fc00::1]/v1',
    'http://[fe80::1]/v1',
    'http://[fec0::1]/v1',
    'http://[::ffff:192.168.1.1]/v1',
    'http://[::ffff:c0a8:101]/v1',
    'http://[::ffff:0:169.254.169.254]/v1',
    'http://[::c0a8:101]/v1',
    'http://[64:ff9b::169.254.169.254]/v1',
    'http://[64:ff9b::a9fe:a9fe]/v1',
  ];
  const accept = [
    'http://127.0.0.1:11434/v1',
    'http://localhost:11434/v1',
    'https://api.openai.com/v1',
    'http://[::1]:8080/v1',
    'https://example.com/v1',
  ];
  for (const url of reject) {
    assert.equal(isProviderBaseUrl(url), false, `should reject ${url}`);
  }
  for (const url of accept) {
    assert.equal(isProviderBaseUrl(url), true, `should accept ${url}`);
  }
});

test('validates bounded text attachments', () => {
  assert.deepEqual(
    normalizeTextAttachments([{ name: 'notes.md', mimeType: 'text/markdown', content: 'hello' }]),
    [{ name: 'notes.md', mimeType: 'text/markdown', content: 'hello', truncated: false }]
  );
  assert.equal(
    normalizeTextAttachments([{ name: '', mimeType: 'text/plain', content: 'x' }]),
    null
  );
  assert.equal(
    normalizeTextAttachments(
      new Array(6).fill({ name: 'a.txt', mimeType: 'text/plain', content: 'x' })
    ),
    null
  );
});

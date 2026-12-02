import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isToolSettings,
  isChatMessage,
  isPrivateIp,
  isModelId,
  isProviderBaseUrl,
  isSearchApiKey,
  isThinkingDepth,
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  normalizeImage,
  isPersonalization,
  normalizeRetrievedBlocks,
  MAX_RETRIEVED_BLOCKS,
  MAX_RETRIEVED_BLOCK_CHARS,
  MAX_TOTAL_RETRIEVED_CHARS,
  normalizeTextAttachments,
  isResearchDepth,
  normalizeClarifications,
  MAX_CLARIFICATIONS,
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

test('multimodal image_url parts must be data:image URIs (no remote fetch SSRF)', () => {
  assert.equal(
    isChatMessage({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
    }),
    true
  );
  assert.equal(
    isChatMessage({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'http://169.254.169.254/latest.png' } }],
    }),
    false
  );
  assert.equal(
    isChatMessage({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'https://evil.example/x.png' } }],
    }),
    false
  );
});

test('validates personalization settings', () => {
  assert.equal(isPersonalization({ tone: 'friendly', customInstructions: '先给结论' }), true);
  assert.equal(isPersonalization({ tone: 'unknown' }), false);
});

test('personalization accepts project instructions within the shared budget', () => {
  assert.equal(
    isPersonalization({ tone: 'default', projectInstructions: '这个文件夹只讨论合同法' }),
    true
  );
  // Both free-form fields share one cap, so neither can smuggle an unbounded
  // prompt past the other's check.
  assert.equal(
    isPersonalization({
      tone: 'default',
      projectInstructions: 'x'.repeat(MAX_CUSTOM_INSTRUCTIONS_CHARS + 1),
    }),
    false
  );
  assert.equal(isPersonalization({ tone: 'default', projectInstructions: 42 }), false);
  // Absent field keeps old clients valid.
  assert.equal(isPersonalization({ tone: 'default' }), true);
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
  assert.equal(isThinkingDepth('low'), true);
  assert.equal(isThinkingDepth('medium'), true);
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
  // 文档附件（PDF/DOCX 客户端解析后走同一路径）的放宽上限：单文件 60k /
  // 总量 120k，超过即整轮 400（前端按同值预截断，正常不会触到）。
  assert.equal(
    normalizeTextAttachments([
      { name: 'doc.pdf', mimeType: 'application/pdf', content: 'x'.repeat(60_000) },
    ])?.length,
    1
  );
  assert.equal(
    normalizeTextAttachments([
      { name: 'doc.pdf', mimeType: 'application/pdf', content: 'x'.repeat(60_001) },
    ]),
    null
  );
  assert.equal(
    normalizeTextAttachments([
      { name: 'a.pdf', mimeType: 'application/pdf', content: 'x'.repeat(60_000) },
      { name: 'b.pdf', mimeType: 'application/pdf', content: 'x'.repeat(60_001) },
    ]),
    null
  );
});

test('normalizeImage parses full data URIs instead of nesting them', () => {
  assert.deepEqual(normalizeImage('data:image/png;base64,AAAA'), {
    data: 'AAAA',
    mimeType: 'image/png',
  });
  assert.deepEqual(normalizeImage('  data:image/webp;base64,BBBB  '), {
    data: 'BBBB',
    mimeType: 'image/webp',
  });
  // Raw base64 keeps the legacy JPEG fallback.
  assert.deepEqual(normalizeImage('AAAA'), { data: 'AAAA', mimeType: 'image/jpeg' });
});

test('normalizeRetrievedBlocks validates shape and enforces caps', () => {
  assert.deepEqual(normalizeRetrievedBlocks(undefined), []);
  assert.equal(normalizeRetrievedBlocks('nope'), null);
  // Unknown fields are stripped (same normalize contract as text attachments).
  const stripped = normalizeRetrievedBlocks([{ content: 'ok', extra: true }]);
  assert.equal(stripped?.length, 1);
  assert.deepEqual(stripped?.[0], {
    source: undefined,
    ord: undefined,
    content: 'ok',
    score: undefined,
  });
  assert.deepEqual(
    normalizeRetrievedBlocks([{ source: '手册.pdf', ord: 2, content: '片段内容', score: 0.87 }]),
    [{ source: '手册.pdf', ord: 2, content: '片段内容', score: 0.87 }]
  );
  // Empty content, wrong field types and oversized values are rejected.
  assert.equal(normalizeRetrievedBlocks([{ content: '' }]), null);
  assert.equal(normalizeRetrievedBlocks([{ content: 'ok', source: 123 }]), null);
  assert.equal(normalizeRetrievedBlocks([{ content: 'ok', ord: 'x' }]), null);
  assert.equal(normalizeRetrievedBlocks([{ content: 'ok', score: 'high' }]), null);
  // Caps come from validation.ts — asserted against the constants so widening
  // them (as全文注入 did) updates one number, not a magic literal here.
  assert.equal(
    normalizeRetrievedBlocks([{ content: 'x'.repeat(MAX_RETRIEVED_BLOCK_CHARS + 1) }]),
    null
  );
  assert.ok(normalizeRetrievedBlocks([{ content: 'x'.repeat(MAX_RETRIEVED_BLOCK_CHARS) }]));
  assert.equal(
    normalizeRetrievedBlocks(
      Array.from({ length: MAX_RETRIEVED_BLOCKS + 1 }, () => ({ content: 'ok' }))
    ),
    null
  );
  // A total past the cap is rejected even when each block is individually fine:
  // the ceiling is what bounds how much untrusted text one turn may inject.
  const perBlock = Math.ceil(MAX_TOTAL_RETRIEVED_CHARS / MAX_RETRIEVED_BLOCKS);
  assert.equal(
    normalizeRetrievedBlocks(
      Array.from({ length: MAX_RETRIEVED_BLOCKS }, () => ({ content: 'x'.repeat(perBlock + 1) }))
    ),
    null
  );
});

test('a whole document fits as one retrieved block (全文注入)', () => {
  // The old 4 000-char per-block cap silently rejected every real document in
  // full-context mode, which turned the feature into "no context at all" at the
  // route boundary — before any of the pipeline ran.
  const document = '段落。'.repeat(6_000);
  const blocks = normalizeRetrievedBlocks([{ source: '报告.md', content: document }]);
  assert.ok(blocks, 'a normal-length document must pass validation');
  assert.equal(blocks[0].content.length, document.length);
  assert.equal(blocks[0].source, '报告.md');
});

test('isSearchApiKey accepts empty/undefined and caps length at 512', () => {
  // 未配置的客户端会省略字段或传空串，两者都必须放行（回退服务器密钥）。
  assert.equal(isSearchApiKey(undefined), true);
  assert.equal(isSearchApiKey(''), true);
  assert.equal(isSearchApiKey('tvly-dev-abc123'), true);
  assert.equal(isSearchApiKey('x'.repeat(512)), true);
  // 超长与头部注入字符按非法配置拒绝。
  assert.equal(isSearchApiKey('x'.repeat(513)), false);
  assert.equal(isSearchApiKey('tvly\r\nX-Injected: 1'), false);
  assert.equal(isSearchApiKey('tvly\0key'), false);
  assert.equal(isSearchApiKey(42), false);
  assert.equal(isSearchApiKey({ key: 'tvly' }), false);
});

/**
 * SSRF range coverage.
 *
 * `isPrivateIp` decides whether a user-supplied provider base URL may be dialled.
 * Several special-use ranges were previously ALLOWED (verified against the real
 * function before this test existed): 240/4, the limited broadcast address,
 * 0/8, 198.18/15 benchmarking, 192.0.0/24 IETF assignments, the three TEST-NET
 * ranges, 6to4 (which ROUTES to an embedded IPv4 — `2002:7f00:1::1` is a route
 * to 127.0.0.1) and Teredo.
 */
test('isPrivateIp blocks special-use IPv4 ranges', () => {
  const blocked = [
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', '0/8 this network'],
    ['10.0.0.1', 'private'],
    ['100.64.0.1', 'CGNAT'],
    ['127.0.0.2', 'loopback range beyond 127.0.0.1'],
    ['169.254.169.254', 'link-local / cloud metadata'],
    ['172.16.0.1', 'private'],
    ['192.168.1.1', 'private'],
    ['192.0.0.1', 'IETF protocol assignments'],
    ['192.0.2.1', 'TEST-NET-1'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.1', 'benchmarking'],
    ['198.51.100.1', 'TEST-NET-2'],
    ['203.0.113.1', 'TEST-NET-3'],
    ['240.0.0.1', 'reserved 240/4'],
    ['255.255.255.255', 'limited broadcast'],
  ] as const;
  for (const [ip, why] of blocked) {
    assert.equal(isPrivateIp(ip), true, `${ip} (${why}) must be blocked`);
  }
});

test('isPrivateIp blocks tunnelling IPv6 forms that route to private v4', () => {
  // 6to4 embeds the IPv4 target in hextets 2-3.
  assert.equal(isPrivateIp('2002:7f00:1::1'), true, '6to4 to 127.0.0.1');
  assert.equal(isPrivateIp('2002:c0a8:0101::1'), true, '6to4 to 192.168.1.1');
  assert.equal(isPrivateIp('2002:a9fe:a9fe::1'), true, '6to4 to 169.254.169.254');
  // Teredo tunnels to a caller-chosen IPv4 endpoint — whole prefix blocked.
  assert.equal(isPrivateIp('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), true);
  // IPv4-mapped forms are judged by the v4 address they carry.
  assert.equal(isPrivateIp('::ffff:192.168.1.1'), true);
  assert.equal(isPrivateIp('::ffff:10.0.0.1'), true);
  assert.equal(isPrivateIp('::'), true, 'unspecified');
  // ULA and link-local.
  assert.equal(isPrivateIp('fd00::1'), true, 'ULA');
  assert.equal(isPrivateIp('fe80::1'), true, 'link-local');
});

test('isPrivateIp still allows genuine provider targets, including local ones', () => {
  // Loopback stays allowed on purpose: local Ollama / LM Studio are first-class
  // provider targets for a local-first app.
  const allowed = [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '8.8.8.8',
    '1.1.1.1',
    '203.0.114.1',
    '2002:0808:0808::1', // 6to4 to 8.8.8.8 — public, fine
  ];
  for (const ip of allowed) {
    assert.equal(isPrivateIp(ip), false, `${ip} must stay reachable`);
  }
});

test('isResearchDepth accepts the two presets and nothing else', () => {
  assert.equal(isResearchDepth(undefined), true);
  assert.equal(isResearchDepth('quick'), true);
  assert.equal(isResearchDepth('deep'), true);
  assert.equal(isResearchDepth('turbo'), false);
  assert.equal(isResearchDepth(1), false);
});

test('normalizeClarifications bounds count and both text sides', () => {
  // 缺省省略字段 → 空数组（不深研的普通轮次不带这个字段）。
  assert.deepEqual(normalizeClarifications(undefined), []);

  const pairs = [{ question: '范围？', answer: '中国市场' }];
  assert.deepEqual(normalizeClarifications(pairs), [{ question: '范围？', answer: '中国市场' }]);

  // 空答案合法（用户留空），但问题不能为空。
  assert.deepEqual(normalizeClarifications([{ question: '目标？', answer: '' }]), [
    { question: '目标？', answer: '' },
  ]);
  assert.equal(normalizeClarifications([{ question: '  ', answer: 'a' }]), null);

  // 超出条数 / 超长文本 / 非对象项都按非法载荷拒绝。
  const tooMany = Array.from({ length: MAX_CLARIFICATIONS + 1 }, () => ({
    question: 'q',
    answer: 'a',
  }));
  assert.equal(normalizeClarifications(tooMany), null);
  assert.equal(normalizeClarifications([{ question: 'q'.repeat(2_001), answer: 'a' }]), null);
  assert.equal(normalizeClarifications([{ question: 'q', answer: 'a'.repeat(2_001) }]), null);
  assert.equal(normalizeClarifications(['not an object']), null);
  assert.equal(normalizeClarifications(42), null);
});

test('tool settings accept a bounded switch and reject unbounded loops', () => {
  assert.equal(isToolSettings(undefined), true);
  assert.equal(isToolSettings({ toolsEnabled: true }), true);
  assert.equal(isToolSettings({ toolsEnabled: false, maxToolRounds: 4 }), true);

  // A browser-side "maxRounds: 9999" must not become 9,999 paid upstream calls.
  assert.equal(isToolSettings({ maxToolRounds: 99_999 }), false);
  assert.equal(isToolSettings({ maxToolRounds: 0 }), false);
  assert.equal(isToolSettings({ maxToolRounds: 2.5 }), false);
  assert.equal(isToolSettings({ maxToolRounds: 'lots' }), false);
  assert.equal(isToolSettings({ toolsEnabled: 'yes' }), false);
  assert.equal(isToolSettings(null), false);
  assert.equal(isToolSettings(['toolsEnabled']), false);
});

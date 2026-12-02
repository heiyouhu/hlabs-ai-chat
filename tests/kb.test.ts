import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// kb.js is a dependency-free browser global (window.HLabsKB); load it into a
// vm sandbox like the other public/ frontend files. crypto is injected so
// sha256Hex works; Node 22 ships webcrypto on globalThis.
const kbUrl = new URL('../public/js/kb.js', import.meta.url);
const kbSource = await readFile(kbUrl, 'utf8');

interface Bm25Index {
  n: number;
  docLengths: number[];
  avgLength: number;
  df: Map<string, number>;
  termFrequency: Map<string, number>[];
}

function loadKb() {
  const context: Record<string, unknown> = {
    crypto: globalThis.crypto,
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(kbSource, ctx, { filename: kbUrl.href });
  return context.HLabsKB as {
    CHUNK_TARGET_CHARS: number;
    CHUNK_OVERLAP_CHARS: number;
    TOP_K: number;
    EMBED_BATCH_SIZE: number;
    COSINE_MIN_SCORE: number;
    uid: () => string;
    chunkText: (text: string, options?: { target?: number; overlap?: number }) => string[];
    tokenize: (text: string) => string[];
    buildBm25Index: (docs: string[]) => Bm25Index;
    bm25ScoresFromIndex: (
      index: Bm25Index,
      query: string,
      options?: { k1?: number; b?: number }
    ) => number[];
    bm25Scores: (query: string, docs: string[], options?: { k1?: number; b?: number }) => number[];
    cosineSimilarity: (a: ArrayLike<number>, b: ArrayLike<number>) => number;
    selectTopK: <T extends { score: number }>(candidates: T[], k: number, minScore?: number) => T[];
    MIN_FULL_CONTEXT_SHARE_CHARS: number;
    selectFullContextBlocks: (
      entries: Array<{
        doc: { id: string; name: string };
        chunks: Array<{ ord: number; text: string }>;
      }>,
      budgetChars: number
    ) => {
      blocks: Array<{ source: string; content: string }>;
      refs: Array<{ docId: string; name: string; ord: null; method: string; truncated: boolean }>;
      truncatedDocs: number;
      injectedChars: number;
    };
    sha256Hex: (source: unknown) => Promise<string>;
  };
}

test('chunkText hard-splits oversized paragraphs with overlap', () => {
  const kb = loadKb();
  const text = '段'.repeat(1200);
  const chunks = kb.chunkText(text, { target: 1000, overlap: 150 });
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) assert.ok(chunk.length <= 1000);
  // The second piece resumes inside the overlap window of the first.
  assert.equal(chunks[1].startsWith(chunks[0].slice(-150)), true);
});

test('chunkText merges small paragraphs up to the target and carries a tail overlap', () => {
  const kb = loadKb();
  const paragraphs = ['一'.repeat(400), '二'.repeat(400), '三'.repeat(400)];
  const chunks = kb.chunkText(paragraphs.join('\n\n'), { target: 1000, overlap: 150 });
  assert.deepEqual(
    Array.from(chunks).map((chunk) => chunk.length),
    [802, 552]
  );
  // The second chunk opens with the tail of the first (overlap continuity).
  assert.equal(chunks[1].startsWith(chunks[0].slice(-150)), true);
  // The first chunk carries both original paragraphs whole.
  assert.ok(chunks[0].includes('一'.repeat(400)));
  assert.ok(chunks[0].includes('二'.repeat(400)));
  assert.ok(chunks[1].includes('三'.repeat(400)));
});

test('chunkText returns empty output for empty input and keeps CJK text intact', () => {
  const kb = loadKb();
  assert.deepEqual(Array.from(kb.chunkText('')), []);
  assert.deepEqual(Array.from(kb.chunkText('   \n\n  ')), []);
  assert.deepEqual(Array.from(kb.chunkText('单个短段落')), ['单个短段落']);
});

test('tokenize emits latin words and CJK bigrams', () => {
  const kb = loadKb();
  assert.deepEqual(Array.from(kb.tokenize('Hello 世界')), ['hello', '世界']);
  assert.deepEqual(Array.from(kb.tokenize('知识库检索')), ['知识', '识库', '库检', '检索']);
  assert.deepEqual(Array.from(kb.tokenize('')), []);
});

test('bm25Scores ranks matching docs above zero and non-matching at zero', () => {
  const kb = loadKb();
  const docs = ['苹果是一种水果', '今天天气不错', '苹果公司发布了新产品'];
  const scores = kb.bm25Scores('苹果', docs);
  assert.equal(scores.length, 3);
  assert.ok(scores[0] > 0);
  assert.ok(scores[2] > 0);
  assert.equal(scores[1], 0);
  // Repeated query terms appear in both relevant docs; a more specific term
  // (rarer across the corpus) must score higher.
  const rare = kb.bm25Scores('水果', docs);
  assert.ok(rare[0] > 0);
  assert.equal(rare[2], 0);
});

test('bm25Scores tolerates empty docs and empty queries', () => {
  const kb = loadKb();
  assert.deepEqual(kb.bm25Scores('查询', ['', '']), [0, 0]);
  assert.deepEqual(kb.bm25Scores('', ['有内容的文档']), [0]);
  assert.deepEqual(kb.bm25Scores('查询', []), []);
});

test('cosineSimilarity is 1 for identical vectors and 0 for mismatched shapes', () => {
  const kb = loadKb();
  assert.equal(kb.cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(kb.cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(kb.cosineSimilarity([1, 0], [1]), 0);
  assert.equal(kb.cosineSimilarity(Float32Array.of(3, 4), Float32Array.of(6, 8)), 1);
});

test('selectTopK sorts by score, applies the threshold and caps at k', () => {
  const kb = loadKb();
  const items = [
    { score: 0.1, id: 'a' },
    { score: 0.9, id: 'b' },
    { score: 0.5, id: 'c' },
    { score: 0.05, id: 'd' },
  ];
  assert.deepEqual(
    kb.selectTopK(items, 2, 0.1).map((item) => item.id),
    ['b', 'c']
  );
  assert.deepEqual(
    kb.selectTopK(items, 10, 0.2).map((item) => item.id),
    ['b', 'c']
  );
  assert.deepEqual(kb.selectTopK(items, 0), []);
});

test('sha256Hex hashes bytes deterministically', async () => {
  const kb = loadKb();
  const digest = await kb.sha256Hex(new TextEncoder().encode('hello'));
  assert.equal(digest, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  const again = await kb.sha256Hex(new TextEncoder().encode('hello'));
  assert.equal(digest, again);
});

test('uid falls back to uuid-shaped strings without HLabsUtils', () => {
  const kb = loadKb();
  const id = kb.uid();
  assert.equal(typeof id, 'string');
  assert.equal(id.length, 36);
});

test('buildBm25Index + bm25ScoresFromIndex match the one-shot bm25Scores', () => {
  const kb = loadKb();
  const docs = ['机器学习 基础 教程', '机器学习 是 人工智能 的 分支', '今天 天气 不错'];
  const index = kb.buildBm25Index(docs);
  const fromIndex = kb.bm25ScoresFromIndex(index, '机器学习 教程');
  const direct = kb.bm25Scores('机器学习 教程', docs);
  assert.deepEqual(fromIndex, direct);
  assert.equal(fromIndex.length, docs.length);
  // Zero-overlap query scores all zeros.
  assert.deepEqual(kb.bm25ScoresFromIndex(index, '完全 无关 词'), [0, 0, 0]);
  // Repeated calls against one index stay stable (cacheability).
  assert.deepEqual(kb.bm25ScoresFromIndex(index, '机器学习 教程'), fromIndex);
});

/** Entries shaped the way kb-ui's cache holds them. */
function entry(id: string, name: string, texts: string[], ords?: number[]) {
  return {
    doc: { id, name },
    chunks: texts.map((text, i) => ({ ord: ords ? ords[i] : i, text })),
  };
}

test('selectFullContextBlocks injects whole documents in chunk order', () => {
  const kb = loadKb();
  const result = kb.selectFullContextBlocks(
    [entry('a', '报告.md', ['第一段', '第二段'], [1, 0])],
    10_000
  );
  assert.equal(result.blocks.length, 1);
  assert.equal(result.blocks[0].source, '报告.md');
  // Sorted by ord, joined with a blank line: reassembled document text.
  assert.equal(result.blocks[0].content, '第二段\n\n第一段');
  assert.equal(result.truncatedDocs, 0);
  assert.equal(result.injectedChars, result.blocks[0].content.length);
  assert.deepEqual([...result.refs.map((r) => r.method)], ['full']);
  // No chunk ordinal for a whole document — a number here would claim
  // "chunk 1 of 1" for a document that was in fact truncated.
  assert.equal(result.refs[0].ord, null);
  assert.equal(result.refs[0].truncated, false);
});

test('a document longer than its share is truncated and reported', () => {
  const kb = loadKb();
  const result = kb.selectFullContextBlocks([entry('a', 'long.txt', ['x'.repeat(50_000)])], 8_000);
  assert.equal(result.injectedChars, 8_000);
  assert.equal(result.blocks[0].content.length, 8_000);
  // The ref must say so: presenting half a document as 全文 is the one
  // misleading label this mode could show.
  assert.equal(result.truncatedDocs, 1);
  assert.equal(result.refs[0].truncated, true);
});

test('documents share the budget and the total never exceeds it', () => {
  const kb = loadKb();
  const big = 'y'.repeat(100_000);
  const result = kb.selectFullContextBlocks(
    [entry('a', 'a.txt', [big]), entry('b', 'b.txt', [big]), entry('c', 'c.txt', [big])],
    30_000
  );
  assert.equal(result.blocks.length, 3);
  assert.ok(result.injectedChars <= 30_000, `over budget: ${result.injectedChars}`);
  // Equal shares of the 30 000 budget: each gets 10 000 (above the 2 000 floor).
  for (const block of result.blocks) assert.equal(block.content.length, 10_000);
  assert.equal(result.truncatedDocs, 3);
});

test('a small document does not waste budget the larger ones could use', () => {
  const kb = loadKb();
  const result = kb.selectFullContextBlocks(
    [entry('a', 'tiny.txt', ['short']), entry('b', 'big.txt', ['z'.repeat(50_000)])],
    20_000
  );
  // tiny.txt keeps its 5 chars; big.txt is capped at its own share (10 000),
  // not at the leftover budget — an equal split that never exceeds the total.
  assert.equal(result.blocks[0].content, 'short');
  assert.equal(result.blocks[1].content.length, 10_000);
  assert.ok(result.injectedChars <= 20_000);
});

test('selectFullContextBlocks refuses unusable input instead of guessing', () => {
  const kb = loadKb();
  assert.deepEqual([...kb.selectFullContextBlocks([], 10_000).blocks], []);
  // No budget / nonsense budget: nothing injected rather than a runaway prompt.
  assert.equal(kb.selectFullContextBlocks([entry('a', 'a', ['x'])], 0).blocks.length, 0);
  assert.equal(kb.selectFullContextBlocks([entry('a', 'a', ['x'])], -5).blocks.length, 0);
  assert.equal(kb.selectFullContextBlocks([entry('a', 'a', ['x'])], Number.NaN).blocks.length, 0);
  // Entries without chunks or without a doc are skipped, not rendered blank.
  const mixed = kb.selectFullContextBlocks(
    [
      { doc: { id: 'a', name: 'a' }, chunks: [] },
      { doc: null as never, chunks: [{ ord: 0, text: 'x' }] },
      entry('c', 'c.txt', ['kept']),
    ],
    10_000
  );
  assert.equal(mixed.blocks.length, 1);
  assert.equal(mixed.blocks[0].source, 'c.txt');
});

test('the per-document floor keeps a many-document turn usable', () => {
  const kb = loadKb();
  const entries = Array.from({ length: 40 }, (_, i) =>
    entry(`d${i}`, `d${i}.txt`, ['q'.repeat(5_000)])
  );
  const result = kb.selectFullContextBlocks(entries, 8_000);
  // The floor (2 000) wins over an equal 200-char share, so only a few docs fit
  // and the total never exceeds the budget.
  assert.ok(result.injectedChars <= 8_000);
  assert.ok(result.blocks.length >= 1 && result.blocks.length < entries.length);
});

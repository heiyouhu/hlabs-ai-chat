import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// kb-ui.js drives the embed/re-index state machine (embedKbDoc / reindexKbDoc);
// it is a browser global, so it loads into a vm sandbox like the other public/
// frontend files. The real dictionaries come along, because the assertions are
// about what the user is told: "已索引 · N 块" must not survive a failed rebuild.
//
// The defect being pinned down: a re-index wiped every vector first and only
// wrote `status: 'ready'` after the last batch, so a failure in the middle left
// the doc claiming 已就绪 with the old embeddingModel — retrieval took the
// vector path and silently missed every chunk that never got embedded, instead
// of falling back to BM25.
const sourceUrls = [
  new URL('../public/js/i18n.js', import.meta.url),
  new URL('../public/js/app-i18n-dict.js', import.meta.url),
  new URL('../public/js/kb-ui.js', import.meta.url),
];
const sources = await Promise.all(sourceUrls.map((url) => readFile(url, 'utf8')));

interface KbDoc {
  id: string;
  name: string;
  status: string;
  chunkCount: number;
  embeddingModel: string;
  dims: number;
  error: string;
  [key: string]: unknown;
}

interface Harness {
  ui: {
    reindexKbDoc: (doc: KbDoc) => Promise<void>;
    kbDocStatusText: (doc: KbDoc) => string;
  };
  state: { kbDocs: KbDoc[] };
  log: string[];
  toasts: string[];
}

const DOC: KbDoc = {
  id: 'd1',
  name: '报告.md',
  status: 'ready',
  chunkCount: 3,
  embeddingModel: 'text-embed-2',
  dims: 4,
  error: '',
};

/**
 * @param failAfterBatches how many embedding calls succeed before the provider
 *   starts answering 500 (Infinity = the rebuild succeeds).
 */
function loadKbUi(failAfterBatches: number): Harness {
  const log: string[] = [];
  const toasts: string[] = [];
  let batches = 0;
  const chunks = [
    { id: 'c1', text: '第一段' },
    { id: 'c2', text: '第二段' },
    { id: 'c3', text: '第三段' },
  ];
  const state = {
    kbDocs: [] as KbDoc[],
    kbEmbedding: { providerId: 'p1', model: 'text-embed-3' },
    modelSettings: {
      customProviders: [{ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' }],
    },
    conversations: [],
    activeId: null,
  };

  const context: Record<string, unknown> = {
    // Only the nodes the embed path touches (progress label, doc list) — all
    // absent, so the UI refresh is a no-op and the assertions read state.
    document: { getElementById: () => null, querySelector: () => null },
    fetch: async (_url: string, options: { body: string }) => {
      batches += 1;
      if (batches > failAfterBatches) {
        return { ok: false, status: 500, json: async () => ({ error: 'embedding provider down' }) };
      }
      const input = JSON.parse(options.body).input as string[];
      return {
        ok: true,
        status: 200,
        json: async () => ({ embeddings: input.map(() => Array(4).fill(0.1)) }),
      };
    },
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  sources.forEach((source, index) => {
    vm.runInContext(source, ctx, { filename: sourceUrls[index].href });
  });

  context.HLabsKB = { EMBED_BATCH_SIZE: 2 };
  context.HLabsStorage = {
    async clearKbVectorsByDoc(docId: string) {
      log.push(`clear:${docId}`);
    },
    async putKbVectors(entries: Array<{ id: string }>) {
      log.push(`put:${entries.length}`);
    },
    async saveKbDoc(doc: KbDoc) {
      log.push(`save:${doc.status}`);
      return { ...doc, updatedAt: 1 };
    },
    async listKbChunksByDoc() {
      return chunks;
    },
  };

  const ui = context.HLabsKbUi as Harness['ui'] & { init: (bridge: unknown) => void };
  ui.init({
    state,
    t: (context.HLabsUtils as { t: unknown }).t,
    showToast: (message: string) => toasts.push(message),
    markDirty: () => {},
    persist: () => {},
    getConv: () => null,
    escapeHtml: (value: string) => value,
    escapeAttr: (value: string) => value,
    authHeaders: () => ({}),
    openSettings: () => {},
  });
  return { ui, state, log, toasts };
}

test('a failed re-index leaves the doc error, not "已索引"', async () => {
  const harness = loadKbUi(1); // the second batch (chunk 3) fails
  harness.state.kbDocs = [{ ...DOC }];

  await harness.ui.reindexKbDoc(harness.state.kbDocs[0]);

  const doc = harness.state.kbDocs[0];
  assert.equal(doc.status, 'error');
  // No embeddingModel means no vector path: retrieval falls back to BM25
  // instead of silently searching a half-built index.
  assert.equal(doc.embeddingModel, '');
  assert.match(doc.error, /embedding provider down/);
  const status = harness.ui.kbDocStatusText(doc);
  assert.doesNotMatch(status, /已索引/);
  assert.match(status, /失败/);
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0], /向量化失败/);
});

test('the doc is marked indexing before its vectors are wiped', async () => {
  const harness = loadKbUi(1);
  harness.state.kbDocs = [{ ...DOC }];

  await harness.ui.reindexKbDoc(harness.state.kbDocs[0]);

  // The state write comes first: whatever fails afterwards (a batch, the final
  // save) the doc is never left claiming a vector set it no longer has.
  assert.equal(harness.log[0], 'save:indexing');
  assert.ok(harness.log.indexOf('save:indexing') < harness.log.indexOf('clear:d1'));
  // One batch landed before the failure — the partial index exists on disk, so
  // the error state is the only thing standing between it and retrieval.
  assert.equal(harness.log.filter((entry) => entry.startsWith('put')).length, 1);
});

test('a re-index that succeeds ends ready with the new model', async () => {
  const harness = loadKbUi(Number.POSITIVE_INFINITY);
  harness.state.kbDocs = [{ ...DOC }];

  await harness.ui.reindexKbDoc(harness.state.kbDocs[0]);

  const doc = harness.state.kbDocs[0];
  assert.equal(doc.status, 'ready');
  assert.equal(doc.embeddingModel, 'text-embed-3');
  assert.equal(doc.dims, 4);
  assert.match(harness.ui.kbDocStatusText(doc), /已索引 · 3 块/);
  // 3 chunks at EMBED_BATCH_SIZE 2 = two embedding calls.
  assert.equal(harness.log.filter((entry) => entry.startsWith('put')).length, 2);
  assert.match(harness.toasts[0], /索引完成/);
});

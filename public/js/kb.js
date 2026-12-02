/* HLabs knowledge-base retrieval primitives.
 *
 * Dependency-free pure functions shared by the KB upload pipeline (chunking,
 * hashing) and the per-turn retrieval step (BM25 keyword fallback, cosine
 * similarity, top-k selection). Vectors and chunk text live in IndexedDB, so
 * retrieval is orchestrated in the browser; the server only proxies
 * /embeddings calls and injects the selected blocks into the chat pipeline.
 *
 * Loaded before app.js; exposed as window.HLabsKB. All functions are pure
 * (no DOM) so tests can vm-load this file standalone.
 */
(function () {
  'use strict';

  // Shared utility lives in /js/hlabs-utils.js (loaded before kb.js).
  // Fall back to a local copy so unit tests / embedders can load kb.js alone.
  const uid =
    window.HLabsUtils?.uid ||
    function uid() {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
    };

  // ── Tuning constants (kept in one place; app.js reads them via HLabsKB) ──
  const CHUNK_TARGET_CHARS = 1000;
  const CHUNK_OVERLAP_CHARS = 150;
  const TOP_K = 6;
  const EMBED_BATCH_SIZE = 24;
  const COSINE_MIN_SCORE = 0.2;

  /**
   * Split extracted document text into retrieval chunks. Paragraphs are kept
   * whole whenever they fit the target size; oversized paragraphs are hard
   * split with overlap; a flushed chunk passes its tail to the next one so
   * sentences spanning boundaries stay findable.
   */
  function chunkText(text, options = {}) {
    const target = Math.max(100, Number(options.target) || CHUNK_TARGET_CHARS);
    const overlapValue = Number.isFinite(Number(options.overlap))
      ? Number(options.overlap)
      : CHUNK_OVERLAP_CHARS;
    const overlap = Math.min(Math.max(0, overlapValue), target - 50);
    const normalized = String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!normalized) return [];

    const paragraphs = normalized
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const hardSplit = (para) => {
      const pieces = [];
      const step = Math.max(50, target - overlap);
      for (let start = 0; start < para.length; start += step) {
        pieces.push(para.slice(start, start + target));
        if (start + target >= para.length) break;
      }
      return pieces;
    };

    const chunks = [];
    let current = '';
    const flush = () => {
      const value = current.trim();
      if (value) chunks.push(value);
    };
    for (const para of paragraphs) {
      if (para.length > target) {
        flush();
        current = '';
        for (const piece of hardSplit(para)) chunks.push(piece);
        continue;
      }
      if (!current) {
        current = para;
        continue;
      }
      if (current.length + 2 + para.length <= target) {
        current += `\n\n${para}`;
      } else {
        const tail = current.slice(Math.max(0, current.length - overlap)).trim();
        flush();
        current = tail ? `${tail}\n\n${para}` : para;
      }
    }
    flush();
    return chunks;
  }

  /**
   * Tokenize for BM25: latin/digit words lowercased, CJK runs exploded into
   * bigrams (single CJK chars kept as unigrams). Bigrams avoid relying on a
   * dictionary segmenter while keeping recall reasonable for Chinese text.
   */
  function tokenize(text) {
    const normalized = String(text ?? '').toLowerCase();
    const tokens = [];
    for (const word of normalized.match(/[a-z0-9_]+/g) || []) tokens.push(word);
    for (const run of normalized.match(/[\u3400-\u9fff]+/g) || []) {
      if (run.length === 1) {
        tokens.push(run);
        continue;
      }
      for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
    }
    return tokens;
  }

  /**
   * BM25 relevance of `query` against each document string. Returns scores
   * aligned with the input order (0 when either side tokenizes to nothing).
   */
  /**
   * Precomputed BM25 index for a fixed document list: tokenizes each document
   * exactly once and shares df/idf across queries. Retrieval paths cache this
   * per corpus so a per-turn keyword search no longer re-tokenizes every chunk.
   */
  function buildBm25Index(docs) {
    const list = Array.isArray(docs) ? docs : [];
    const docTokens = list.map((doc) => tokenize(doc));
    const docLengths = docTokens.map((tokens) => tokens.length);
    const totalLength = docLengths.reduce((sum, len) => sum + len, 0);
    const avgLength = totalLength / docTokens.length || 1;
    const df = new Map();
    const termFrequency = docTokens.map((tokens) => {
      const map = new Map();
      for (const term of tokens) map.set(term, (map.get(term) || 0) + 1);
      for (const term of map.keys()) df.set(term, (df.get(term) || 0) + 1);
      return map;
    });
    return { n: docTokens.length, docLengths, avgLength, df, termFrequency };
  }

  /** BM25 relevance of `query` against a precomputed index (see buildBm25Index). */
  function bm25ScoresFromIndex(index, query, options = {}) {
    const k1 = Number.isFinite(options.k1) ? options.k1 : 1.2;
    const b = Number.isFinite(options.b) ? options.b : 0.75;
    const n = index?.n || 0;
    const queryTokens = tokenize(query);
    // Build via .map on an index-realm array: `new Array(n).fill(0)` trips
    // cross-realm deepStrictEqual in the vm-based unit tests.
    if (!queryTokens.length || n === 0) return index.termFrequency.map(() => 0);
    const idf = (term) =>
      Math.log(1 + (n - (index.df.get(term) || 0) + 0.5) / ((index.df.get(term) || 0) + 0.5));
    return index.termFrequency.map((tf, i) => {
      const lengthNorm = k1 * (1 - b + b * (index.docLengths[i] / index.avgLength));
      let score = 0;
      for (const term of queryTokens) {
        const frequency = tf.get(term);
        if (!frequency) continue;
        score += idf(term) * ((frequency * (k1 + 1)) / (frequency + lengthNorm));
      }
      return score;
    });
  }

  function bm25Scores(query, docs, options = {}) {
    const list = Array.isArray(docs) ? docs : [];
    return bm25ScoresFromIndex(buildBm25Index(list), query, options);
  }

  /** Cosine similarity of two equal-length numeric vectors (0 on mismatch). */
  function cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    if (!normA || !normB) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * Keep the top-k highest scoring candidates. `minScore` drops weak matches
   * (used with the COSINE_MIN_SCORE threshold; BM25 passes 0).
   */
  function selectTopK(candidates, k, minScore = 0) {
    return (Array.isArray(candidates) ? candidates : [])
      .filter((c) => c && Number.isFinite(c.score) && c.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, Number(k) || 0));
  }

  /** SHA-256 hex of an ArrayBuffer/Blob/typed array — upload dedupe key. */
  async function sha256Hex(source) {
    let buffer = source;
    if (globalThis.Blob && source instanceof Blob) buffer = await source.arrayBuffer();
    if (ArrayBuffer.isView(buffer))
      buffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }

  /** Per-document share of the budget when several docs compete for it. */
  const MIN_FULL_CONTEXT_SHARE_CHARS = 2_000;

  /**
   * The server's retrieval caps (mirrored from `src/utils/validation.ts`).
   *
   * A request whose blocks exceed any of them is answered 400 and the WHOLE
   * turn fails, so the client must never build one: without these the "full
   * text" mode 400s on any conversation with 13+ documents, one document over
   * 60 000 characters, or 120 000 characters in total.
   */
  const MAX_RETRIEVED_BLOCKS = 12;
  const MAX_RETRIEVED_BLOCK_CHARS = 60_000;
  const MAX_TOTAL_RETRIEVED_CHARS = 120_000;

  /**
   * Whole-document injection ("全文注入") as an alternative to top-k retrieval.
   *
   * Retrieval is lossy by construction: it returns the chunks that SCORE well,
   * and when scoring is wrong the model simply never sees the passage that
   * answers the question. Full-context mode trades that failure mode for the
   * opposite one — the answer is certain to be present, at the cost of spending
   * the budget on a whole document.
   *
   * Documents share the budget equally, and each is truncated from its END when
   * it does not fit: the beginning of a document (title, summary, setup) is what
   * a reader needs first. Truncation is REPORTED (`truncatedDocs`) rather than
   * silent, because a prompt claiming "full text" while holding half of it is
   * exactly the misleading state this mode exists to avoid.
   *
   * @param {Array<{doc: object, chunks: Array<{ord: number, text: string}>}>} entries
   * @param {number} budgetChars total characters to spend
   */
  function selectFullContextBlocks(entries, budgetChars) {
    const list = (Array.isArray(entries) ? entries : []).filter(
      (entry) => entry && entry.doc && Array.isArray(entry.chunks) && entry.chunks.length
    );
    const empty = { blocks: [], refs: [], truncatedDocs: 0, omittedDocs: [], injectedChars: 0 };
    const budget = Math.floor(Number(budgetChars));
    if (!list.length || !Number.isFinite(budget) || budget <= 0) return empty;

    // Equal shares, but never below the floor: with many small docs an equal
    // split would waste budget that the remaining docs could have used.
    const share = Math.max(MIN_FULL_CONTEXT_SHARE_CHARS, Math.floor(budget / list.length));

    const blocks = [];
    const refs = [];
    let truncatedDocs = 0;
    let injectedChars = 0;

    for (const entry of list) {
      const text = entry.chunks
        .slice()
        .sort((a, b) => (Number(a?.ord) || 0) - (Number(b?.ord) || 0))
        .map((chunk) => String(chunk?.text || ''))
        .join('\n\n');
      if (!text) continue;
      // The server's caps bind before the budget does: a request that breaks one
      // is refused outright. `continue` (not `break`) lets a later, smaller
      // document still take the room this one could not use.
      if (blocks.length >= MAX_RETRIEVED_BLOCKS) continue;
      const room = Math.min(
        Math.max(0, budget - injectedChars),
        MAX_RETRIEVED_BLOCK_CHARS,
        MAX_TOTAL_RETRIEVED_CHARS - injectedChars
      );
      if (room <= 0) continue;
      const take = Math.min(share, room, text.length);
      const content = text.slice(0, take);
      if (take < text.length) truncatedDocs += 1;
      injectedChars += content.length;

      blocks.push({
        source: entry.doc.name,
        // Whole documents have no chunk ordinal; the field is omitted rather
        // than set to 0, which would claim "chunk 1 of 1" for a truncated doc.
        content,
      });
      refs.push({
        docId: entry.doc.id,
        name: entry.doc.name,
        ord: null,
        method: 'full',
        truncated: take < text.length,
        chars: content.length,
      });
    }

    // Documents that got no room at all — neither injected nor truncated.
    // Reported so the UI can say so: a "全文" turn that silently holds half the
    // mounted documents is exactly the misleading state this mode exists to
    // avoid.
    const injectedIds = new Set(refs.map((ref) => ref.docId));
    const omittedDocs = list
      .filter((entry) => !injectedIds.has(entry.doc.id))
      .map((entry) => ({ docId: entry.doc.id, name: entry.doc.name }));

    return { blocks, refs, truncatedDocs, omittedDocs, injectedChars };
  }

  window.HLabsKB = {
    CHUNK_TARGET_CHARS,
    CHUNK_OVERLAP_CHARS,
    TOP_K,
    EMBED_BATCH_SIZE,
    COSINE_MIN_SCORE,
    MIN_FULL_CONTEXT_SHARE_CHARS,
    MAX_RETRIEVED_BLOCKS,
    MAX_RETRIEVED_BLOCK_CHARS,
    MAX_TOTAL_RETRIEVED_CHARS,
    uid,
    chunkText,
    tokenize,
    buildBm25Index,
    bm25ScoresFromIndex,
    bm25Scores,
    cosineSimilarity,
    selectTopK,
    selectFullContextBlocks,
    sha256Hex,
  };
})();

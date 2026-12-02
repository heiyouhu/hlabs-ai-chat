/* HLabs Knowledge-base UI — extracted from app.js (WP3 渐进拆分).
 * app.js 闭包成员（state/dom/t/showToast 等）经 init() 桥接为模块级 let 绑定，
 * 迁移的函数体保持逐字不变。加载顺序：kb.js → kb-ui.js → storage.js → app.js。
 * 跨模块约定：app.js 侧保留同名薄委托调用；本模块仅通过桥接上下文触达 UI。 */
(function () {
  'use strict';

  let state;
  let t;
  let showToast;
  let markDirty;
  let persist;
  let getConv;
  let escapeHtml;
  let escapeAttr;
  let authHeaders;
  /** Opens the settings modal on a named panel (the page's 索引设置 button). */
  let openSettings;

  function init(bridge) {
    ({
      state,
      t,
      showToast,
      markDirty,
      persist,
      getConv,
      escapeHtml,
      escapeAttr,
      authHeaders,
      openSettings,
    } = bridge);
  }

  const KB_MAX_FILE_BYTES = 30 * 1024 * 1024;
  const KB_MAX_DOC_TEXT_CHARS = 2_000_000;
  const KB_MAX_CHUNKS_PER_DOC = 3000;
  const KB_ACCEPT = /\.(pdf|docx|txt|md|markdown)$/i;
  // docId → { doc, chunks, vectorById }; invalidated on delete / re-index.
  const kbCache = new Map();
  let kbToastLastAt = 0;

  function kbToastOnce(message) {
    const now = Date.now();
    if (now - kbToastLastAt < 8000) return;
    kbToastLastAt = now;
    showToast(message);
  }

  /** Effective embedding credentials for retrieval/indexing, or null. */
  function resolveKbEmbeddingCreds() {
    const cfg = state.kbEmbedding;
    if (!cfg || !cfg.providerId || !cfg.model) return null;
    const provider = (state.modelSettings.customProviders || []).find(
      (p) => p.id === cfg.providerId
    );
    if (!provider || !provider.baseUrl) return null;
    return { baseUrl: provider.baseUrl, apiKey: provider.apiKey || '', model: cfg.model };
  }

  /** kbCache LRU cap: chunk text + vectors live in memory while cached. */
  const KB_CACHE_MAX = 20;
  /**
   * Byte cap for the same cache.
   *
   * The document count alone does not bound memory: one entry holds every
   * chunk's text AND its Float32Array embedding, so 20 large PDFs is potentially
   * hundreds of megabytes resident on a machine that is also running the model
   * client. Nothing measured this before, which is why the worst case was
   * unknown rather than merely large.
   */
  const KB_CACHE_MAX_BYTES = 64 * 1024 * 1024;

  /** Approximate resident size of one cache entry, in bytes. */
  function kbEntryBytes(entry) {
    let bytes = 0;
    for (const chunk of entry?.chunks || []) {
      // JS strings are ~2 bytes per UTF-16 code unit. This is an estimate; it
      // only needs to be good enough to bound the cache.
      bytes += (chunk?.text?.length || 0) * 2;
    }
    if (entry?.vectorById) {
      for (const vector of entry.vectorById.values()) {
        const length = vector?.length || vector?.byteLength / 4 || 0;
        bytes += length * 4; // Float32Array
      }
    }
    return bytes;
  }

  let kbCacheBytes = 0;

  function setKbCache(docId, entry) {
    // delete+set keeps Map insertion order == recency order for the LRU scan.
    const previous = kbCache.get(docId);
    if (previous) kbCacheBytes -= kbEntryBytes(previous);
    kbCache.delete(docId);
    kbCache.set(docId, entry);
    kbCacheBytes += kbEntryBytes(entry);

    // The policy itself (document cap AND byte cap, never evicting the newest
    // entry) lives in the tested HLabsUtils.planCacheEviction.
    const plan = window.HLabsUtils.planCacheEviction(
      Array.from(kbCache, ([id, cached]) => ({ id, bytes: kbEntryBytes(cached) })),
      { maxEntries: KB_CACHE_MAX, maxBytes: KB_CACHE_MAX_BYTES, newestId: docId }
    );
    for (const id of plan) {
      kbCacheBytes -= kbEntryBytes(kbCache.get(id));
      kbCache.delete(id);
    }
    if (kbCacheBytes < 0) kbCacheBytes = 0;
  }

  /** Keep the byte accounting honest when entries leave outside setKbCache. */
  function dropKbCache(docId) {
    const existing = kbCache.get(docId);
    if (existing) kbCacheBytes -= kbEntryBytes(existing);
    kbCache.delete(docId);
    if (kbCacheBytes < 0) kbCacheBytes = 0;
  }

  function clearKbCache() {
    kbCache.clear();
    kbCacheBytes = 0;
  }

  // Combined BM25 index for the currently mounted docs (tokenize once per
  // corpus, reuse across turns). Invalidated with any per-doc cache drop.
  let bm25Cache = { key: null, index: null, flat: null };

  function getBm25Index(entries) {
    const key = entries.map((entry) => entry.doc.id).join('|');
    if (bm25Cache.key === key && bm25Cache.index) return bm25Cache;
    const flat = [];
    for (const entry of entries)
      for (const chunk of entry.chunks) flat.push({ chunk, doc: entry.doc });
    const index = window.HLabsKB.buildBm25Index(flat.map((item) => item.chunk.text));
    bm25Cache = { key, index, flat };
    return bm25Cache;
  }

  function invalidateKbCache(docId) {
    if (docId) dropKbCache(docId);
    else clearKbCache();
    bm25Cache = { key: null, index: null, flat: null };
  }

  async function ensureKbEntry(docId, { withVectors = false } = {}) {
    const doc = state.kbDocs.find((d) => d.id === docId);
    if (!doc) {
      dropKbCache(docId);
      return null;
    }
    const cached = kbCache.get(docId);
    if (cached && cached.chunks && (!withVectors || cached.vectorById)) return cached;
    const chunks = await window.HLabsStorage.listKbChunksByDoc(docId);
    let vectorById = null;
    if (withVectors) {
      const vectors = await window.HLabsStorage.listKbVectorsByDoc(chunks.map((c) => c.id));
      vectorById = new Map(vectors.map((v) => [v.id, v.vector]));
    }
    const entry = { doc, chunks, vectorById };
    setKbCache(docId, entry);
    return entry;
  }

  /** POST /api/embeddings for a batch of texts; throws on any failure. */
  async function kbEmbedRequest(texts, creds) {
    const response = await fetch('/api/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ ...creds, input: texts }),
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const data = await response.json();
        if (data?.error) message = String(data.error);
      } catch {
        /* keep the HTTP status message */
      }
      throw new Error(message);
    }
    const data = await response.json();
    const vectors = Array.isArray(data?.embeddings) ? data.embeddings : [];
    if (vectors.length !== texts.length) throw new Error(t('app.kbEmbedShapeError'));
    return vectors;
  }

  /**
   * Per-turn context over the mounted docs.
   *
   * Default mode is top-k retrieval: vector path when every doc was embedded
   * with the currently configured model, BM25 keyword fallback otherwise
   * (unconfigured / mismatch / embedding failure). `mode === 'full'` skips
   * scoring entirely and injects whole documents instead (see
   * HLabsKB.selectFullContextBlocks) — the "检索质量差" escape hatch: when the
   * user knows the answer is in the document, ranking it is the risk, not the
   * feature. Never throws — context problems must not block the send.
   */
  async function retrieveForSend(query, mountedDocIds, options = {}) {
    const kb = window.HLabsKB;
    const empty = { blocks: [], refs: [] };
    const text = String(query || '').trim();
    const ids = (mountedDocIds || []).filter(Boolean);
    if (!text || ids.length === 0 || !kb) return empty;

    const entries = [];
    for (const id of ids) {
      const entry = await ensureKbEntry(id, { withVectors: options.mode !== 'full' });
      if (entry && entry.chunks.length) entries.push(entry);
    }
    if (entries.length === 0) return empty;

    const creds = resolveKbEmbeddingCreds();
    const configuredModel = creds?.model || '';

    // Full-context mode: no scoring, no embedding call — the whole document goes
    // in, truncated to its share of the caller's budget.
    if (options.mode === 'full') {
      const full = kb.selectFullContextBlocks(entries, options.budgetChars);
      return {
        blocks: full.blocks,
        refs: full.refs,
        mode: 'full',
        truncatedDocs: full.truncatedDocs,
        // Documents the caps/budget left out entirely: the caller surfaces them
        // so "全文" never claims more than it sent.
        omittedDocs: full.omittedDocs,
      };
    }

    const canVector =
      Boolean(creds) &&
      entries.every(
        (entry) => entry.doc.embeddingModel && entry.doc.embeddingModel === configuredModel
      );

    let candidates = [];
    if (canVector) {
      try {
        const [queryVector] = await kbEmbedRequest([text.slice(0, 6000)], creds);
        for (const entry of entries) {
          for (const chunk of entry.chunks) {
            const vector = entry.vectorById.get(chunk.id);
            if (!vector) continue;
            candidates.push({
              score: kb.cosineSimilarity(queryVector, vector),
              chunk,
              doc: entry.doc,
              method: 'vector',
            });
          }
        }
        candidates = kb.selectTopK(candidates, kb.TOP_K, kb.COSINE_MIN_SCORE);
      } catch {
        kbToastOnce(t('app.kbRetrievalEmbedFailed'));
        candidates = [];
      }
    } else if (creds) {
      kbToastOnce(t('app.kbRetrievalMismatch'));
    }
    if (candidates.length === 0) {
      const cachedBm25 = getBm25Index(entries);
      const scores = kb.bm25ScoresFromIndex(cachedBm25.index, text);
      // BM25 没有天然下限：0 分意味着与问题毫无词面重叠，注入只浪费
      // 上下文并污染「检索依据」，因此这里只保留命中的块。
      candidates = kb.selectTopK(
        cachedBm25.flat
          .map((item, i) => ({
            score: scores[i],
            chunk: item.chunk,
            doc: item.doc,
            method: 'bm25',
          }))
          .filter((item) => item.score > 0),
        kb.TOP_K,
        0
      );
    }
    const round = (value) => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : undefined);
    return {
      blocks: candidates.map((item) => ({
        source: item.doc.name,
        ord: item.chunk.ord,
        content: item.chunk.text,
        score: round(item.score),
      })),
      refs: candidates.map((item) => ({
        docId: item.doc.id,
        name: item.doc.name,
        ord: item.chunk.ord,
        score: round(item.score),
        method: item.method,
      })),
    };
  }

  /** Inject a vendor script on first use (CSP allows same-origin only). */
  function ensureScriptLoaded(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') {
          resolve();
          return;
        }
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error(t('app.kbLibLoadFailed'))), {
          once: true,
        });
        return;
      }
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.addEventListener(
        'load',
        () => {
          script.dataset.loaded = '1';
          resolve();
        },
        { once: true }
      );
      script.addEventListener('error', () => reject(new Error(t('app.kbLibLoadFailed'))), {
        once: true,
      });
      document.head.appendChild(script);
    });
  }

  /** Client-side text extraction: pdf.js → mammoth → plain file.text(). */
  async function extractKbText(file) {
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
      await ensureScriptLoaded('/vendor/pdf.min.js?v=1');
      const lib = window.pdfjsLib;
      if (!lib) throw new Error(t('app.kbLibLoadFailed'));
      lib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js?v=1';
      const data = new Uint8Array(await file.arrayBuffer());
      // pdf.js 3.11.174 is in CVE-2024-4367's range (fixed in 4.2.67). The CSP
      // (`script-src 'self'`, no 'unsafe-eval') already blocks the eval primitive
      // the attack needs; this flag is the second lock and costs nothing.
      //
      // cMapUrl / standardFontDataUrl matter for CJK: a PDF whose fonts are not
      // embedded carries an Adobe CMap reference instead, and without the cmaps
      // directory every glyph extracts as a blank/tofu box. For a Chinese-first
      // product that made whole documents unsearchable.
      const pdf = await lib.getDocument({
        data,
        isEvalSupported: false,
        cMapUrl: '/vendor/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/vendor/standard_fonts/',
      }).promise;
      const parts = [];
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        parts.push(content.items.map((item) => item.str || '').join(' '));
      }
      try {
        await pdf.destroy();
      } catch {
        /* ignore */
      }
      return parts.join('\n\n');
    }
    if (/\.docx$/i.test(file.name) || /wordprocessingml/i.test(file.type || '')) {
      await ensureScriptLoaded('/vendor/mammoth.browser.min.js?v=2');
      if (!window.mammoth) throw new Error(t('app.kbLibLoadFailed'));
      const result = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      return result?.value || '';
    }
    return file.text();
  }

  function kbDocStatusText(doc) {
    if (doc.status === 'indexing') return t('app.kbStatusIndexing', { p: '…' });
    if (doc.status === 'error')
      return `${t('app.kbStatusError')}${
        doc.error === 'indexing interrupted'
          ? ': ' + t('app.kbInterrupted')
          : doc.error
            ? ': ' + doc.error
            : ''
      }`;
    const creds = resolveKbEmbeddingCreds();
    if (!doc.embeddingModel) return t('app.kbStatusNoVector');
    if (creds && creds.model !== doc.embeddingModel) return t('app.kbStatusStale');
    return t('app.kbStatusReady', { n: doc.chunkCount });
  }

  function setKbProgress(docId, done, total) {
    const el = document.querySelector(`[data-kb-progress="${docId}"]`);
    if (el) el.textContent = t('app.kbStatusIndexing', { p: `${done}/${total}` });
  }

  function replaceKbDocInState(updated) {
    state.kbDocs = state.kbDocs.map((d) => (d.id === updated.id ? updated : d));
  }

  /** Embed stored chunks in batches, persisting vectors as they land. */
  async function embedKbDoc(doc, records, creds) {
    const kb = window.HLabsKB;
    // 状态先于数据:清向量前先把文档标成 indexing 并清空 embeddingModel,
    // 于是检索立刻退回 BM25——半成品向量集绝不会被当成"已就绪"。
    const marking = await window.HLabsStorage.saveKbDoc({
      ...doc,
      status: 'indexing',
      embeddingModel: '',
      dims: 0,
      error: '',
    });
    replaceKbDocInState(marking);
    invalidateKbCache(marking.id);
    refreshKnowledgeUi();
    try {
      // A failed re-embed must not leave old-model vectors interleaved with new
      // ones (cosine only checks dims) — wipe first, rebuild as batches land.
      await window.HLabsStorage.clearKbVectorsByDoc(marking.id);
      let dims = 0;
      for (let i = 0; i < records.length; i += kb.EMBED_BATCH_SIZE) {
        const batch = records.slice(i, i + kb.EMBED_BATCH_SIZE);
        const vectors = await kbEmbedRequest(
          batch.map((record) => record.text),
          creds
        );
        await window.HLabsStorage.putKbVectors(
          batch.map((record, j) => ({ id: record.id, vector: Float32Array.from(vectors[j] || []) }))
        );
        if (!dims) dims = vectors[0]?.length ?? 0;
        setKbProgress(marking.id, Math.min(i + batch.length, records.length), records.length);
      }
      const updated = await window.HLabsStorage.saveKbDoc({
        ...marking,
        status: 'ready',
        embeddingModel: creds.model,
        dims,
        error: '',
      });
      replaceKbDocInState(updated);
      invalidateKbCache(updated.id);
      refreshKnowledgeUi();
      return updated;
    } catch (err) {
      // 失败停在 error(文本块仍在,BM25 不受影响):文档必须说出来,
      // 而不是带着前几批向量继续显示"已就绪"。
      const message = err instanceof Error ? err.message : String(err);
      const failed = await window.HLabsStorage.saveKbDoc({
        ...marking,
        status: 'error',
        error: message,
      });
      replaceKbDocInState(failed);
      invalidateKbCache(failed.id);
      refreshKnowledgeUi();
      throw err;
    }
  }

  /**
   * Full ingest pipeline for one file: parse → chunk → store → embed.
   * Embedding failures keep the text chunks (BM25 still works) but leave the
   * doc in error, so a half-built vector set is never presented as ready;
   * parse failures mark the doc as error. Returns the stored doc, or null when
   * rejected up front (format/size/duplicate).
   */
  async function processKbFile(file) {
    const kb = window.HLabsKB;
    if (!kb) return null;
    if (!KB_ACCEPT.test(file.name)) {
      showToast(t('app.kbUnsupported', { name: file.name }));
      return null;
    }
    if (file.size > KB_MAX_FILE_BYTES) {
      showToast(t('app.kbFileTooLarge', { name: file.name }));
      return null;
    }
    let hash = '';
    try {
      hash = await kb.sha256Hex(file);
    } catch {
      /* dedupe is best-effort */
    }
    if (hash) {
      const existing = state.kbDocs.find((d) => d.hash === hash);
      if (existing && existing.status !== 'error') {
        showToast(t('app.kbDuplicate', { name: existing.name }));
        return existing;
      }
      if (existing && existing.status === 'error') {
        // 上次解析失败的同一文件：自动移除旧记录，走完整重建，无需先手动删除。
        await window.HLabsStorage.deleteKbDoc(existing.id);
        state.kbDocs = state.kbDocs.filter((d) => d.id !== existing.id);
        invalidateKbCache(existing.id);
      }
    }
    let doc = await window.HLabsStorage.saveKbDoc({
      name: file.name,
      mimeType:
        file.type ||
        (/\.pdf$/i.test(file.name)
          ? 'application/pdf'
          : /\.docx$/i.test(file.name)
            ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            : 'text/plain'),
      size: file.size,
      hash,
      status: 'indexing',
    });
    state.kbDocs = [doc, ...state.kbDocs.filter((d) => d.id !== doc.id)];
    refreshKnowledgeUi();
    try {
      let text = await extractKbText(file);
      if (!text.trim()) throw new Error(t('app.kbNoText'));
      if (text.length > KB_MAX_DOC_TEXT_CHARS) {
        text = text.slice(0, KB_MAX_DOC_TEXT_CHARS);
        showToast(t('app.kbTextTruncated', { name: file.name }));
      }
      const chunks = kb.chunkText(text).slice(0, KB_MAX_CHUNKS_PER_DOC);
      const records = await window.HLabsStorage.replaceKbChunks(
        doc.id,
        chunks.map((chunk) => chunk)
      );
      doc = await window.HLabsStorage.saveKbDoc({
        ...doc,
        status: 'ready',
        error: '',
        chunkCount: records.length,
        textChars: text.length,
      });
      replaceKbDocInState(doc);
      refreshKnowledgeUi();
      const creds = resolveKbEmbeddingCreds();
      let embedFailed = false;
      if (creds) {
        try {
          await embedKbDoc(doc, records, creds);
        } catch (err) {
          // 失败后再报"索引完成"会自相矛盾:嵌入失败只保留文本块。
          embedFailed = true;
          showToast(
            t('app.kbEmbedFailed', { msg: err instanceof Error ? err.message : String(err) })
          );
        }
      }
      if (!embedFailed) showToast(t('app.kbIndexDone', { n: records.length }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      doc = await window.HLabsStorage.saveKbDoc({ ...doc, status: 'error', error: message });
      replaceKbDocInState(doc);
      showToast(t('app.kbParseFailed', { msg: message }));
    }
    invalidateKbCache(doc.id);
    refreshKnowledgeUi();
    return doc;
  }

  /** Re-embed an existing doc's chunks with the currently configured model. */
  async function reindexKbDoc(doc) {
    const creds = resolveKbEmbeddingCreds();
    if (!creds) {
      showToast(t('app.kbNeedEmbedding'));
      return;
    }
    try {
      const chunks = await window.HLabsStorage.listKbChunksByDoc(doc.id);
      if (!chunks.length) {
        showToast(t('app.kbReindexNoChunks'));
        return;
      }
      await embedKbDoc(doc, chunks, creds);
      showToast(t('app.kbIndexDone', { n: chunks.length }));
    } catch (err) {
      showToast(t('app.kbEmbedFailed', { msg: err instanceof Error ? err.message : String(err) }));
    }
  }

  function toggleKbMount(conv, docId, mount) {
    if (!conv || !docId) return;
    const current = new Set(conv.mountedDocIds || []);
    if (mount) current.add(docId);
    else current.delete(docId);
    conv.mountedDocIds = [...current];
    markDirty(conv);
    persist();
    refreshKnowledgeUi();
  }

  // ── Mount picker (composer 📚 button) ──

  // ── Settings → 知识库 tab ──

  function renderKnowledge() {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    const providerSelect = modal.querySelector('#kb-embed-provider');
    const modelInput = modal.querySelector('#kb-embed-model');
    if (providerSelect) {
      const providers = state.modelSettings.customProviders || [];
      providerSelect.innerHTML =
        `<option value="">${escapeHtml(t('app.kbEmbedNone'))}</option>` +
        providers
          .map((p) => `<option value="${escapeAttr(p.id)}">${escapeHtml(p.name || p.id)}</option>`)
          .join('');
      providerSelect.value = state.kbEmbedding?.providerId || '';
      modelInput.value = state.kbEmbedding?.model || '';
    }
    // Documents are managed in the drawer now; the settings panel only owns the
    // embedding model, so keep the sidebar count current instead.
    updateKbCount();
  }

  // ── Knowledge library page (sidebar 知识库 → main area) ──

  /** Which documents the table lists: the current project's, or all of them. */
  let kbFilter = 'project';
  /** List vs grid density. */
  let kbDensity = 'list';
  /** Free-text filter over document names. */
  let kbQuery = '';

  function activeProject() {
    return (state.projects || []).find((project) => project.id === state.activeProjectId) || null;
  }

  function kbViewEl() {
    return document.getElementById('kb-view');
  }

  /** True while the library page owns the main area. */
  function kbPageOpen() {
    const view = kbViewEl();
    return Boolean(view && !view.hidden);
  }

  /**
   * The project's documents that still exist.
   *
   * Deleting a document does not rewrite every project record that bound it
   * (the binding is pruned lazily at send time, against the same available set
   * used here), so the raw `kbDocIds` can name rows that are gone. Counting or
   * listing those would show a document the user already deleted — the sidebar
   * badge claimed "1" on an empty library until this filtered the two sets.
   */
  function projectDocIds() {
    const bound = window.HLabsProject.cleanDocIds(activeProject()?.kbDocIds || []);
    const live = new Set((state.kbDocs || []).map((doc) => doc.id));
    return bound.filter((id) => live.has(id));
  }

  /** Sidebar badge: how many documents the current project carries. */
  function updateKbCount() {
    const badge = document.getElementById('kb-count');
    if (!badge) return;
    const count = projectDocIds().length;
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }

  function renderKbFilter() {
    const box = document.getElementById('kb-filter');
    if (!box) return;
    const project = activeProject();
    const chips = [
      { id: 'project', label: t('app.kbTabProject') },
      { id: 'all', label: t('app.kbTabAll') },
    ];
    box.innerHTML = '';
    for (const chip of chips) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `kb-filter-chip${chip.id === kbFilter ? ' active' : ''}`;
      button.textContent = chip.label;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', chip.id === kbFilter ? 'true' : 'false');
      // The project scope is meaningless without a project — all but the default
      // one can be deleted, and the default always exists.
      button.disabled = chip.id === 'project' && !project;
      button.addEventListener('click', () => {
        kbFilter = chip.id;
        renderKbDocList();
      });
      box.appendChild(button);
    }
  }

  function renderKbDensity() {
    for (const button of document.querySelectorAll('#kb-density .kb-density-btn')) {
      button.setAttribute('aria-pressed', button.dataset.density === kbDensity ? 'true' : 'false');
    }
    const list = document.getElementById('kb-doc-list');
    list?.classList.toggle('is-grid', kbDensity === 'grid');
  }

  /** Rows to show: scope → name search → newest first. */
  function visibleDocs() {
    const memberIds = new Set(projectDocIds());
    const query = kbQuery.trim().toLowerCase();
    const scoped =
      kbFilter === 'all' ? state.kbDocs : state.kbDocs.filter((doc) => memberIds.has(doc.id));
    const matched = query
      ? scoped.filter((doc) =>
          String(doc.name || '')
            .toLowerCase()
            .includes(query)
        )
      : scoped;
    return [...matched].sort(
      (a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)
    );
  }

  /** Short type label for the row (PDF / DOCX / TXT / MD), from the file name. */
  function kbDocType(doc) {
    const match = /\.([a-z0-9]+)$/i.exec(String(doc.name || ''));
    return match ? match[1].toUpperCase() : '';
  }

  /**
   * Table cell for 状态: size + a SHORT index state.
   *
   * `kbDocStatusText` is written for the old settings list, where it had a whole
   * row to explain itself ("未向量化（仅关键词检索）"). In a 170px column that
   * truncates to "未向量化（仅关键…", which reads as a broken layout, so the
   * explanation moves to the cell's title and the cell keeps the verdict.
   */
  function kbDocStatusLine(doc) {
    if (doc.status !== 'ready') return kbDocStatusText(doc);
    const size = window.HLabsUtils.readableBytes(doc.size);
    if (!doc.embeddingModel) return `${size} · ${t('app.kbStatusNoVectorShort')}`;
    const configured = state.kbEmbedding?.model || '';
    if (configured && doc.embeddingModel !== configured) {
      return `${size} · ${t('app.kbStatusStaleShort')}`;
    }
    return `${size} · ${t('app.kbStatusReady', { n: doc.chunkCount || 0 })}`;
  }

  function renderKbDocList() {
    const list = document.getElementById('kb-doc-list');
    if (!list) return;
    renderKbFilter();
    renderKbDensity();
    updateKbCount();
    list.innerHTML = '';

    const total = state.kbDocs.length;
    const docs = visibleDocs();
    if (!docs.length) {
      const message = !total
        ? `${t('app.kbEmpty')} ${t('app.kbEmptyHint')}`
        : kbQuery.trim()
          ? t('app.kbNoMatch')
          : t('app.kbFilterEmpty');
      list.innerHTML = `<div class="memory-empty">${escapeHtml(message)}</div>`;
      return;
    }

    const memberIds = new Set(projectDocIds());
    const conv = getConv();
    for (const doc of docs) {
      const row = document.createElement('div');
      row.className = 'kb-doc-row';

      const info = document.createElement('div');
      info.className = 'kb-doc-info';
      const heading = document.createElement('strong');
      const type = document.createElement('span');
      type.className = 'kb-doc-type';
      type.textContent = kbDocType(doc);
      heading.append(type, document.createTextNode(doc.name));
      info.appendChild(heading);

      const status = document.createElement('span');
      status.className = 'kb-doc-status';
      status.setAttribute('data-kb-progress', doc.id);
      status.textContent = kbDocStatusLine(doc);
      // The full explanation the table cell shortens away.
      status.title = kbDocStatusText(doc);

      const activity = document.createElement('span');
      activity.className = 'kb-doc-activity';
      activity.textContent = t('app.kbModifiedAgo', {
        when: window.HLabsUtils.relativeTime(doc.updatedAt || doc.createdAt),
      });

      const actions = document.createElement('div');
      actions.className = 'kb-doc-actions';

      const member = memberIds.has(doc.id);
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = `kb-doc-membership${member ? ' on' : ''}`;
      toggle.title = t('app.kbInProjectToggle');
      toggle.setAttribute('aria-pressed', member ? 'true' : 'false');
      toggle.textContent = member ? `✓ ${t('app.kbInProject')}` : `+ ${t('app.kbInProject')}`;
      toggle.addEventListener('click', () => {
        void toggleKbProject(doc.id, !member);
      });
      actions.appendChild(toggle);

      if ((doc.status === 'ready' || doc.status === 'error') && doc.chunkCount > 0) {
        const reembed = document.createElement('button');
        reembed.type = 'button';
        reembed.textContent = t('app.kbReindex');
        reembed.addEventListener('click', () => reindexKbDoc(doc));
        actions.appendChild(reembed);
      }
      if (conv) {
        const isMounted = Boolean(conv.mountedDocIds?.includes(doc.id));
        const mountBtn = document.createElement('button');
        mountBtn.type = 'button';
        mountBtn.textContent = isMounted ? t('app.kbUnmount') : t('app.kbMountToConv');
        // 解析失败/无内容块挂不上任何检索结果，禁用避免误导
        mountBtn.disabled = doc.status !== 'ready' || !(doc.chunkCount > 0);
        mountBtn.addEventListener('click', () => toggleKbMount(getConv(), doc.id, !isMounted));
        actions.appendChild(mountBtn);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = t('app.kbDelete');
      del.addEventListener('click', async () => {
        if (!window.confirm(t('app.kbConfirmDelete', { name: doc.name }))) return;
        await window.HLabsStorage.deleteKbDoc(doc.id);
        state.kbDocs = state.kbDocs.filter((d) => d.id !== doc.id);
        invalidateKbCache(doc.id);
        // 惰性清理：内存中先移除引用；其余会话在检索时按 kbDocs 过滤兜底
        for (const c of state.conversations) {
          if (Array.isArray(c.mountedDocIds) && c.mountedDocIds.includes(doc.id)) {
            c.mountedDocIds = c.mountedDocIds.filter((id) => id !== doc.id);
            if (c.id === state.activeId) markDirty(c);
          }
        }
        persist();
        showToast(t('app.kbDocDeleted'));
        renderKbDocList();
      });
      actions.appendChild(del);

      row.append(info, status, activity, actions);
      list.appendChild(row);
    }
  }

  /**
   * Add/remove one document on the active project (the row's 本项目 toggle).
   *
   * The binding used to live in 设置 → 项目 as a checkbox list over every
   * document; it moved here so the project's document set is edited where it is
   * read. `state.projects` is updated from the stored record so switching
   * projects and back does not resurrect the old list.
   */
  async function toggleKbProject(docId, inProject) {
    const project = activeProject();
    if (!project || !docId) return;
    const kbDocIds = window.HLabsProject.toggleDocId(project.kbDocIds || [], docId, inProject);
    const saved = await window.HLabsStorage.saveProject({ ...project, kbDocIds });
    const index = (state.projects || []).findIndex((entry) => entry.id === saved.id);
    if (index >= 0) state.projects[index] = saved;
    showToast(t('app.kbProjectUpdated'));
    renderKbDocList();
  }

  /** Update the badge and, when it owns the main area, the table. */
  function refreshKnowledgeUi() {
    updateKbCount();
    if (kbPageOpen()) renderKbDocList();
  }

  /**
   * Wire the library page's own chrome once: upload, search, density, settings
   * jump, and file drag-and-drop. Idempotent.
   */
  function initKbPage() {
    const view = kbViewEl();
    if (!view || view.dataset.kbWired === '1') return;
    view.dataset.kbWired = '1';

    const uploadInput = document.getElementById('kb-upload-input');
    document.getElementById('kb-upload')?.addEventListener('click', () => uploadInput?.click());
    uploadInput?.addEventListener('change', async (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      for (const file of files) await processKbFile(file);
    });

    const search = document.getElementById('kb-search-input');
    search?.addEventListener('input', () => {
      kbQuery = search.value;
      renderKbDocList();
    });

    for (const button of document.querySelectorAll('#kb-density .kb-density-btn')) {
      button.addEventListener('click', () => {
        kbDensity = button.dataset.density === 'grid' ? 'grid' : 'list';
        renderKbDocList();
      });
    }

    document.getElementById('kb-settings-btn')?.addEventListener('click', () => {
      openSettings?.('knowledge');
    });

    const dropzone = document.getElementById('kb-dropzone');
    const showDropzone = (visible) => {
      if (dropzone) {
        dropzone.textContent = t('app.kbDropHint');
        dropzone.hidden = !visible;
      }
    };
    view.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      showDropzone(true);
    });
    view.addEventListener('dragleave', (event) => {
      if (event.target === view) showDropzone(false);
    });
    view.addEventListener('drop', async (event) => {
      const files = [...(event.dataTransfer?.files || [])];
      if (!files.length) return;
      event.preventDefault();
      showDropzone(false);
      for (const file of files) await processKbFile(file);
    });
  }

  /**「检索依据」collapsible shown under assistant replies (stream + history).
   *  `trimmed` is the server's `{truncated, dropped}` budget-trim report: the
   *  note keeps the fold from presenting documents as cited that the model
   *  never saw. */
  function buildKbRefsElement(refs, trimmed) {
    const details = document.createElement('details');
    details.className = 'thinking-block kb-refs';
    details.innerHTML = `
      <summary>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
        <span class="thinking-label">${window.HLabsUtils.t('app.kbSources')}</span>
        <span class="thinking-toggle">▼</span>
      </summary>
      <div class="thinking-content kb-refs-content"></div>`;
    const body = details.querySelector('.kb-refs-content');
    for (const ref of refs) {
      const row = document.createElement('div');
      row.className = 'kb-ref-row';
      const parts = [ref.name || '?'];
      if (ref.method === 'full') {
        // A whole document has no chunk number; say so, and say when it did not
        // all fit — presenting a truncated document as "全文" would be the one
        // misleading label this mode must never show.
        parts.push(window.HLabsUtils.t('app.kbRefFull'));
        if (ref.truncated) parts.push(window.HLabsUtils.t('app.kbRefTruncated'));
      } else {
        if (Number.isFinite(ref.ord)) parts.push(`#${Number(ref.ord) + 1}`);
        if (ref.method === 'vector') {
          if (Number.isFinite(ref.score)) parts.push(ref.score.toFixed(2));
        } else {
          // BM25 命中不带可比分数，标注检索方式让用户知道本次走的是关键词
          parts.push(window.HLabsUtils.t('app.kbRefKeyword'));
        }
      }
      row.textContent = parts.join(' · ');
      body.appendChild(row);
    }
    if (trimmed && (Number(trimmed.truncated) > 0 || Number(trimmed.dropped) > 0)) {
      const note = document.createElement('div');
      note.className = 'kb-ref-row kb-ref-trimmed';
      note.textContent = window.HLabsUtils.t('app.kbRefTrimmedNote', {
        truncated: Number(trimmed.truncated) || 0,
        dropped: Number(trimmed.dropped) || 0,
      });
      body.appendChild(note);
    }
    return details;
  }

  window.HLabsKbUi = {
    init,
    retrieveForSend,
    invalidateKbCache,
    refreshKnowledgeUi,
    buildKbRefsElement,
    processKbFile,
    reindexKbDoc,
    renderKnowledge,
    renderKbDocList,
    toggleKbMount,
    kbDocStatusText,
    // Knowledge library page (sidebar entry → main area).
    initKbPage,
    updateKbCount,
    KB_ACCEPT: /\.(pdf|docx|txt|md|markdown)$/i,
    // Shared with the chat composer's document attachments: the parser is pure
    // (File → text) and touches none of the init()-injected UI context.
    extractKbText,
    KB_MAX_FILE_BYTES,
  };
})();

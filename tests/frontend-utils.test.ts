import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// i18n.js creates window.HLabsI18N and attaches t()/effectiveLanguage() onto
// HLabsUtils; hlabs-utils.js references those (e.g. formatTime), so preload it
// into the same context the way index.html loads scripts.
const i18nUrl = new URL('../public/js/i18n.js', import.meta.url);
const i18nSource = await readFile(i18nUrl, 'utf8');
const utilsUrl = new URL('../public/js/hlabs-utils.js', import.meta.url);
const utilsSource = await readFile(utilsUrl, 'utf8');

function loadUtils() {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  context.URL = URL;
  context.location = { origin: 'http://localhost' };
  const ctx = vm.createContext(context);
  vm.runInContext(i18nSource, ctx, { filename: i18nUrl.href });
  vm.runInContext(utilsSource, ctx, { filename: utilsUrl.href });
  return context.HLabsUtils as {
    uid: () => string;
    truncate: (text: string, max?: number) => string;
    generateTitle: (text: string) => string;
    escapeHtml: (text: string) => string;
    escapeAttr: (text: string) => string;
    safeExternalUrl: (url: string) => string;
    sanitizeMarkdownHtml: (html: string) => string;
    injectCitationChips: (html: string, sources: unknown[]) => string;
    hostFromUrl: (url: string) => string;
    siteLabelFromHost: (host: string) => string;
    formatSourceDate: (value: string) => string;
    textToProcessBullets: (text: string) => string[];
    safeCodeLanguage: (lang: string) => string;
    readableBytes: (bytes: number) => string;
    sanitizeUsage: (raw: unknown) => Record<string, number> | null;
    formatCount: (value: unknown) => string;
    estimateCost: (
      usage: Record<string, number> | null,
      price: Record<string, unknown> | null
    ) => number | null;
    formatCost: (amount: number) => string;
    formatProcessDuration: (durationMs: number) => string;
    formatTime: (ts: number) => string;
    readComposerText: (el: unknown) => string;
    MAX_COMPOSER_CHARS: number;
    MAX_API_MESSAGES: number;
    apiMessageWindow: (messages: unknown, max?: number) => Array<Record<string, unknown>>;
    assistantInsertIndex: (messages: unknown, anchor?: unknown, anchorIndex?: number) => number;
    configureMarked: () => void;
    createThrottledTextWriter: (options: {
      target: () => { textContent: string } | null;
      schedule?: (fn: () => void) => number;
      cancel?: (handle: number) => void;
    }) => {
      render: (text: string) => void;
      flush: (text: string) => void;
    };
    planCacheEviction: (
      entries: Array<{ id: string; bytes: number }>,
      limits: { maxEntries: number; maxBytes: number; newestId?: string }
    ) => string[];
    assistantMessageFields: (
      turn: Record<string, unknown>,
      isLeakedThought?: (text: string) => boolean
    ) => Record<string, unknown>;
    isLeakedSearchMetaThought: (text: string) => boolean;
    relativeTime: (ts: unknown, now?: number) => string;
    parseContextLength: (value: unknown) => number | null;
    thinkingDepthsFor: (model: Record<string, unknown> | null) => string[];
    normalizeThinkingDepth: (model: Record<string, unknown> | null, depth: string) => string;
    formatContextBadge: (value: unknown) => string;
    budgetCharsForWindow: (contextWindow?: number | null) => number;
    CHARS_PER_TOKEN: number;
    RESERVED_OUTPUT_TOKENS: number;
    DEFAULT_CONTEXT_BUDGET_CHARS: number;
    MAX_CONTEXT_BUDGET_CHARS: number;
  };
}

test('shared frontend utils expose the expected pure helpers', () => {
  const utils = loadUtils();

  assert.equal(typeof utils.uid(), 'string');
  assert.equal(utils.uid().length, 36);
  assert.equal(utils.truncate('hello world', 5), 'hello…');
  assert.equal(utils.generateTitle('abc'), 'abc');
  assert.equal(utils.escapeAttr('a"b&c<d>e'), 'a&quot;b&amp;c&lt;d&gt;e');
  assert.equal(utils.safeCodeLanguage('javascript'), 'javascript');
  assert.equal(utils.hostFromUrl('https://www.example.com/a'), 'example.com');
  assert.equal(utils.siteLabelFromHost('www.example.com'), 'www');
  assert.equal(utils.formatSourceDate('2026-08-16'), '2026/08/16');
  assert.deepEqual(Array.from(utils.textToProcessBullets('- one\n- two')), ['one', 'two']);
  assert.equal(utils.readableBytes(1536), '1.5 KB');
  assert.equal(utils.formatProcessDuration(1500), '2 秒');
  assert.equal(typeof utils.formatTime(Date.now()), 'string');
});

/** Minimal contenteditable stand-in: cloneNode keeps <br>→\n semantics. */
function composer(html: string): unknown {
  return {
    cloneNode: () => ({
      querySelectorAll: (sel: string) => {
        if (sel === 'br') {
          return [...html.matchAll(/<br\s*\/?>/g)].map(() => ({
            replaceWith: (node: unknown) => {
              // no-op for the test: newlines are injected via textContent below
              void node;
            },
          }));
        }
        if (sel === 'div, p') return [];
        return [];
      },
      textContent: html.replace(/<br\s*\/?>/g, '\n'),
    }),
  };
}

test('readComposerText preserves line breaks from <br> and trims trailing ones', () => {
  const utils = loadUtils();
  assert.equal(
    utils.readComposerText(composer('第一行<br>第二行<br><br>第三行')),
    '第一行\n第二行\n\n第三行'
  );
  assert.equal(utils.readComposerText(composer('a<br>')), 'a');
  assert.equal(utils.readComposerText(null), '');
});

test('readComposerText folds block-level children into newlines', () => {
  const utils = loadUtils();
  const blocks = {
    cloneNode: () => ({
      querySelectorAll: (sel: string) => {
        if (sel === 'br') return [];
        if (sel === 'div, p') {
          return [
            { prepend: () => undefined, append: () => undefined, textContent: '块一' },
            { prepend: () => undefined, append: () => undefined, textContent: '块二' },
          ];
        }
        return [];
      },
      // Real DOM: block boundaries contribute their own text plus the
      // prepended/appended newlines.
      textContent: '\n块一\n\n块二\n',
    }),
  };
  assert.equal(utils.readComposerText(blocks), '块一\n\n块二');
});

test('truncate measures the newline-replaced string (no spurious ellipsis)', () => {
  const utils = loadUtils();
  assert.equal(utils.truncate('a\nb\nc', 3), 'a b…');
  assert.equal(utils.truncate('a\nb\nc', 5), 'a b c');
  assert.equal(utils.truncate('abc', 3), 'abc');
});

test('generateTitle strips question prefixes without eating the subject', () => {
  const utils = loadUtils();
  // The greedy `.{0,6}` in the old pattern swallowed up to six characters of
  // the actual subject (“推荐几款好用” → “辑器”).
  assert.equal(utils.generateTitle('推荐几款好用的编辑器'), '几款好用的编辑器');
  assert.equal(utils.generateTitle('介绍一下React Hooks'), 'React Hooks');
  assert.equal(utils.generateTitle('如何学习编程'), '学习编程');
  // “用” is too ambiguous to strip blindly (“用户…”, “用心…”).
  assert.equal(utils.generateTitle('用户反馈怎么写'), '用户反馈怎么写');
  assert.equal(utils.generateTitle('abc'), 'abc');
});

test('MAX_COMPOSER_CHARS caps oversized sends', () => {
  const utils = loadUtils();
  assert.equal(utils.MAX_COMPOSER_CHARS, 100_000);
});

/**
 * Regression: the thinking block used to stop after a fraction of the reasoning.
 * The old rAF callback closed over the text element captured at schedule time,
 * but streaming rebuilds that element (bullet list ↔ single paragraph); the
 * pending frame then wrote the accumulated text into a detached node while the
 * visible node only ever received the latest token.
 */
test('throttled text writer re-resolves its target so a mid-stream rebuild cannot strand text', () => {
  const utils = loadUtils();
  const frames: Array<() => void> = [];
  const stale = { textContent: 't1' };
  const live = { textContent: '' };
  let current: { textContent: string } | null = stale;
  const writer = utils.createThrottledTextWriter({
    target: () => current,
    schedule: (fn) => frames.push(fn),
    cancel: () => undefined,
  });

  writer.render('t1 t2'); // frame queued while the old element was current
  current = live; // stream rebuilds the thought surface
  writer.render('t1 t2 t3'); // same frame → throttled

  assert.equal(frames.length, 1);
  frames.shift()?.();
  assert.equal(live.textContent, 't1 t2 t3', 'live element must receive the full text');
  assert.equal(stale.textContent, 't1', 'detached node must not be written to');
});

test('throttled text writer flush lands the final tokens without a frame', () => {
  const utils = loadUtils();
  let cancelled = 0;
  const target = { textContent: '' };
  const writer = utils.createThrottledTextWriter({
    target: () => target,
    schedule: () => 7,
    cancel: () => {
      cancelled += 1;
    },
  });

  writer.render('t1'); // no frame ever runs before the stream ends
  writer.flush('t1 t2 t3');
  assert.equal(target.textContent, 't1 t2 t3');
  assert.equal(cancelled, 1, 'pending frame must be dropped once flushed');

  // A frame queued after the flush still paints (render is not one-shot).
  const queued: Array<() => void> = [];
  const writer2 = utils.createThrottledTextWriter({
    target: () => target,
    schedule: (fn) => {
      queued.push(fn);
      return queued.length;
    },
  });
  writer2.render('next turn');
  queued.shift()?.();
  assert.equal(target.textContent, 'next turn');
});

test('throttled text writer tolerates a null target', () => {
  const utils = loadUtils();
  const frames: Array<() => void> = [];
  const writer = utils.createThrottledTextWriter({
    target: () => null,
    schedule: (fn) => frames.push(fn),
    cancel: () => undefined,
  });

  writer.render('t1');
  frames.shift()?.();
  writer.flush('t1 t2'); // neither path may throw
  assert.ok(true);
});

/** vm-context objects carry a foreign prototype; compare plain data instead. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test('assistantMessageFields keeps only the metadata worth persisting', () => {
  const utils = loadUtils();

  // Plain turn with no search, vision or KB: no optional fields at all.
  assert.deepEqual(plain(utils.assistantMessageFields({})), {});
  assert.deepEqual(plain(utils.assistantMessageFields({ searchSources: [] })), {});

  // Search narrative wins over raw reasoning, and is mirrored into thinking.
  assert.deepEqual(
    plain(
      utils.assistantMessageFields({
        searchSources: [{ title: 'a', url: 'https://e.com' }],
        searchResultCount: 3,
        searchAnalysis: 'analysis',
        searchPlanThought: 'plan',
        thinkingContent: 'raw reasoning',
      })
    ),
    {
      searchSources: [{ title: 'a', url: 'https://e.com' }],
      searchResultCount: 3,
      searchAnalysis: 'analysis',
      searchPlanThought: 'plan',
      thinking: 'plan',
    }
  );

  // Deep-research metadata: clarify record, outline and rounds persist; a
  // plain turn still carries none of them.
  assert.deepEqual(
    plain(
      utils.assistantMessageFields({
        researchClarify: { questions: ['范围？'], answers: [''], skipped: true, preset: 'deep' },
        researchOutline: ['概述', ''],
        researchRounds: 2,
      })
    ),
    {
      researchClarify: { questions: ['范围？'], answers: [''], skipped: true, preset: 'deep' },
      researchOutline: ['概述'],
      researchRounds: 2,
    }
  );
  assert.deepEqual(
    plain(utils.assistantMessageFields({ researchRounds: 0, researchOutline: [] })),
    {}
  );

  // Search ran but produced no plan text: thinking is present and empty, never
  // the raw reasoning (which is the model's commentary about the search).
  assert.deepEqual(
    plain(
      utils.assistantMessageFields({
        searchSources: [{ title: 'a', url: 'https://e.com' }],
        thinkingContent: 'raw reasoning',
      })
    ),
    { searchSources: [{ title: 'a', url: 'https://e.com' }], thinking: '' }
  );

  // No search: reasoning is kept only when the leak gate accepts it.
  assert.deepEqual(plain(utils.assistantMessageFields({ thinkingContent: 'clean thought' })), {
    thinking: 'clean thought',
  });
  assert.deepEqual(
    plain(utils.assistantMessageFields({ thinkingContent: 'leaked' }, (text) => text === 'leaked')),
    {}
  );

  // Truncation is stored only when true, so a stored turn can be rendered with
  // its "clipped" marker after a reload.
  assert.deepEqual(plain(utils.assistantMessageFields({ truncated: true })), { truncated: true });
  assert.deepEqual(plain(utils.assistantMessageFields({ truncated: false })), {});
  assert.deepEqual(plain(utils.assistantMessageFields({})), {});

  // A turn produced while the search provider was down keeps that fact, so a
  // reloaded conversation still explains why the answer has no fresh sources.
  assert.deepEqual(plain(utils.assistantMessageFields({ searchDegraded: true })), {
    searchDegraded: true,
  });
  assert.deepEqual(plain(utils.assistantMessageFields({ searchDegraded: false })), {});

  // Vision and KB refs survive; empty arrays are omitted.
  assert.deepEqual(
    plain(
      utils.assistantMessageFields({
        visionDescription: 'a cat',
        kbRefs: [{ source: 'doc.md', ord: 1 }],
      })
    ),
    { visionDescription: 'a cat', kbRefs: [{ source: 'doc.md', ord: 1 }] }
  );
  assert.deepEqual(plain(utils.assistantMessageFields({ kbRefs: [] })), {});
});

/**
 * Regression guard for the data-loss bug this helper was extracted from: an SSE
 * `error` event or a transport drop used to return before the assistant message
 * was pushed, so the partial answer the user was reading was never persisted.
 * The stream paths are still uncovered, so the rule they depend on is pinned
 * here: a partial turn carries content plus whatever metadata was gathered.
 */
test('isLeakedSearchMetaThought only rejects "I cannot search" rumination', () => {
  const utils = loadUtils();
  const leaked = utils.isLeakedSearchMetaThought;

  // Reasoning that "leaks" a claim about the assistant's own search ability.
  assert.equal(leaked('我没有搜索工具，所以只能凭记忆回答。'), true);
  assert.equal(leaked('我无法联网查询这个问题。'), true);
  assert.equal(leaked('我无法进行搜索，请提供资料。'), true);
  assert.equal(leaked('本次没有提供任何检索结果。'), true);

  // Verbatim reasoning captured from deepseek-v4.1-flash behind the configured
  // gateway (2026-09-16). The first three used to be rejected because the gate
  // also matched the bare words 系统提示 / 知识截止 — which the app's own system
  // prompt contains, so a model that restates its instructions always matched
  // and the user never saw any 思考 at all, at any 思考深度.
  const realReasoning = [
    '我需要直接、准确地告知用户我的模型名称和版本。…以及知识截止时间，这样能让用户对我的功能有基本了解。',
    '需要注意：系统提示说"若上下文已提供联网检索结果与【参考来源】"——这里没有提供，所以我不需要引用序号。',
    '我这边看不到明确的思考等级设置；…需要不要讨论知识截止日期。可以直接回答。',
  ];
  for (const thought of realReasoning) {
    assert.equal(leaked(thought), false, `must stay visible: ${thought.slice(0, 30)}…`);
  }

  // Negative control: merely talking about search results is not a leak — the
  // gate must not swing back to over-matching on 联网/搜索.
  assert.equal(leaked('这是科普介绍请求，没有提供图片，也没有联网搜索结果。'), false);

  // A model that mentions its own instructions is not leaking anything: the
  // gate decides whether the thought block is rendered at all.
  assert.equal(leaked(''), false);

  // It still gates persistence through the shared helper.
  assert.deepEqual(
    plain(utils.assistantMessageFields({ thinkingContent: '我没有搜索工具' }, leaked)),
    {}
  );
  assert.deepEqual(
    plain(utils.assistantMessageFields({ thinkingContent: '用户想要一个简短的问候。' }, leaked)),
    { thinking: '用户想要一个简短的问候。' }
  );
});

test('relativeTime is coarse, bounded, and safe on hostile input', () => {
  const utils = loadUtils();
  const now = Date.UTC(2026, 8, 16, 12, 0, 0);
  const at = (msAgo: number) => utils.relativeTime(now - msAgo, now);
  const minute = 60_000;

  assert.equal(at(0), '刚刚');
  assert.equal(at(30_000), '刚刚');
  assert.equal(at(5 * minute), '5 分钟前');
  assert.equal(at(90 * minute), '1 小时前');
  assert.equal(at(50 * 60 * minute), '2 天前');

  // Boundary: exactly 30 days leaves the relative scale for a real date, because
  // "47 天前" stops being something anyone can place.
  assert.match(at(31 * 24 * 60 * minute), /2026/);

  // Nothing to show is '', not "Invalid Date" or a 1970 timestamp: the column
  // must be omittable.
  assert.equal(utils.relativeTime(0, now), '');
  assert.equal(utils.relativeTime(undefined, now), '');
  assert.equal(utils.relativeTime('nonsense', now), '');
  // A clock-skewed future timestamp reads as "just now" rather than a negative.
  assert.equal(at(-5 * minute), '刚刚');
});

test('assistantMessageFields supports persisting a partial (failed) turn', () => {
  const utils = loadUtils();
  const fields = plain(
    utils.assistantMessageFields({
      searchSources: [{ title: 's', url: 'https://e.com' }],
      searchPlanThought: 'searched',
      thinkingContent: 'thinking so far',
      kbRefs: [{ source: 'd.md', ord: 0 }],
    })
  );
  // The caller pairs these with { content: <partial text>, status: 'failed' }.
  assert.equal(fields.thinking, 'searched');
  assert.equal(fields.searchPlanThought, 'searched');
  assert.deepEqual(fields.kbRefs, [{ source: 'd.md', ord: 0 }]);
});

/**
 * The knowledge-base cache holds every chunk's text plus its Float32Array
 * embedding. It was bounded by DOCUMENT COUNT only (20), which does not bound
 * memory: 20 large PDFs is potentially hundreds of megabytes resident while the
 * model client is also running. The policy is pure so it can be pinned here.
 */
test('planCacheEviction drops oldest-first when the document cap is exceeded', () => {
  const utils = loadUtils();
  const entries = [1, 2, 3].map((n) => ({ id: `d${n}`, bytes: 10 }));
  assert.deepEqual(
    plain(utils.planCacheEviction(entries, { maxEntries: 2, maxBytes: 1_000, newestId: 'd3' })),
    ['d1']
  );
  assert.deepEqual(
    plain(utils.planCacheEviction(entries, { maxEntries: 1, maxBytes: 1_000, newestId: 'd3' })),
    ['d1', 'd2']
  );
});

test('planCacheEviction drops oldest-first until the byte cap is satisfied', () => {
  const utils = loadUtils();
  // Two 40 MB docs plus a tiny newest one against a 64 MB cap: evicting the
  // oldest leaves 40 MB + 1 byte, which fits — so exactly ONE must go. (Dropping
  // both would be over-eviction: an LRU stops as soon as it is back in bounds.)
  const entries = [
    { id: 'a', bytes: 40 * 1024 * 1024 },
    { id: 'b', bytes: 40 * 1024 * 1024 },
    { id: 'c', bytes: 1 },
  ];
  assert.deepEqual(
    plain(
      utils.planCacheEviction(entries, {
        maxEntries: 20,
        maxBytes: 64 * 1024 * 1024,
        newestId: 'c',
      })
    ),
    ['a']
  );

  // A cap small enough that even one 40 MB doc does not fit must keep evicting
  // until only the newest entry is left.
  assert.deepEqual(
    plain(
      utils.planCacheEviction(entries, {
        maxEntries: 20,
        maxBytes: 1_000,
        newestId: 'c',
      })
    ),
    ['a', 'b']
  );
});

test('planCacheEviction never evicts the newest entry', () => {
  const utils = loadUtils();
  // One entry far over the byte cap: dropping it would make the current turn
  // re-read from IndexedDB and re-embed on every render.
  const entries = [{ id: 'huge', bytes: 500 * 1024 * 1024 }];
  assert.deepEqual(
    plain(
      utils.planCacheEviction(entries, {
        maxEntries: 20,
        maxBytes: 64 * 1024 * 1024,
        newestId: 'huge',
      })
    ),
    []
  );
});

test('planCacheEviction is a no-op when both caps are satisfied', () => {
  const utils = loadUtils();
  const entries = [
    { id: 'a', bytes: 1 },
    { id: 'b', bytes: 1 },
  ];
  assert.deepEqual(
    plain(utils.planCacheEviction(entries, { maxEntries: 5, maxBytes: 1_000, newestId: 'b' })),
    []
  );
  assert.deepEqual(plain(utils.planCacheEviction([], { maxEntries: 5, maxBytes: 1_000 })), []);
});

test('planCacheEviction tolerates malformed entries and limits', () => {
  const utils = loadUtils();
  // Missing byte counts must not make the plan arithmetic produce NaN.
  assert.deepEqual(
    plain(
      utils.planCacheEviction([{ id: 'a' }, { id: 'b', bytes: 5 }] as never, {
        maxEntries: 1,
        maxBytes: 10,
      })
    ),
    ['a']
  );
  assert.deepEqual(
    plain(utils.planCacheEviction(undefined as never, { maxEntries: 1, maxBytes: 1 })),
    []
  );
});

test('sanitizeUsage keeps real numbers and rejects missing ones', () => {
  const utils = loadUtils();
  // The vm is a separate realm, so its objects fail strict deepEqual on
  // prototype identity — spread back into this realm first.
  assert.deepEqual(
    { ...utils.sanitizeUsage({ prompt_tokens: 10, completion_tokens: 5 }) },
    {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    }
  );
  assert.deepEqual(
    { ...utils.sanitizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 }) },
    {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 99,
    }
  );
  // `Number(null)` is 0, so a loose coercion would store "0 tokens" for a
  // provider that reported nothing at all.
  assert.equal(utils.sanitizeUsage({ prompt_tokens: null, completion_tokens: '' }), null);
  assert.equal(utils.sanitizeUsage({}), null);
  assert.equal(utils.sanitizeUsage(null), null);
  assert.equal(utils.sanitizeUsage({ prompt_tokens: -5 }), null);
  assert.deepEqual(
    { ...utils.sanitizeUsage({ prompt_tokens: '12.9' }) },
    {
      prompt_tokens: 12,
      total_tokens: 12,
    }
  );
});

test('estimateCost applies USD-per-million prices to the billable parts', () => {
  const utils = loadUtils();
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 500_000 };
  assert.equal(utils.estimateCost(usage, { input: 1, output: 4 }), 3);
  // No price for the model: unknown, not free.
  assert.equal(utils.estimateCost(usage, null), null);
  assert.equal(utils.estimateCost(usage, { input: 1 }), null);
  assert.equal(utils.estimateCost({ total_tokens: 10 }, { input: 1, output: 1 }), null);
  assert.equal(utils.estimateCost(null, { input: 1, output: 1 }), null);
});

test('formatCost stays readable below a cent and never shows a false zero', () => {
  const utils = loadUtils();
  assert.equal(utils.formatCost(0), '$0');
  assert.equal(utils.formatCost(0.0000123), '$0.0000');
  assert.equal(utils.formatCost(0.0034), '$0.0034');
  assert.equal(utils.formatCost(0.42), '$0.420');
  assert.equal(utils.formatCost(12.345), '$12.35');
  assert.equal(utils.formatCost(Number.NaN), '');
});

test('formatCount groups thousands without a locale dependency', () => {
  const utils = loadUtils();
  assert.equal(utils.formatCount(0), '0');
  assert.equal(utils.formatCount(999), '999');
  assert.equal(utils.formatCount(1234), '1,234');
  assert.equal(utils.formatCount(1234567), '1,234,567');
});

test('parseContextLength reads both forms the settings panel stores', () => {
  const utils = loadUtils();
  // Presets write a human string, the model editor writes raw digits.
  assert.equal(utils.parseContextLength('64K'), 64_000);
  assert.equal(utils.parseContextLength('200000'), 200_000);
  assert.equal(utils.parseContextLength('128k'), 128_000);
  assert.equal(utils.parseContextLength('1M'), 1_000_000);
  assert.equal(utils.parseContextLength(' 32 K '), 32_000);
  assert.equal(utils.parseContextLength(65_536), 65_536);
  assert.equal(utils.parseContextLength('1.5M'), 1_500_000);
  // Unparseable input must be "unknown", never 0 or 1: the caller then omits
  // the field entirely instead of trimming the request to its system prompt.
  for (const bad of ['', '   ', 'abc', '64KB', '-1', '0', null, undefined, {}, Number.NaN]) {
    assert.equal(utils.parseContextLength(bad), null, `expected null for ${String(bad)}`);
  }
});

test('thinking depths follow catalog levels and snap an illegal max down', () => {
  const utils = loadUtils();
  // Helpers run in a vm realm; spread before comparing arrays.
  const depths = (model: Record<string, unknown> | null) => [...utils.thinkingDepthsFor(model)];
  assert.deepEqual(depths(null), ['none', 'high', 'max']);
  assert.deepEqual(depths({ thinkingLevels: ['low', 'medium', 'high'] }), [
    'none',
    'low',
    'medium',
    'high',
  ]);
  assert.deepEqual(depths({ thinking: false }), ['none']);
  assert.equal(
    utils.normalizeThinkingDepth({ thinkingLevels: ['low', 'medium', 'high'] }, 'max'),
    'high'
  );
  assert.equal(
    utils.normalizeThinkingDepth({ thinkingLevels: ['low', 'medium', 'high'] }, 'low'),
    'low'
  );
});

test('formatContextBadge abbreviates only clean multiples', () => {
  const utils = loadUtils();
  // The badge is display-only; the stored digits stay exact so the budget math
  // never rounds. 123456 has no clean abbreviation and keeps its digits.
  assert.equal(utils.formatContextBadge('1M'), '1M');
  assert.equal(utils.formatContextBadge(1_000_000), '1M');
  assert.equal(utils.formatContextBadge('128K'), '128K');
  assert.equal(utils.formatContextBadge('200000'), '200K');
  assert.equal(utils.formatContextBadge('1000K'), '1M');
  assert.equal(utils.formatContextBadge(123_456), '123456');
  // Unknown/garbage renders nothing, so the caller can fall back to a default.
  for (const bad of ['', 'abc', null, undefined, 0, -5]) {
    assert.equal(utils.formatContextBadge(bad), '', `expected empty for ${String(bad)}`);
  }
});

test('the client budget formula matches the server module exactly', async () => {
  const utils = loadUtils();
  const { budgetCharsForWindow, CHARS_PER_TOKEN, RESERVED_OUTPUT_TOKENS } =
    await import('../src/utils/token-budget.js');
  // Two implementations of one formula: the server enforces the budget and the
  // client renders "context full" from it. If these drift, the readout lies.
  assert.equal(utils.CHARS_PER_TOKEN, CHARS_PER_TOKEN);
  assert.equal(utils.RESERVED_OUTPUT_TOKENS, RESERVED_OUTPUT_TOKENS);
  const windows = [
    undefined,
    null,
    0,
    -1,
    1_000,
    8_192,
    32_768,
    64_000,
    128_000,
    200_000,
    1_000_000,
    8_000_000,
  ];
  for (const window of windows) {
    assert.equal(
      utils.budgetCharsForWindow(window as number | null | undefined),
      budgetCharsForWindow(window as number | null | undefined),
      `budget mismatch for window ${String(window)}`
    );
  }
});

/**
 * The server answers 400 to any request carrying more than MAX_MESSAGES
 * (src/utils/validation.ts, src/routes/chat.ts), and the client sent the entire
 * history every turn — so a conversation that passed the cap could never send
 * another message. Only the request is windowed; the local record keeps all of
 * it, and the turn being sent is always inside the window.
 */
test('apiMessageWindow sends the tail of an over-long conversation', () => {
  const utils = loadUtils();
  const history = Array.from({ length: 250 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `m${i}`,
  }));

  const short = history.slice(0, utils.MAX_API_MESSAGES);
  assert.deepEqual(plain(utils.apiMessageWindow(short)), plain(short));

  const windowed = plain(utils.apiMessageWindow(history));
  assert.equal(windowed.length, utils.MAX_API_MESSAGES);
  assert.equal(windowed[0].content, 'm150');
  assert.equal(windowed[windowed.length - 1].content, 'm249');

  // The window must keep the message OBJECTS, not copies: `serializeMessagesForApi`
  // identifies the turn being sent by reference (`message !== currentUser`), and a
  // cloned current-user message would fall back to the stale image-description path.
  const live = utils.apiMessageWindow(history);
  assert.equal(live[live.length - 1], history[history.length - 1]);
  assert.equal(live[0], history[150]);
});

test('apiMessageWindow keeps a leading system message on top of the window', () => {
  const utils = loadUtils();
  const messages = [
    { role: 'system', content: 'sys' },
    ...Array.from({ length: 150 }, (_, i) => ({ role: 'user', content: `m${i}` })),
  ];
  const windowed = plain(utils.apiMessageWindow(messages));
  // 1 system message + 99 tail messages: the cap still holds at 100.
  assert.equal(windowed.length, utils.MAX_API_MESSAGES);
  assert.equal(windowed[0].role, 'system');
  assert.equal(windowed[1].content, 'm51');
  assert.equal(windowed[99].content, 'm149');
});

test('apiMessageWindow tolerates missing input and degenerate caps', () => {
  const utils = loadUtils();
  assert.deepEqual(plain(utils.apiMessageWindow(undefined as never)), []);
  assert.deepEqual(plain(utils.apiMessageWindow(null as never)), []);
  assert.deepEqual(plain(utils.apiMessageWindow([])), []);

  const pair = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
  ];
  // A cap of 1 yields exactly one message — `slice(-0)` would have returned the
  // whole list and re-triggered the 400 this window exists to prevent.
  assert.deepEqual(plain(utils.apiMessageWindow(pair, 1)), [{ role: 'system', content: 'sys' }]);
  // An unusable cap leaves the request untouched rather than sending nothing.
  assert.deepEqual(plain(utils.apiMessageWindow(pair, 0)), plain(pair));
  assert.deepEqual(plain(utils.apiMessageWindow(pair, Number.NaN)), plain(pair));
});

test('the client message cap matches the server MAX_MESSAGES exactly', async () => {
  const utils = loadUtils();
  const { MAX_MESSAGES, isValidMessageList } = await import('../src/utils/validation.js');
  // Two copies of one limit: the client windows the request, the server rejects
  // it. If these drift, every turn past the server's (lower) number 400s.
  assert.equal(utils.MAX_API_MESSAGES, MAX_MESSAGES);

  // The rule the window exists for, checked against the server's own validator:
  // a long history is refused as-is and accepted once windowed.
  const history = Array.from({ length: 250 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `m${i}`,
  }));
  assert.equal(isValidMessageList(history), false);
  assert.equal(isValidMessageList(plain(utils.apiMessageWindow(history))), true);
});

/**
 * Regression guard for the send-after-stop reordering: Stop flips `isStreaming`
 * false before the aborted fetch settles, so the next question can already be in
 * the array when the old turn persists its partial answer. Appending put the
 * answer after the new question.
 */
test('assistantInsertIndex places the answer right after its own user turn', () => {
  const utils = loadUtils();
  const u1 = { role: 'user', content: 'q1' };
  const a1 = { role: 'assistant', content: 'a1' };
  const u2 = { role: 'user', content: 'q2' };
  const u3 = { role: 'user', content: 'q3' }; // sent after Stop
  const messages = [u1, a1, u2, u3];

  const at = utils.assistantInsertIndex(messages, u2, 2);
  assert.equal(at, 3);
  const ordered = messages.slice();
  ordered.splice(at, 0, { role: 'assistant', content: 'a2' });
  assert.deepEqual(
    plain(ordered).map((m) => m.content),
    ['q1', 'a1', 'q2', 'a2', 'q3']
  );

  // The ordinary case (anchor is the last message) still appends.
  assert.equal(utils.assistantInsertIndex(messages, u3, 3), 4);
});

test('assistantInsertIndex falls back to the recorded index, then to append', () => {
  const utils = loadUtils();
  // The array was replaced by a fresh read from storage — same positions,
  // different objects, so the reference is gone but the index still holds.
  const replaced = [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'user' }];
  assert.equal(utils.assistantInsertIndex(replaced, { role: 'user' }, 2), 3);
  // Index past the end (messages dropped meanwhile) clamps instead of throwing.
  assert.equal(utils.assistantInsertIndex([{ role: 'user' }], { role: 'user' }, 7), 1);
  // Nothing to anchor on: append, which is what the old code always did.
  assert.equal(utils.assistantInsertIndex([{ role: 'user' }], null, -1), 1);
  assert.equal(utils.assistantInsertIndex([{ role: 'user' }], undefined), 1);
  assert.equal(utils.assistantInsertIndex(undefined as never, null), 0);
});

test('the 400 hint is a localized sentence, not a raw key', () => {
  const utils = loadUtils() as unknown as { t: (key: string) => string };
  // friendlyError maps the server's English validation sentences onto this key;
  // a missing registration would print "util.requestRejected" to the user.
  const sentence = utils.t('util.requestRejected');
  assert.notEqual(sentence, 'util.requestRejected');
  assert.ok(sentence.length > 0);
});

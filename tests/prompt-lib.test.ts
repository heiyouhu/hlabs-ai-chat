import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const sourceUrl = new URL('../public/js/prompt-lib.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');

interface Prompt {
  id: string;
  name: string;
  command: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

const lib: {
  MAX_PROMPTS: number;
  MAX_PROMPT_NAME_CHARS: number;
  MAX_PROMPT_BODY_CHARS: number;
  MAX_PROMPT_VARS: number;
  slugify: (value: unknown) => string;
  extractVars: (body: unknown) => string[];
  applyTemplate: (body: unknown, values?: Record<string, string>) => string;
  normalizePrompt: (entry: unknown) => Prompt | null;
  normalizeLibrary: (raw: unknown) => { prompts: Prompt[]; truncated: boolean };
  mergeLibraries: (
    local: unknown,
    remote: unknown
  ) => {
    prompts: Prompt[];
    deletedIds: { id: string; at: number }[];
  };
  canAddPrompt: (raw: unknown) => boolean;
  matchCommands: (library: unknown, query: unknown, limit?: number) => Prompt[];
  findCommand: (library: unknown, command: unknown) => Prompt | null;
  slashQueryFrom: (text: unknown) => string | null;
  mentionQueryFrom: (
    text: unknown,
    caret?: number
  ) => { query: string; start: number; end: number } | null;
} = (() => {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourceUrl.href });
  return context.HLabsPromptLib as never;
})();

// The module runs in a vm realm: spread before deep-comparing anything it built.
const plain = <T>(value: T): T => Object.assign({}, value);
const list = <T>(value: T[]): T[] => [...value];

test('slugify produces addressable command names', () => {
  assert.equal(lib.slugify('Fix Bug'), 'fix-bug');
  assert.equal(lib.slugify('  fix_bug  '), 'fix-bug');
  assert.equal(lib.slugify('Code/Review'), 'code-review');
  assert.equal(lib.slugify('翻译'), '翻译');
  assert.equal(lib.slugify('a   b'), 'a-b');
  // Leading/trailing punctuation would make `/--x` un-typeable.
  assert.equal(lib.slugify('--weird--'), 'weird');
  assert.equal(lib.slugify(''), '');
  assert.equal(lib.slugify(null), '');
});

test('extractVars lists variables once, in first-appearance order', () => {
  assert.deepEqual(Array.from(lib.extractVars('总结 {{text}} 的 {{lang}} 版本')), ['text', 'lang']);
  assert.deepEqual(Array.from(lib.extractVars('{{b}} then {{a}} then {{b}}')), ['b', 'a']);
  assert.deepEqual(Array.from(lib.extractVars('{{ spaced }}')), ['spaced']);
  assert.deepEqual(Array.from(lib.extractVars('no vars here')), []);
  // An unclosed brace is literal text, not a truncated variable.
  assert.deepEqual(Array.from(lib.extractVars('{{unclosed')), []);
  assert.deepEqual(Array.from(lib.extractVars(null)), []);
});

test('extractVars dedupes and caps runaway placeholder lists', () => {
  const many = Array.from({ length: 40 }, (_, i) => `{{v${i}}}`).join(' ');
  assert.equal(lib.extractVars(many).length, lib.MAX_PROMPT_VARS);
});

test('applyTemplate substitutes supplied values and leaves the rest visible', () => {
  assert.equal(
    lib.applyTemplate('翻译 {{text}} 成 {{lang}}', { text: 'hello', lang: '中文' }),
    '翻译 hello 成 中文'
  );
  // Missing values stay as placeholders: the user must see what is unfilled
  // rather than send a prompt that silently lost a section.
  assert.equal(
    lib.applyTemplate('翻译 {{text}} 成 {{lang}}', { text: 'hi' }),
    '翻译 hi 成 {{lang}}'
  );
  // An empty string counts as "not supplied", not as "replace with nothing".
  assert.equal(lib.applyTemplate('x {{v}} y', { v: '' }), 'x {{v}} y');
  assert.equal(lib.applyTemplate('{{v}}', {}), '{{v}}');
  assert.equal(lib.applyTemplate('{{v}}'), '{{v}}');
  assert.equal(lib.applyTemplate(null), '');
  // Values are inserted literally, never re-scanned as template text.
  assert.equal(lib.applyTemplate('{{a}}', { a: '{{b}}' }), '{{b}}');
});

test('normalizePrompt fills defaults and rejects unusable entries', () => {
  const prompt = lib.normalizePrompt({ name: 'Fix Bug', body: 'fix it' })!;
  assert.equal(prompt.name, 'Fix Bug');
  assert.equal(prompt.command, 'fix-bug');
  assert.equal(prompt.body, 'fix it');
  assert.equal(typeof prompt.id, 'string');
  assert.ok(prompt.createdAt > 0);
  // No name, no body, or a name that slugifies to nothing: unusable.
  assert.equal(lib.normalizePrompt({ body: 'x' }), null);
  assert.equal(lib.normalizePrompt({ name: 'x' }), null);
  assert.equal(lib.normalizePrompt({ name: '!!!', body: 'x' }), null);
  assert.equal(lib.normalizePrompt(null), null);
  assert.equal(lib.normalizePrompt('nope'), null);
});

test('normalizePrompt truncates rather than rejecting oversized input', () => {
  const prompt = lib.normalizePrompt({
    name: 'n'.repeat(500),
    body: 'b'.repeat(50_000),
  })!;
  assert.equal(prompt.name.length, lib.MAX_PROMPT_NAME_CHARS);
  assert.equal(prompt.body.length, lib.MAX_PROMPT_BODY_CHARS);
});

test('normalizeLibrary accepts a bare array, an object, or junk', () => {
  const fromArray = lib.normalizeLibrary([{ name: 'A', body: 'a' }]);
  assert.equal(fromArray.prompts.length, 1);
  const fromObject = lib.normalizeLibrary({ prompts: [{ name: 'A', body: 'a' }] });
  assert.equal(fromObject.prompts.length, 1);
  for (const bad of [null, undefined, 'nope', 42, {}, { prompts: 'nope' }]) {
    assert.deepEqual(list(lib.normalizeLibrary(bad).prompts), []);
  }
});

test('normalizeLibrary drops duplicate ids and duplicate commands', () => {
  const { prompts } = lib.normalizeLibrary([
    { id: 'same', name: 'First', body: 'a' },
    // Same id twice: the second would overwrite the first on save.
    { id: 'same', name: 'Second', body: 'b' },
    { name: 'First', body: 'c' },
  ]);
  assert.deepEqual(
    list(prompts).map((p) => p.name),
    ['First']
  );
});

test('normalizeLibrary caps the library size', () => {
  const many = Array.from({ length: lib.MAX_PROMPTS + 25 }, (_, i) => ({
    name: `P${i}`,
    body: 'x',
  }));
  assert.equal(lib.normalizeLibrary(many).prompts.length, lib.MAX_PROMPTS);
});

test('normalizeLibrary reports when the cap truncated the list', () => {
  const atCap = Array.from({ length: lib.MAX_PROMPTS }, (_, i) => ({ name: `P${i}`, body: 'x' }));
  // Exactly at the cap: every entry is kept, nothing was cut.
  assert.equal(lib.normalizeLibrary(atCap).truncated, false);
  // One more: the cap stopped the scan, so a caller that just appended an entry
  // cannot assume it survived — the save path is what has to say so.
  const over = [...atCap, { name: 'overflow', body: 'x' }];
  const capped = lib.normalizeLibrary(over);
  assert.equal(capped.truncated, true);
  assert.equal(
    capped.prompts.some((prompt) => prompt.name === 'overflow'),
    false
  );
  assert.equal(lib.normalizeLibrary([]).truncated, false);
});

test('canAddPrompt is the save path’s answer to "is the library full?"', () => {
  const atCap = Array.from({ length: lib.MAX_PROMPTS }, (_, i) => ({ name: `P${i}`, body: 'x' }));
  assert.equal(lib.canAddPrompt(atCap), false);
  assert.equal(lib.canAddPrompt(atCap.slice(0, lib.MAX_PROMPTS - 1)), true);
  // Junk and empty libraries have room; the caller only needs the verdict.
  assert.equal(lib.canAddPrompt(null), true);
  assert.equal(lib.canAddPrompt({ prompts: 'nope' }), true);
});

test('matchCommands ranks command prefixes above name matches', () => {
  const library = {
    prompts: [
      { name: 'Review Code', command: 'review', body: 'r' },
      { name: 'Translate', command: 'translate', body: 't' },
      { name: 'Reformat JSON', command: 'json', body: 'j' },
    ],
  };
  // "re" matches the `review` command and the `Reformat JSON` name.
  const hits = list(lib.matchCommands(library, 're'));
  assert.deepEqual(
    hits.map((p) => p.command),
    ['review', 'json']
  );
  assert.deepEqual(
    list(lib.matchCommands(library, 'trans')).map((p) => p.command),
    ['translate']
  );
  // An empty query lists the library (the user just typed `/`).
  assert.equal(lib.matchCommands(library, '').length, 3);
  assert.deepEqual(list(lib.matchCommands(library, 'zzz')), []);
});

test('matchCommands honors its limit', () => {
  const library = {
    prompts: Array.from({ length: 20 }, (_, i) => ({ name: `P${i}`, command: `p${i}`, body: 'x' })),
  };
  assert.equal(lib.matchCommands(library, 'p', 3).length, 3);
  assert.equal(lib.matchCommands(library, '', 5).length, 5);
});

test('findCommand resolves by exact command and tolerates junk', () => {
  const library = { prompts: [{ name: 'Fix Bug', command: 'fix-bug', body: 'f' }] };
  assert.equal(lib.findCommand(library, 'fix-bug')?.name, 'Fix Bug');
  // Normalized lookup: the user may type the name in any case/spacing.
  assert.equal(lib.findCommand(library, 'Fix Bug')?.name, 'Fix Bug');
  assert.equal(lib.findCommand(library, 'fixbug'), null);
  assert.equal(lib.findCommand(library, ''), null);
  assert.equal(lib.findCommand(null, 'x'), null);
});

test('slashQueryFrom only fires on a whole-text command fragment', () => {
  assert.equal(lib.slashQueryFrom('/'), '');
  assert.equal(lib.slashQueryFrom('/fix'), 'fix');
  assert.equal(lib.slashQueryFrom('/Fix Bug'), null, 'a space ends the command token');
  assert.equal(lib.slashQueryFrom('and/or'), null, 'a mid-sentence slash is prose');
  assert.equal(lib.slashQueryFrom('/fix this bug'), null);
  assert.equal(lib.slashQueryFrom('//'), null);
  assert.equal(lib.slashQueryFrom(''), null);
  assert.equal(lib.slashQueryFrom(null), null);
});

test('a prompt round-trips through normalize → apply', () => {
  const prompt = lib.normalizePrompt({
    name: 'Code Review',
    body: '请审查 {{lang}} 代码，重点看 {{focus}}。',
  })!;
  assert.deepEqual(Array.from(lib.extractVars(prompt.body)), ['lang', 'focus']);
  const filled = lib.applyTemplate(prompt.body, { lang: 'TypeScript', focus: '并发安全' });
  assert.equal(filled, '请审查 TypeScript 代码，重点看 并发安全。');
  assert.equal(plain(prompt).command, 'code-review');
});

test('mentionQueryFrom finds an @fragment at the caret', () => {
  assert.deepEqual({ ...lib.mentionQueryFrom('@')! }, { query: '', start: 0, end: 1 });
  assert.deepEqual({ ...lib.mentionQueryFrom('@报告')! }, { query: '报告', start: 0, end: 3 });
  // Mid-sentence is the normal case: the mention follows a space. The caret
  // sits right after the fragment, because that is where it is while typing.
  const text = '总结一下 @报告 的要点';
  const mid = lib.mentionQueryFrom(text, 8)!;
  assert.equal(mid.query, '报告');
  assert.equal(mid.start, 5);
  // A caret inside the fragment is the same case with an empty query.
  assert.equal(lib.mentionQueryFrom(text, 6)?.query, '');
});

test('mentionQueryFrom ignores email addresses and finished mentions', () => {
  // No space before the @: part of a word, not a mention trigger.
  assert.equal(lib.mentionQueryFrom('a@b.com'), null);
  // Whitespace ends the mention: the user has moved on to the question.
  assert.equal(lib.mentionQueryFrom('@报告 的要点'), null);
  assert.equal(lib.mentionQueryFrom('no at sign here'), null);
  assert.equal(lib.mentionQueryFrom(''), null);
  assert.equal(lib.mentionQueryFrom(null), null);
});

test('mentionQueryFrom scans back from the caret, not the end of the text', () => {
  const text = '@报告 and later more text';
  // Caret right after "@报告" (offset 3) is inside the mention…
  assert.equal(lib.mentionQueryFrom(text, 3)?.query, '报告');
  // …but a caret at the very end is in ordinary prose, so no menu.
  assert.equal(lib.mentionQueryFrom(text, text.length), null);
  // An out-of-range caret is clamped rather than throwing: past the end reads
  // the whole string, before the start there is nothing to match.
  assert.equal(lib.mentionQueryFrom('@x', 999)?.query, 'x');
  assert.equal(lib.mentionQueryFrom('@x', -3), null);
});

// mergeLibraries runs inside the vm realm: its results carry the realm's
// prototypes, which deepStrictEqual rejects. JSON round-trip yields plain
// same-realm values (the shallow `plain` above is not enough for arrays).
const realm = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test('mergeLibraries unions both sides instead of whole-row LWW', () => {
  const base = { createdAt: 10, updatedAt: 10 };
  const local = {
    prompts: [
      { id: 'a', name: 'A', command: 'a', body: 'local-a', ...base },
      { id: 'b', name: 'B', command: 'b', body: 'shared', ...base },
    ],
  };
  const remote = {
    prompts: [
      { id: 'b', name: 'B', command: 'b', body: 'shared', ...base },
      { id: 'c', name: 'C', command: 'c', body: 'remote-c', ...base },
    ],
  };
  const merged = lib.mergeLibraries(local, remote);
  const ids = (realm(merged.prompts.map((p) => p.id)) as string[]).sort();
  assert.deepEqual(ids, ['a', 'b', 'c'], 'both sides keep their own additions');
});

test('mergeLibraries takes the newer edit per prompt and keeps local on ties', () => {
  const base = { createdAt: 10 };
  const local = {
    prompts: [{ id: 'a', name: 'A', command: 'a', body: 'local-new', updatedAt: 20 }],
  };
  const remote = {
    prompts: [{ id: 'a', name: 'A', command: 'a', body: 'remote-old', updatedAt: 15 }],
  };
  assert.equal(lib.mergeLibraries(local, remote).prompts[0].body, 'local-new');
  // Equal timestamps must not flip to the remote copy (the remote row arrived
  // later, but the content is the same age).
  const tie = lib.mergeLibraries(
    { prompts: [{ id: 'a', name: 'A', command: 'a', body: 'local', ...base, updatedAt: 15 }] },
    { prompts: [{ id: 'a', name: 'A', command: 'a', body: 'remote', ...base, updatedAt: 15 }] }
  );
  assert.equal(tie.prompts[0].body, 'local');
  const remoteNewer = lib.mergeLibraries(
    { prompts: [{ id: 'a', name: 'A', command: 'a', body: 'local-old', updatedAt: 15 }] },
    { prompts: [{ id: 'a', name: 'A', command: 'a', body: 'remote-new', updatedAt: 30 }] }
  );
  assert.equal(remoteNewer.prompts[0].body, 'remote-new');
});

test('mergeLibraries propagates deletions via tombstones, and a newer edit wins', () => {
  const base = { createdAt: 10, updatedAt: 10 };
  const local = { prompts: [{ id: 'a', name: 'A', command: 'a', body: 'x', ...base }] };
  const remote = {
    prompts: [],
    deletedIds: [{ id: 'a', at: 20 }],
  };
  // Delete (20) beats the untouched prompt (10): it stays deleted.
  assert.deepEqual(realm(lib.mergeLibraries(local, remote).prompts), []);
  // An edit newer than the tombstone resurrects the prompt.
  const edited = {
    prompts: [{ id: 'a', name: 'A', command: 'a', body: 'new', createdAt: 10, updatedAt: 25 }],
  };
  const resurrected = lib.mergeLibraries(edited, remote);
  assert.equal(resurrected.prompts[0].body, 'new');
  assert.deepEqual(realm(resurrected.deletedIds), [], 'the spent tombstone is dropped');
  // The union keeps the tombstone for ids neither side lists as a prompt.
  const kept = lib.mergeLibraries(remote, local);
  assert.deepEqual(realm(kept.deletedIds), [{ id: 'a', at: 20 }]);
});

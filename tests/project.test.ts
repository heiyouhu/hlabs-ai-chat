import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// public/js/project.js is a node-free browser global (window.HLabsProject); load
// it into a vm sandbox like the other public/ frontend files.
const sourceUrl = new URL('../public/js/project.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');

interface ProjectApi {
  MAX_PROJECT_NAME_CHARS: number;
  MAX_PROJECT_INSTRUCTIONS_CHARS: number;
  MAX_PROJECT_DOCS: number;
  cleanName(value: unknown): string;
  cleanInstructions(value: unknown): string;
  cleanDocIds(value: unknown): string[];
  toggleDocId(ids: unknown, docId: unknown, inProject: unknown): string[];
  normalizeDraft(draft: unknown): { name: string; instructions: string; kbDocIds: string[] };
  effectiveDocIds(conv: unknown, project: unknown, available?: string[]): string[];
  instructionsFor(project: unknown): string;
  hasContext(project: unknown): boolean;
}

function load(): ProjectApi {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  new vm.Script(source, { filename: sourceUrl.href }).runInContext(context);
  return (context as { HLabsProject: ProjectApi }).HLabsProject;
}

const project = load();

test('cleanName collapses whitespace, trims, and clamps', () => {
  assert.equal(project.cleanName('  我的   项目  '), '我的 项目');
  assert.equal(project.cleanName(undefined), '');
  assert.equal(project.cleanName(42), '');
  assert.equal(project.cleanName('x'.repeat(200)).length, project.MAX_PROJECT_NAME_CHARS);
});

test('cleanInstructions trims, keeps internal newlines, and clamps', () => {
  assert.equal(
    project.cleanInstructions('  你是助手。\n\n回答要短。  '),
    '你是助手。\n\n回答要短。'
  );
  assert.equal(project.cleanInstructions(null), '');
  assert.equal(
    project.cleanInstructions('y'.repeat(20_000)).length,
    project.MAX_PROJECT_INSTRUCTIONS_CHARS
  );
});

// The vm sandbox is a separate realm, so its arrays/objects have a different
// prototype than this file's literals and strict deepEqual would reject them on
// identity alone. Spread the results back into this realm before asserting.
const list = (value: unknown) => [...project.cleanDocIds(value)];
const ids = (conv: unknown, proj: unknown, available?: string[]) => [
  ...project.effectiveDocIds(conv, proj, available),
];

test('cleanDocIds drops empties and duplicates while preserving order', () => {
  assert.deepEqual(list(['b', 'a', 'b', '', '  ', 'c']), ['b', 'a', 'c']);
  assert.deepEqual(list(undefined), []);
  assert.deepEqual(list(['a', 7, null, 'b']), ['a', 'b']);
  assert.equal(list(Array.from({ length: 200 }, (_, i) => `d${i}`)).length, 50);
});

test('toggleDocId adds and removes one document without disturbing the rest', () => {
  const toggle = (ids: unknown, id: unknown, on: unknown) => [...project.toggleDocId(ids, id, on)];

  assert.deepEqual(toggle(['a', 'b'], 'c', true), ['a', 'b', 'c']);
  // Adding something already present must not duplicate it.
  assert.deepEqual(toggle(['a', 'b'], 'a', true), ['a', 'b']);
  assert.deepEqual(toggle(['a', 'b'], 'a', false), ['b']);
  // Removing something absent is a no-op, not a way to reorder or rebuild.
  assert.deepEqual(toggle(['a', 'b'], 'zzz', false), ['a', 'b']);
  // Hostile input is normalized the same way the stored list is.
  assert.deepEqual(toggle(undefined, 'a', true), ['a']);
  assert.deepEqual(toggle(['a'], '  b  ', true), ['a', 'b']);
  assert.deepEqual(toggle(['a'], '', true), ['a']);
  assert.deepEqual(toggle(['a', 7, 'a'], 'b', true), ['a', 'b']);
  // A toggle is not a bulk import: at the cap, adding is dropped rather than
  // silently pushing the oldest entry out.
  const full = Array.from({ length: 50 }, (_, i) => `d${i}`);
  assert.deepEqual(toggle(full, 'extra', true), full);
  // Removing at the cap still works.
  assert.equal(toggle(full, 'd0', false).length, 49);
});

test('normalizeDraft produces a storage-ready record from hostile input', () => {
  const draft = (value: unknown) => {
    const out = project.normalizeDraft(value);
    return { name: out.name, instructions: out.instructions, kbDocIds: [...out.kbDocIds] };
  };
  assert.deepEqual(draft({ name: '  A  B ', instructions: ' hi ', kbDocIds: ['x', 'x'] }), {
    name: 'A B',
    instructions: 'hi',
    kbDocIds: ['x'],
  });
  assert.deepEqual(draft(undefined), { name: '', instructions: '', kbDocIds: [] });
});

test('effectiveDocIds unions project and conversation mounts without duplicates', () => {
  assert.deepEqual(ids(['conv1'], ['proj1', 'proj2']), ['proj1', 'proj2', 'conv1']);
  // The same doc bound to both levels must appear once.
  assert.deepEqual(ids(['shared'], ['shared']), ['shared']);
  assert.deepEqual(ids(undefined, undefined), []);
});

test('effectiveDocIds prunes deleted documents', () => {
  // The KB is lazy about cleanup: a doc deleted after it was bound would
  // otherwise be carried into every turn forever.
  assert.deepEqual(ids(['gone', 'here'], ['also-gone'], ['here']), ['here']);
  // An empty availability list means "no documents exist", not "do not prune".
  assert.deepEqual(ids(['a'], ['b'], []), []);
  // Omitting the list skips pruning entirely (used by the settings preview).
  assert.deepEqual(ids(['a'], ['b']), ['b', 'a']);
});

test('instructionsFor only returns real instructions', () => {
  assert.equal(project.instructionsFor({ instructions: '  be brief  ' }), 'be brief');
  assert.equal(project.instructionsFor({ instructions: '   ' }), '');
  assert.equal(project.instructionsFor(null), '');
});

test('hasContext reports whether a project carries standing context', () => {
  assert.equal(project.hasContext({ instructions: 'x' }), true);
  assert.equal(project.hasContext({ kbDocIds: ['d1'] }), true);
  assert.equal(project.hasContext({ instructions: '  ', kbDocIds: [] }), false);
  assert.equal(project.hasContext(undefined), false);
});

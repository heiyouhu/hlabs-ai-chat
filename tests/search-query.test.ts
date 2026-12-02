import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// public/js/search-query.js is a browser global (window.HLabsSearchQuery); load
// it into a vm sandbox like the other public/ frontend files.
const sourceUrl = new URL('../public/js/search-query.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');

interface SearchQueryApi {
  parse(raw: unknown): { term: string; folderTerm: string };
  folderMatches(label: unknown, folderTerm: unknown): boolean;
}

function load(): SearchQueryApi {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  new vm.Script(source, { filename: sourceUrl.href }).runInContext(context);
  return (context as { HLabsSearchQuery: SearchQueryApi }).HLabsSearchQuery;
}

const api = load();
// The vm is a separate realm, so return plain values instead of its objects.
const parse = (raw: unknown) => {
  const out = api.parse(raw);
  return { term: out.term, folderTerm: out.folderTerm };
};

test('a bare term searches everything', () => {
  assert.deepEqual(parse('违约'), { term: '违约', folderTerm: '' });
  assert.deepEqual(parse('  违约 责任 '), { term: '违约 责任', folderTerm: '' });
  assert.deepEqual(parse(''), { term: '', folderTerm: '' });
  assert.deepEqual(parse(undefined), { term: '', folderTerm: '' });
});

test('folder: scopes the term without leaking into it', () => {
  assert.deepEqual(parse('folder:研究 违约'), { term: '违约', folderTerm: '研究' });
  assert.deepEqual(parse('违约 folder:研究'), { term: '违约', folderTerm: '研究' });
});

test('folder: accepts a quoted value containing spaces', () => {
  assert.deepEqual(parse('folder:"合同 研究" 违约'), { term: '违约', folderTerm: '合同 研究' });
});

test('a bare folder: lists the folder instead of searching text', () => {
  assert.deepEqual(parse('folder:研究'), { term: '', folderTerm: '研究' });
  assert.deepEqual(parse('folder:'), { term: '', folderTerm: '' });
});

test('the prefix is case-insensitive and word-anchored', () => {
  assert.deepEqual(parse('FOLDER:Research tort'), { term: 'tort', folderTerm: 'Research' });
  // Not a directive when it is part of a word — `myfolder:x` is literal text.
  assert.deepEqual(parse('myfolder:x'), { term: 'myfolder:x', folderTerm: '' });
});

test('a second folder: directive stays in the term rather than being dropped', () => {
  // Silently discarding typed text would misreport what was searched for.
  const result = parse('folder:a folder:b 违约');
  assert.equal(result.folderTerm, 'a');
  assert.match(result.term, /folder:b/);
  assert.match(result.term, /违约/);
});

test('folderMatches is a case-insensitive substring test', () => {
  assert.equal(api.folderMatches('合同法研究', '合同'), true);
  assert.equal(api.folderMatches('合同法研究', 'CONTRACT'), false);
  assert.equal(api.folderMatches('Research', 'res'), true);
  // An empty filter matches everything; an unknown one matches nothing.
  assert.equal(api.folderMatches('任何', ''), true);
  assert.equal(api.folderMatches('任何', undefined), true);
  assert.equal(api.folderMatches('', 'x'), false);
});

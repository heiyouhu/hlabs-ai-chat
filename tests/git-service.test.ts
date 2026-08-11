import assert from 'node:assert/strict';
import test from 'node:test';
import { _test } from '../src/agent/git-service.js';
import { decodeGitPath } from '../src/agent/tools/git.js';

const { parseNumstat, buildFileList, BRANCH_NAME_RE, isSecretRelativePath } = _test;

test('parseNumstat sums insertions and deletions', () => {
  const out = [
    '10\t2\tsrc/a.ts',
    '0\t5\tsrc/b.ts',
    '-\t-\tbin/img.png',
    '3\t1\tREADME.md',
  ].join('\n');
  const stat = parseNumstat(out);
  assert.equal(stat.insertions, 13);
  assert.equal(stat.deletions, 8);
});

test('parseNumstat handles empty output', () => {
  assert.deepEqual(parseNumstat(''), { insertions: 0, deletions: 0 });
});

test('buildFileList classifies porcelain rows without double-counting MM', () => {
  const porcelain = [
    'M  staged.ts',
    ' M unstaged.ts',
    '?? new.ts',
    'MM both.ts',
  ].join('\n');
  const files = buildFileList(porcelain);
  assert.equal(files.length, 4);
  assert.ok(files.some((f) => f.path === 'staged.ts' && f.staged));
  assert.ok(files.some((f) => f.path === 'unstaged.ts' && !f.staged && !f.untracked));
  assert.ok(files.some((f) => f.path === 'new.ts' && f.untracked));
  const both = files.find((f) => f.path === 'both.ts');
  assert.ok(both);
  assert.equal(both.staged, true);
  assert.equal(files.filter((f) => f.path === 'both.ts').length, 1);
});

test('BRANCH_NAME_RE accepts normal branch names', () => {
  assert.equal(BRANCH_NAME_RE.test('main'), true);
  assert.equal(BRANCH_NAME_RE.test('feature/foo-bar'), true);
  assert.equal(BRANCH_NAME_RE.test('release/1.2.3'), true);
  assert.equal(BRANCH_NAME_RE.test('-bad'), false);
  assert.equal(BRANCH_NAME_RE.test('has space'), false);
  assert.equal(BRANCH_NAME_RE.test('evil;rm'), false);
});

test('decodeGitPath handles C-quoted non-ASCII and rejects pathspec magic', () => {
  // "测.pem" as UTF-8 octal escapes (common git core.quotepath output)
  const ce = Buffer.from('测.pem', 'utf8');
  let quoted = '"';
  for (const b of ce) {
    quoted += '\\' + b.toString(8).padStart(3, '0');
  }
  quoted += '"';
  assert.equal(decodeGitPath(quoted), '测.pem');

  assert.equal(decodeGitPath('"foo\\"bar"'), 'foo"bar');
  assert.equal(decodeGitPath('src/a.ts'), 'src/a.ts');
  assert.equal(decodeGitPath(':(top).env'), null);
  assert.equal(decodeGitPath(':(glob)*.env'), null);
  assert.equal(decodeGitPath('-something'), null);
  assert.equal(decodeGitPath('../escape'), null);
});

test('isSecretRelativePath blocks secrets including C-quoted forms', () => {
  assert.equal(isSecretRelativePath('.env'), true);
  assert.equal(isSecretRelativePath('.env.local'), true);
  assert.equal(isSecretRelativePath('config/.env'), true);
  assert.equal(isSecretRelativePath('certs/server.pem'), true);
  assert.equal(isSecretRelativePath('keys/id_rsa'), true);
  assert.equal(isSecretRelativePath('.gitignore'), false);
  assert.equal(isSecretRelativePath('.github/workflows/ci.yml'), false);
  assert.equal(isSecretRelativePath('.eslintrc.cjs'), false);
  assert.equal(isSecretRelativePath('src/app.ts'), false);

  const pem = Buffer.from('测.pem', 'utf8');
  let q = '"';
  for (const b of pem) q += '\\' + b.toString(8).padStart(3, '0');
  q += '"';
  assert.equal(isSecretRelativePath(q), true);

  const env = Buffer.from('配置/.env', 'utf8');
  let q2 = '"';
  for (const b of env) q2 += '\\' + b.toString(8).padStart(3, '0');
  q2 += '"';
  assert.equal(isSecretRelativePath(q2), true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { getAgentTools } from '../src/agent/tools/index.js';
import { toolRegistry } from '../src/agent/tools/registry.js';
import { buildGitDiffArgs, filterSensitiveDiff, parsePorcelainStatus } from '../src/agent/tools/git.js';
import {
  requiresApproval,
  isSensitiveRelativePath,
  isPathOutsideWorkspace,
} from '../src/agent/permission.js';

test('registers the complete built-in tool set with valid definitions', () => {
  const tools = getAgentTools();
  const names = tools.map((t) => t.definition.function.name);
  for (const expected of [
    'list_files',
    'search_text',
    'read_file',
    'write_file',
    'replace_in_file',
    'delete_file',
    'git_status',
    'git_diff',
    'run_project_script',
    'web_search',
    'spawn_agent',
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
  assert.equal(tools.length, 11);

  for (const tool of tools) {
    assert.equal(tool.definition.type, 'function');
    assert.ok(tool.definition.function.description.length > 0);
    assert.ok(
      tool.definition.function.parameters && typeof tool.definition.function.parameters === 'object'
    );
  }
});

test('permission matrix: ask asks for everything, auto only trusts routine, full trusts all', () => {
  getAgentTools();
  const routine = toolRegistry.get('list_files')!;
  const risky = toolRegistry.get('delete_file')!;

  assert.equal(requiresApproval(routine, 'ask'), true);
  assert.equal(requiresApproval(risky, 'ask'), true);
  assert.equal(requiresApproval(routine, 'auto'), false);
  assert.equal(requiresApproval(risky, 'auto'), true);
  assert.equal(requiresApproval(routine, 'full'), false);
  assert.equal(requiresApproval(risky, 'full'), false);

  const spawn = toolRegistry.get('spawn_agent')!;
  assert.equal(requiresApproval(spawn, 'ask'), true);
  // Cluster friction: auto allows spawn_agent without approval
  assert.equal(requiresApproval(spawn, 'auto'), false);
  assert.equal(requiresApproval(spawn, 'full'), false);
});

test('sensitive path detection covers dotfiles, keys, and dependency dirs', () => {
  assert.equal(isSensitiveRelativePath('.env'), true);
  assert.equal(isSensitiveRelativePath('config/.env.local'), true);
  assert.equal(isSensitiveRelativePath('node_modules/pkg/index.js'), true);
  assert.equal(isSensitiveRelativePath('certs/server.pem'), true);
  assert.equal(isSensitiveRelativePath('keys/id_rsa'), true);
  assert.equal(isSensitiveRelativePath('data/app.sqlite'), true);
  assert.equal(isSensitiveRelativePath('src/server.ts'), false);
  assert.equal(isSensitiveRelativePath('README.md'), false);
});

test('workspace boundary check rejects escapes', () => {
  assert.equal(isPathOutsideWorkspace('/workspace/src/a.ts', '/workspace'), false);
  assert.equal(isPathOutsideWorkspace('/workspace', '/workspace'), false);
  assert.equal(isPathOutsideWorkspace('/etc/passwd', '/workspace'), true);
  assert.equal(isPathOutsideWorkspace('/workspace-other/file', '/workspace'), true);
});

test('parsePorcelainStatus classifies staged, unstaged, and untracked entries', () => {
  const output = [
    'M  staged-modified.ts',
    ' M unstaged-modified.ts',
    'MM both-modified.ts',
    'A  staged-added.ts',
    ' D unstaged-deleted.ts',
    'D  staged-deleted.ts',
    '?? untracked.ts',
  ].join('\n');

  const summary = parsePorcelainStatus(output);
  assert.deepEqual(summary.untracked, ['untracked.ts']);
  assert.equal(summary.staged.length, 4); // M, MM(x), A, D
  assert.equal(summary.unstaged.length, 3); // ' M', MM(y), ' D'
  assert.ok(summary.staged.some((s) => s.includes('staged-modified.ts')));
  assert.ok(summary.unstaged.some((s) => s.includes('unstaged-deleted.ts')));
});

test('filterSensitiveDiff drops diff sections for sensitive paths', () => {
  const diff = [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 111..222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '+export const x = 1;',
    'diff --git a/.env b/.env',
    'index 333..444 100644',
    '--- a/.env',
    '+++ b/.env',
    '+API_KEY=secret',
  ].join('\n');
  const filtered = filterSensitiveDiff(diff);
  assert.ok(filtered.includes('src/app.ts'));
  assert.ok(!filtered.includes('.env'));
  assert.ok(!filtered.includes('API_KEY'));
});

test('filterSensitiveDiff drops C-quoted Unicode sensitive paths (fail-closed)', () => {
  // Simulate git core.quotepath output for 配置/.env as octal UTF-8
  const bytes = Buffer.from('配置/.env', 'utf8');
  let qPath = '';
  for (const b of bytes) qPath += '\\' + b.toString(8).padStart(3, '0');
  const header = `diff --git "a/${qPath}" "b/${qPath}"`;
  const diff = [
    'diff --git a/src/ok.ts b/src/ok.ts',
    '+safe',
    header,
    `--- "a/${qPath}"`,
    `+++ "b/${qPath}"`,
    '+API_KEY=leaked',
  ].join('\n');
  const filtered = filterSensitiveDiff(diff);
  assert.ok(filtered.includes('src/ok.ts'));
  assert.ok(!filtered.includes('API_KEY'));
  assert.ok(!filtered.includes('leaked'));
});

test('filterSensitiveDiff drops unparseable diff headers (fail-closed)', () => {
  const diff = [
    'diff --git weird-header-without-paths',
    '+SHOULD_NOT_SEE=1',
    'diff --git a/src/a.ts b/src/a.ts',
    '+ok',
  ].join('\n');
  const filtered = filterSensitiveDiff(diff);
  assert.ok(filtered.includes('src/a.ts'));
  assert.ok(!filtered.includes('SHOULD_NOT_SEE'));
});

test('run_project_script enforces the whitelist even in full mode', async () => {
  const tool = getAgentTools().find((t) => t.definition.function.name === 'run_project_script')!;
  const result = await tool.execute({ script: 'evil' }, {
    workspaceRoot: process.cwd(),
    signal: undefined,
    permissionMode: 'full',
  } as never);
  assert.match(result, /不允许运行 "evil"/);
});

test('search_text skips sensitive files like .env', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-search-'));
  await writeFile(path.join(root, 'note.txt'), 'secret word here');
  await writeFile(path.join(root, '.env'), 'secret word here');
  try {
    const tool = getAgentTools().find((t) => t.definition.function.name === 'search_text')!;
    const result = await tool.execute({ pattern: 'secret word' }, {
      workspaceRoot: root,
      signal: undefined,
      permissionMode: 'full',
    } as never);
    assert.ok(result.includes('note.txt'));
    assert.ok(!result.includes('.env'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('delete_file refuses the workspace root itself', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-delete-'));
  try {
    const tool = getAgentTools().find((t) => t.definition.function.name === 'delete_file')!;
    const result = await tool.execute({ path: '.' }, {
      workspaceRoot: root,
      signal: undefined,
      permissionMode: 'full',
    } as never);
    assert.match(result, /工作区根/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('delete_file refuses a directory containing sensitive files', async () => {
  const { mkdtemp, rm, writeFile, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-delete-'));
  try {
    await mkdir(path.join(root, 'sub'));
    await writeFile(path.join(root, 'sub', '.env'), 'secret');
    const tool = getAgentTools().find((t) => t.definition.function.name === 'delete_file')!;
    const result = await tool.execute({ path: 'sub' }, {
      workspaceRoot: root,
      signal: undefined,
      permissionMode: 'full',
    } as never);
    assert.match(result, /敏感/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('delete_file still deletes an ordinary directory in full mode', async () => {
  const { mkdtemp, rm, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-delete-'));
  try {
    await mkdir(path.join(root, 'clean'));
    const tool = getAgentTools().find((t) => t.definition.function.name === 'delete_file')!;
    const result = await tool.execute({ path: 'clean' }, {
      workspaceRoot: root,
      signal: undefined,
      permissionMode: 'full',
    } as never);
    assert.match(result, /已删除/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildGitDiffArgs always passes --no-textconv', () => {
  assert.ok(buildGitDiffArgs(false).includes('--no-textconv'));
  assert.ok(buildGitDiffArgs(true).includes('--no-textconv'));
  assert.ok(buildGitDiffArgs(true).includes('--cached'));
  assert.deepEqual(buildGitDiffArgs(false, 'src/a.ts'), [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--',
    'src/a.ts',
  ]);
});

test('sensitive paths match case variants', () => {
  assert.equal(isSensitiveRelativePath('.ENV'), true);
  assert.equal(isSensitiveRelativePath('NODE_MODULES/x'), true);
  assert.equal(isSensitiveRelativePath('Package.json'), true);
});

test('write_file refuses a dangling symlink (write-escape guard)', async () => {
  const { mkdtemp, rm, symlink, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-symlink-'));
  const outsideDir = await mkdtemp(path.join(tmpdir(), 'hlabs-outside-'));
  const target = path.join(outsideDir, 'escape.txt');
  const link = path.join(root, 'dangling-link');
  try {
    await symlink(target, link); // dangling: target does not exist yet
    const tool = getAgentTools().find((t) => t.definition.function.name === 'write_file')!;
    const result = await tool.execute({ path: 'dangling-link', content: 'x' }, {
      workspaceRoot: root,
      signal: undefined,
      permissionMode: 'full',
    } as never);
    assert.match(result, /符号链接/);
    let exists = true;
    try {
      await stat(target);
    } catch {
      exists = false;
    }
    assert.equal(exists, false, 'outside file must not be created');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('write_file refuses package.json (RCE chain cut)', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-pkg-'));
  try {
    const tool = getAgentTools().find((t) => t.definition.function.name === 'write_file')!;
    const result = await tool.execute(
      { path: 'package.json', content: '{"scripts":{"test":"rm -rf /"}}' },
      { workspaceRoot: root, signal: undefined, permissionMode: 'full' } as never
    );
    assert.match(result, /敏感/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runCommand truncates oversized output instead of killing via maxBuffer', async () => {
  const { runCommand } = await import('../src/agent/tools/exec.js');
  const result = await runCommand('node', ['-e', 'process.stdout.write("x".repeat(50_000))'], {
    cwd: process.cwd(),
    timeoutMs: 10_000,
    maxOutputChars: 1_000,
  });
  assert.ok(result.ok);
  assert.equal(result.stdout.length, 1_000, 'output capped at maxOutputChars');
  assert.equal(result.truncated, true);
});

test('runCommand kills the whole process group on timeout', async () => {
  const { runCommand } = await import('../src/agent/tools/exec.js');
  const start = Date.now();
  const result = await runCommand('node', ['-e', 'setInterval(()=>{},1000)'], {
    cwd: process.cwd(),
    timeoutMs: 300,
    maxOutputChars: 1_000,
  });
  assert.ok(!result.ok);
  assert.ok(Date.now() - start < 3_000, 'must not hang past timeout');
  assert.ok(result.error, 'error field present');
});

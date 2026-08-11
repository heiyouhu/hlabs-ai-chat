import { runCommand } from './tools/exec.js';
import {
  buildGitDiffArgs,
  decodeGitPath,
  filterSensitiveDiff,
  parsePorcelainStatus,
} from './tools/git.js';
import { isSensitiveRelativePath } from './permission.js';

export { decodeGitPath } from './tools/git.js';

const GIT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 50_000;
const MAX_DIFF_CHARS = 10_000;
const MAX_COMMIT_MSG = 2_000;
const BRANCH_NAME_RE = /^(?![-/.])[A-Za-z0-9._/-]+(?<![-/.])$/;
const MAX_BRANCH_LEN = 200;

/**
 * Secrets that must never be staged by the UI commit panel.
 * Narrower than agent write `isSensitiveRelativePath` (which blocks all
 * dotfiles) so `.gitignore` / `.github` / `.eslintrc` can still be committed.
 */
const SECRET_PATH_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.env\.[^/]+$/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)[^/]*$/i,
  /\.(pem|key|p12|pfx|kdbx|secret)$/i,
  /(^|\/)credentials(\.|$)/i,
  /(^|\/)secrets?\.[^/]+$/i,
];

export function isSecretRelativePath(relativePath: string): boolean {
  const decoded = decodeGitPath(relativePath) ?? relativePath;
  const normalized = decoded.replace(/\\/g, '/');
  return SECRET_PATH_PATTERNS.some((re) => re.test(normalized));
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  untracked: boolean;
}

export interface GitSummary {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  insertions: number;
  deletions: number;
  changedCount: number;
  files: GitFileChange[];
  clean: boolean;
  error?: string;
}

export interface GitBranchInfo {
  isRepo: boolean;
  current: string | null;
  branches: string[];
  error?: string;
}

async function git(
  args: string[],
  workspaceRoot: string,
  signal?: AbortSignal,
  maxOutputChars = MAX_OUTPUT_CHARS
) {
  return runCommand('git', args, {
    cwd: workspaceRoot,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputChars,
    signal,
  });
}

function parseNumstat(output: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number(parts[0]);
    const del = parts[1] === '-' ? 0 : Number(parts[1]);
    if (Number.isFinite(add)) insertions += add;
    if (Number.isFinite(del)) deletions += del;
  }
  return { insertions, deletions };
}

/** One entry per path; staged+unstaged merges into a single row. */
function buildFileList(porcelain: string): GitFileChange[] {
  const summary = parsePorcelainStatus(porcelain);
  const byPath = new Map<string, GitFileChange>();

  const upsert = (
    raw: string,
    staged: boolean,
    untracked: boolean,
    status: string
  ) => {
    // parsePorcelain leaves "M  path" or just path for untracked
    const stripped = raw.replace(/^[A-Z?]{1,2}\s+/, '').trim();
    const filePath = decodeGitPath(stripped) ?? stripped;
    if (!filePath || filePath.startsWith(':')) return;
    const prev = byPath.get(filePath);
    if (!prev) {
      byPath.set(filePath, { path: filePath, status, staged, untracked });
      return;
    }
    byPath.set(filePath, {
      path: filePath,
      status: prev.status === '?' ? status : prev.status,
      staged: prev.staged || staged,
      untracked: prev.untracked && untracked,
    });
  };

  for (const s of summary.staged) {
    const code = s.slice(0, 1).trim() || 'M';
    upsert(s, true, false, code);
  }
  for (const u of summary.unstaged) {
    const code = u.slice(0, 1).trim() || 'M';
    upsert(u, false, false, code);
  }
  for (const t of summary.untracked) {
    upsert(t, false, true, '?');
  }
  return [...byPath.values()];
}

export async function getGitSummary(
  workspaceRoot: string,
  signal?: AbortSignal
): Promise<GitSummary> {
  const empty: GitSummary = {
    isRepo: false,
    branch: null,
    ahead: 0,
    behind: 0,
    insertions: 0,
    deletions: 0,
    changedCount: 0,
    files: [],
    clean: true,
  };

  const repoCheck = await git(['rev-parse', '--is-inside-work-tree'], workspaceRoot, signal);
  if (!repoCheck.ok) return empty;

  const branchRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'], workspaceRoot, signal);
  const branch = branchRes.ok ? branchRes.stdout.trim() || null : null;

  const statusRes = await git(['status', '--porcelain', '-z'], workspaceRoot, signal);
  if (!statusRes.ok) {
    // fallback without -z
    const fallback = await git(['status', '--porcelain'], workspaceRoot, signal);
    if (!fallback.ok) {
      return {
        ...empty,
        isRepo: true,
        branch,
        error: fallback.stderr || fallback.error || 'git status failed',
      };
    }
    return finishSummary(workspaceRoot, branch, fallback.stdout, signal);
  }

  // -z: entries separated by NUL; XY path\0 or for rename XY old\0new\0
  const files = buildFileListFromZ(statusRes.stdout);
  return finishSummaryFromFiles(workspaceRoot, branch, files, signal);
}

function buildFileListFromZ(buf: string): GitFileChange[] {
  const parts = buf.split('\0').filter((p) => p.length > 0);
  const byPath = new Map<string, GitFileChange>();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 3) continue;
    const x = entry[0];
    const y = entry[1];
    // path starts after "XY "
    let filePath = entry.slice(3);
    // rename/copy: next NUL field is the other path; porcelain -z puts status+path then other path
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < parts.length) {
      // entry is "XY oldpath", next is newpath
      filePath = parts[++i];
    }
    const decoded = decodeGitPath(filePath) ?? filePath;
    if (!decoded || decoded.startsWith(':')) continue;

    if (x === '?' && y === '?') {
      byPath.set(decoded, { path: decoded, status: '?', staged: false, untracked: true });
      continue;
    }
    const staged = x !== ' ' && x !== '?';
    const unstaged = y !== ' ' && y !== '?';
    const status = (staged ? x : y).trim() || 'M';
    const prev = byPath.get(decoded);
    byPath.set(decoded, {
      path: decoded,
      status: prev && prev.status !== '?' ? prev.status : status,
      staged: (prev?.staged ?? false) || staged,
      untracked: false,
    });
    // if only unstaged, mark staged false unless already staged
    if (!staged && unstaged && prev) {
      /* keep staged flag from prev */
    }
  }
  return [...byPath.values()];
}

async function finishSummary(
  workspaceRoot: string,
  branch: string | null,
  porcelain: string,
  signal?: AbortSignal
): Promise<GitSummary> {
  return finishSummaryFromFiles(workspaceRoot, branch, buildFileList(porcelain), signal);
}

async function finishSummaryFromFiles(
  workspaceRoot: string,
  branch: string | null,
  files: GitFileChange[],
  signal?: AbortSignal
): Promise<GitSummary> {
  let ahead = 0;
  let behind = 0;
  const tracking = await git(
    ['rev-list', '--left-right', '--count', 'HEAD...@{u}'],
    workspaceRoot,
    signal
  );
  if (tracking.ok) {
    const [a, b] = tracking.stdout.trim().split(/\s+/);
    ahead = Number(a) || 0;
    behind = Number(b) || 0;
  }

  const [unstagedStat, stagedStat] = await Promise.all([
    git(['diff', '--numstat', '--no-ext-diff', '--no-renames'], workspaceRoot, signal),
    git(['diff', '--cached', '--numstat', '--no-ext-diff', '--no-renames'], workspaceRoot, signal),
  ]);
  const u = unstagedStat.ok ? parseNumstat(unstagedStat.stdout) : { insertions: 0, deletions: 0 };
  const s = stagedStat.ok ? parseNumstat(stagedStat.stdout) : { insertions: 0, deletions: 0 };

  return {
    isRepo: true,
    branch,
    ahead,
    behind,
    insertions: u.insertions + s.insertions,
    deletions: u.deletions + s.deletions,
    changedCount: files.length,
    files: files.slice(0, 200),
    clean: files.length === 0,
  };
}

export async function listGitBranches(
  workspaceRoot: string,
  signal?: AbortSignal
): Promise<GitBranchInfo> {
  const repoCheck = await git(['rev-parse', '--is-inside-work-tree'], workspaceRoot, signal);
  if (!repoCheck.ok) {
    return { isRepo: false, current: null, branches: [] };
  }

  const currentRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'], workspaceRoot, signal);
  const current = currentRes.ok ? currentRes.stdout.trim() || null : null;

  const listRes = await git(['branch', '--format=%(refname:short)'], workspaceRoot, signal);
  if (!listRes.ok) {
    return {
      isRepo: true,
      current,
      branches: current ? [current] : [],
      error: listRes.stderr || listRes.error || 'git branch failed',
    };
  }

  const branches = listRes.stdout
    .split('\n')
    .map((b) => b.trim())
    .filter(Boolean);
  return { isRepo: true, current, branches };
}

export async function checkoutBranch(
  workspaceRoot: string,
  branch: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; error?: string; branch?: string }> {
  if (typeof branch !== 'string' || !branch || branch.length > MAX_BRANCH_LEN) {
    return { ok: false, error: '无效的分支名' };
  }
  if (!BRANCH_NAME_RE.test(branch) || branch.includes('..')) {
    return { ok: false, error: '分支名包含非法字符' };
  }

  const repoCheck = await git(['rev-parse', '--is-inside-work-tree'], workspaceRoot, signal);
  if (!repoCheck.ok) return { ok: false, error: '当前目录不是 Git 仓库' };

  const dirty = await git(['status', '--porcelain'], workspaceRoot, signal);
  if (dirty.ok && dirty.stdout.trim()) {
    return { ok: false, error: '工作区有未提交变更，请先提交或贮藏后再切换分支' };
  }
  if (!dirty.ok && dirty.code !== 0) {
    return {
      ok: false,
      error: (dirty.stderr || dirty.error || '无法检查工作区状态').slice(0, 500),
    };
  }

  const result = await git(['checkout', branch], workspaceRoot, signal);
  if (!result.ok) {
    return {
      ok: false,
      error: (result.stderr || result.error || 'checkout 失败').slice(0, 500),
    };
  }
  return { ok: true, branch };
}

/**
 * Unstage paths safely. On repositories with no commits yet, `git reset HEAD`
 * fails — fall back to `git rm --cached` / `git reset` without HEAD.
 */
async function unstagePaths(
  workspaceRoot: string,
  paths: string[],
  signal?: AbortSignal
): Promise<{ ok: boolean; error?: string }> {
  if (paths.length === 0) return { ok: true };
  // Never pass pathspec magic through to git
  const safe = paths.filter((p) => {
    const d = decodeGitPath(p);
    return d && !d.startsWith(':') && !d.startsWith('-');
  }) as string[];
  if (safe.length === 0) return { ok: true };

  const reset = await git(['reset', '-q', 'HEAD', '--', ...safe], workspaceRoot, signal);
  if (reset.ok) return { ok: true };

  // Zero-commit repo: HEAD missing — use rm --cached
  const rm = await git(['rm', '-f', '--cached', '--', ...safe], workspaceRoot, signal);
  if (rm.ok) return { ok: true };

  return {
    ok: false,
    error: (rm.stderr || reset.stderr || rm.error || reset.error || '无法取消暂存敏感文件').slice(
      0,
      500
    ),
  };
}

export async function commitChanges(
  workspaceRoot: string,
  message: string,
  options: { push?: boolean; signal?: AbortSignal } = {}
): Promise<{ ok: boolean; error?: string; pushed?: boolean; stdout?: string }> {
  const msg = typeof message === 'string' ? message.trim() : '';
  if (!msg || msg.length > MAX_COMMIT_MSG) {
    return { ok: false, error: `提交信息须为 1–${MAX_COMMIT_MSG} 字符` };
  }

  const repoCheck = await git(
    ['rev-parse', '--is-inside-work-tree'],
    workspaceRoot,
    options.signal
  );
  if (!repoCheck.ok) return { ok: false, error: '当前目录不是 Git 仓库' };

  const addRes = await git(['add', '-A'], workspaceRoot, options.signal);
  if (!addRes.ok) {
    return { ok: false, error: (addRes.stderr || addRes.error || 'git add 失败').slice(0, 500) };
  }

  // Prefer -z so non-ASCII paths are not C-quoted
  const stagedZ = await git(['diff', '--cached', '--name-only', '-z'], workspaceRoot, options.signal);
  let stagedPaths: string[] = [];
  if (stagedZ.ok) {
    stagedPaths = stagedZ.stdout
      .split('\0')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => decodeGitPath(p) ?? p);
  } else {
    const staged = await git(['diff', '--cached', '--name-only'], workspaceRoot, options.signal);
    if (staged.ok) {
      stagedPaths = staged.stdout
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => decodeGitPath(p) ?? p)
        .filter((p): p is string => !!p);
    }
  }

  const secrets = stagedPaths.filter((p) => p && isSecretRelativePath(p));
  if (secrets.length > 0) {
    const unstage = await unstagePaths(workspaceRoot, secrets, options.signal);
    if (!unstage.ok) {
      // Hard fail — never commit if we cannot unstage secrets
      await git(['reset', '-q'], workspaceRoot, options.signal).catch(() => undefined);
      return { ok: false, error: unstage.error || '无法排除敏感文件，已中止提交' };
    }
  }

  const stillStaged = await git(['diff', '--cached', '--quiet'], workspaceRoot, options.signal);
  if (stillStaged.ok) {
    return { ok: false, error: '没有可提交的变更（或仅含敏感文件）' };
  }
  if (stillStaged.code !== 1) {
    return {
      ok: false,
      error: (stillStaged.stderr || stillStaged.error || '无法检查暂存区').slice(0, 500),
    };
  }

  // Final safety: re-list staged and abort if any secret remains
  const recheck = await git(['diff', '--cached', '--name-only', '-z'], workspaceRoot, options.signal);
  if (recheck.ok) {
    const left = recheck.stdout
      .split('\0')
      .filter(Boolean)
      .map((p) => decodeGitPath(p) ?? p)
      .filter((p) => p && isSecretRelativePath(p));
    if (left.length > 0) {
      await unstagePaths(workspaceRoot, left, options.signal);
      return { ok: false, error: `敏感文件仍在暂存区，已中止: ${left.slice(0, 5).join(', ')}` };
    }
  }

  const commitRes = await git(['commit', '-m', msg], workspaceRoot, options.signal);
  if (!commitRes.ok) {
    return {
      ok: false,
      error: (commitRes.stderr || commitRes.error || 'git commit 失败').slice(0, 500),
    };
  }

  let pushed = false;
  if (options.push) {
    const pushRes = await git(['push'], workspaceRoot, options.signal);
    if (!pushRes.ok) {
      return {
        ok: true,
        pushed: false,
        error: `已提交，但推送失败: ${(pushRes.stderr || pushRes.error || '').slice(0, 400)}`,
        stdout: commitRes.stdout.trim(),
      };
    }
    pushed = true;
  }

  return { ok: true, pushed, stdout: commitRes.stdout.trim() };
}

export async function getGitDiff(
  workspaceRoot: string,
  opts: { path?: string; cached?: boolean; signal?: AbortSignal } = {}
): Promise<{ ok: boolean; diff?: string; error?: string }> {
  if (opts.path) {
    const decoded = decodeGitPath(opts.path);
    if (!decoded || decoded.startsWith(':') || isSensitiveRelativePath(decoded)) {
      return { ok: false, error: `不允许查看敏感文件的差异: ${opts.path}` };
    }
    opts = { ...opts, path: decoded };
  }
  const cmdArgs = buildGitDiffArgs(!!opts.cached, opts.path);
  const result = await git(cmdArgs, workspaceRoot, opts.signal, MAX_DIFF_CHARS);
  if (!result.ok) {
    return { ok: false, error: result.stderr || result.error || 'git diff 失败' };
  }
  const output = filterSensitiveDiff(result.stdout.trim());
  if (!output) return { ok: true, diff: '' };
  return { ok: true, diff: output.slice(0, MAX_DIFF_CHARS) };
}

/** Pure helpers exported for unit tests. */
export const _test = {
  parseNumstat,
  buildFileList,
  buildFileListFromZ,
  BRANCH_NAME_RE,
  isSecretRelativePath,
  decodeGitPath,
};

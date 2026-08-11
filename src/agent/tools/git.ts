import { defineTool, toolRegistry } from './registry.js';
import { runCommand } from './exec.js';
import { isSensitiveRelativePath } from '../permission.js';
import type { ToolContext } from '../types.js';

const MAX_OUTPUT_CHARS = 10_000;
const GIT_TIMEOUT_MS = 15_000;

/**
 * Decode git path output (C-quoted UTF-8 / escapes). Rejects pathspec magic.
 * Shared by git_diff filtering and the Git panel service.
 */
export function decodeGitPath(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (s.startsWith(':') || s.startsWith('-')) return null;
  if (s.includes('\0')) return null;

  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const next = s[++i];
      if (next === undefined) break;
      switch (next) {
        case 'n':
          out += '\n';
          break;
        case 't':
          out += '\t';
          break;
        case 'r':
          out += '\r';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case '"':
        case '\\':
          out += next;
          break;
        case 'a':
          out += '\x07';
          break;
        case 'v':
          out += '\v';
          break;
        default: {
          if (next >= '0' && next <= '7') {
            let oct = next;
            for (let k = 0; k < 2 && i + 1 < s.length; k++) {
              const d = s[i + 1];
              if (d < '0' || d > '7') break;
              oct += d;
              i++;
            }
            out += String.fromCharCode(Number.parseInt(oct, 8));
          } else {
            out += next;
          }
        }
      }
    }
    try {
      const bytes = Buffer.from(out, 'binary');
      const asUtf8 = bytes.toString('utf8');
      if (!asUtf8.includes('\uFFFD') && Buffer.from(asUtf8, 'utf8').equals(bytes)) {
        s = asUtf8;
      } else {
        s = out;
      }
    } catch {
      s = out;
    }
  }

  s = s.replace(/\\/g, '/');
  if (s.startsWith('/') || s.startsWith('~/') || s.includes('://')) return null;
  if (s.split('/').some((p) => p === '..')) return null;
  return s;
}

/** Tokenize `diff --git` path args (handles C-quoted tokens with spaces). */
export function tokenizeDiffGitArgs(rest: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let raw = '"';
      let j = i + 1;
      while (j < rest.length) {
        const c = rest[j];
        raw += c;
        if (c === '\\' && j + 1 < rest.length) {
          raw += rest[j + 1];
          j += 2;
          continue;
        }
        j++;
        if (c === '"') break;
      }
      out.push(raw);
      i = j;
    } else {
      let j = i;
      while (j < rest.length && rest[j] !== ' ') j++;
      out.push(rest.slice(i, j));
      i = j;
    }
  }
  return out;
}

/**
 * Extract workspace-relative path from a `diff --git` header's b/ side.
 * Returns null when the header cannot be parsed (caller must fail-closed).
 */
export function pathFromDiffHeader(header: string): string | null {
  if (!header.startsWith('diff --git ')) return null;
  const tokens = tokenizeDiffGitArgs(header.slice('diff --git '.length));
  if (tokens.length < 2) return null;
  // Prefer b/ (new) side; fall back to last token
  let bToken = tokens.find((t) => {
    const d = decodeGitPath(t);
    return d?.startsWith('b/') || t.startsWith('b/') || t.startsWith('"b/');
  });
  if (!bToken) bToken = tokens[tokens.length - 1];
  const decoded = decodeGitPath(bToken);
  if (!decoded) return null;
  if (decoded.startsWith('a/') || decoded.startsWith('b/')) return decoded.slice(2) || null;
  return decoded;
}

/**
 * Drop diff sections for sensitive paths (e.g. .env) so git_diff cannot leak
 * credentials. Fail-closed: unparseable headers are dropped entirely.
 */
export function filterSensitiveDiff(output: string): string {
  const sections: string[][] = [];
  let current: string[] = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (current.length > 0) sections.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current);

  return sections
    .filter((section) => {
      const header = section[0] ?? '';
      if (!header.startsWith('diff --git ')) {
        // preamble (e.g. "diff --cc") — drop rather than leak
        return false;
      }
      const rel = pathFromDiffHeader(header);
      // Fail-closed: unknown / unparseable → hide section
      if (!rel) return false;
      return !isSensitiveRelativePath(rel);
    })
    .flat()
    .join('\n');
}

async function git(args: string[], context: ToolContext) {
  return runCommand('git', args, {
    cwd: context.workspaceRoot,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputChars: MAX_OUTPUT_CHARS,
    signal: context.signal,
  });
}

export interface StatusSummary {
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

/**
 * Parse `git status --porcelain` output. Each line is `XY path` where X is the
 * index (staged) state and Y the worktree (unstaged) state; `??` is untracked.
 */
export function parsePorcelainStatus(output: string): StatusSummary {
  const summary: StatusSummary = { staged: [], unstaged: [], untracked: [] };

  // Merge conflict status codes: both columns are conflict sides, not staged/unstaged
  const MERGE_CONFLICT_CODES = new Set(['U', 'A', 'D']);

  for (const line of output.split('\n')) {
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    let filePath = line.slice(3);

    // Strip rename/copy source prefix: "ORIG_PATH -> NEW_PATH" → "NEW_PATH"
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop()!;
    }

    // Untracked files
    if (x === '?' && y === '?') {
      summary.untracked.push(filePath);
      continue;
    }

    // Ignored files (only present with --ignored)
    if (x === '!' && y === '!') continue;

    // Merge conflicts: both columns indicate conflict sides
    if (MERGE_CONFLICT_CODES.has(x) && MERGE_CONFLICT_CODES.has(y)) {
      summary.unstaged.push(`冲突  ${filePath}`);
      continue;
    }

    // Normal staged/unstaged interpretation
    if (x !== ' ' && x !== '?') summary.staged.push(`${x}  ${filePath}`);
    if (y !== ' ' && y !== '?') summary.unstaged.push(`${y}  ${filePath}`);
  }
  return summary;
}

async function gitStatus(_args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const repoCheck = await git(['rev-parse', '--is-inside-work-tree'], context);
  if (!repoCheck.ok) return '当前工作区不是 Git 仓库';

  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], context);
  const status = await git(['status', '--porcelain'], context);
  if (!status.ok) {
    return `Git 状态获取失败: ${status.stderr || status.error || `exit ${status.code}`}`;
  }

  const lines: string[] = [`📂 当前分支: ${branch.ok ? branch.stdout.trim() : '(unknown)'}`];

  const tracking = await git(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], context);
  if (tracking.ok) {
    const [ahead, behind] = tracking.stdout.trim().split('\t');
    if (ahead !== undefined && behind !== undefined) {
      lines.push(`与远程分支: 领先 ${ahead} / 落后 ${behind}`);
    }
  }

  const summary = parsePorcelainStatus(status.stdout);
  const total = summary.staged.length + summary.unstaged.length + summary.untracked.length;
  if (total === 0) {
    lines.push('', '工作区干净，无变更');
  } else {
    if (summary.staged.length > 0) {
      lines.push('', `📌 暂存的变更 (${summary.staged.length}):`, ...summary.staged);
    }
    if (summary.unstaged.length > 0) {
      lines.push('', `📝 未暂存的变更 (${summary.unstaged.length}):`, ...summary.unstaged);
    }
    if (summary.untracked.length > 0) {
      lines.push('', `❓ 未跟踪的文件 (${summary.untracked.length}):`, ...summary.untracked);
    }
    lines.push('', `总计 ${total} 个变更`);
  }

  return lines.join('\n').slice(0, MAX_OUTPUT_CHARS);
}

/** Build `git diff` args: color/ext-diff/textconv/renames off, optional --cached/path. */
export function buildGitDiffArgs(cached: boolean, filePath?: string): string[] {
  const cmdArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
  if (cached) cmdArgs.splice(1, 0, '--cached');
  if (filePath) cmdArgs.push('--', filePath);
  return cmdArgs;
}

async function gitDiff(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const filePath = args.path ? String(args.path) : undefined;
  const cached = args.cached === true;

  if (filePath && isSensitiveRelativePath(filePath.replace(/\\/g, '/'))) {
    return `错误：不允许查看敏感文件的差异: ${filePath}`;
  }

  const cmdArgs = buildGitDiffArgs(cached, filePath);

  const result = await git(cmdArgs, context);
  if (!result.ok) {
    return `Git diff 获取失败: ${result.stderr || result.error || `exit ${result.code}`}`;
  }
  const output = filterSensitiveDiff(result.stdout.trim());
  if (!output) return '没有差异';

  const lines = output.split('\n');
  if (lines.length > 200) {
    return `${lines.slice(0, 200).join('\n')}\n\n... (差异较大，仅显示前 200 行，共 ${lines.length} 行)`;
  }
  return `📊 差异:\n\`\`\`diff\n${output}\n\`\`\``;
}

export function registerGitTools(): void {
  toolRegistry.registerAll([
    defineTool({
      name: 'git_status',
      description:
        '查看当前 Git 仓库的工作区状态：当前分支、暂存/未暂存/未跟踪变更、与远程的 ahead/behind 情况。',
      risk: 'routine',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: gitStatus,
    }),
    defineTool({
      name: 'git_diff',
      description: '查看文件差异。可指定文件路径查看特定文件的 diff。',
      risk: 'routine',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '可选的文件路径，查看特定文件的差异' },
          cached: {
            type: 'boolean',
            description: '是否查看暂存区（staged）的差异',
            default: false,
          },
        },
        required: [],
      },
      execute: gitDiff,
    }),
  ]);
}

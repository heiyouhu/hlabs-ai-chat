import { promises as fs } from 'fs';
import path from 'path';
import { defineTool, toolRegistry } from './registry.js';
import { isPathOutsideWorkspace, isSensitiveRelativePath } from '../permission.js';
import type { ToolContext } from '../types.js';

const MAX_FILE_SIZE = 1_000_000; // 1MB
const MAX_WALK_DEPTH = 8;
const MAX_LIST_FILES = 200;
const MAX_SEARCH_DEPTH = 10;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILES_SCANNED = 2_000;

interface ResolvedTarget {
  resolved: string;
  /** Workspace-relative path used for sensitive-path checks and display. */
  relative: string;
}

/**
 * Resolve a user-supplied path and enforce the workspace boundary.
 * Returns an error string (user-facing) or the resolved target.
 */
async function resolveTarget(
  context: ToolContext,
  userPath: string
): Promise<ResolvedTarget | string> {
  // Canonical workspace root so symlink roots match realpath targets.
  let workspaceRoot = path.resolve(context.workspaceRoot);
  try {
    workspaceRoot = await fs.realpath(workspaceRoot);
  } catch {
    // fall back to resolved path if realpath fails
  }

  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(workspaceRoot, userPath);

  // Resolve symlinks to prevent symlink traversal
  let resolved: string;
  try {
    resolved = await fs.realpath(candidate);
  } catch {
    // Non-existent path OR dangling symlink target.
    try {
      const lstat = await fs.lstat(candidate);
      if (lstat.isSymbolicLink()) {
        return `错误：不允许通过符号链接路径写入（${candidate}）`;
      }
    } catch {
      // lstat failed (ENOENT) → genuinely new path, fine.
    }
    const dir = path.dirname(candidate);
    try {
      const realDir = await fs.realpath(dir);
      resolved = path.join(realDir, path.basename(candidate));
    } catch {
      return `错误：无法解析路径 ${candidate}`;
    }
  }

  if (isPathOutsideWorkspace(resolved, workspaceRoot)) {
    return `错误：路径 ${resolved} 不在工作区内（${workspaceRoot}）`;
  }
  return { resolved, relative: path.relative(workspaceRoot, resolved) || '.' };
}

async function statOrNull(target: string) {
  try {
    return await fs.stat(target);
  } catch {
    return null;
  }
}

/* ─── list_files ─── */

async function listFiles(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const rawPath = String(args.path ?? '.');
  const depth = Math.min(Number(args.depth) || 1, MAX_WALK_DEPTH);
  const target = await resolveTarget(context, rawPath);
  if (typeof target === 'string') return target;

  const stat = await statOrNull(target.resolved);
  if (!stat) return `路径不存在: ${rawPath}`;
  if (!stat.isDirectory()) return `不是目录: ${rawPath}`;

  const entries: string[] = [];
  await walkDir(target.resolved, '', depth, entries, context.signal);
  if (entries.length === 0) return `目录为空: ${rawPath}`;
  return `📂 ${rawPath} (共 ${entries.length} 项):\n${entries.join('\n')}`;
}

async function walkDir(
  base: string,
  relative: string,
  depth: number,
  entries: string[],
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted || entries.length >= MAX_LIST_FILES) return;
  let dirents;
  try {
    dirents = await fs.readdir(path.join(base, relative), { withFileTypes: true });
  } catch {
    return; // skip unreadable dirs
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  for (const dirent of dirents) {
    if (signal?.aborted) return;

    // Skip hidden files/dirs, node_modules, and dist (consistent with searchInDir)
    if (dirent.name.startsWith('.') || dirent.name === 'node_modules' || dirent.name === 'dist') {
      continue;
    }
    if (entries.length >= MAX_LIST_FILES) {
      entries.push('... (达到显示上限)');
      return;
    }
    const childRel = relative ? `${relative}/${dirent.name}` : dirent.name;
    entries.push(`${dirent.isDirectory() ? '📁' : '📄'} ${childRel}`);
    if (dirent.isDirectory() && depth > 1) {
      await walkDir(base, childRel, depth - 1, entries, signal);
    }
  }
}

/* ─── search_text ─── */

interface SearchState {
  matches: string[];
  scanned: number;
  truncated: boolean;
}

async function searchText(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const pattern = String(args.pattern ?? '');
  if (!pattern) return '请提供搜索模式 (pattern)';
  const rawPath = String(args.path ?? '.');
  const target = await resolveTarget(context, rawPath);
  if (typeof target === 'string') return target;

  const stat = await statOrNull(target.resolved);
  if (!stat) return `路径不存在: ${rawPath}`;

  // Canonicalize the root so relative paths stay inside it (tmpdir symlinks
  // like /var → /private/var would otherwise yield '..'-prefixed paths).
  let root = path.resolve(context.workspaceRoot);
  try {
    root = await fs.realpath(root);
  } catch {
    // fall back to the resolved path
  }

  const state: SearchState = { matches: [], scanned: 0, truncated: false };
  await searchInDir(target.resolved, pattern, state, root, MAX_SEARCH_DEPTH, context.signal);

  if (state.matches.length === 0) return `未找到包含 "${pattern}" 的文件`;
  const note = state.truncated ? '\n... (搜索范围较大，结果可能不完整)' : '';
  return `🔍 找到 ${state.matches.length} 个匹配 "${pattern}" 的文件:\n${state.matches.join('\n')}${note}`;
}

async function searchInDir(
  dirPath: string,
  pattern: string,
  state: SearchState,
  workspaceRoot: string,
  depth: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted || depth <= 0) return;
  if (state.matches.length >= MAX_SEARCH_MATCHES || state.scanned >= MAX_SEARCH_FILES_SCANNED) {
    state.truncated = true;
    return;
  }
  let dirents;
  try {
    dirents = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const dirent of dirents) {
    if (signal?.aborted) return;
    if (state.matches.length >= MAX_SEARCH_MATCHES || state.scanned >= MAX_SEARCH_FILES_SCANNED) {
      state.truncated = true;
      return;
    }
    if (dirent.name.startsWith('.') || dirent.name === 'node_modules' || dirent.name === 'dist') {
      continue;
    }
    const full = path.join(dirPath, dirent.name);
    if (dirent.isDirectory()) {
      await searchInDir(full, pattern, state, workspaceRoot, depth - 1, signal);
      continue;
    }
    if (!dirent.isFile()) continue;
    const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
    if (isSensitiveRelativePath(rel)) continue;
    state.scanned++;
    try {
      const stat = await fs.stat(full);
      if (stat.size > MAX_FILE_SIZE) continue;
      const content = await fs.readFile(full, 'utf-8');
      if (content.includes(pattern)) {
        state.matches.push(`📄 ${path.relative(workspaceRoot, full).replace(/\\/g, '/')}`);
      }
    } catch {
      // binary or unreadable
    }
  }
}

/* ─── read_file ─── */

async function readFile(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const rawPath = String(args.path ?? '');
  if (!rawPath) return '请提供文件路径';
  const target = await resolveTarget(context, rawPath);
  if (typeof target === 'string') return target;
  if (isSensitiveRelativePath(target.relative)) return `错误：不允许读取敏感文件: ${rawPath}`;

  const stat = await statOrNull(target.resolved);
  if (!stat) return `文件不存在: ${rawPath}`;
  if (stat.isDirectory()) return `这是一个目录，不是文件: ${rawPath}`;
  if (stat.size > MAX_FILE_SIZE) {
    return `文件过大 (${(stat.size / 1024 / 1024).toFixed(1)}MB)，无法读取`;
  }

  const content = await fs.readFile(target.resolved, 'utf-8');
  const lines = content.split('\n');
  const offset = Math.max(0, Number(args.offset) || 0);
  const limit = Math.min(Number(args.limit) || lines.length, lines.length - offset);
  const snippet = lines.slice(offset, offset + limit);

  const rangeNote = limit < lines.length ? `, 显示 ${offset + 1}-${offset + limit} 行` : '';
  return `📄 ${rawPath} (${lines.length} 行${rangeNote}):\n\`\`\`\n${snippet.join('\n')}\n\`\`\``;
}

/* ─── write_file ─── */

async function writeFile(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const rawPath = String(args.path ?? '');
  const content = String(args.content ?? '');
  if (!rawPath) return '请提供文件路径';
  if (content.length > MAX_FILE_SIZE) {
    return `内容过大 (${content.length} 字符)，最大允许 ${MAX_FILE_SIZE} 字符`;
  }
  const target = await resolveTarget(context, rawPath);
  if (typeof target === 'string') return target;
  if (isSensitiveRelativePath(target.relative)) return `错误：不允许写入敏感路径: ${rawPath}`;

  await fs.mkdir(path.dirname(target.resolved), { recursive: true });
  await fs.writeFile(target.resolved, content, 'utf-8');
  return `✅ 已写入 ${rawPath} (${content.length} 字符)`;
}

/* ─── replace_in_file ─── */

async function replaceInFile(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const rawPath = String(args.path ?? '');
  const oldStr = String(args.old_string ?? '');
  const newStr = String(args.new_string ?? '');
  if (!rawPath || !oldStr) return '请提供文件路径和要替换的文本';
  if (newStr.length > MAX_FILE_SIZE) {
    return `替换内容过大 (${(newStr.length / 1024 / 1024).toFixed(1)}MB)，上限 ${MAX_FILE_SIZE} 字符`;
  }
  const target = await resolveTarget(context, rawPath);
  if (typeof target === 'string') return target;
  if (isSensitiveRelativePath(target.relative)) return `错误：不允许修改敏感文件: ${rawPath}`;

  const stat = await statOrNull(target.resolved);
  if (!stat) return `文件不存在: ${rawPath}`;
  if (stat.size > MAX_FILE_SIZE) {
    return `文件过大 (${(stat.size / 1024 / 1024).toFixed(1)}MB)，无法替换`;
  }

  const content = await fs.readFile(target.resolved, 'utf-8');
  if (!content.includes(oldStr)) return `未找到要替换的文本: "${oldStr.slice(0, 50)}..."`;

  // Use slice so `$&` / `$`` / `$'` in newStr are not treated as replace patterns.
  const idx = content.indexOf(oldStr);
  const next =
    idx === -1 ? content : content.slice(0, idx) + newStr + content.slice(idx + oldStr.length);
  if (next.length > MAX_FILE_SIZE) {
    return `替换后文件将超过上限 (${(next.length / 1024 / 1024).toFixed(1)}MB)，已中止`;
  }
  await fs.writeFile(target.resolved, next, 'utf-8');
  return `✅ 已替换 ${rawPath} (1 处)`;
}

/* ─── delete_file ─── */

async function deleteFile(args: Record<string, unknown>, context: ToolContext): Promise<string> {
  const rawPath = String(args.path ?? '');
  if (!rawPath) return '请提供文件路径';

  // Resolve WITHOUT following the final symlink so `rm` of a link never
  // recursively deletes the link target directory outside the intended path.
  let workspaceRoot = path.resolve(context.workspaceRoot);
  try {
    workspaceRoot = await fs.realpath(workspaceRoot);
  } catch {
    /* keep resolved */
  }
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(workspaceRoot, rawPath);

  let linkPath: string;
  let isSymlink = false;
  try {
    const lst = await fs.lstat(candidate);
    isSymlink = lst.isSymbolicLink();
    if (isSymlink) {
      const parent = await fs.realpath(path.dirname(candidate));
      linkPath = path.join(parent, path.basename(candidate));
    } else {
      linkPath = await fs.realpath(candidate);
    }
  } catch {
    return `路径不存在: ${rawPath}`;
  }

  if (isPathOutsideWorkspace(linkPath, workspaceRoot)) {
    return `错误：路径 ${linkPath} 不在工作区内（${workspaceRoot}）`;
  }
  const relative = path.relative(workspaceRoot, linkPath) || '.';
  if (relative === '.') return '错误：不允许删除工作区根目录';
  if (isSensitiveRelativePath(relative)) return `错误：不允许删除敏感路径: ${rawPath}`;

  if (isSymlink) {
    await fs.unlink(linkPath);
    return `✅ 已删除符号链接: ${rawPath}`;
  }

  const stat = await statOrNull(linkPath);
  if (!stat) return `路径不存在: ${rawPath}`;

  if (stat.isDirectory()) {
    const sensitiveInside = await findSensitiveInside(linkPath, context.signal);
    if (sensitiveInside) {
      return `错误：目录内包含敏感文件（${sensitiveInside}），请先单独处理`;
    }
    await fs.rm(linkPath, { recursive: true });
    return `✅ 已删除目录: ${rawPath}`;
  }
  await fs.unlink(linkPath);
  return `✅ 已删除文件: ${rawPath}`;
}

/** Find the first sensitive relative path inside a directory tree (best-effort). */
async function findSensitiveInside(dir: string, signal?: AbortSignal): Promise<string | null> {
  const stack = [dir];
  while (stack.length > 0 && !signal?.aborted) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (signal?.aborted) return null;
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (isSensitiveRelativePath(rel)) return rel;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return null;
}

/* ─── registration ─── */

export function registerFSTools(): void {
  toolRegistry.registerAll([
    defineTool({
      name: 'list_files',
      description: '列出指定目录下的文件和子目录。支持递归遍历（depth 参数）。',
      risk: 'routine',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录路径（相对于工作区根目录）', default: '.' },
          depth: { type: 'number', description: '递归深度（默认 1，最大 8）', default: 1 },
        },
        required: [],
      },
      execute: listFiles,
    }),
    defineTool({
      name: 'search_text',
      description:
        '在文件内容中搜索指定文本。精确文本匹配（区分大小写、不支持正则），会递归搜索所有非二进制文件。',
      risk: 'routine',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要搜索的精确文本（区分大小写、不支持正则）' },
          path: { type: 'string', description: '搜索起始目录（默认工作区根目录）', default: '.' },
        },
        required: ['pattern'],
      },
      execute: searchText,
    }),
    defineTool({
      name: 'read_file',
      description: '读取指定文件的内容。支持 offset 和 limit 参数分段读取。',
      risk: 'routine',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对于工作区根目录）' },
          offset: { type: 'number', description: '起始行号（从 0 开始）' },
          limit: { type: 'number', description: '读取行数' },
        },
        required: ['path'],
      },
      execute: readFile,
    }),
    defineTool({
      name: 'write_file',
      description: '写入文件。如果文件不存在则创建，如果存在则覆盖。',
      risk: 'risky',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对于工作区根目录）' },
          content: { type: 'string', description: '文件内容' },
        },
        required: ['path', 'content'],
      },
      execute: writeFile,
    }),
    defineTool({
      name: 'replace_in_file',
      description: '在文件中替换文本。用新文本替换文件中第一次出现的旧文本。',
      risk: 'risky',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对于工作区根目录）' },
          old_string: { type: 'string', description: '要被替换的旧文本（精确匹配）' },
          new_string: { type: 'string', description: '新文本' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
      execute: replaceInFile,
    }),
    defineTool({
      name: 'delete_file',
      description: '删除文件或目录（递归）。高风险操作。',
      risk: 'risky',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要删除的文件或目录路径' },
        },
        required: ['path'],
      },
      execute: deleteFile,
    }),
  ]);
}

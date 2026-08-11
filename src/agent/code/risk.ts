import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { RiskLevel } from '../types.js';
import { isPathOutsideWorkspace, isSensitiveRelativePath } from '../permission.js';

const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const WRITE_TOOLS = new Set(['write', 'edit']);
const BASH_TOOLS = new Set(['bash']);

const DANGEROUS_BASH =
  /\b(rm\s+(-[a-zA-Z]*f|-[a-zA-Z]*r)|sudo\b|mkfs\b|dd\s+if=|shutdown\b|reboot\b|chmod\s+777|chown\s+)/i;

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function toolRisk(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRoot: string
): RiskLevel {
  if (READ_TOOLS.has(toolName)) {
    const p = typeof input.path === 'string' ? input.path : undefined;
    // Bare workspace scan (grep/find without path) can hit secrets via content —
    // require approval in auto mode, consistent with reading .env.
    if (!p || p === '.' || p === './') {
      if (toolName === 'grep' || toolName === 'find') return 'risky';
    }
    if (p && pathEscapes(p, workspaceRoot)) return 'external';
    if (p && isSensitiveFile(p, workspaceRoot)) return 'sensitive';
    return 'routine';
  }

  if (WRITE_TOOLS.has(toolName)) {
    const p = typeof input.path === 'string' ? input.path : '';
    if (p && pathEscapes(p, workspaceRoot)) return 'external';
    if (p && isSensitiveFile(p, workspaceRoot)) return 'sensitive';
    return 'risky';
  }

  if (BASH_TOOLS.has(toolName)) {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (DANGEROUS_BASH.test(cmd)) return 'sensitive';
    return 'risky';
  }

  return 'risky';
}

export function shouldApprove(
  mode: 'ask' | 'auto' | 'full',
  risk: RiskLevel
): boolean {
  if (mode === 'full') return false;
  if (mode === 'ask') return true;
  // auto: only routine runs unattended
  return risk !== 'routine';
}

/**
 * Match Pi SDK normalizePath + resolvePath + canonicalizePath so risk checks
 * see the same absolute path the tools will open (~, file://, @, symlink).
 */
function resolvePathLikeSdk(userPath: string, workspaceRoot: string): string {
  let normalized = userPath.trim().replace(UNICODE_SPACES, ' ');
  if (normalized.startsWith('@')) normalized = normalized.slice(1);

  const home = os.homedir();
  if (normalized === '~') {
    normalized = home;
  } else if (normalized.startsWith('~/') || normalized.startsWith('~\\')) {
    normalized = path.join(home, normalized.slice(2));
  }

  if (/^file:\/\//i.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // keep original; will fail boundary checks as outside
    }
  }

  const base = canonicalize(path.resolve(workspaceRoot));
  const resolved = path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(base, normalized);
  return canonicalize(resolved);
}

function canonicalize(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    // Target may not exist yet (write/edit). Realpath the nearest existing parent.
    try {
      const dir = path.dirname(target);
      const base = path.basename(target);
      return path.join(fs.realpathSync(dir), base);
    } catch {
      return target;
    }
  }
}

function pathEscapes(userPath: string, workspaceRoot: string): boolean {
  const root = canonicalize(path.resolve(workspaceRoot));
  const candidate = resolvePathLikeSdk(userPath, workspaceRoot);
  return isPathOutsideWorkspace(candidate, root);
}

function isSensitiveFile(userPath: string, workspaceRoot: string): boolean {
  const root = canonicalize(path.resolve(workspaceRoot));
  const candidate = resolvePathLikeSdk(userPath, workspaceRoot);
  if (isPathOutsideWorkspace(candidate, root)) return false;
  const rel = path.relative(root, candidate) || '.';
  return isSensitiveRelativePath(rel);
}

export function blockOutsideWorkspace(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRoot: string
): string | null {
  if (!WRITE_TOOLS.has(toolName) && !READ_TOOLS.has(toolName)) return null;
  const p = typeof input.path === 'string' ? input.path : null;
  if (!p) return null;
  if (pathEscapes(p, workspaceRoot)) {
    return `路径不在工作区内：${p}`;
  }
  if (WRITE_TOOLS.has(toolName) && isSensitiveFile(p, workspaceRoot)) {
    return `拒绝写入敏感路径：${p}`;
  }
  return null;
}

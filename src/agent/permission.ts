import path from 'path';
import type { PermissionMode, RegisteredTool, RiskLevel } from './types.js';

/**
 * Whether a tool call needs human approval:
 * - `ask`: everything needs approval.
 * - `auto`: only routine (read-only) tools run unattended.
 * - `full`: nothing needs approval.
 *
 * Special case: `spawn_agent` in `auto` is auto-allowed so cluster mode can
 * fan out without an extra approval for every child (children still inherit
 * permission for their own risky tools).
 */
export function requiresApproval(tool: RegisteredTool, mode: PermissionMode): boolean {
  const name = tool.definition.function.name;
  switch (mode) {
    case 'full':
      return false;
    case 'auto':
      if (name === 'spawn_agent') return false;
      return tool.risk !== 'routine';
    case 'ask':
    default:
      return true;
  }
}

/** True when `resolvedPath` escapes `workspaceRoot`. Both paths should be absolute. */
export function isPathOutsideWorkspace(resolvedPath: string, workspaceRoot: string): boolean {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(resolvedPath);
  const relative = path.relative(root, target);
  return relative.startsWith('..') || path.isAbsolute(relative);
}

/**
 * Sensitive path patterns, matched against the workspace-relative path of the
 * *resolved* target (so `foo/../.env` cannot slip through). Write/delete tools
 * refuse these outright regardless of permission mode.
 */
const SENSITIVE_PATTERNS = [
  /(^|\/)\.[^/]+/i, // dotfiles & dot-directories: .env, .git, .ssh, ...
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)dist(\/|$)/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)[^/]*$/i,
  /\.(pem|key|crt|csr|p12|pfx|kdbx|secret|sqlite3?)$/i,
  /(^|\/)credentials([./]|$)/i,
  // package.json: writing it would let run_project_script execute tampered npm scripts
  /(^|\/)package(-lock)?\.json$/i,
];

export function isSensitiveRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** Human-readable description of a risk level (surfaces in approval dialogs). */
export function riskDescription(risk: RiskLevel | string): string {
  const descriptions: Record<string, string> = {
    routine: '读取操作，风险较低',
    risky: '修改操作，可能影响工作区',
    internet: '网络访问操作',
    external: '访问工作区外部路径',
    sensitive: '操作敏感文件或目录',
  };
  return descriptions[risk] || String(risk);
}

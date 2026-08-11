import { defineTool, toolRegistry } from './registry.js';
import { runCommand } from './exec.js';
import type { ToolContext } from '../types.js';

/** Whitelist of allowed npm scripts. */
const ALLOWED_SCRIPTS = new Set(['test', 'build', 'typecheck', 'lint']);

const MAX_OUTPUT_CHARS = 8_000;
const MAX_OUTPUT_LINES = 100;
const SCRIPT_TIMEOUT_MS = 120_000;

async function runProjectScript(
  args: Record<string, unknown>,
  context: ToolContext
): Promise<string> {
  const scriptName = String(args.script ?? '').trim();
  if (!scriptName) return '请提供脚本名称（script 参数）';

  // Whitelist applies in every permission mode — full mode never bypasses it.
  if (!ALLOWED_SCRIPTS.has(scriptName)) {
    return `错误：不允许运行 "${scriptName}"。允许的脚本: ${[...ALLOWED_SCRIPTS].join(', ')}`;
  }

  const result = await runCommand('npm', ['run', scriptName], {
    cwd: context.workspaceRoot,
    timeoutMs: SCRIPT_TIMEOUT_MS,
    maxOutputChars: MAX_OUTPUT_CHARS,
    signal: context.signal,
  });

  if (result.error) {
    return `脚本执行失败: ${result.error}`;
  }

  const combined = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  if (!result.ok) {
    return `脚本执行完成（有错误，退出码 ${result.code}）:\n\`\`\`\n${combined.slice(0, MAX_OUTPUT_CHARS)}\n\`\`\``;
  }

  const lines = combined.split('\n');
  const display =
    lines.length > MAX_OUTPUT_LINES
      ? lines.slice(0, MAX_OUTPUT_LINES).join('\n') +
        `\n\n... (输出较长，仅显示前 ${MAX_OUTPUT_LINES} 行，共 ${lines.length} 行)`
      : combined;

  return `\`\`\`\n$ ${scriptName}\n${display}\n\`\`\``;
}

export function registerScriptTools(): void {
  toolRegistry.registerAll([
    defineTool({
      name: 'run_project_script',
      description: `运行项目 npm 脚本。只能运行白名单中的脚本: ${[...ALLOWED_SCRIPTS].join(', ')}。`,
      risk: 'risky',
      parameters: {
        type: 'object',
        properties: {
          script: {
            type: 'string',
            description: `脚本名称，可选值: ${[...ALLOWED_SCRIPTS].join(', ')}`,
            enum: [...ALLOWED_SCRIPTS],
          },
        },
        required: ['script'],
      },
      execute: runProjectScript,
    }),
  ]);
}

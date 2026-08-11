import type { RegisteredTool, RiskLevel, ToolExecute } from '../types.js';

/**
 * Tool registry — the agent's available tools, registered once at startup and
 * looked up by name at runtime.
 */
class ToolRegistry {
  private tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    this.tools.set(tool.definition.function.name, tool);
  }

  registerAll(tools: RegisteredTool[]): void {
    for (const tool of tools) this.register(tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  list(): string[] {
    return [...this.tools.keys()];
  }

  all(): RegisteredTool[] {
    return [...this.tools.values()];
  }
}

export const toolRegistry = new ToolRegistry();

/** Concise tool declaration helper. */
export function defineTool(config: {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: RiskLevel;
  execute: ToolExecute;
}): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: config.name,
        description: config.description,
        parameters: config.parameters,
      },
    },
    risk: config.risk,
    execute: config.execute,
  };
}

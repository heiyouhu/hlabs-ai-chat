import { defineTool } from './registry.js';
import { toolRegistry } from './registry.js';

/**
 * Register the spawn_agent tool schema.
 *
 * Execution is intercepted by the agent engine (nested runAgentSession).
 * The stub execute is only a safety net if the tool is ever invoked outside
 * the engine path.
 */
export function registerSpawnTools(): void {
  toolRegistry.register(
    defineTool({
      name: 'spawn_agent',
      description:
        '【集群模式：按任务复杂度并行调用本工具拆分独立子任务；简单任务 3–8 个子代理，复杂调研可到 20–30 个，禁止无意义凑数】' +
        'Spawn a named sub-agent with name + title + role + task. ' +
        'Returns a structured summary when finished. Cannot nest further spawn_agent calls.',
      risk: 'risky',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Short display name for the sub-agent, e.g. 源码侦察-03',
          },
          title: {
            type: 'string',
            description: 'Job title / 职位, e.g. 代码调研员、测试工程师',
          },
          task: {
            type: 'string',
            description: 'Clear task description for the sub-agent',
          },
          role: {
            type: 'string',
            enum: ['researcher', 'implementer', 'reviewer', 'custom'],
            description: 'Sub-agent role specialization (default: custom)',
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional subset of tool names the sub-agent may use',
          },
          context: {
            type: 'string',
            description: 'Optional extra context (paths, constraints, findings)',
          },
        },
        required: ['task', 'name', 'title'],
      },
      execute: async () => {
        return JSON.stringify({
          status: 'error',
          summary: 'spawn_agent must be handled by the agent engine',
        });
      },
    })
  );
}

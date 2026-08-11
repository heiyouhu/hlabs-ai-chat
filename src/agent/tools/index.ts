import { toolRegistry } from './registry.js';
import { registerFSTools } from './fs.js';
import { registerGitTools } from './git.js';
import { registerScriptTools } from './script.js';
import { registerSearchTools } from './search.js';
import { registerSpawnTools } from './spawn.js';
import type { RegisteredTool } from '../types.js';

let registered = false;

/** Register the built-in tool set once and return all tools. */
export function getAgentTools(): RegisteredTool[] {
  if (!registered) {
    registerFSTools();
    registerGitTools();
    registerScriptTools();
    registerSearchTools();
    registerSpawnTools();
    registered = true;
  }
  return toolRegistry.all();
}

/**
 * Tools available to a sub-agent: never includes spawn_agent.
 * Optional `allowed` further restricts by tool name.
 */
export function getSubagentTools(allowed?: string[]): RegisteredTool[] {
  const all = getAgentTools().filter((t) => t.definition.function.name !== 'spawn_agent');
  if (!allowed || allowed.length === 0) return all;
  const set = new Set(allowed);
  return all.filter((t) => set.has(t.definition.function.name));
}

/** Reset the registration latch — for test isolation only. */
export function resetTools(): void {
  registered = false;
}

import { toolRegistry, type Tool } from '../registry.js';
import { webSearchAvailable, webSearchTool } from './web-search.js';

/**
 * Install the built-in tools into the shared registry.
 *
 * Called once per app boot (idempotent: a duplicate registration throws, so a
 * second boot in the same process — tests do this — is a bug, not a silent
 * double-register; the `has()` guard below is what keeps it safe for test
 * harnesses that build several apps in one process).
 *
 * Tools are added here, one line each, in the order they were shipped.
 * S2 shipped the registry itself (no tools); S3 added web_search. The v1 set is
 * deliberately tiny — the loop, the capability matrix and the untrusted-output
 * wrapping all have to be right before the surface grows.
 */
export function installBuiltinTools(registry = toolRegistry): void {
  const builtins: Tool[] = [webSearchTool];
  for (const tool of builtins) {
    if (!registry.has(tool.definition.function.name)) registry.register(tool);
  }
}

/**
 * Which built-ins can actually run for THIS request. A tool whose dependency
 * is unconfigured (web_search without a Tavily key) is left out rather than
 * advertised and then failed: the model would spend turns calling something
 * that cannot work.
 */
export function availableBuiltinToolNames(searchApiKey?: string): string[] {
  return webSearchAvailable(searchApiKey) ? ['web_search'] : [];
}

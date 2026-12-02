import type { ToolCall, ToolDefinition } from '../../types.js';

/**
 * Server-side tool registry for the chat tool loop.
 *
 * Tools are process-wide builtins: there is no per-user tool store (the server
 * stays stateless about who the user is — the same rule the rest of HLabs
 * follows). A provider never talks to a tool directly; it asks for one by name
 * and the loop executes it against this registry.
 *
 * Two invariants the loop relies on:
 *
 * 1. **Names are unique.** A second registration under a live name is a
 *    programming error, not a silent override — an overridden tool would let a
 *    request execute different code than its definition promised.
 * 2. **A projection can only ever narrow.** `toToolDefinitions()` never
 *    invents a tool; filtering by name picks a subset of what is registered.
 */

/** Per-execution context handed to every tool. */
export interface ToolContext {
  /** Aborts a long-running tool when the turn is cancelled. */
  signal?: AbortSignal;
  /** Turn identifier, for log correlation. */
  turnId?: string;
  /**
   * Per-request search key from the browser's settings panel (falls back to the
   * server's .env key inside the provider). Carried here so a tool never has to
   * read global config for something the request supplied.
   */
  searchApiKey?: string;
}

/** What a tool hands back to the loop. */
export interface ToolResult {
  /**
   * Text for the model. Untrusted by construction (web pages, file bytes), so
   * the loop wraps it before it enters the prompt — a tool never formats its
   * own trust boundary.
   */
  output: string;
  /** False when the call could not be completed (the model is told why). */
  ok: boolean;
}

export interface Tool {
  definition: ToolDefinition;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  /** Registers a tool. Throws on a duplicate name — see invariant 1. */
  register(tool: Tool): this {
    if (!tool.definition?.function?.name) {
      throw new Error('tool definition is missing function.name');
    }
    const name = tool.definition.function.name;
    if (this.tools.has(name)) {
      throw new Error(`tool "${name}" is already registered`);
    }
    this.tools.set(name, tool);
    return this;
  }

  /**
   * Removes a tool. Returns whether it was registered.
   *
   * Production never unregisters (the builtin set is fixed at boot); this
   * exists so a test can install a fixture tool and take it back out without
   * leaking it into the next test that shares the process.
   */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  /** The registered definition, or undefined when the name is unknown. */
  definitionOf(name: string): ToolDefinition | undefined {
    return this.tools.get(name)?.definition;
  }

  /**
   * Wire shape for the tools this registry exposes to a provider.
   *
   * `only` restricts the projection to a subset (the capability matrix in
   * providers/capabilities.ts picks per-provider names); an unknown name is
   * ignored rather than fatal so a stale capability row cannot break a turn.
   */
  toToolDefinitions(only?: readonly string[]): ToolDefinition[] {
    const names = only ? only.filter((n) => this.tools.has(n)) : this.names();
    return names.map((name) => this.tools.get(name)!.definition);
  }

  /** Executes one tool call. Never throws: failures come back as `ok: false`. */
  async execute(call: ToolCall, ctx: ToolContext = {}): Promise<ToolResult> {
    const tool = this.tools.get(call.function.name);
    if (!tool) {
      return { ok: false, output: `未知工具：${call.function.name}` };
    }
    let args: Record<string, unknown>;
    try {
      const parsed = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, output: '工具参数必须是 JSON 对象' };
      }
      args = parsed as Record<string, unknown>;
    } catch {
      // A malformed-arguments call is reported to the model rather than thrown:
      // it can fix its own JSON on the next round, which a crashed turn cannot.
      return { ok: false, output: '工具参数不是合法 JSON' };
    }
    try {
      return await tool.execute(args, ctx);
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `工具执行失败：${message}` };
    }
  }
}

/** The one registry the app installs its builtins into at boot. */
export const toolRegistry = new ToolRegistry();

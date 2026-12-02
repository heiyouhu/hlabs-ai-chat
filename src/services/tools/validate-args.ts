import type { ToolDefinition } from '../../types.js';

/**
 * Minimal JSON-Schema validation for tool arguments.
 *
 * Deliberately NOT a full JSON-Schema validator: the builtins' parameter sets
 * are flat (string / number / boolean / enum / string array), and pulling in a
 * validator would add a dependency to a `public/`-less, vendoring-averse
 * server. What it does enforce is everything the tool loop depends on:
 *
 * - required keys are present (a missing `query` would otherwise become
 *   `undefined` inside a URL builder and search for "undefined");
 * - declared types match (a `count: "five"` is rejected before it reaches a
 *   `Number()` call);
 * - enums and string length caps hold (a 10 MB "query" is a prompt-injection
 *   vector as much as a cost problem).
 *
 * Unknown extra keys are ALLOWED: providers routinely add harmless extras, and
 * rejecting them turns a working call into a visible tool error for no gain.
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Max characters for any single string argument, before per-property caps. */
const MAX_STRING_CHARS = 32_000;

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function matchesType(value: unknown, declared: unknown): boolean {
  if (typeof declared !== 'string') return true; // unsupported declaration → don't fail
  switch (declared) {
    case 'string':
      return typeof value === 'string';
    case 'number':
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return typeOf(value) === 'object';
    case 'array':
      return Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true; // unknown type names are treated as unconstrained
  }
}

/**
 * Validates arguments against a tool's parameter schema.
 * Returns every issue found (empty array = valid).
 */
export function validateToolArgs(
  parameters: ToolDefinition['function']['parameters'] | undefined,
  args: Record<string, unknown>
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!parameters || typeof parameters !== 'object') return issues;
  const schema = parameters as {
    type?: unknown;
    properties?: Record<string, { type?: unknown; enum?: unknown[]; maxLength?: number }>;
    required?: unknown;
  };
  if (schema.type !== undefined && schema.type !== 'object') return issues;

  const required = Array.isArray(schema.required)
    ? schema.required.filter((k): k is string => typeof k === 'string')
    : [];
  const properties = schema.properties ?? {};

  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      issues.push({ path: key, message: '缺少必填参数' });
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const spec = properties[key];
    if (!spec) continue; // unknown extras are allowed (see file header)
    if (!matchesType(value, spec.type)) {
      issues.push({ path: key, message: `类型应为 ${String(spec.type)}` });
      continue;
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value as never)) {
      issues.push({ path: key, message: `取值必须是 ${spec.enum.map(String).join(' / ')} 之一` });
    }
    if (typeof value === 'string') {
      const cap = typeof spec.maxLength === 'number' ? spec.maxLength : MAX_STRING_CHARS;
      if (value.length > cap) {
        issues.push({ path: key, message: `长度超过上限 ${cap}` });
      }
    }
  }

  return issues;
}

/** Human-readable one-liner for the model, so it can retry with valid args. */
export function formatValidationIssues(issues: ValidationIssue[]): string {
  if (issues.length === 0) return '';
  const lines = issues.map((i) => `- ${i.path}: ${i.message}`);
  return `工具参数不合法：\n${lines.join('\n')}`;
}

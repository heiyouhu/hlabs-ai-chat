/**
 * Provider capability matrix for chat tools.
 *
 * "The provider accepts OpenAI-shaped tools" is NOT a safe default: a 400 for
 * an unknown `tools` field costs a round-trip per turn, and a provider that
 * accepts the field but ignores it burns the loop silently. This module answers
 * three questions per request, cheaply and without a network call:
 *
 * 1. May tools be advertised at all?
 * 2. May `tool_choice` be sent alongside them? (Ollama and several gateways
 *    reject it — the field, not the tools.)
 * 3. Which tools, given what is actually usable this turn (an unconfigured
 *    Tavily key means web_search would return empty every time)?
 *
 * Detection is deliberately coarse: host + model-name signals only, mirroring
 * the dialect heuristics in providers/credentials.ts. A false "supported" costs
 * one degraded request (see the loop's D-class handling); a false "unsupported"
 * costs a missing feature — so unknown leans permissive, except where the
 * provider is KNOWN to reject (deepseek-reasoner, which does not accept tools).
 */

export type ProviderFamily = 'deepseek' | 'ollama' | 'gateway' | 'unknown';

export interface CapabilityInput {
  baseUrl?: string;
  model?: string;
  /** Tool names the registry can offer right now (search keys resolved). */
  availableTools: readonly string[];
}

export interface ToolCapabilities {
  family: ProviderFamily;
  /** Whether the provider is allowed to receive a `tools` array. */
  toolsSupported: boolean;
  /** Whether `tool_choice` may ride along with the tools. */
  toolChoiceAllowed: boolean;
  /** The tools to advertise this turn (may be empty). */
  tools: string[];
  /** Human-readable reason, for logs and the degraded-turn SSE notice. */
  reason?: string;
}

/**
 * Hostnames that name a family. Parsed out of the baseUrl rather than matched
 * against the whole string: a `/` boundary before the host (as in
 * `http://localhost:1234`) is easy to miss with a flat regex, and guessing the
 * family wrong costs either a 400 per turn or a missing feature.
 */
function hostnameOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const DEEPSEEK_HOST = /(^|\.)deepseek\.com$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/** True for a loopback host or Ollama's default port. */
function isLocalProvider(baseUrl: string): boolean {
  const host = hostnameOf(baseUrl);
  if (!host) return false;
  if (LOCAL_HOSTS.has(host)) return true;
  // Ollama's own default port, whatever hostname it is reached through.
  return /:11434(\/|$)/.test(baseUrl);
}

/** Model ids that cannot use tools even on a family that supports them. */
const KNOWN_TOOL_INCAPABLE_MODELS = [/deepseek-reasoner/i];

export function detectProviderFamily(baseUrl?: string, model?: string): ProviderFamily {
  const url = (baseUrl || '').trim();
  if (url && DEEPSEEK_HOST.test(hostnameOf(url))) return 'deepseek';
  if (url && isLocalProvider(url)) return 'ollama';
  if (/deepseek/i.test(model || '')) return 'deepseek';
  return 'unknown';
}

export function toolCapabilities(input: CapabilityInput): ToolCapabilities {
  const family = detectProviderFamily(input.baseUrl, input.model);
  const model = input.model || '';

  for (const pattern of KNOWN_TOOL_INCAPABLE_MODELS) {
    if (pattern.test(model)) {
      return {
        family,
        toolsSupported: false,
        toolChoiceAllowed: false,
        tools: [],
        reason: `${model} 不支持工具调用`,
      };
    }
  }

  // Nothing usable this turn: advertising an empty-but-present `tools` array
  // only invites providers to answer with a tool call they cannot serve.
  if (input.availableTools.length === 0) {
    return {
      family,
      toolsSupported: false,
      toolChoiceAllowed: false,
      tools: [],
      reason: '当前没有可用的工具（搜索未配置）',
    };
  }

  // Ollama: tools are supported by the models that matter, but `tool_choice`
  // is not — sending it fails the whole request.
  if (family === 'ollama') {
    return {
      family,
      toolsSupported: true,
      toolChoiceAllowed: false,
      tools: [...input.availableTools],
    };
  }

  return {
    family,
    toolsSupported: true,
    toolChoiceAllowed: true,
    tools: [...input.availableTools],
  };
}

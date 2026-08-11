import dotenv from 'dotenv';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '..', '.env'), quiet: true });

/**
 * Application configuration, parsed once at startup.
 *
 * Model access is primarily configured per request by the frontend
 * ("custom providers" stored in the browser). The DEEPSEEK_* / VISION_*
 * variables act as an optional server-side fallback so background helpers
 * (title, memory, search planning) and image description keep working when a
 * request carries no credentials of its own.
 */
export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface Config {
  host: string;
  port: number;
  version: string;
  tavilyApiKey: string;
  /** Server-side fallback provider (optional). */
  defaultProvider: ProviderConfig;
  /** Vision model used for image description; falls back to defaultProvider. */
  vision: ProviderConfig;
  agent: {
    enabled: boolean;
    /** Default workspace root; requests may override with a validated path. */
    workspaceRoot: string;
    /** Extra client-selectable roots (HLABS_ALLOWED_ROOTS, ':'-separated). */
    allowedRoots: string[];
    /** Enable top-level Code mode (Pi coding-agent SDK). */
    codeModeEnabled: boolean;
  };
}

function env(name: string): string {
  return (process.env[name] || '').trim();
}

function parsePort(raw: string, fallback: number): number {
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : fallback;
}

function parseBool(raw: string, fallback: boolean): boolean {
  if (!raw) return fallback;
  return !['0', 'false', 'off', 'no'].includes(raw.toLowerCase());
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8')
    ) as {
      version?: string;
    };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function buildConfig(): Config {
  const defaultProvider: ProviderConfig = {
    baseUrl: env('DEEPSEEK_BASE_URL'),
    apiKey: env('DEEPSEEK_API_KEY'),
    model: env('DEEPSEEK_MODEL') || 'deepseek-chat',
  };
  return {
    host: env('HOST') || '127.0.0.1',
    port: parsePort(env('PORT'), 3001),
    version: readVersion(),
    tavilyApiKey: env('TAVILY_API_KEY'),
    defaultProvider,
    vision: {
      baseUrl: env('VISION_BASE_URL') || defaultProvider.baseUrl,
      apiKey: env('VISION_API_KEY') || defaultProvider.apiKey,
      model: env('VISION_MODEL') || defaultProvider.model,
    },
    agent: {
      enabled: parseBool(env('HLABS_WORK_AGENT_ENABLED'), true),
      workspaceRoot: env('HLABS_WORKSPACE_ROOT') || process.cwd(),
      allowedRoots: env('HLABS_ALLOWED_ROOTS')
        .split(':')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && path.isAbsolute(s)),
      codeModeEnabled: parseBool(env('HLABS_CODE_MODE_ENABLED'), true),
    },
  };
}

export const config: Config = buildConfig();

export function isProviderConfigured(provider: ProviderConfig): boolean {
  return Boolean(provider.baseUrl && provider.apiKey);
}

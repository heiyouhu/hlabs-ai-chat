import dotenv from 'dotenv';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseProviderHeaders, type ProviderHeaderMap } from './utils/provider-headers.js';
import { log } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Tests must not inherit a developer's local `.env`: a value such as
// HLABS_ALLOW_REMOTE=1 there turns loopback requests into bearer-authenticated
// ones, failing the HTTP suites on a dev machine while CI (no `.env`) stays
// green — local and CI behaviour must not diverge.
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ path: path.resolve(__dirname, '..', '.env'), quiet: true });
}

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
  /** Shared Chat-data sync store home (web + desktop point at the same dir). */
  dataHome: string;
  /** Host → extra request headers for upstream provider calls. */
  providerHeaders: ProviderHeaderMap;
  /**
   * Provider hosts whose DNS answer is taken at face value, skipping the SSRF
   * vetting in utils/outbound.ts (`HLABS_TRUSTED_PROVIDER_HOSTS`, comma or
   * space separated). For setups where a local proxy answers DNS from a
   * reserved range — see the comment on `isTrustedHost` there.
   */
  trustedProviderHosts: Set<string>;
  /**
   * May the chat path look a model's context window up in the public models.dev
   * catalog when the client did not send one (`HLABS_CHAT_MODEL_CATALOG=0`
   * disables)? Off under `NODE_ENV=test` for the same reason the `.env` above
   * is skipped: a test run must not resolve real DNS for a metadata lookup it
   * does not assert on.
   */
  chatModelCatalog: boolean;
  /** Server-side fallback provider (optional). */
  defaultProvider: ProviderConfig;
  /** Vision model used for image description; falls back to defaultProvider. */
  vision: ProviderConfig;
  /** Chat 模式「深度研究」的规模参数（轮数/时间预算/报告长度）。 */
  research: {
    /** 深入档最大检索轮数（HLABS_RESEARCH_DEEP_ROUNDS，默认 5）。 */
    deepRounds: number;
    /** 深入档时间预算毫秒（HLABS_RESEARCH_TIME_BUDGET_MS，默认 360000）；超时降级出报告。 */
    timeBudgetMs: number;
    /** 研究报告的 defaultMaxTokens（HLABS_RESEARCH_REPORT_MAX_TOKENS，默认 16384）。 */
    reportMaxTokens: number;
  };
  agent: {
    /** Enable top-level Code mode (embedded DeepSeek Harness). */
    codeModeEnabled: boolean;
    /** Embedded DeepSeek Harness (Code 模式) settings. */
    dsh: {
      /** HLABS_DSH_DISABLED=1 skips booting the embedded harness. */
      disabled: boolean;
      /** Isolated harness home (HLABS_DSH_HOME, default <repo>/.dsh-home). */
      home: string;
      /**
       * Enable the experimental Agent Teams layer in Code mode
       * (`HLABS_DSH_AGENT_TEAM`, default on). Off ⇒ the harness command line
       * is byte-identical to a build without the feature.
       */
      agentTeam: boolean;
      /**
       * The value actually present in the environment, or null when unset.
       *
       * The `+` menu's switch must tell "off because nobody set it and the
       * default is on" from "off because the operator set 0" — only the latter
       * is a decision to honour, and only the former may be written when the
       * user flips the switch for the first time.
       */
      agentTeamEnv: boolean | null;
      /**
       * Enable session-local reminders in Code mode (`HLABS_DSH_SCHEDULE`,
       * default OFF). The `schedule_*` tools and the browser catalog ride the
       * same overlay as Agent Teams.
       *
       * Off by default on purpose: with the layer on, the overlay always has
       * rows, so `--patch` is passed even when Agent Teams is switched off —
       * changing the command line of a deployment that never asked for
       * reminders. Opt-in keeps a default boot byte-identical to the build
       * before this existed.
       */
      schedule: boolean;
      /** Absolute path of the `.env` the switch writes through (HLabs' own). */
      envFile: string;
    };
  };
}

function env(name: string): string {
  return (process.env[name] || '').trim();
}

function parsePort(raw: string, fallback: number): number {
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : fallback;
}

/** Positive-integer env with fallback; a bogus value falls back rather than failing boot. */
function parsePositiveInt(raw: string, fallback: number): number {
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function parseBool(raw: string, fallback: boolean): boolean {
  if (!raw) return fallback;
  const value = raw.toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(value)) return true;
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  // Anything else is a typo, not a truthy value: silently reading "flase" as
  // true would enable a feature the operator meant to disable.
  log.warn(`unrecognized boolean value ${JSON.stringify(raw)}; falling back to ${fallback}`);
  return fallback;
}

/**
 * Three-state variant: the parsed value, or null when the variable is unset —
 * and also null for an unrecognized value, which {@link parseBool} already
 * warned about and replaced with the caller's default.
 */
function parseOptionalBool(raw: string): boolean | null {
  if (!raw) return null;
  const value = raw.toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(value)) return true;
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  return null;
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
    // Desktop injects <userData>/data; the web app defaults to <repo>/.hlabs-data
    // and can point at the desktop home via .env for cross-version sync.
    dataHome: env('HLABS_DATA_HOME') || path.resolve(__dirname, '..', '.hlabs-data'),
    // Malformed entries are dropped, never silently: a typo here makes every
    // gateway call fail with an unexplained 400, so surface it at startup.
    providerHeaders: parseProviderHeaders(env('HLABS_PROVIDER_HEADERS'), (message) =>
      log.warn(message)
    ),
    // Hostnames only — IP literals are vetted directly and never trust-listed.
    trustedProviderHosts: new Set(
      env('HLABS_TRUSTED_PROVIDER_HOSTS')
        .split(/[,\s]+/)
        .map((host) => host.trim().toLowerCase().replace(/\.$/, ''))
        .filter(Boolean)
    ),
    defaultProvider,
    chatModelCatalog:
      parseBool(env('HLABS_CHAT_MODEL_CATALOG'), true) && process.env.NODE_ENV !== 'test',
    vision: {
      baseUrl: env('VISION_BASE_URL') || defaultProvider.baseUrl,
      apiKey: env('VISION_API_KEY') || defaultProvider.apiKey,
      model: env('VISION_MODEL') || defaultProvider.model,
    },
    research: {
      deepRounds: parsePositiveInt(env('HLABS_RESEARCH_DEEP_ROUNDS'), 5),
      timeBudgetMs: parsePositiveInt(env('HLABS_RESEARCH_TIME_BUDGET_MS'), 360_000),
      reportMaxTokens: parsePositiveInt(env('HLABS_RESEARCH_REPORT_MAX_TOKENS'), 16_384),
    },
    agent: {
      codeModeEnabled: parseBool(env('HLABS_CODE_MODE_ENABLED'), true),
      dsh: {
        disabled: parseBool(env('HLABS_DSH_DISABLED'), false),
        home: env('HLABS_DSH_HOME') || path.resolve(__dirname, '..', '.dsh-home'),
        agentTeam: parseBool(env('HLABS_DSH_AGENT_TEAM'), true),
        agentTeamEnv: parseOptionalBool(env('HLABS_DSH_AGENT_TEAM')),
        schedule: parseBool(env('HLABS_DSH_SCHEDULE'), false),
        // The same file dotenv loaded at the top of this module; the `+` menu's
        // Code-mode switch persists through it so a restart keeps the choice.
        envFile: path.resolve(__dirname, '..', '.env'),
      },
    },
  };
}

export const config: Config = buildConfig();

export function isProviderConfigured(provider: ProviderConfig): boolean {
  return Boolean(provider.baseUrl && provider.apiKey);
}

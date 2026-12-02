/**
 * Embedded DeepSeek Harness manager.
 *
 * Code mode is served by a vendored DeepSeek Harness (`dsh/`) running as a
 * managed child process. The harness is booted once at HLabs startup with its
 * own `DSH_HOME` so sessions, settings, and credentials never touch the
 * ambient `~/.dsh` used by a standalone harness install.
 *
 * The child binds an OS-assigned port (`--port 0`) and prints a readiness
 * line on stdout — `dsh web: http://127.0.0.1:<port>` — which is the signal
 * both HLabs and the frontend consume. Everything else the child prints is
 * forwarded to the HLabs log with a `[dsh]` prefix.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { log } from '../utils/logger.js';
import { sanitizeChildEnv } from '../utils/safe-env.js';
import {
  harnessPatchPath,
  overlayAvailability,
  prepareOverlay,
  OVERLAY_PATCH_FILENAME,
} from './dsh-overlay.js';
import { type LlmSyncResult, syncDshLlmProvider } from './dsh/llm-sync.js';
// Re-exported: both moved to dsh/llm-sync.js and are part of this module’s public
// surface — the llm-sync tests import them from services/dsh.js, and DshStatus
// exposes LlmSyncResult. Dropping them would break those callers silently.
export { syncDshLlmProvider, type LlmSyncResult };
import { ensureWorkspaceRoot, seedDshSettings, seedWorkspaces } from './dsh/workspace.js';
// Part of this module's public surface before the split; kept exported so the
// refactor is a pure move. It has no external consumer today — dsh.ts uses it for
// the harness child's cwd — but dropping an export is an API change, not a move.
export { ensureWorkspaceRoot };
// Re-exported unchanged: these two moved to dsh/catalog.js but are part of this
// module's public surface — model-limits.ts, routes/pricing.ts and the catalog
// tests import them from services/dsh.js. Dropping them here would break those
// callers at runtime with no compile error inside this file.
export { _resetModelCatalogCache, getModelCatalog } from './dsh/catalog.js';

import {
  clearPidFile,
  pidFilePath,
  type PidRecord,
  reapStaleChild,
  sweepStaleLocks,
  SIGKILL_DELAY_MS,
} from './dsh/reaper.js';

// Re-exported so the public surface of services/dsh.js is unchanged — callers
// and tests import this constant from here, and it moved to dsh/reaper.js.
export { SIGKILL_DELAY_MS };

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** HLabs repository root: src/services → dist/services both sit one level deep. */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** Default isolated harness home; overridable via HLABS_DSH_HOME. */
export const DEFAULT_DSH_HOME = path.join(REPO_ROOT, '.dsh-home');

/** Readiness line printed by `dsh web` once the server bound and the tree settled. */
const READY_LINE = /dsh web:\s+(http:\/\/127\.0\.0\.1:\d+\/?(?:\?token=[A-Za-z0-9_-]+)?)/;

/** ANSI CSI sequences (ESC + `[…m`) stripped from child output before matching. */
const ANSI_CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** Startup grace period before the child is declared failed. A freshly
 *  packaged app can be slow on first boot (the OS may still be scanning the
 *  bundle), so a timeout is treated as a recoverable failure and retried
 *  within the crash budget instead of becoming terminal. */
const START_TIMEOUT_MS = 45_000;
/** Max automatic restarts inside one recovery window. */
const MAX_RESTARTS = 3;

/**
 * How long the harness must stay up before its crash budget is forgiven.
 *
 * `ready()` used to clear `restarts` outright. A harness that becomes ready and
 * then dies — an unusable setting, a port it cannot keep, a model list that
 * kills it on the first request — therefore reset its own budget every cycle:
 * restart → ready → crash → restart, forever. MAX_RESTARTS never tripped, the
 * service never reached `error`, and the user saw an endless restart loop
 * instead of a diagnosable failure. Only a process that has actually STAYED up
 * earns a clean slate.
 */
const STABLE_UPTIME_MS = 60_000;
/** Window after which the restart counter resets. */
const RESTART_WINDOW_MS = 60_000;
/**
 * How long a replacement waits for the signalled child to actually leave before
 * it spawns onto the same home.
 *
 * The harness gives its own tree up to PROCESS_SHUTDOWN_TIMEOUT_MS (5s,
 * `dsh/apps/cli/src/process-shutdown.ts`) to dispose, and its JSON storage keeps
 * the authoritative state in memory and rewrites the whole file per write. A
 * replacement spawned while the old process is still draining therefore lets
 * that process's final flush roll back everything the new one already wrote —
 * silent lost updates. The wait must outlast the harness's own grace; SIGKILL
 * (see {@link SIGKILL_DELAY_MS}) is the backstop for a child that never leaves.
 */
export const CHILD_EXIT_GRACE_MS = 8_000;
/** Max retained stderr lines for diagnostics. */
const MAX_STDERR_LINES = 30;
/** Cap on unconsumed stdout without a newline (spinner-style output must not grow unbounded). */
const MAX_STDOUT_PENDING_CHARS = 64 * 1024;

export type DshState = 'disabled' | 'starting' | 'ready' | 'error';

export interface DshStatus {
  ok: boolean;
  state: DshState;
  url?: string;
  error?: string;
  /** Console tail from the failed child, for the overlay's diagnostics. */
  logTail?: string;
  /** Model count from the last successful /v1/models sync (when configured). */
  llmModels?: number;
  /** Why the last model sync failed, if it did. */
  llmError?: string;
  /** Whether the child was booted with the Agent Teams overlay. */
  agentTeam: boolean;
  /** Whether Agent Teams is wanted (the `+` menu switch / env flag). */
  agentTeamRequested: boolean;
  /** Whether the harness carries everything the overlay needs, regardless of the switch. */
  agentTeamAvailable: boolean;
  /** Whether Agent Teams is off even though it was requested, if it is. */
  agentTeamError?: string;
  /**
   * Another live HLabs instance recorded this home's pidfile at boot, so the
   * harness here shares its state with that instance's (the documented
   * shared-`dsh-home` setup). Its child was left alone; the user should run one
   * version at a time.
   */
  foreignInstance?: { pid: number; startedAt?: string };
  /**
   * Whether the usage projections are mounted, so the harness's composer stats
   * strip carries real numbers in Code mode.
   */
  codeUsage: boolean;
}

/** Spawn function shape, injectable for tests. */
export type SpawnFn = (
  command: string,
  args: string[],
  options: Parameters<typeof spawn>[2]
) => ChildProcess;

export interface DshServiceOptions {
  spawn?: SpawnFn;
  startTimeoutMs?: number;
  /** Overrides the exponential restart backoff (test hook). */
  restartDelayMs?: number;
  /** Overrides how long the child must stay up to earn a clean crash budget. */
  stableUptimeMs?: number;
  /** Harness home override (test hook); defaults to config.agent.dsh.home. */
  home?: string;
  /**
   * Ambient standalone harness home whose settings/credentials are inherited
   * once (test hook); defaults to {@link ambientDshHome}.
   */
  ambientHome?: string;
  /** One-time config inheritance switch; defaults to HLABS_DSH_NO_INHERIT != 1. */
  inheritFromAmbient?: boolean;
  /**
   * Agent Teams (团队) switch; defaults to config.agent.dsh.agentTeam. When on,
   * the child is booted with a generated `--patch` overlay and the profile
   * links that overlay's rows need (see services/dsh-overlay.ts).
   */
  agentTeam?: boolean;
  /**
   * Reminders switch; defaults to config.agent.dsh.schedule (off unless the
   * operator opts in). Rides the same overlay as Agent Teams and is independent
   * of it: reminders can be on with teams off, and the overlay then still needs
   * `--patch`.
   */
  schedule?: boolean;
  /**
   * Allow the opt-in to write into the harness home (the `--patch` overlay and
   * profile module links). Defaults to `NODE_ENV !== 'test'`, the same
   * convention config.ts uses to keep a test run out of the developer's real
   * `.dsh-home`; a test that wants the files passes `true` with its own `home`.
   */
  agentTeamWrites?: boolean;
}

/** Resolve the harness CLI entry (bin.js), or throw with a fix-it hint. */
export function resolveDshBin(): string {
  const explicit = (process.env.HLABS_DSH_BIN || '').trim();
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(`HLABS_DSH_BIN 指向的文件不存在: ${explicit}`);
    }
    return explicit;
  }
  const vendored = path.join(REPO_ROOT, 'dsh', 'apps', 'cli', 'lib', 'bin.js');
  if (existsSync(vendored)) return vendored;
  throw new Error(
    '未找到 DeepSeek Harness（dsh/apps/cli/lib/bin.js）。请先运行 scripts/vendor-dsh.sh，' +
      '或通过 HLABS_DSH_BIN 指向已安装的 dsh bin.js'
  );
}

/**
 * Isolate the child's environment: dedicated harness home + telemetry off.
 * Everything else inherits from the HLabs process (PATH, HOME, proxy env…)
 * except secrets — the harness executes model-driven bash, so HLabs' own
 * tokens/keys must never be readable from the child's env.
 */
function childEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...sanitizeChildEnv(),
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
  };
}

/** Ambient standalone harness home (what a plain `dsh web` would use). */
export function ambientDshHome(): string {
  return (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
}

function hostPort(host: string, port: number): string {
  const bare = host.replace(/^\[|\]$/g, '');
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

/** Strip `:port` without breaking an unbracketed IPv6 literal (app.ts's idiom). */
function stripHostPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end !== -1 ? host.slice(0, end + 1) : host;
  }
  const colon = host.lastIndexOf(':');
  if (colon !== -1 && host.indexOf(':') === colon) return host.slice(0, colon);
  return host;
}

/**
 * Add one authority only when the harness fence's own validator would accept
 * it: it must survive WHATWG parsing unchanged. The fence refuses to load on a
 * malformed entry, so a typo (or an unbracketed IPv6) must not reach the child;
 * the Host guard simply never matches such a value either.
 */
function addAuthority(target: Set<string>, authority: string): void {
  if (!authority) return;
  try {
    if (new URL(`http://${authority}`).host === authority) target.add(authority);
  } catch {
    // not a bare host[:port] — skip it
  }
}

/**
 * Authorities the harness's `/api` browser-trust fence must accept.
 *
 * The fence refuses any request whose Host is neither loopback nor a declared
 * `--trusted-host` authority, and both proxies forward the browser's Host
 * verbatim (so Origin === Host holds for that fence). Every authority a browser
 * can legitimately use to reach HLabs therefore has to be listed here too —
 * otherwise Code mode loads while every RPC/WebSocket call answers 403.
 *
 * "Legitimately" is defined by HLabs' own Host guard (`isAllowedHostWithPolicy`
 * in app.ts), and this list mirrors it: loopback, the configured bind host,
 * this machine's LAN literals, and every `HLABS_PUBLIC_HOSTS` entry. app.ts
 * cannot import from this module (the app is assembled from the services), so
 * the two sets are kept in sync by hand — narrowing one without the other
 * reintroduces the 403.
 *
 * The guard's `*.localhost` rule has no equivalent here: the fence compares
 * literal authorities, so a `*.localhost` entry is accepted at startup and then
 * never matches a request. A `<name>.localhost` deployment must list that exact
 * name in HLABS_PUBLIC_HOSTS.
 *
 * A wildcard bind (0.0.0.0/::/*) is not a browser authority, so it is not
 * granted; the concrete addresses are.
 */
export function trustedHarnessAuthorities(
  port: number,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const authorities = new Set<string>([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    // The Host guard accepts the whole loopback set; a dual-stack bind (HOST=::)
    // is reached by browsers as `[::1]`, and without this entry the page loads
    // while every RPC answers 403.
    `[::1]:${port}`,
  ]);
  // The same variable config.host is built from (config.ts); its 127.0.0.1
  // default is already in the set.
  const bindHost = (env.HOST || '').trim();
  if (bindHost && !['0.0.0.0', '::', '*'].includes(bindHost)) {
    addAuthority(authorities, hostPort(bindHost, port));
  }
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        addAuthority(authorities, `${address.address}:${port}`);
      }
    }
  }
  for (const entry of (env.HLABS_PUBLIC_HOSTS || '').split(',')) {
    // Normalize exactly like the guard's readHostPolicy: lowercase, trailing
    // dot and :port stripped.
    const host = stripHostPort(entry.trim().toLowerCase().replace(/\.$/, ''));
    // `*` (e.g. `*.localhost`) is not an authority: the fence compares literals,
    // so such an entry would be accepted at startup and never match a request.
    if (!host || host.includes('*')) continue;
    // Both forms: the port HLabs serves on, and the port-less entry the fence
    // matches on ANY port. A reverse proxy terminates on 80/443, where the
    // browser's Host carries no port — and the Host guard is port-agnostic too.
    addAuthority(authorities, `${host}:${port}`);
    addAuthority(authorities, host);
  }
  return [...authorities];
}

/**
 * The `dsh web` argument vector, in the ONLY order the launcher accepts.
 *
 * `apps/cli/src/args.ts` parses the invocation with commander's
 * `allowUnknownOption` + `passThroughOptions`: launcher flags (`--patch`,
 * `--dump-config`) are consumed until the first token the launcher does not
 * know, and everything from there on is handed to the app — including any
 * launcher flag that appears later. `--trusted-host` and `--no-open` belong to
 * the web app (`packages/bundle/web-app/src/startup.ts`), so putting `--patch`
 * after them renames it to an app argument and the launcher exits with
 * `error: unknown option '--patch'` (measured, not inferred — that is a
 * crash-loop in production and an unreachable overlay in Code mode).
 *
 * `--trusted-host` is variadic (`<authority...>`), which is fine here only
 * because every app flag follows it as `--flag`; keep app flags last.
 *
 * A disabled (or unavailable) Agent Teams leaves the vector byte-identical to
 * the pre-feature build.
 */
export function harnessLaunchArgs(options: {
  bin: string;
  /** Overlay path, or undefined when Agent Teams is off/unavailable. */
  teamPatch?: string;
  /** Already-flattened `--trusted-host <authority>` pairs. */
  trustedArgs: readonly string[];
}): string[] {
  const launcherArgs = options.teamPatch === undefined ? [] : ['--patch', options.teamPatch];
  return [options.bin, 'web', ...launcherArgs, ...options.trustedArgs, '--port', '0', '--no-open'];
}

/**
 * Persist one `KEY=value` line in an env file in place.
 *
 * Rewrites the LAST existing assignment (dotenv's own precedence: a later line
 * wins) and drops every earlier duplicate, so a hand-edited file never grows a
 * second contradictory entry. Everything else — comments, blank lines, other
 * settings — is preserved byte for byte, and the file keeps its mode; a
 * missing file is created.
 */
export async function writeEnvValue(file: string, key: string, value: string): Promise<void> {
  const assignment = `${key}=${value}`;
  let current = '';
  try {
    current = await readFile(file, 'utf-8');
  } catch {
    // No env file yet — created below.
  }
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const lines = current.split('\n');
  const kept = lines.filter((line) => !pattern.test(line));
  // split('\n') on a trailing-newline file leaves a final empty element; strip it
  // before appending so the file does not accumulate blank lines per toggle.
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  kept.push(assignment);
  await writeFile(file, `${kept.join('\n')}\n`, { encoding: 'utf-8', mode: 0o600 });
}

export class DshService {
  private child: ChildProcess | null = null;
  private state: DshState = 'disabled';
  private url: string | undefined;
  private _internalUrl: string | undefined;
  /** 一次性 launch token(新版 dsh web 的浏览器信任凭据, readiness URL 携带)。 */
  private _launchToken: string | undefined;
  private error: string | undefined;
  private stderrTail: string[] = [];
  private startTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  /**
   * Tail of the restart queue. A restart tears the child down and only launches
   * once it is gone, so two overlapping requests (a double `+` menu flip, or a
   * manual restart landing inside the previous one's teardown) have to queue —
   * otherwise the second one spawns while the first is still waiting.
   */
  private restartQueue: Promise<void> = Promise.resolve();
  /** Pending "the child stayed up, forgive its crash budget" timer. */
  private stabilityTimer: NodeJS.Timeout | null = null;
  /** Bumped on every launch()/stop(); stale timers from older generations must be inert. */
  private generation = 0;
  private restarts: { at: number }[] = [];
  private stopping = false;
  private started = false;
  /** Outcome of the last model-source sync (see syncDshLlmProvider). */
  private llmSync: LlmSyncResult = { ok: true };
  /** Another live HLabs instance found on this home at boot (see reapStaleChild). */
  private foreignInstance: { pid: number; startedAt?: string } | undefined;
  /**
   * Whether the vendored harness carries the Agent Teams packages, as of the
   * last probe. Kept apart from `agentTeamState.enabled` (which is also false
   * when the switch is simply off) so the `+` menu can offer a switch that
   * would actually work.
   */
  private teamAvailable = false;
  private readonly spawn: SpawnFn;
  private readonly startTimeoutMs: number;
  private readonly restartDelayMs: number | undefined;
  private readonly stableUptimeMs: number;
  private readonly home: string;
  private readonly ambientHome: string;
  private readonly inheritFromAmbient: boolean;
  /** Requested Agent Teams opt-in (config.agent.dsh.agentTeam by default). */
  private readonly teamRequested: boolean;
  /**
   * Requested reminders opt-in (config.agent.dsh.schedule, off by default).
   *
   * No live setter: unlike teams there is no composer switch for it, so an
   * operator turns it on through the environment and restarts HLabs. Kept as a
   * field rather than read inline so a test can construct both worlds.
   */
  private readonly scheduleRequested: boolean;
  /**
   * Live switch set by {@link setAgentTeam} (`+` menu). `undefined` means "no
   * in-process choice yet" — `teamRequested` then decides, and the next
   * `prepareAgentTeam` reads it, so no restart of HLabs itself is needed.
   */
  private teamRequestedLive: boolean | undefined;
  /** Whether the opt-in may write into the harness home (see options docs). */
  private readonly teamWrites: boolean;
  /**
   * Resolved Agent Teams state for this boot: `enabled` is true only once the
   * overlay was written AND its packages resolved, so `launch()` can decide
   * from one place. `error` carries the degrade reason for the status payload.
   */
  private agentTeamState: {
    /** Rows worth passing to `--patch` (i.e. the team layer is on and resolved). */
    overlay: boolean;
    /** The usage layer's packages are linked, so the stats strip has numbers. */
    usageEnabled?: boolean;
    error?: string;
  } = {
    // Before the first boot the usage layer is the intended default (`boot()`
    // resolves whether the harness can carry it); the team switch is reported
    // separately through `agentTeamRequested`.
    overlay: false,
    usageEnabled: true,
  };

  constructor(options: DshServiceOptions = {}) {
    this.spawn = options.spawn ?? spawn;
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    this.restartDelayMs = options.restartDelayMs;
    this.stableUptimeMs = options.stableUptimeMs ?? STABLE_UPTIME_MS;
    this.home = options.home ?? config.agent.dsh.home;
    this.ambientHome = options.ambientHome ?? ambientDshHome();
    this.inheritFromAmbient =
      options.inheritFromAmbient ?? process.env.HLABS_DSH_NO_INHERIT !== '1';
    this.teamRequested = options.agentTeam ?? config.agent.dsh.agentTeam;
    this.scheduleRequested = options.schedule ?? config.agent.dsh.schedule;
    this.teamWrites = options.agentTeamWrites ?? process.env.NODE_ENV !== 'test';
  }

  /**
   * Boot the child. The disabled/enabled decision lives with the caller
   * (server.ts reads config), so a service that is never started simply
   * reports `disabled`. Idempotent.
   */
  start(): void {
    if (this.started) {
      // error 态的重复 start 不能空转返回（overlay 的重试按钮走的就是这条
      // 路径）——转入手动 restart 才会真正重新拉起子进程。
      if (this.state === 'error' && !this.stopping) void this.restart();
      return;
    }
    this.started = true;
    // Reap a stale generation (if any), seed the initial settings (one-time
    // config inheritance from the standalone harness home, so the model
    // selector works out of the box), then spawn. Existing user settings are
    // never overwritten.
    void this.boot();
  }

  /**
   * The whole boot sequence: reap a stale generation, seed settings/workspaces,
   * resolve the Agent Teams overlay, spawn.
   *
   * Shared by {@link start} (first boot) and {@link setAgentTeam} (a `+` menu
   * flip on a service that has not started yet), so both paths agree on the
   * preconditions and neither can spawn a child with a stale overlay.
   */
  private async boot(): Promise<void> {
    try {
      let bin: string | undefined;
      try {
        bin = resolveDshBin();
      } catch {
        // launch() reports the resolve failure with a fix-it hint.
      }
      if (bin !== undefined) {
        const reap = await reapStaleChild(this.home, bin);
        this.foreignInstance = reap.foreign;
      }
      // Locks a killed harness left behind block every later writer of that
      // file, so the sweep runs on every boot — including the one that follows
      // a reap, whose SIGKILL may have landed mid-write.
      await sweepStaleLocks(this.home);
      await seedDshSettings(this.home, this.ambientHome, this.inheritFromAmbient);
      await seedWorkspaces(this.home, this.ambientHome, this.inheritFromAmbient);
      if (bin !== undefined) await this.prepareAgentTeam(bin);
      if (this.started && !this.stopping && this.child === null) this.launch();
      // 模型源同步异步化，不阻塞 Harness 就绪与首屏聊天记录渲染
      void syncDshLlmProvider(this.home)
        .then((r) => {
          this.llmSync = r;
        })
        .catch((err) => {
          this.llmSync = {
            ok: false as const,
            error: err instanceof Error ? err.message : '模型源同步失败',
          };
        });
    } catch (err) {
      this.fail(err instanceof Error ? err.message : 'DeepSeek Harness 初始化失败');
    }
  }

  /**
   * Resolve the Code-mode overlay for this boot: check that the vendored
   * harness carries the packages each layer needs, materialize the
   * profile-local module links, and write the `--patch` file.
   *
   * Two independent layers ride one overlay: Agent Teams (the `+` menu switch)
   * and the usage projections behind the composer stats strip (always on when
   * available). A layer whose packages are missing is dropped from the overlay
   * and reported in the status — never a boot failure.
   */
  private async prepareAgentTeam(bin: string): Promise<void> {
    const wantedTeam = this.agentTeamRequested();
    // Probe availability INDEPENDENT of the switch: the `+` menu must know
    // whether the harness could carry teams even while they are off, because
    // that is exactly the state in which the user is deciding to turn them on.
    const availability = overlayAvailability(bin, { team: true, usage: true, schedule: true });
    this.teamAvailable = availability.team;

    const setup = prepareOverlay({
      bin,
      home: this.home,
      team: wantedTeam,
      usage: true,
      schedule: this.scheduleRequested,
      write: this.teamWrites,
    });
    // The usage layer is links-only, so `enabled` (rows worth passing to
    // `--patch`) can be false while its packages were still linked. Keep both
    // facts: `overlay` decides the flag, `usage` reports the strip.
    if (!setup.enabled && !setup.usage) {
      this.agentTeamState = { overlay: false, usageEnabled: false, error: setup.error };
      log.warn(`[dsh] Code 模式扩展层未启用：${setup.error ?? '未知原因'}`);
      return;
    }
    const target = harnessPatchPath(this.home);
    try {
      if (setup.enabled) {
        // Only write on a content change: the harness watches its patch files
        // (`patchReload: live`) and a rewrite per boot would look like an edit.
        const current = await readFile(target, 'utf-8').catch(() => undefined);
        if (current !== setup.patch) {
          await writeFile(target, setup.patch, { encoding: 'utf-8', mode: 0o600 });
        }
      }
      this.agentTeamState = { overlay: setup.enabled, usageEnabled: setup.usage };
      log.info(
        `[dsh] Code 模式扩展层（团队: ${setup.team ? '开' : '关'}` +
          `${setup.team && !setup.teamClientUi ? '，无浏览器面板' : ''}` +
          `；用量统计: ${setup.usage ? '开' : '关'}` +
          `；定时提醒: ${setup.schedule ? '开' : '关'}）` +
          `${setup.enabled ? `，overlay: ${OVERLAY_PATCH_FILENAME}` : '，仅链接模块'}`
      );
    } catch (err) {
      this.agentTeamState = {
        overlay: false,
        usageEnabled: setup.usage,
        error: `无法写入 Code 模式补丁（${target}）：${
          err instanceof Error ? err.message : String(err)
        }`,
      };
      log.warn(`[dsh] ${this.agentTeamState.error}`);
    }
  }

  /** Is Agent Teams wanted right now? The live `+` menu switch wins over config. */
  private agentTeamRequested(): boolean {
    return this.teamRequestedLive ?? this.teamRequested;
  }

  /**
   * Flip the `+` menu's Code-mode team switch: persist it, re-resolve the
   * overlay, and restart the child so the running harness matches.
   *
   * The overlay and the profile links are resolved by the same preflight the
   * boot path uses, so flipping back and forth leaves no half-state. A value
   * that cannot be written still takes effect in this process — the switch is
   * live — and the failure is reported rather than silently reverting.
   *
   * @returns the resulting status payload.
   */
  async setAgentTeam(enabled: boolean): Promise<DshStatus> {
    this.teamRequestedLive = enabled;
    let persistError: string | undefined;
    try {
      await writeEnvValue(config.agent.dsh.envFile, 'HLABS_DSH_AGENT_TEAM', enabled ? '1' : '0');
    } catch (err) {
      persistError = err instanceof Error ? err.message : String(err);
      log.warn(`[dsh] 无法把团队开关写入 .env：${persistError}`);
    }
    if (this.stopping) {
      // Shutting down: the choice is persisted and applies on the next boot.
    } else if (this.state === 'disabled') {
      // Never started (or stopped): a full boot is what turns it on, and
      // `boot()` resolves the overlay itself.
      if (enabled) {
        this.started = true;
        void this.boot();
      }
    } else {
      // A running child must be replaced: reset the resolved state first so
      // prepareAgentTeam() judges the NEW request, not the previous answer.
      this.agentTeamState = { overlay: false, usageEnabled: this.agentTeamState.usageEnabled };
      let bin: string | undefined;
      try {
        bin = resolveDshBin();
      } catch {
        // launch() reports the resolve failure with its own fix-it hint.
      }
      if (bin !== undefined) await this.prepareAgentTeam(bin);
      await this.restart();
    }
    const status = this.status();
    if (persistError !== undefined) status.agentTeamError = persistError;
    return status;
  }

  /** Spawn the child and arm the startup timeout. */
  private launch(): void {
    if (this.stopping) return;
    let bin: string;
    try {
      bin = resolveDshBin();
    } catch (err) {
      this.fail(err instanceof Error ? err.message : '无法启动 DeepSeek Harness');
      return;
    }

    this.state = 'starting';
    this.error = undefined;
    this.url = undefined;
    this.stderrTail = [];

    let child: ChildProcess;
    try {
      // The trusted set mirrors HLabs' own Host guard — see
      // trustedHarnessAuthorities for why the two must stay in sync.
      const trustedArgs = trustedHarnessAuthorities(config.port).flatMap((authority) => [
        '--trusted-host',
        authority,
      ]);
      // Packaged desktop apps bundle their own Node runtime and point this at
      // it; the web app falls back to the PATH `node`.
      const nodeBin = (process.env.HLABS_NODE_BIN || '').trim() || 'node';
      // Run the child in a NEUTRAL, writable directory — never the checkout.
      //
      // The harness executes model-driven bash, and `cwd` is the one directory
      // the model gets for free. Starting it in REPO_ROOT put HLabs' own `.env`
      // (provider keys, the agent bearer) inside the model's reach, so a single
      // `cat .env` defeated every env-sanitising measure in safe-env.ts, which
      // only filters the child's environment. The workspace picker still lets
      // the user point Code mode at a real project deliberately; the default
      // must not be "whatever secrets happen to sit next to the server".
      const childCwd = ensureWorkspaceRoot(this.home);
      // The flag follows the overlay's existence, not the team switch: a
      // hosts-only usage layer needs no patch, while a team-enabled boot with
      // usage unavailable still must pass the file that carries the team rows.
      const overlayActive = this.agentTeamState.overlay;
      child = this.spawn(
        nodeBin,
        harnessLaunchArgs({
          bin,
          teamPatch: overlayActive ? harnessPatchPath(this.home) : undefined,
          trustedArgs,
        }),
        {
          cwd: childCwd,
          env: childEnv(this.home),
          stdio: ['ignore', 'pipe', 'pipe'],
          // 独立进程组：signalChild 需要用组信号把 harness 自己拉起的
          // bash/工具子进程一并带走，只 SIGTERM 父进程会把它们留成孤儿。
          detached: process.platform !== 'win32',
        }
      );
    } catch (err) {
      this.fail(err instanceof Error ? err.message : 'spawn 失败');
      return;
    }
    this.child = child;

    // Anchor for stale-generation reaping on the next start (best effort). The
    // owner pid is what lets a later start tell an orphan (its HLabs is gone)
    // from another instance's harness on the same home; the instance id names
    // this launch in the reap log.
    const instance = randomUUID();
    if (child.pid !== undefined) {
      const record: PidRecord = {
        pid: child.pid,
        owner: process.pid,
        instance,
        startedAt: new Date().toISOString(),
      };
      const line = `${JSON.stringify(record)}\n`;
      void writeFile(pidFilePath(this.home), line, 'utf-8').catch(() => {});
    }

    // launch() may supersede an earlier still-pending boot (manual restart
    // during the startup window); retire that generation's timer first so it
    // can never fire fail()+signalChild() against this healthy child.
    if (this.startTimer) {
      clearTimeout(this.startTimer);
    }
    const generation = ++this.generation;
    this.startTimer = setTimeout(() => {
      if (generation !== this.generation || this.state !== 'starting') return;
      log.warn(
        `[dsh] DeepSeek Harness 在 ${this.startTimeoutMs / 1_000}s 内未就绪（首次启动可能受系统扫描影响），将自动重试`
      );
      const doomed = this.signalChild();
      // The anchor is dropped only once the timed-out child is really gone —
      // it is the only thing a later start could reap a hung process by — and
      // the retry waits for that same exit, so the replacement never shares the
      // home with a predecessor that is still draining.
      void this.awaitChildExit(doomed, CHILD_EXIT_GRACE_MS).then(async () => {
        await clearPidFile(this.home, doomed?.pid);
        if (this.stopping || generation !== this.generation) return;
        this.scheduleRestart(`在 ${this.startTimeoutMs / 1_000}s 内未就绪`);
      });
    }, this.startTimeoutMs);
    this.startTimer.unref();

    let stdoutBuf = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf-8');
      // Readiness may arrive split across chunks; scan per line.
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).replace(ANSI_CSI, '').trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        const match = READY_LINE.exec(line);
        if (match && this.state === 'starting') {
          this.ready(match[1]);
        } else if (line.startsWith('dsh web:') && !match) {
          // A URL line we did not recognize (e.g. LAN suffix) — log, don't fail.
          log.debug(`[dsh] ${line}`);
        } else {
          log.debug(`[dsh] ${line}`);
        }
      }
      // 无换行的持续输出（进度刷屏等）不能让缓冲无限增长
      if (stdoutBuf.length > MAX_STDOUT_PENDING_CHARS) {
        stdoutBuf = stdoutBuf.slice(-MAX_STDOUT_PENDING_CHARS);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      this.stderrTail.push(...text.split('\n').filter((l) => l.trim() !== ''));
      if (this.stderrTail.length > MAX_STDERR_LINES) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_LINES);
      }
      log.debug(`[dsh] ${text.trimEnd()}`);
    });
    child.on('error', (err) => {
      log.warn('[dsh] child process error', err);
      this.onExit(child, String(err));
    });
    child.on('exit', (code, signal) => {
      log.debug(`[dsh] child exited code=${code} signal=${signal}`);
      this.onExit(child, signal ? `signal ${signal}` : `exit code ${code}`);
    });
    log.info(`[dsh] starting embedded DeepSeek Harness (home: ${this.home})`);
  }

  /** The readiness line arrived: publish the URL and clear the startup timer. */
  private ready(url: string): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    this._internalUrl = url;
    // 新版 dsh web 的根 URL 携带一次性 launch token(换取浏览器信任 cookie);
    // 代理层在转发 harness 首页时附加它
    try {
      this._launchToken = new URL(url).searchParams.get('token') ?? undefined;
    } catch {
      this._launchToken = undefined;
    }
    // 仅暴露同源分支，不直接暴露随机端口，避免“单独网站”观感
    this.url = `http://${config.host}:${config.port}/harness/`;
    this.state = 'ready';
    // Deliberately NOT `this.restarts = []`. Readiness only proves the process
    // started, not that it can stay up; clearing here let a crash-looping
    // harness reset its own budget forever. The budget is forgiven by the
    // stability timer instead.
    this.armStabilityTimer();
    log.info(`[dsh] DeepSeek Harness ready at ${this.url}`);
  }

  /**
   * Forgive the crash budget once the child has been up for STABLE_UPTIME_MS.
   *
   * Bound to the current generation so a previous process's timer can never
   * credit a newly launched one, and skipped when the state has moved on
   * (another crash, or a stop) in the meantime.
   */
  private armStabilityTimer(): void {
    this.clearStabilityTimer();
    const generation = this.generation;
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null;
      if (this.stopping || this.generation !== generation) return;
      if (this.state !== 'ready') return;
      this.restarts = [];
      log.debug('[dsh] harness stayed up; crash budget reset');
    }, this.stableUptimeMs);
    this.stabilityTimer.unref();
  }

  /** Drop a pending budget-forgiveness timer: the child did not stay up. */
  private clearStabilityTimer(): void {
    if (!this.stabilityTimer) return;
    clearTimeout(this.stabilityTimer);
    this.stabilityTimer = null;
  }

  /**
   * Terminal failure: expose the error and stop the child so port/resources
   * release. The three callers today (init failure, spawn failure, exhausted
   * crash budget) happen to reach here with `this.child` already null, but that
   * guarantee must not live in their call order — a future caller would leave
   * an orphan holding the port. signalChild() is idempotent and a no-op without
   * a live child.
   */
  private fail(message: string): void {
    this.signalChild();
    this.state = 'error';
    this.error = message;
    log.error(`[dsh] ${message}`);
  }

  /**
   * Detach the current child and signal it: SIGTERM now, SIGKILL after
   * {@link SIGKILL_DELAY_MS}. Idempotent, and a no-op without a live child.
   *
   * Returns the child it signalled so the caller can wait for it to actually
   * leave (see {@link awaitChildExit}) before spawning onto the same home;
   * `undefined` means there was nothing live to signal. Detaching here rather
   * than in the exit handler is what keeps the outgoing generation from
   * scheduling a recovery restart of its own.
   */
  private signalChild(): ChildProcess | undefined {
    const child = this.child;
    this.child = null;
    this.clearStabilityTimer();
    // The startup deadline belongs to the child being detached: left armed it
    // would report a timeout for a home that is about to host the replacement,
    // and schedule a relaunch behind the caller's back.
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) return undefined;
    const groupKill = (sig: NodeJS.Signals): void => {
      // detached 子进程自成进程组：-pid 一并带走其孙进程；组不存在
      // （非本版本启动的子进程）时退回单进程信号。
      if (child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fall through to single-process signal
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already gone
      }
    };
    groupKill('SIGTERM');
    // The escalation has to fire even when the event loop has nothing else
    // pending — that is exactly the shutdown in which a harness that ignores
    // SIGTERM would otherwise survive as an orphan — so this timer stays
    // referenced. It is cleared the moment the child exits, which also keeps a
    // recycled pid group from ever being signalled.
    const killTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      groupKill('SIGKILL');
    }, SIGKILL_DELAY_MS);
    child.once('exit', () => clearTimeout(killTimer));
    return child;
  }

  /**
   * Resolve once `child` has left, or after `timeoutMs` — whichever comes
   * first. `true` means it is really gone; nothing to wait for (no child, or
   * one that already exited) resolves immediately.
   */
  private awaitChildExit(child: ChildProcess | undefined, timeoutMs: number): Promise<boolean> {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * A child ended. Only the CURRENT generation (`this.child === child`) may
   * trigger recovery. A child that was already detached — superseded by
   * restart(), killed by stop(), or timed out during startup (signalChild()
   * nulls `this.child` before signalling) — must not resurrect the service.
   * This also de-duplicates the error+exit event pair Node emits for a failed
   * spawn, which previously scheduled TWO restarts.
   */
  private onExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = null;
    // It died, so it never proved stable: the crash budget must stand.
    this.clearStabilityTimer();
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.stopping) {
      this.state = 'disabled';
      return;
    }
    if (this.state === 'ready') {
      // A ready server that dies is worth restarting, but only briefly.
      this.url = undefined;
      this.state = 'starting';
    }
    this.scheduleRestart(reason);
  }

  /**
   * Schedule a bounded relaunch (crash, spawn error, or startup timeout).
   * The window must span at least one full start timeout, otherwise a boot
   * that fails slowly would always age out of the window and the
   * MAX_RESTARTS bound would never trip.
   */
  private scheduleRestart(reason: string): void {
    const windowMs = RESTART_WINDOW_MS + this.startTimeoutMs;
    const now = Date.now();
    this.restarts = this.restarts.filter((r) => now - r.at < windowMs);
    if (this.restarts.length >= MAX_RESTARTS) {
      this.fail(`DeepSeek Harness 反复崩溃（${reason}），已停止自动重启`);
      return;
    }
    this.restarts.push({ at: now });
    const delay = this.restartDelayMs ?? Math.min(500 * 2 ** this.restarts.length, 5_000);
    log.warn(
      `[dsh] DeepSeek Harness ${reason}，${delay / 1_000}s 后重启（第 ${this.restarts.length} 次）`
    );
    // The child's own stderr is the only place a crash reason appears, and it is
    // captured at debug level — which the default LOG_LEVEL=info filters out,
    // leaving "exit code 1" as the entire explanation for a Code mode that
    // restarts forever. Promote the tail to warn on the restart path only: a
    // healthy boot's chatter must not become warning noise.
    const tail = this.stderrTail.slice(-MAX_STDERR_LINES).join('\n').trim();
    if (tail) log.warn(`[dsh] Harness 退出前的最后输出：\n${tail}`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.sweepLocksThenLaunch();
    }, delay);
    this.restartTimer.unref();
  }

  /**
   * Clear writer locks a dead harness left behind, then spawn its replacement.
   *
   * `launch()` has three callers. `boot()` sweeps first, but the two relaunch
   * paths — the crash-restart timer above and `relaunchAfterExit` (manual
   * restart, and the `+` menu's team switch) — used to call `launch()` directly.
   * Both fire at the one moment a lock is most likely to be stale: the previous
   * child has just died, and a harness killed mid-write leaves its `<file>.lock`
   * behind (see sweepStaleLocks). Unswept, that lock outlives the process that
   * held it, every later boot waits out its deadline and exits 1, and the
   * restart loop repeats — Code mode stays dead until the whole app restarts.
   *
   * Best effort by design: a failed sweep must not cancel the relaunch, or a
   * transient readdir error would turn a recoverable crash into a dead service.
   */
  private async sweepLocksThenLaunch(): Promise<void> {
    try {
      await sweepStaleLocks(this.home);
    } catch {
      // Nothing to clean, or the home is unreadable — launch() reports that.
    }
    if (!this.stopping) this.launch();
  }

  /**
   * Manual restart from the /api/dsh/restart endpoint and the `+` menu's team
   * switch.
   *
   * The teardown starts synchronously — the child is signalled and the status
   * flips to `starting` before the caller gets control back — while the
   * replacement waits for the old process to actually leave. Resolves once that
   * replacement has been spawned, so an awaiting caller reports the state its
   * user will see.
   */
  async restart(): Promise<void> {
    if (this.stopping || this.state === 'disabled') return;
    log.info('[dsh] manual restart requested');
    const child = this.signalChild();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    // The child is gone from the moment it is signalled: publishing the state
    // here instead of in launch() keeps status() from advertising a URL that is
    // already dead for the whole teardown.
    this.state = 'starting';
    this.url = undefined;
    // Manual restarts count toward the crash window: hammering the endpoint
    // must not hand the automatic-restart budget a fresh reset.
    this.restarts.push({ at: Date.now() });
    // Refresh the model list too. Fire-and-forget: the harness re-reads its
    // settings per request, so the write lands without another restart.
    void syncDshLlmProvider(this.home)
      .then((result) => {
        this.llmSync = result;
      })
      .catch(() => {});
    const run = this.restartQueue.then(() => this.relaunchAfterExit(child));
    // A failed replacement must not poison the queue for the next caller.
    this.restartQueue = run.catch(() => undefined);
    await run;
  }

  /**
   * Wait for the signalled child to leave, then launch its replacement.
   *
   * The wait is the point: the harness gives its tree up to 5s to dispose after
   * SIGTERM (PROCESS_SHUTDOWN_TIMEOUT_MS), and its storage rewrites the whole
   * file from an in-memory snapshot. A replacement spawned on the same home
   * during that drain would have its writes rolled back by the outgoing
   * process's final flush — a silent lost update, on a path a single `+` menu
   * flip reaches.
   */
  private async relaunchAfterExit(child: ChildProcess | undefined): Promise<void> {
    if (this.stopping) return;
    // A child that appeared while this restart sat in the queue (the previous
    // restart's replacement, or a boot() that raced us) is this call's to
    // replace as well: it was spawned from the state this request superseded —
    // e.g. the overlay patch a `+` menu flip just rewrote.
    const doomed = this.child === null ? child : this.signalChild();
    if (!(await this.awaitChildExit(doomed, CHILD_EXIT_GRACE_MS))) {
      log.warn(`[dsh] 旧进程未在 ${CHILD_EXIT_GRACE_MS / 1_000}s 内退出，仍将启动新进程`);
    }
    // The anchor goes only after the process it names is gone, and before the
    // replacement writes its own — so the file never points at a dead pid, and
    // a superseded generation can never delete its successor's record.
    await clearPidFile(this.home, doomed?.pid);
    // Only a child spawned during the wait can still be here, and two harnesses
    // on one home is the very thing this wait exists to prevent.
    if (this.stopping || this.child !== null) return;
    // The child signalled above may have been SIGKILLed after the grace period
    // expired, leaving a writer lock behind. Sweeping here is what keeps that
    // from poisoning the replacement — see sweepLocksThenLaunch.
    await this.sweepLocksThenLaunch();
  }

  /** Current status for /api/dsh/status. */
  status(): DshStatus {
    const requested = this.agentTeamRequested();
    const status: DshStatus = {
      ok: this.state === 'ready',
      state: this.state,
      agentTeam: this.agentTeamState.overlay,
      agentTeamRequested: requested,
      codeUsage: this.agentTeamState.usageEnabled === true,
      // Whether the harness COULD carry teams — independent of the switch, so
      // the `+` menu stays actionable while the feature is off.
      agentTeamAvailable: this.teamAvailable,
      ...(this.url !== undefined && { url: this.url }),
      ...(this.error !== undefined && { error: this.error }),
      ...(this.llmSync.models !== undefined && { llmModels: this.llmSync.models }),
      ...(this.llmSync.error !== undefined && { llmError: this.llmSync.error }),
      // A requested-but-unavailable feature must be visible, not silent: the
      // overlay's diagnostics box is the only place a Code-mode user can see it.
      ...(this.agentTeamState.error !== undefined && { agentTeamError: this.agentTeamState.error }),
      ...(this.foreignInstance !== undefined && { foreignInstance: this.foreignInstance }),
    };
    if (this.state === 'error') {
      const tail = this.stderrTail.slice(-MAX_STDERR_LINES).join('\n');
      status.logTail = this.agentTeamState.error
        ? `${tail}\n[agent-team] ${this.agentTeamState.error}`
        : tail;
    }
    return status;
  }

  /** Internal direct URL for the proxy (not exposed to the browser). */
  internalUrl(): string | undefined {
    return this._internalUrl;
  }

  /** 一次性 launch token,代理层转发 harness 首页时用于换取信任 cookie。 */
  launchToken(): string | undefined {
    return this._launchToken;
  }

  /** Graceful shutdown: stop the child and all timers. */
  stop(): void {
    this.stopping = true;
    this.generation++; // a late start timer from any generation is now inert
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.signalChild();
    // A restart still waiting on its predecessor's exit re-checks `stopping`
    // before launching, so no replacement lands on the home after this point.
    // The anchor outlives the signal: a shutdown that is itself killed while
    // the child is still draining would otherwise leave a live harness with
    // nothing left to reap it by. It goes once the child has really exited.
    void this.awaitChildExit(child, CHILD_EXIT_GRACE_MS).then(() =>
      clearPidFile(this.home, child?.pid)
    );
    this.state = 'disabled';
  }
}

export const dshService = new DshService();

/** Boot the embedded harness; call once from server startup. */
export function startDshServer(): void {
  dshService.start();
}

/** Shut the embedded harness down; call from the HLabs shutdown path. */
export function stopDshServer(): void {
  dshService.stop();
}

/** Restart the embedded harness on demand; resolves once the new child is up. */
export function restartDshServer(): Promise<void> {
  return dshService.restart();
}

/** Flip the Code-mode Agent Teams switch (`+` menu) and persist the choice. */
export function setAgentTeamEnabled(enabled: boolean): Promise<DshStatus> {
  return dshService.setAgentTeam(enabled);
}

/** Snapshot of the embedded harness state. */
export function getDshStatus(): DshStatus {
  return dshService.status();
}

/** Internal direct URL for the proxy — never exposed to the browser. */
export function getDshInternalUrl(): string | undefined {
  return dshService.internalUrl();
}

/** 一次性 launch token — 代理层转发 harness 首页时换取浏览器信任 cookie。 */
export function getDshLaunchToken(): string | undefined {
  return dshService.launchToken();
}

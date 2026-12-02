/**
 * Code-mode patch overlay + profile module links for the embedded harness.
 *
 * HLabs boots the vendored DeepSeek Harness with `dsh web` on the stock `web`
 * profile. Two capabilities the harness ships but never enables belong to Code
 * mode, and this module owns both:
 *
 * 1. **Agent Teams (团队)** — the Team service, the Team-scoped model tools
 *    (`spawn_teammate`, `send_message`, `list_agents`, `wait_agent`,
 *    `interrupt_agent`, `team_task_*`) and the browser roster / task board.
 *    Upstream ships it as an explicitly-enabled experimental layer (see
 *    `dsh/packages/experimental/agent-team-web-profile/README.zh.md`:
 *    「仅显式启用——随附 Web profile 默认不会启用它」), so Code mode never gets it
 *    for free. Mirrored from upstream's `agent-team-profile` +
 *    `-web-profile` bundles: the two global continuable-child controls whose
 *    tool names collide with the Team-scoped ones are disabled, and plain
 *    `subagent` / `subagent_fork` become one-shot delegation.
 *
 * 2. **Usage statistics (用量)** — the composer-dock stats strip the harness
 *    renders from its `tokenUsage` / `sessionStats` projections (tokens and
 *    cache hit per session, turn/step counts, TTFT and decode throughput).
 *    The strip (client) AND its two projection rows
 *    (`@deepseek-ai/dsh-token-meter`, `@deepseek-ai/dsh-session-stats`) are all
 *    mounted by the stock `web` profile already — what is missing is only the
 *    *resolution*: the loader imports those rows from the profile directory,
 *    where the vendored installation has not linked them. Inserting the rows
 *    again is a hard boot failure (`duplicate loader entry id: token-meter`),
 *    so this layer contributes links ONLY.
 *
 * Both are delivered through:
 *
 * 1. **A patch overlay.** `dsh web --patch <file>` layers one extra patch list
 *    above every profile layer. Registering upstream's bundles as *bundle
 *    layers* instead would need the profile manifest the user owns to be
 *    mutated, and an unresolvable bundle name is a boot-time failure rather
 *    than a degradation; an overlay needs no manifest change and is removed by
 *    simply not passing the flag.
 *
 * 2. **Profile-local module links.** The loader imports each row from the tree
 *    that owns it — the profile directory (`ctx.baseUrl`) — while the vendored
 *    installation only links some of these packages under
 *    `apps/cli/node_modules/@deepseek-ai/` (and links those for a profile that
 *    reached them through `healProfilesModuleFallback`, not for a `--patch`
 *    overlay). Linking them into
 *    `<DSH_HOME>/profiles/web/node_modules/@deepseek-ai/` closes the loop
 *    inside the harness home that the web app and the packaged desktop app
 *    share, and turns "missing package" into a preflight answer instead of a
 *    boot-time `ERR_MODULE_NOT_FOUND`.
 *
 * Everything here degrades instead of failing: a missing package or an
 * unwritable profile leaves Code mode fully usable, just without the extra
 * layer. The caller reports that through the status payload.
 */

import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';

/** One in-box package: its published name and its path from the install root. */
interface PackageSpec {
  name: string;
  /** Path from the dsh installation root, e.g. `packages/llm/token-meter`. */
  dir: string;
}

/** The host-side package carrying the Team service and its model tools. */
const TEAM_SERVICE: PackageSpec = {
  name: '@deepseek-ai/dsh-experimental-agent-team',
  dir: 'packages/experimental/agent-team',
};

const TEAM_TOOLS: PackageSpec = {
  name: '@deepseek-ai/dsh-experimental-tool-agent-team',
  dir: 'packages/experimental/tool-agent-team',
};

const TEAM_PROFILE: PackageSpec = {
  name: '@deepseek-ai/dsh-experimental-agent-team-profile',
  dir: 'packages/experimental/agent-team-profile',
};

/** The browser roster / task-board plugin: present → the panel renders. */
const TEAM_CLIENT_UI: PackageSpec = {
  name: '@deepseek-ai/dsh-experimental-client-ui-agent-team',
  dir: 'packages/experimental/client-ui-agent-team',
};

const TEAM_WEB_PROFILE: PackageSpec = {
  name: '@deepseek-ai/dsh-experimental-agent-team-web-profile',
  dir: 'packages/experimental/agent-team-web-profile',
};

/** Token accounting projection: the numbers behind the stats strip's dialog. */
const TOKEN_METER: PackageSpec = {
  name: '@deepseek-ai/dsh-token-meter',
  dir: 'packages/llm/token-meter',
};

/** Whole-log turn/step counts and wall times for the stats strip. */
const SESSION_STATS: PackageSpec = {
  name: '@deepseek-ai/dsh-session-stats',
  dir: 'packages/session/session-stats',
};

/**
 * Session-local reminders: the `schedule_create` / `schedule_list` /
 * `schedule_delete` model tools plus live-owner delivery.
 *
 * Unlike Team, nothing here is experimental — the package is an ordinary
 * in-box plugin. What ships disabled is its browser half: the stock `web`
 * profile resolves that row but marks it `disabled: true`, waiting for exactly
 * this overlay (`packages/bundle/web-app/cordis.patch.yml`). So the overlay
 * contributes the host plugin, and re-enables that existing row.
 */
const SCHEDULE: PackageSpec = {
  name: '@deepseek-ai/dsh-schedule',
  dir: 'packages/schedule/schedule',
};

/**
 * Loader id of the browser catalog row the stock `web` profile ships disabled.
 *
 * Enabling it means patching an EXISTING row, never inserting one: a second row
 * with this id is a boot-time `duplicate loader entry id` failure, the same
 * trap the usage layer documents.
 */
const SCHEDULE_CLIENT_ROW_ID = 'ui-schedule';

/**
 * Packages whose absence must disable Agent Teams entirely: the Team service,
 * its model tools, and the profile layer the two are mirrored from (a host
 * deployment may not boot the bundle, but a tree without it is not the harness
 * this overlay was written against).
 */
const TEAM_REQUIRED: readonly PackageSpec[] = [TEAM_SERVICE, TEAM_TOOLS, TEAM_PROFILE];

/**
 * Packages whose absence must disable the usage layer. Both are ordinary
 * in-box plugins, so a tree missing them is not a harness this overlay knows.
 */
const USAGE_REQUIRED: readonly PackageSpec[] = [TOKEN_METER, SESSION_STATS];

/** Shipped web profile the overlay is applied above. */
const WEB_PROFILE = 'web';

/**
 * File name of the generated overlay inside the harness home.
 *
 * Still the `-team` name it shipped with: it is the path HLabs passes to
 * `--patch` and the one already on disk in every existing harness home, and a
 * rename would leave a stale file behind for no behavioural gain. The yml's own
 * header names the module that generates it.
 */
export const OVERLAY_PATCH_FILENAME = 'hlabs-dsh-team.patch.yml';

/** Deployment limits, mirroring upstream's `agent-team-profile` bundle config. */
export interface TeamLimits {
  maxMembers: number;
  maxTasks: number;
  maxPendingMessagesPerMember: number;
  maxMessageBytes: number;
  disposalTimeoutMs: number;
}

/** Upstream's own values, so a Team-enabled Code mode behaves like a stock one. */
export const DEFAULT_TEAM_LIMITS: Readonly<TeamLimits> = {
  maxMembers: 8,
  maxTasks: 256,
  maxPendingMessagesPerMember: 64,
  maxMessageBytes: 65_536,
  disposalTimeoutMs: 5_000,
};

/**
 * Which layers the overlay carries.
 *
 * `team` and `teamClientUi` control patch rows. `usage` has no rows of its own
 * (the stock profile already mounts them) — it only controls whether that
 * layer's packages are linked, which is why it needs no render switch.
 */
export interface OverlayLayers {
  team?: boolean;
  teamClientUi?: boolean;
  limits?: TeamLimits;
  /**
   * Reminders: the host plugin plus the browser row the stock profile ships
   * disabled. Independent of every other layer — a harness home can carry
   * reminders without Agent Teams and the other way round.
   */
  schedule?: boolean;
}

/**
 * Render the patch overlay.
 *
 * The Team rows mirror upstream's two experimental bundle patches in effect.
 * The usage layer contributes no rows: the stock `web` profile mounts both
 * projection units already, and a second insert would fail the boot with
 * `duplicate loader entry id`. The layer is left out when its switch is off or
 * its packages are missing, which is what keeps "the harness cannot offer this"
 * from becoming "the harness does not boot".
 */
export function renderHarnessPatch(options: OverlayLayers = {}): string {
  const limits = options.limits ?? DEFAULT_TEAM_LIMITS;
  const rows: string[] = [
    '# Generated by HLabs (src/services/dsh-overlay.ts) — do not edit by hand.',
    '#',
    '# Code-mode overlay for the embedded DeepSeek Harness: the experimental',
    '# Agent Teams layer and the usage projections behind the composer stats',
    '# strip. Both are shipped-but-disabled upstream; this file is how HLabs',
    '# enables them without touching the profile manifest.',
  ];

  if (options.team !== false) {
    rows.push(
      '#',
      '# Agent Teams, mirroring @deepseek-ai/dsh-experimental-agent-team-profile:',
      '# the two global continuable-child controls are disabled because their tool',
      '# names (list_agents, send_message, interrupt_agent) collide with the',
      '# Team-scoped tools, and plain subagent delegation becomes one-shot.',
      '- id: tool-subagent-control',
      '  disabled: true',
      '- id: tool-subagent-list-agents',
      '  disabled: true',
      '- id: tool-subagent',
      '  config:',
      '    provider: spawn',
      '    toolName: subagent',
      '    backgroundMode: one-shot',
      '- id: tool-subagent-fork',
      '  config:',
      '    provider: fork',
      '    toolName: subagent_fork',
      '    backgroundMode: one-shot',
      '- insert:',
      '    - id: agent-team',
      `      name: '${TEAM_SERVICE.name}'`,
      '      config:',
      `        maxMembers: ${limits.maxMembers}`,
      `        maxTasks: ${limits.maxTasks}`,
      `        maxPendingMessagesPerMember: ${limits.maxPendingMessagesPerMember}`,
      `        maxMessageBytes: ${limits.maxMessageBytes}`,
      `        disposalTimeoutMs: ${limits.disposalTimeoutMs}`,
      '    - id: tool-agent-team',
      `      name: '${TEAM_TOOLS.name}'`,
      '      config:',
      '        freshProvider: spawn',
      '        forkProvider: fork'
    );
    if (options.teamClientUi !== false) {
      rows.push('    - id: ui-agent-team', `      name: '${TEAM_CLIENT_UI.name}'`);
    }
  }

  if (options.schedule) {
    rows.push(
      '#',
      '# Reminders. The host plugin carries the schedule_* tools and the',
      '# live-owner delivery; the browser row below is the one the stock profile',
      '# ships disabled, so this RE-ENABLES an existing id rather than inserting',
      '# a second row of it (a duplicate id is a boot-time failure).',
      '- insert:',
      `    - id: schedule`,
      `      name: '${SCHEDULE.name}'`,
      `- id: ${SCHEDULE_CLIENT_ROW_ID}`,
      '  disabled: false'
    );
  }

  return `${rows.join('\n')}\n`;
}

/**
 * The dsh installation root that owns the vendored packages.
 *
 * `resolveDshBin()` returns `…/apps/cli/lib/bin.js`, so the root is three
 * directories up from the bin's own directory. Deriving it from the bin path
 * (never from HLabs' own `REPO_ROOT`) is what lets the packaged desktop app —
 * whose harness lives in `.runtime/dsh` — resolve its own packages.
 */
export function resolveHarnessInstallRoot(bin: string): string {
  return path.resolve(path.dirname(bin), '..', '..', '..');
}

/** One profile directory the harness owns inside a deployment home. */
export function resolveProfileDir(home: string, profile = WEB_PROFILE): string {
  return path.join(home, 'profiles', profile);
}

/** Absolute path of the generated patch overlay inside the harness home. */
export function harnessPatchPath(home: string): string {
  return path.join(home, OVERLAY_PATCH_FILENAME);
}

/** Which layers are available (packages present) and which are enabled. */
export interface OverlaySetupResult {
  /**
   * The overlay file has rows worth passing to `--patch`. False when the only
   * requested layer was usage: it contributes LINKS, not rows, and a patch file
   * with no entries would be a no-op flag.
   */
  enabled: boolean;
  /** The exact patch text for `write` when `enabled` (empty string otherwise). */
  patch: string;
  /** Operator-facing reason when `enabled` is false. */
  error?: string;
  /** Agent Teams is enabled AND its packages resolved. */
  team: boolean;
  /** The browser roster plugin is present (host-side teams work without it). */
  teamClientUi: boolean;
  /** Usage projections are linked, so the stats strip carries numbers. */
  usage: boolean;
  /** Reminders are enabled AND their package resolved. */
  schedule: boolean;
}

/** Does `dir` hold a real package (a readable manifest)? */
function isPackageDir(dir: string): boolean {
  return existsSync(path.join(dir, 'package.json'));
}

/**
 * One package name inside a `node_modules` directory — `@a/b` is joined as
 * scope + name so the scope directory is never doubled.
 */
function packageLinkPath(modulesDir: string, packageName: string): string {
  const [scope, name] = packageName.startsWith('@')
    ? packageName.split('/')
    : [undefined, packageName];
  return scope === undefined ? path.join(modulesDir, name) : path.join(modulesDir, scope, name);
}

/** Compare a symlink's target without following the final component. */
function linkPointsTo(link: string, target: string): boolean {
  try {
    return path.resolve(path.dirname(link), readlinkSync(link)) === path.resolve(target);
  } catch {
    return false;
  }
}

/**
 * Ensure one profile-local link to an installation package.
 *
 * A non-symlink entry is left alone: `dsh plugin add` (pnpm) owns it and a real
 * directory there is never ours to replace. A link that is missing, dangling or
 * pointing elsewhere IS ours — the dangling case is exactly what a re-vendor
 * leaves behind — so it is (re)created. Idempotent: a link that already
 * resolves to `target` is a no-op.
 */
function ensureLink(link: string, target: string): void {
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(link);
  } catch {
    existing = undefined; // missing — created below
  }
  if (existing !== undefined) {
    if (!existing.isSymbolicLink()) return;
    // `linkPointsTo` alone is not enough: a dangling link still names its old
    // target, and Node's resolution then fails on the row that needs it.
    if (linkPointsTo(link, target) && existsSync(target)) return;
    rmSync(link, { force: true });
  }
  mkdirSync(path.dirname(link), { recursive: true });
  // 'junction' is Windows-only (it avoids the create-symlink privilege); POSIX
  // needs the explicit 'dir' type, and passing 'junction' there is EINVAL.
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Is this installation able to carry the requested layers?
 *
 * Read-only: no link is materialized, so a caller may ask before offering a
 * switch. `teamClientUi` reports the browser plugin separately — teams work
 * host-side without it, and the overlay then drops just that row.
 */
export function overlayAvailability(
  bin: string,
  options: { team?: boolean; usage?: boolean; schedule?: boolean } = {}
): { team: boolean; teamClientUi: boolean; usage: boolean; schedule: boolean; missing: string[] } {
  const installRoot = resolveHarnessInstallRoot(bin);
  const has = (pkg: PackageSpec): boolean => isPackageDir(path.join(installRoot, pkg.dir));
  const missing: string[] = [];

  const wantTeam = options.team !== false;
  const wantUsage = options.usage !== false;
  const team = wantTeam && TEAM_REQUIRED.every(has);
  const usage = wantUsage && USAGE_REQUIRED.every(has);
  // Opt-in, not default: a harness without the package simply has no reminders.
  const wantSchedule = options.schedule === true;
  const schedule = wantSchedule && has(SCHEDULE);
  if (wantTeam) for (const pkg of TEAM_REQUIRED) if (!has(pkg)) missing.push(pkg.name);
  if (wantUsage) for (const pkg of USAGE_REQUIRED) if (!has(pkg)) missing.push(pkg.name);
  if (wantSchedule && !has(SCHEDULE)) missing.push(SCHEDULE.name);

  // A missing optional browser plugin is not a "missing package": the host half
  // of that layer still works.
  return { team, teamClientUi: has(TEAM_CLIENT_UI), usage, schedule, missing };
}

/**
 * Preflight + link materialization for one harness home.
 *
 * Returns a result instead of throwing: a harness that cannot carry a layer
 * must still boot, so the caller records the reason and drops that layer from
 * the overlay. Links are materialized for every available package of every
 * requested layer; the overlay file itself is written by the caller.
 */
export function prepareOverlay(options: {
  /** dsh bin path, from `resolveDshBin()`. */
  bin: string;
  /** Harness home (`DSH_HOME`). */
  home: string;
  /** Requested layers; both default to on. */
  team?: boolean;
  usage?: boolean;
  /** Opt-in (default off): reminders. */
  schedule?: boolean;
  /**
   * Materialize the profile links. False in callers that must not write (and in
   * tests that only exercise the preflight).
   */
  write?: boolean;
}): OverlaySetupResult {
  const wantTeam = options.team !== false;
  const wantUsage = options.usage !== false;
  const wantSchedule = options.schedule === true;
  const availability = overlayAvailability(options.bin, {
    team: wantTeam,
    usage: wantUsage,
    schedule: wantSchedule,
  });
  const teamEnabled = wantTeam && availability.team;
  const usageEnabled = wantUsage && availability.usage;
  const scheduleEnabled = wantSchedule && availability.schedule;

  // Nothing requested resolved ⇒ nothing to link and nothing to patch.
  if (!teamEnabled && !usageEnabled && !scheduleEnabled) {
    const wants = [
      wantTeam ? 'Agent Teams（团队）' : '',
      wantUsage ? '用量统计' : '',
      wantSchedule ? '定时提醒' : '',
    ].filter(Boolean);
    return {
      enabled: false,
      patch: '',
      team: false,
      teamClientUi: false,
      usage: false,
      schedule: false,
      error:
        `内嵌 DeepSeek Harness 缺少 ${wants.join('、')} 所需的实验包` +
        (availability.missing.length > 0 ? `（${availability.missing.join('、')}）` : '') +
        '；请重新运行 scripts/vendor-dsh.sh 生成完整的 vendored harness',
    };
  }

  const installRoot = resolveHarnessInstallRoot(options.bin);
  const wanted: PackageSpec[] = [
    ...(teamEnabled ? [TEAM_SERVICE, TEAM_TOOLS, TEAM_PROFILE] : []),
    ...(usageEnabled ? [TOKEN_METER, SESSION_STATS] : []),
    ...(teamEnabled && availability.teamClientUi ? [TEAM_CLIENT_UI, TEAM_WEB_PROFILE] : []),
    ...(scheduleEnabled ? [SCHEDULE] : []),
  ];

  if (options.write !== false) {
    const profileModules = path.join(resolveProfileDir(options.home), 'node_modules');
    try {
      for (const pkg of wanted) {
        if (!isPackageDir(path.join(installRoot, pkg.dir))) continue;
        ensureLink(packageLinkPath(profileModules, pkg.name), path.join(installRoot, pkg.dir));
      }
    } catch (err) {
      return {
        enabled: false,
        patch: '',
        team: false,
        teamClientUi: availability.teamClientUi,
        usage: false,
        schedule: false,
        error:
          `无法在 Harness home 写入 Code 模式模块链接（${path.join(profileModules, '@deepseek-ai')}）：` +
          `${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const patchEnabled = teamEnabled || scheduleEnabled;
  return {
    enabled: patchEnabled,
    patch: patchEnabled
      ? renderHarnessPatch({
          team: teamEnabled,
          teamClientUi: availability.teamClientUi,
          schedule: scheduleEnabled,
        })
      : '',
    team: teamEnabled,
    teamClientUi: availability.teamClientUi,
    usage: usageEnabled,
    schedule: scheduleEnabled,
  };
}

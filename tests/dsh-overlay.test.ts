/**
 * Agent Teams (团队) opt-in for Code mode.
 *
 * Two halves are covered here:
 *
 * 1. `services/dsh-overlay.ts` in isolation — the generated patch overlay and the
 *    preflight/profile links, against synthetic package trees so every branch
 *    (missing package, user-owned directory, dangling link) is reachable.
 * 2. The `DshService` wiring — the harness is spawned with `--patch` when the
 *    opt-in is on, and with a byte-identical command line when it is off.
 *
 * Hermetic: every write happens inside a temp harness home, and the ambient
 * home never exists, so neither the repository's `.dsh-home` nor the user's
 * `~/.dsh` is touched (the opt-in also skips writes under NODE_ENV=test by
 * default — the same convention config.ts uses for `.env`).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { config } from '../src/config.js';
import {
  DshService,
  harnessLaunchArgs,
  resolveDshBin,
  REPO_ROOT,
  type SpawnFn,
} from '../src/services/dsh.js';
import {
  DEFAULT_TEAM_LIMITS,
  OVERLAY_PATCH_FILENAME,
  overlayAvailability,
  prepareOverlay,
  renderHarnessPatch,
  resolveHarnessInstallRoot,
  resolveProfileDir,
  harnessPatchPath,
} from '../src/services/dsh-overlay.js';

// A live model-source config would make DshService.start() fetch models while
// these tests exercise spawn/readiness behavior.
for (const key of ['HLABS_DSH_LLM_BASE_URL', 'HLABS_DSH_LLM_API_KEY', 'HLABS_DSH_LLM_ID']) {
  delete process.env[key];
}

/** Poll a predicate until truthy or the deadline passes. */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Every package the overlay can use, keyed by its path under `packages/`
 * (mirrors the vendored tree's layout).
 */
const PACKAGE_DIRS: Record<string, string> = {
  'experimental/agent-team': '@deepseek-ai/dsh-experimental-agent-team',
  'experimental/tool-agent-team': '@deepseek-ai/dsh-experimental-tool-agent-team',
  'experimental/agent-team-profile': '@deepseek-ai/dsh-experimental-agent-team-profile',
  'experimental/client-ui-agent-team': '@deepseek-ai/dsh-experimental-client-ui-agent-team',
  'experimental/agent-team-web-profile': '@deepseek-ai/dsh-experimental-agent-team-web-profile',
  'llm/token-meter': '@deepseek-ai/dsh-token-meter',
  'session/session-stats': '@deepseek-ai/dsh-session-stats',
  'schedule/schedule': '@deepseek-ai/dsh-schedule',
};

/** Team packages that must all be linked for a team-enabled boot. */
const TEAM_LINKS = [
  '@deepseek-ai/dsh-experimental-agent-team',
  '@deepseek-ai/dsh-experimental-tool-agent-team',
  '@deepseek-ai/dsh-experimental-agent-team-profile',
  '@deepseek-ai/dsh-experimental-client-ui-agent-team',
  '@deepseek-ai/dsh-experimental-agent-team-web-profile',
];

/** Usage packages that must be linked for the stats strip to carry numbers. */
const USAGE_LINKS = ['@deepseek-ai/dsh-token-meter', '@deepseek-ai/dsh-session-stats'];

/** Where one package lives under `<install>/packages`. */
function linkTargetFor(name: string): string[] {
  const dir = Object.entries(PACKAGE_DIRS).find(([, pkg]) => pkg === name)?.[0];
  if (!dir) throw new Error(`unknown fixture package ${name}`);
  return dir.split('/');
}

/** `@scope/name` → `name`, the entry inside a `node_modules/@scope` directory. */
function unscopedName(name: string): string {
  return name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
}

/**
 * Build a synthetic dsh installation: `<root>/apps/cli/lib/bin.js` (whose body is
 * `entry`) plus any requested `packages/experimental/<dir>` manifests.
 */
async function makeInstallRoot(
  options: {
    /** Full bin.js source; defaults to a comment, i.e. a non-startable entry. */
    entry?: string;
    /** Package directories to omit, for the degradation cases. */
    skip?: readonly string[];
  } = {}
): Promise<{ root: string; bin: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-install-'));
  const libDir = path.join(root, 'apps', 'cli', 'lib');
  await mkdir(libDir, { recursive: true });
  const bin = path.join(libDir, 'bin.js');
  await writeFile(bin, options.entry ?? '// fixture entry\n', 'utf-8');
  for (const [dir, name] of Object.entries(PACKAGE_DIRS)) {
    if (options.skip?.includes(dir)) continue;
    const pkgDir = path.join(root, 'packages', ...dir.replace(/^packages\//, '').split('/'));
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, 'package.json'),
      `${JSON.stringify({ name, version: '0.0.0-test' }, null, 2)}\n`,
      'utf-8'
    );
  }
  return { root, bin, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** A temp harness home (its `profiles/` tree is created on demand). */
async function makeHome(): Promise<{ home: string; cleanup: () => Promise<void> }> {
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-home-'));
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) };
}

/** Resolve `link`'s target, or undefined when it is not a link. */
async function linkTarget(link: string): Promise<string | undefined> {
  try {
    return await readlink(link);
  } catch {
    return undefined;
  }
}

test('renderHarnessPatch: team rows mirror upstream, usage rows feed the stats strip', () => {
  const withUi = renderHarnessPatch();
  // The two global continuable-child controls must be off: their tool names
  // (list_agents / send_message / interrupt_agent) collide with the Team ones.
  assert.match(withUi, /- id: tool-subagent-control\n {2}disabled: true\n/);
  assert.match(withUi, /- id: tool-subagent-list-agents\n {2}disabled: true\n/);
  // Plain delegation stays available, one-shot, so the Team owns durability.
  assert.match(
    withUi,
    /- id: tool-subagent\n {2}config:\n {4}provider: spawn\n {4}toolName: subagent\n {4}backgroundMode: one-shot\n/
  );
  assert.match(
    withUi,
    /- id: tool-subagent-fork\n {2}config:\n {4}provider: fork\n {4}toolName: subagent_fork\n {4}backgroundMode: one-shot\n/
  );
  // The Team service, the Team-scoped tools, and the browser roster.
  assert.match(withUi, /- id: agent-team\n {6}name: '@deepseek-ai\/dsh-experimental-agent-team'\n/);
  assert.match(
    withUi,
    /- id: tool-agent-team\n {6}name: '@deepseek-ai\/dsh-experimental-tool-agent-team'\n/
  );
  assert.match(
    withUi,
    /- id: ui-agent-team\n {6}name: '@deepseek-ai\/dsh-experimental-client-ui-agent-team'\n/
  );
  // Upstream's own deployment limits, so Team-enabled Code mode is not a
  // special case downstream.
  assert.match(withUi, new RegExp(`maxMembers: ${DEFAULT_TEAM_LIMITS.maxMembers}\\n`));
  assert.match(withUi, new RegExp(`maxTasks: ${DEFAULT_TEAM_LIMITS.maxTasks}\\n`));
  assert.match(
    withUi,
    new RegExp(`disposalTimeoutMs: ${DEFAULT_TEAM_LIMITS.disposalTimeoutMs}\\n`)
  );

  // Without the browser plugin the host half still works: no row we cannot import.
  const hostOnly = renderHarnessPatch({ teamClientUi: false });
  assert.ok(!hostOnly.includes('ui-agent-team'));
  assert.match(hostOnly, /- id: tool-agent-team\n/);
  assert.equal(renderHarnessPatch({ teamClientUi: true }), withUi);

  // Limits are injectable without changing the shape.
  const custom = renderHarnessPatch({ limits: { ...DEFAULT_TEAM_LIMITS, maxMembers: 3 } });
  assert.match(custom, /maxMembers: 3\n/);

  // Usage contributes NO rows: the stock web profile already mounts
  // `token-meter` and `session-stats`, and a second insert fails the boot with
  // `duplicate loader entry id: token-meter`. The layer is links-only.
  assert.ok(!withUi.includes('token-meter'), 'no duplicate usage rows');
  assert.ok(!withUi.includes('session-stats'), 'no duplicate usage rows');
  // Team off ⇒ the overlay has no rows at all, so the caller must not pass it.
  const empty = renderHarnessPatch({ team: false });
  assert.ok(!empty.includes('agent-team'));
  assert.ok(!empty.includes('insert:'));
});

test('renderHarnessPatch: reminders insert the host plugin and RE-ENABLE the shipped row', () => {
  const off = renderHarnessPatch({ team: false });
  assert.ok(!off.includes('dsh-schedule'), 'reminders are opt-in, not implied');
  assert.ok(!off.includes('ui-schedule'));

  const on = renderHarnessPatch({ team: false, schedule: true });
  assert.match(on, /- id: schedule\n {6}name: '@deepseek-ai\/dsh-schedule'\n/);

  // The browser half is an EXISTING row the stock web profile ships disabled
  // (`ui-schedule: disabled: true`). Enabling it is a patch of that id; adding
  // a second row with the same id is a boot-time `duplicate loader entry id`
  // failure, the same trap the usage layer documents. So the row must appear
  // exactly once, flipping `disabled` to false — never as an insert.
  const uiRows = on.match(/- id: ui-schedule/g) || [];
  assert.equal(uiRows.length, 1, 'ui-schedule must be named exactly once');
  assert.match(on, /- id: ui-schedule\n {2}disabled: false\n/);
  const insertBlocks = on.match(/^ {2}- id: ui-schedule$/gm) || [];
  assert.equal(insertBlocks.length, 0, 'ui-schedule must not be inserted, only re-enabled');

  // Independent of Team: reminders alone produce a patch file worth passing.
  assert.ok(on.includes('insert:'), 'a schedule-only overlay still has rows');
});

test('schedule availability is opt-in and independent of the other layers', async () => {
  const tree = await makeInstallRoot();
  try {
    // The fixture tree carries every package, so a schedule-only request must
    // resolve schedule and NOT drag Team or usage in with it — a deployment can
    // offer reminders without Agent Teams.
    const a = overlayAvailability(tree.bin, { team: false, usage: false, schedule: true });
    assert.equal(a.schedule, true);
    assert.equal(a.team, false);
    assert.equal(a.usage, false);

    // Requesting nothing ⇒ nothing claimed, nothing reported missing.
    const none = overlayAvailability(tree.bin, { team: false, usage: false });
    assert.equal(none.schedule, false);
    assert.deepEqual(none.missing, []);

    // Requested but absent ⇒ named in `missing`, so the caller can say why
    // instead of silently booting without reminders.
    const trimmed = await makeInstallRoot({ skip: ['schedule/schedule'] });
    try {
      const absent = overlayAvailability(trimmed.bin, {
        team: false,
        usage: false,
        schedule: true,
      });
      assert.equal(absent.schedule, false);
      assert.ok(absent.missing.includes('@deepseek-ai/dsh-schedule'));
    } finally {
      await trimmed.cleanup();
    }
  } finally {
    await tree.cleanup();
  }
});

test('resolveHarnessInstallRoot: derived from the bin path, not from HLabs', () => {
  assert.equal(resolveHarnessInstallRoot('/opt/dsh/apps/cli/lib/bin.js'), '/opt/dsh');
  assert.equal(
    resolveHarnessInstallRoot(path.join(REPO_ROOT, 'dsh', 'apps', 'cli', 'lib', 'bin.js')),
    path.join(REPO_ROOT, 'dsh')
  );
  assert.equal(resolveProfileDir('/home/x/.dsh'), path.join('/home/x/.dsh', 'profiles', 'web'));
  assert.equal(harnessPatchPath('/home/x/.dsh'), path.join('/home/x/.dsh', OVERLAY_PATCH_FILENAME));
});

test('prepareOverlay: links every package the overlay imports', async (t) => {
  const install = await makeInstallRoot();
  const { home, cleanup } = await makeHome();
  t.after(async () => {
    await install.cleanup();
    await cleanup();
  });

  const result = prepareOverlay({ bin: install.bin, home });
  assert.equal(result.enabled, true);
  assert.equal(result.team, true);
  assert.equal(result.teamClientUi, true);
  assert.equal(result.usage, true);
  assert.equal(result.error, undefined);

  const scopedDir = path.join(resolveProfileDir(home), 'node_modules', '@deepseek-ai');
  // The scope directory is created by the link helper, not by the test: this
  // also pins the scoped name against being doubled (`@deepseek-ai/@deepseek-ai/...`).
  for (const name of [...TEAM_LINKS, ...USAGE_LINKS]) {
    assert.equal(
      await linkTarget(path.join(scopedDir, unscopedName(name))),
      path.join(install.root, 'packages', ...linkTargetFor(name)),
      `${name} must resolve from the profile directory`
    );
  }

  // Idempotent: a second run leaves the same links.
  const again = prepareOverlay({ bin: install.bin, home });
  assert.equal(again.enabled, true);
  for (const name of [...TEAM_LINKS, ...USAGE_LINKS]) {
    assert.notEqual(await linkTarget(path.join(scopedDir, unscopedName(name))), undefined);
  }
});

test('prepareOverlay: a missing team package drops only the team layer', async (t) => {
  const install = await makeInstallRoot({ skip: ['experimental/agent-team'] });
  const { home, cleanup } = await makeHome();
  t.after(async () => {
    await install.cleanup();
    await cleanup();
  });

  const result = prepareOverlay({ bin: install.bin, home });
  // The usage layer still works (links only, no rows), so `enabled` — "rows
  // worth passing to --patch" — is false while `usage` stays true. No team
  // package is linked, or the boot would fail on a row it cannot import.
  assert.equal(result.enabled, false);
  assert.equal(result.patch, '');
  assert.equal(result.team, false);
  assert.equal(result.usage, true);
  const scopedDir = path.join(resolveProfileDir(home), 'node_modules', '@deepseek-ai');
  assert.equal(await linkTarget(path.join(scopedDir, 'dsh-experimental-agent-team')), undefined);
  assert.notEqual(await linkTarget(path.join(scopedDir, 'dsh-token-meter')), undefined);
});

test('prepareOverlay: nothing available degrades instead of throwing', async (t) => {
  const install = await makeInstallRoot({
    skip: ['experimental/agent-team', 'llm/token-meter', 'session/session-stats'],
  });
  const { home, cleanup } = await makeHome();
  t.after(async () => {
    await install.cleanup();
    await cleanup();
  });

  const result = prepareOverlay({ bin: install.bin, home });
  assert.equal(result.enabled, false);
  assert.equal(result.team, false);
  assert.equal(result.usage, false);
  assert.match(result.error ?? '', /dsh-experimental-agent-team/);
  assert.match(result.error ?? '', /dsh-token-meter/);
  assert.match(result.error ?? '', /vendor-dsh\.sh/);
  // Nothing was written: a caller that degrades must leave no half-state.
  assert.equal(existsSync(path.join(resolveProfileDir(home), 'node_modules')), false);
});

test('prepareOverlay: no browser plugin → host-side teams still enabled', async (t) => {
  const install = await makeInstallRoot({
    skip: ['experimental/client-ui-agent-team', 'experimental/agent-team-web-profile'],
  });
  const { home, cleanup } = await makeHome();
  t.after(async () => {
    await install.cleanup();
    await cleanup();
  });

  const result = prepareOverlay({ bin: install.bin, home });
  assert.equal(result.enabled, true);
  assert.equal(result.team, true);
  assert.equal(result.teamClientUi, false);
  // The host packages are still linked (the overlay imports them from the
  // profile), the browser-only ones are simply absent.
  const scopedDir = path.join(resolveProfileDir(home), 'node_modules', '@deepseek-ai');
  assert.notEqual(await linkTarget(path.join(scopedDir, 'dsh-experimental-agent-team')), undefined);
  assert.equal(
    await linkTarget(path.join(scopedDir, 'dsh-experimental-client-ui-agent-team')),
    undefined
  );
  assert.equal(
    await linkTarget(path.join(scopedDir, 'dsh-experimental-agent-team-web-profile')),
    undefined
  );
});

test('prepareOverlay: replaces a dangling link, never a user-owned directory', async (t) => {
  const install = await makeInstallRoot();
  const { home, cleanup } = await makeHome();
  t.after(async () => {
    await install.cleanup();
    await cleanup();
  });

  const modulesDir = path.join(resolveProfileDir(home), 'node_modules', '@deepseek-ai');
  // The scope directory is created by the link helper, not by the test: this
  // asserts the scoped name is not doubled (`@deepseek-ai/@deepseek-ai/...`).
  await mkdir(modulesDir, { recursive: true });
  // A re-vendor moves the tree: the previously materialized link is now
  // dangling and the harness would fail to import the row. It must be repaired.
  const clientLink = path.join(modulesDir, 'dsh-experimental-client-ui-agent-team');
  await symlink('/nonexistent/packages/client-ui-agent-team', clientLink);
  // A real directory entry belongs to pnpm (`dsh plugin add`) — never replaced.
  const userOwned = path.join(modulesDir, 'dsh-experimental-agent-team-web-profile');
  await mkdir(userOwned, { recursive: true });
  await writeFile(path.join(userOwned, 'package.json'), '{"name":"user-owned"}\n', 'utf-8');

  const result = prepareOverlay({ bin: install.bin, home });
  assert.equal(result.enabled, true);
  assert.equal(
    await linkTarget(clientLink),
    path.join(install.root, 'packages', 'experimental', 'client-ui-agent-team')
  );
  assert.equal(await linkTarget(userOwned), undefined, 'user-owned directory must be left alone');
});

test('config: Agent Teams is a boolean switch, defaulting on', () => {
  // The env read happens once at import time; the default is therefore asserted
  // through the exported config rather than by re-importing the module.
  assert.equal(typeof config.agent.dsh.agentTeam, 'boolean');
  assert.equal(config.agent.dsh.agentTeam, true);
});

/* ────────────────────────── DshService wiring ────────────────────────── */

interface Fixture {
  dir: string;
  home: string;
  ambientHome: string;
  spawn: SpawnFn;
  calls: { args: string[]; options: NonNullable<Parameters<typeof spawn>[2]> }[];
  children: ChildProcess[];
  cleanup: () => Promise<void>;
}

/**
 * A temp stand-in for the dsh CLI wired to an isolated home: `bin` answers the
 * readiness line and is what `HLABS_DSH_BIN`/`resolveDshBin()` resolves, so the
 * Team preflight inspects a synthetic installation while the "child" is still a
 * harmless script.
 */
async function makeFixture(bin: string): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-team-'));
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-team-home-'));
  const ambientHome = path.join(dir, 'ambient');
  const previous = process.env.HLABS_DSH_BIN;
  process.env.HLABS_DSH_BIN = bin;

  const calls: Fixture['calls'] = [];
  const children: ChildProcess[] = [];
  const spawnFn: SpawnFn = (command, args, spawnOptions) => {
    const child = spawn(command, args, spawnOptions);
    calls.push({ args, options: spawnOptions });
    children.push(child);
    return child;
  };

  return {
    dir,
    home,
    ambientHome,
    spawn: spawnFn,
    calls,
    children,
    cleanup: async () => {
      if (previous === undefined) delete process.env.HLABS_DSH_BIN;
      else process.env.HLABS_DSH_BIN = previous;
      await rm(dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    },
  };
}

/** A DshService bound to one fixture, with the Team opt-in as requested. */
function serviceFor(fixture: Fixture, agentTeam: boolean): DshService {
  return new DshService({
    spawn: fixture.spawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
    agentTeam,
    // Temp home — safe to write. The default skips writes under test.
    agentTeamWrites: true,
  });
}

test('opt-in off: the harness command line is unchanged', async (t) => {
  const install = await makeInstallRoot({
    entry: `console.log('dsh web: http://127.0.0.1:45998');\nsetInterval(() => {}, 1000);\n`,
  });
  const fixture = await makeFixture(install.bin);
  t.after(async () => {
    await install.cleanup();
    await fixture.cleanup();
  });
  const service = serviceFor(fixture, false);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const args = fixture.calls[0].args;
    assert.equal(args[1], 'web');
    // The app's own flags close the vector (see harnessLaunchArgs).
    assert.deepEqual(args.slice(-3), ['--port', '0', '--no-open']);
    // The team switch is off, but the usage layer still rides the overlay, so
    // `--patch` IS passed (and the file must exist for the launcher).
    const status = service.status();
    assert.equal(status.agentTeam, false);
    assert.equal(status.agentTeamRequested, false);
    assert.equal(status.codeUsage, true);
    // The usage layer contributes links, not rows, so with teams off there is
    // nothing to patch: the command line stays byte-identical to the
    // pre-overlay build.
    assert.ok(!args.includes('--patch'), 'links-only usage needs no overlay');
    assert.equal(existsSync(harnessPatchPath(fixture.home)), false, 'no patch file');
    const usageLink = path.join(resolveProfileDir(fixture.home), 'node_modules', '@deepseek-ai');
    assert.notEqual(await linkTarget(path.join(usageLink, 'dsh-token-meter')), undefined);
    assert.notEqual(await linkTarget(path.join(usageLink, 'dsh-session-stats')), undefined);
  } finally {
    service.stop();
  }
});

test('harnessLaunchArgs: launcher flags first, app flags last', () => {
  // Regression: the launcher stops consuming its own flags at the first token
  // it does not know, so `--patch` placed AFTER the app's `--trusted-host` /
  // `--no-open` is renamed to an app argument and the child exits with
  // `error: unknown option '--patch'` — a crash-loop in production.
  const withTeam = harnessLaunchArgs({
    bin: '/opt/dsh/apps/cli/lib/bin.js',
    teamPatch: '/home/x/.dsh/hlabs-dsh-team.patch.yml',
    trustedArgs: ['--trusted-host', '127.0.0.1:3001', '--trusted-host', 'localhost:3001'],
  });
  assert.deepEqual(withTeam, [
    '/opt/dsh/apps/cli/lib/bin.js',
    'web',
    '--patch',
    '/home/x/.dsh/hlabs-dsh-team.patch.yml',
    '--trusted-host',
    '127.0.0.1:3001',
    '--trusted-host',
    'localhost:3001',
    '--port',
    '0',
    '--no-open',
  ]);
  // The launcher's flag comes before every app-owned one.
  assert.ok(
    withTeam.indexOf('--patch') < withTeam.indexOf('--trusted-host'),
    '--patch must precede the web app flags'
  );
  assert.ok(withTeam.indexOf('--trusted-host') < withTeam.indexOf('--port'));

  // Off: byte-identical to a build without the feature.
  const withoutTeam = harnessLaunchArgs({
    bin: '/opt/dsh/apps/cli/lib/bin.js',
    trustedArgs: ['--trusted-host', '127.0.0.1:3001'],
  });
  assert.deepEqual(withoutTeam, [
    '/opt/dsh/apps/cli/lib/bin.js',
    'web',
    '--trusted-host',
    '127.0.0.1:3001',
    '--port',
    '0',
    '--no-open',
  ]);
  assert.ok(!withoutTeam.includes('--patch'));
});

test('opt-in on: boots with both layers and reports their state', async (t) => {
  const install = await makeInstallRoot({
    entry: `console.log('dsh web: http://127.0.0.1:45997');\nsetInterval(() => {}, 1000);\n`,
  });
  const fixture = await makeFixture(install.bin);
  t.after(async () => {
    await install.cleanup();
    await fixture.cleanup();
  });
  const service = serviceFor(fixture, true);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const args = fixture.calls[0].args;
    assert.ok(args.includes('--patch'), 'overlay flag present');
    assert.equal(args[args.indexOf('--patch') + 1], harnessPatchPath(fixture.home));
    // The overlay must be on disk before the spawn, and carry the browser row
    // the synthetic installation provides.
    assert.equal(
      await readFile(harnessPatchPath(fixture.home), 'utf-8'),
      renderHarnessPatch({ teamClientUi: true })
    );
    const scopedDir = path.join(resolveProfileDir(fixture.home), 'node_modules', '@deepseek-ai');
    for (const name of [...TEAM_LINKS, ...USAGE_LINKS]) {
      assert.ok(
        (await lstat(path.join(scopedDir, unscopedName(name)))).isSymbolicLink(),
        `${name} linked into the profile`
      );
    }
    const status = service.status();
    assert.equal(status.agentTeam, true);
    assert.equal(status.agentTeamRequested, true);
    assert.equal(status.agentTeamAvailable, true);
    assert.equal(status.codeUsage, true);
    assert.equal(status.agentTeamError, undefined);

    // A second boot does not rewrite the overlay: the harness watches its patch
    // files, so an identical rewrite would look like a user edit.
    const before = (await lstat(harnessPatchPath(fixture.home))).mtimeMs;
    service.restart();
    await waitFor(() => fixture.calls.length > 1);
    assert.equal((await lstat(harnessPatchPath(fixture.home))).mtimeMs, before);
  } finally {
    service.stop();
  }
});

test('real vendored harness: every overlay package resolves', async (t) => {
  let bin: string;
  try {
    bin = resolveDshBin();
  } catch {
    // The vendored tree is gitignored, so this test describes both worlds
    // instead of failing on a fresh checkout.
    t.skip('vendored harness absent (run scripts/vendor-dsh.sh)');
    return;
  }
  assert.ok(existsSync(bin));
  const { home, cleanup } = await makeHome();
  t.after(cleanup);
  const result = prepareOverlay({ bin, home, write: false });
  assert.equal(result.enabled, true, result.error ?? 'overlay packages must resolve');
  assert.equal(result.team, true, 'the team packages ship in the vendor tree');
  assert.equal(result.teamClientUi, true, 'the browser plugin ships in the vendor tree');
  assert.equal(result.usage, true, 'the usage projections ship in the vendor tree');
  assert.deepEqual(overlayAvailability(bin).missing, []);

  // Reminders are opt-in, so the default probe answers for them only when
  // asked — and the vendored tree must actually carry the package, or the
  // switch would be a dead lever on every real deployment.
  const withSchedule = overlayAvailability(bin, { schedule: true });
  assert.equal(withSchedule.schedule, true, 'the schedule package ships in the vendor tree');
  const sched = prepareOverlay({ bin, home, schedule: true, write: false });
  assert.equal(sched.schedule, true, sched.error ?? 'reminders must resolve');
  assert.match(sched.patch, /- id: schedule\n/);
});

test('a schedule-enabled boot passes --patch even with Agent Teams off', async (t) => {
  // The whole point of the layer being opt-in: switching reminders on must
  // reach the child. Team is off here, so before this layer existed the command
  // line carried no `--patch` at all.
  const install = await makeInstallRoot({
    entry: `console.log('dsh web: http://127.0.0.1:45996');\nsetInterval(() => {}, 1000);\n`,
  });
  const fixture = await makeFixture(install.bin);
  t.after(async () => {
    await install.cleanup();
    await fixture.cleanup();
  });
  const previous = process.env.HLABS_DSH_SCHEDULE;
  // config is read at module load, so the switch is a constructor option here
  // exactly like the team one — no env juggling that would depend on import
  // order.
  const service = new DshService({
    spawn: fixture.spawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
    agentTeam: false,
    schedule: true,
    agentTeamWrites: true,
  });
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const args = fixture.calls[0].args;
    assert.ok(args.includes('--patch'), 'reminders alone still need the overlay');
    assert.equal(args[args.indexOf('--patch') + 1], harnessPatchPath(fixture.home));
    const patch = await readFile(harnessPatchPath(fixture.home), 'utf-8');
    assert.match(patch, /- id: schedule\n/);
    assert.match(patch, /- id: ui-schedule\n {2}disabled: false\n/);
    assert.ok(!patch.includes('agent-team'), 'Team stays off');
  } finally {
    service.stop();
    if (previous === undefined) delete process.env.HLABS_DSH_SCHEDULE;
    else process.env.HLABS_DSH_SCHEDULE = previous;
  }
});

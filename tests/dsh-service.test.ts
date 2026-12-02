import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { config } from '../src/config.js';
import {
  CHILD_EXIT_GRACE_MS,
  DshService,
  REPO_ROOT,
  SIGKILL_DELAY_MS,
  resolveDshBin,
  trustedHarnessAuthorities,
  type SpawnFn,
} from '../src/services/dsh.js';

// Hermetic: importing config loads the developer's real .env — drop any live
// model-source config so DshService.start() never syncs models (network!)
// while these tests exercise spawn/readiness/seeding behavior.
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
    if (Date.now() > deadline) {
      throw new Error('waitFor: condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

interface Fixture {
  dir: string;
  /** Isolated harness home (DSH_HOME) for this test's service instance. */
  home: string;
  /** Ambient standalone harness home the service inherits from (may not exist). */
  ambientHome: string;
  /** Spawn wrapper that delegates to the real spawn and records calls. */
  spawn: SpawnFn;
  calls: { args: string[]; options: NonNullable<Parameters<typeof spawn>[2]> }[];
  children: ChildProcess[];
  cleanup: () => Promise<void>;
}

/**
 * A temp fixture script standing in for the dsh CLI: `spawn('node',
 * [HLABS_DSH_BIN, 'web', '--port', '0'])` runs `node <fixture>` with the
 * service's args — the fixture ignores them. Also owns an isolated home and
 * a never-created ambient home so the settings seed never touches the
 * repository's real .dsh-home or the user's ~/.dsh.
 */
async function makeFixture(script: string): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-test-'));
  const fixturePath = path.join(dir, 'bin.js');
  await writeFile(fixturePath, script, 'utf-8');
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-home-'));
  const ambientHome = path.join(dir, 'ambient');
  const previous = process.env.HLABS_DSH_BIN;
  process.env.HLABS_DSH_BIN = fixturePath;

  const calls: Fixture['calls'] = [];
  const children: ChildProcess[] = [];
  const spawnFn: SpawnFn = (command, args, options) => {
    const child = spawn(command, args, options);
    calls.push({ args, options });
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

/** A DshService wired to one fixture (isolated home + absent ambient). */
function serviceFor(
  fixture: Fixture,
  options: Partial<ConstructorParameters<typeof DshService>[0]> = {}
): DshService {
  return new DshService({
    spawn: fixture.spawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
    ...options,
  });
}

/**
 * The vendored harness lives in a gitignored directory (see
 * 网页版/DSH_PROVENANCE.txt), so its presence depends on whether the machine has
 * run scripts/vendor-dsh.sh. This test used to assert the resolved path
 * unconditionally, which passed on a developer machine and failed on every
 * fresh CI checkout — the suite has to describe both worlds.
 */
test('resolveDshBin: HLABS_DSH_BIN wins; otherwise the vendored path or a fix-it hint', () => {
  const previous = process.env.HLABS_DSH_BIN;
  const vendored = path.join(REPO_ROOT, 'dsh', 'apps', 'cli', 'lib', 'bin.js');
  try {
    // An explicit override that does not exist is always an error, and the
    // message must name the variable so the misconfiguration is obvious.
    process.env.HLABS_DSH_BIN = '/nonexistent/dsh-bin.js';
    assert.throws(() => resolveDshBin(), /HLABS_DSH_BIN/);

    delete process.env.HLABS_DSH_BIN;
    if (existsSync(vendored)) {
      assert.match(resolveDshBin(), /dsh[/\\]apps[/\\]cli[/\\]lib[/\\]bin\.js$/);
    } else {
      // Not vendored: the error must tell the operator exactly how to fix it.
      assert.throws(() => resolveDshBin(), /vendor-dsh\.sh/);
    }
  } finally {
    if (previous === undefined) delete process.env.HLABS_DSH_BIN;
    else process.env.HLABS_DSH_BIN = previous;
  }
});

test('a service that was never started reports disabled', () => {
  const service = new DshService({ spawn });
  assert.deepEqual(service.status(), {
    ok: false,
    state: 'disabled',
    agentTeam: false,
    agentTeamRequested: true,
    agentTeamAvailable: false,
    codeUsage: true,
  });
});

test('boots to ready from the readiness line (ANSI + LAN suffix tolerated)', async (t) => {
  const fixture = await makeFixture(
    `console.log('\\u001b[32mdsh web: http://127.0.0.1:45999 (LAN: http://192.168.1.5:45999)\\u001b[0m');\n` +
      `setInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const st = service.status();
    assert.equal(st.ok, true);
    assert.equal(st.state, 'ready');
    assert.match(st.url || '', /\/harness\/$/);
    // The child got the isolated harness home and telemetry opt-out.
    const call = fixture.calls[0];
    assert.equal(call.args[0], fixture.dir + path.sep + 'bin.js');
    // The web app's own flags close the vector (`--trusted-host` is variadic in
    // the app's parser, so nothing may follow them); see harnessLaunchArgs.
    assert.equal(call.args[1], 'web');
    assert.deepEqual(call.args.slice(-3), ['--port', '0', '--no-open']);
    assert.ok(call.args.includes('--trusted-host'));
    // The loopback authorities a browser can reach HLabs by must be trusted: both
    // proxies forward the browser's Host verbatim (Origin === Host for the
    // harness's /api fence), so an untrusted authority makes Code mode load but
    // its RPC/WebSocket calls fail with 403.
    const trustedHosts = call.args.filter(
      (_arg, index) => call.args[index - 1] === '--trusted-host'
    );
    assert.ok(trustedHosts.includes(`127.0.0.1:${config.port}`), 'loopback authority is trusted');
    assert.ok(trustedHosts.includes(`localhost:${config.port}`), 'localhost authority is trusted');
    assert.equal(call.options.env?.DSH_TELEMETRY_DISABLED, '1');
    assert.equal(call.options.env?.DSH_HOME, fixture.home);
    // The anti-flash seed: light theme + zh locale, written before spawn.
    const seed = await readFile(path.join(fixture.home, 'settings.yaml'), 'utf-8');
    assert.match(seed, /ui-theme:\s*\n\s*preference: light/);
    assert.match(seed, /locale:\s*\n\s*preference: zh/);
    // The pidfile anchors stale-generation reaping across HLabs restarts, and
    // names the instance that wrote it so a later start can tell an orphan from
    // another HLabs instance's harness.
    const pidFile = path.join(fixture.home, 'hlabs-dsh.pid');
    await waitFor(async () => {
      try {
        const record = JSON.parse(await readFile(pidFile, 'utf-8')) as {
          pid?: number;
          owner?: number;
          instance?: string;
        };
        return (
          record.pid === fixture.children[0].pid &&
          record.owner === process.pid &&
          typeof record.instance === 'string' &&
          record.instance.length > 0
        );
      } catch {
        return false;
      }
    });
    // A default workspace is seeded so the composer shows the model selector.
    const registry = JSON.parse(
      await readFile(path.join(fixture.home, 'storages', 'workspace.json'), 'utf-8')
    ) as { tables?: { workspaces?: Record<string, { title?: string; sessionIds?: unknown[] }> } };
    const workspaces = Object.values(registry.tables?.workspaces ?? {});
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0].title, 'HLabs');
    assert.deepEqual(workspaces[0].sessionIds, []);
  } finally {
    service.stop();
  }
});

test('HLABS_PUBLIC_HOSTS authorities reach the harness trusted-host list', async (t) => {
  // A Host the guard accepts but the harness fence does not makes Code mode load
  // while every /api call answers 403: the fence takes only loopback or a
  // declared --trusted-host authority, and the browser's Host is forwarded
  // verbatim. The public-host list therefore has to be mirrored into the args.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45991');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const previous = process.env.HLABS_PUBLIC_HOSTS;
  process.env.HLABS_PUBLIC_HOSTS = 'hlabs.local, Foo.Example.com:8443';
  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const args = fixture.calls[0].args;
    const trustedHosts = args.filter((_arg, index) => args[index - 1] === '--trusted-host');
    assert.ok(trustedHosts.includes(`hlabs.local:${config.port}`), 'served authority is trusted');
    // Port-less too: a reverse proxy terminates on 80/443, where the browser's
    // Host carries no port — and the Host guard is port-agnostic as well.
    assert.ok(trustedHosts.includes('hlabs.local'));
    // Normalized exactly like the guard: lowercase, :port stripped.
    assert.ok(trustedHosts.includes(`foo.example.com:${config.port}`));
    assert.ok(!trustedHosts.includes('foo.example.com:8443'));
  } finally {
    service.stop();
    if (previous === undefined) delete process.env.HLABS_PUBLIC_HOSTS;
    else process.env.HLABS_PUBLIC_HOSTS = previous;
  }
});

test('trustedHarnessAuthorities grants no wildcard bind and no inert wildcard entry', () => {
  // `*.localhost` passes the fence's own startup validation and then matches
  // nothing (it compares literal authorities), so passing it would look like
  // coverage while every request still 403s — a `<name>.localhost` deployment
  // lists that exact name in HLABS_PUBLIC_HOSTS instead. A wildcard bind is not
  // a browser authority either.
  const authorities = trustedHarnessAuthorities(3001, {
    HOST: '0.0.0.0',
    HLABS_PUBLIC_HOSTS: '*.localhost, foo.localhost',
  } as NodeJS.ProcessEnv);
  assert.ok(authorities.includes('127.0.0.1:3001'));
  assert.ok(authorities.includes('localhost:3001'));
  assert.ok(!authorities.includes('0.0.0.0:3001'));
  assert.ok(!authorities.some((authority) => authority.includes('*')));
  assert.ok(authorities.includes('foo.localhost:3001'));
  assert.ok(authorities.includes('foo.localhost'));
});

test('the harness never runs in the checkout and is not given it as a workspace', async (t) => {
  // P0: the child used to be spawned with cwd = REPO_ROOT, which is also where
  // `.env` lives (provider keys, the agent bearer) — and REPO_ROOT was seeded
  // as the default model workspace. The harness runs model-driven bash, so one
  // `cat .env` handed over every secret that safe-env.ts carefully strips from
  // the child's environment. cwd and the default workspace must both be neutral.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45996');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const previous = process.env.HLABS_DEFAULT_WORKSPACE;
  delete process.env.HLABS_DEFAULT_WORKSPACE;
  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');

    // 1. cwd is not the checkout.
    const cwd = fixture.calls[0].options.cwd as string;
    assert.notEqual(cwd, REPO_ROOT, 'the child must not run inside the checkout');
    assert.ok(
      !existsSync(path.join(cwd, '.env')),
      `the child's cwd (${cwd}) must not contain a .env`
    );
    assert.ok(cwd.startsWith(fixture.home), 'the child runs inside its isolated home');

    // 2. The seeded default workspace is not the checkout either.
    const registry = JSON.parse(
      await readFile(path.join(fixture.home, 'storages', 'workspace.json'), 'utf-8')
    ) as { tables?: { workspaces?: Record<string, { path?: string; title?: string }> } };
    const workspaces = Object.values(registry.tables?.workspaces ?? {});
    assert.equal(workspaces.length, 1);
    assert.notEqual(
      workspaces[0].path,
      REPO_ROOT,
      'the checkout must not be registered as the default model workspace'
    );
    assert.ok(
      !existsSync(path.join(String(workspaces[0].path), '.env')),
      'the default workspace must not expose a .env to the model'
    );
    assert.equal(workspaces[0].title, 'HLabs');
  } finally {
    service.stop();
    if (previous === undefined) delete process.env.HLABS_DEFAULT_WORKSPACE;
    else process.env.HLABS_DEFAULT_WORKSPACE = previous;
  }
});

test('HLABS_DEFAULT_WORKSPACE seeds the configured project path and hides it in the title', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45997');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const previous = process.env.HLABS_DEFAULT_WORKSPACE;
  const workspace = path.join(fixture.dir, 'my-projects', 'demo');
  process.env.HLABS_DEFAULT_WORKSPACE = workspace;
  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const registry = JSON.parse(
      await readFile(path.join(fixture.home, 'storages', 'workspace.json'), 'utf-8')
    ) as {
      tables?: { workspaces?: Record<string, { path?: string; title?: string }> };
    };
    const workspaces = Object.values(registry.tables?.workspaces ?? {});
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0].path, workspace);
    assert.equal(workspaces[0].title, 'demo');
  } finally {
    service.stop();
    if (previous === undefined) delete process.env.HLABS_DEFAULT_WORKSPACE;
    else process.env.HLABS_DEFAULT_WORKSPACE = previous;
  }
});

test('HLABS_NODE_BIN overrides the harness spawn command', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45996');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const previous = process.env.HLABS_NODE_BIN;
  process.env.HLABS_NODE_BIN = process.execPath;
  const commands: string[] = [];
  const recordingSpawn: SpawnFn = (command, args, options) => {
    commands.push(command);
    return spawn(command, args, options);
  };
  const service = new DshService({
    spawn: recordingSpawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
  });
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    assert.equal(commands.length, 1);
    assert.equal(commands[0], process.execPath);
  } finally {
    service.stop();
    if (previous === undefined) delete process.env.HLABS_NODE_BIN;
    else process.env.HLABS_NODE_BIN = previous;
  }
});

test('the settings seed never overwrites existing user values', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45998');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const marker = 'ui-theme:\n  preference: dark\nlocale:\n  preference: en\n# user marker\n';
  await writeFile(path.join(fixture.home, 'settings.yaml'), marker, 'utf-8');
  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const seed = await readFile(path.join(fixture.home, 'settings.yaml'), 'utf-8');
    assert.equal(seed, marker);
  } finally {
    service.stop();
  }
});

test('a home created by an earlier harness boot gets the anti-flash defaults appended', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45997');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  // What the harness itself writes on a first boot: onboarding data only.
  const existing = 'ui-onboarding:\n  welcomeNoticeVersion: 2026-08-13.1\n';
  await writeFile(path.join(fixture.home, 'settings.yaml'), existing, 'utf-8');
  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const seed = await readFile(path.join(fixture.home, 'settings.yaml'), 'utf-8');
    assert.match(seed, /ui-theme:\s*\n\s*preference: light/);
    assert.match(seed, /locale:\s*\n\s*preference: zh/);
    // The existing content is preserved, not reformatted away.
    assert.match(seed, /welcomeNoticeVersion: 2026-08-13\.1/);
  } finally {
    service.stop();
  }
});

test('inherits the standalone harness config once: settings blocks + credentials', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45996');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  // The ambient standalone harness home, as `dsh web` would see it.
  const ambient = fixture.ambientHome;
  await mkdir(ambient, { recursive: true });
  await writeFile(
    path.join(ambient, 'settings.yaml'),
    'ui-onboarding:\n  welcomeNoticeVersion: 2026-08-13.1\n' +
      'agent-default-model:\n  provider: fake-provider\n  model: fake-model\n' +
      'llm-pi-ai:\n  providers:\n    fake-provider:\n      models:\n        - id: fake-model\n',
    'utf-8'
  );
  await writeFile(path.join(ambient, '.credentials.yaml'), 'apiKey: fake-key\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });

  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const settings = await readFile(path.join(fixture.home, 'settings.yaml'), 'utf-8');
    // Model config inherited so the model selector works out of the box…
    assert.match(settings, /agent-default-model:\s*\n\s*provider: fake-provider/);
    assert.match(settings, /llm-pi-ai:\s*\n\s*providers:/);
    // …anti-flash defaults still applied…
    assert.match(settings, /ui-theme:\s*\n\s*preference: light/);
    assert.match(settings, /locale:\s*\n\s*preference: zh/);
    // …and credentials copied once.
    const creds = await readFile(path.join(fixture.home, '.credentials.yaml'), 'utf-8');
    assert.match(creds, /fake-key/);
  } finally {
    service.stop();
  }
});

test('HLABS_DSH_NO_INHERIT-style opt-out copies nothing from the ambient home', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45995');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  await mkdir(fixture.ambientHome, { recursive: true });
  await writeFile(
    path.join(fixture.ambientHome, 'settings.yaml'),
    'agent-default-model:\n  provider: secret\n',
    'utf-8'
  );
  await writeFile(path.join(fixture.ambientHome, '.credentials.yaml'), 'apiKey: nope\n', 'utf-8');

  const service = serviceFor(fixture, { inheritFromAmbient: false });
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const settings = await readFile(path.join(fixture.home, 'settings.yaml'), 'utf-8');
    assert.doesNotMatch(settings, /agent-default-model/);
    assert.match(settings, /ui-theme:\s*\n\s*preference: light/);
    await assert.rejects(readFile(path.join(fixture.home, '.credentials.yaml'), 'utf-8'));
  } finally {
    service.stop();
  }
});

test('inheritance never overwrites keys the embedded home already set', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45994');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  await mkdir(fixture.ambientHome, { recursive: true });
  await writeFile(
    path.join(fixture.ambientHome, 'settings.yaml'),
    'agent-default-model:\n  provider: ambient\n  model: ambient-model\n',
    'utf-8'
  );
  // The user already chose a model inside the embedded UI.
  await writeFile(
    path.join(fixture.home, 'settings.yaml'),
    'agent-default-model:\n  provider: mine\n  model: mine-model\n',
    'utf-8'
  );

  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const settings = await readFile(path.join(fixture.home, 'settings.yaml'), 'utf-8');
    assert.match(settings, /provider: mine\b/);
    assert.doesNotMatch(settings, /ambient-model/);
  } finally {
    service.stop();
  }
});

test('workspace registry is inherited once with all session references stripped', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45993');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  await mkdir(path.join(fixture.ambientHome, 'storages'), { recursive: true });
  await writeFile(
    path.join(fixture.ambientHome, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        workspaceIds: ['a', 'b'],
        archivedSessionIds: ['session-old'],
      },
      tables: {
        workspaces: {
          a: { path: '/tmp/proj-a', title: 'A', sessionIds: ['session-a'] },
          b: { path: '/tmp/proj-b', title: 'B', sessionIds: [] },
        },
      },
    }),
    'utf-8'
  );

  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const registry = JSON.parse(
      await readFile(path.join(fixture.home, 'storages', 'workspace.json'), 'utf-8')
    ) as {
      global?: { workspaceIds?: string[]; archivedSessionIds?: string[] };
      tables?: {
        workspaces?: Record<string, { path?: string; title?: string; sessionIds?: unknown[] }>;
      };
    };
    const workspaces = Object.values(registry.tables?.workspaces ?? {});
    assert.equal(workspaces.length, 2);
    assert.deepEqual(workspaces.map((w) => w.title).sort(), ['A', 'B']);
    // Session data is never carried over.
    for (const ws of workspaces) assert.deepEqual(ws.sessionIds, []);
    assert.deepEqual(registry.global?.archivedSessionIds, []);
  } finally {
    service.stop();
  }
});

test('an existing non-empty workspace registry is never touched', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45992');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const existing = JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['mine'], archivedSessionIds: [] },
    tables: { workspaces: { mine: { path: '/tmp/mine', title: 'Mine', sessionIds: [] } } },
  });
  await mkdir(path.join(fixture.home, 'storages'), { recursive: true });
  await writeFile(path.join(fixture.home, 'storages', 'workspace.json'), existing, 'utf-8');

  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    const registry = await readFile(path.join(fixture.home, 'storages', 'workspace.json'), 'utf-8');
    assert.equal(registry, existing);
  } finally {
    service.stop();
  }
});

test('a child that becomes READY and then crashes is still bounded', async (t) => {
  // The P0: ready() used to clear the crash budget. A harness that reaches the
  // readiness line and then dies therefore reset its own budget on every cycle,
  // so MAX_RESTARTS never tripped and the user got an endless restart loop
  // instead of a diagnosable error.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45999');\n` +
      `setTimeout(() => { console.error('boom after ready'); process.exit(1); }, 60);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, { restartDelayMs: 20 });
  try {
    service.start();
    await waitFor(() => service.status().state === 'error', 8_000);
    const status = service.status();
    assert.equal(status.state, 'error', 'a ready-then-crash loop must end in error');
    assert.match(status.error ?? '', /反复崩溃/);
    // 1 initial + MAX_RESTARTS: proof the budget was never forgiven.
    assert.equal(fixture.calls.length, 4);
    // Terminal — no further launches after the error state.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fixture.calls.length, 4);
  } finally {
    service.stop();
  }
});

test('a child that STAYS UP long enough does earn a fresh crash budget', async (t) => {
  // The positive half of the same rule: the budget is forgiven by survival, not
  // by reaching the readiness line. Here the child lives well past the
  // (shortened) stability window before dying, so it should be allowed to
  // restart more than MAX_RESTARTS times in total.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45999');\n` +
      `setTimeout(() => { console.error('late boom'); process.exit(1); }, 220);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, { restartDelayMs: 20, stableUptimeMs: 80 });
  try {
    service.start();
    await waitFor(() => fixture.calls.length > 4, 8_000);
    assert.ok(
      fixture.calls.length > 4,
      'surviving past the stability window must forgive the budget'
    );
    assert.notEqual(service.status().state, 'error');
  } finally {
    service.stop();
  }
});

test('startup timeout retries within the crash budget, then stops', async (t) => {
  const fixture = await makeFixture(`setInterval(() => {}, 1000);\n`);
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, {
    startTimeoutMs: 150,
    restartDelayMs: 20,
  });
  try {
    service.start();
    await waitFor(() => service.status().state === 'error', 6_000);
    const status = service.status();
    assert.equal(status.state, 'error');
    assert.match(status.error ?? '', /反复崩溃/);
    // A slow first boot is recoverable: 1 initial + MAX_RESTARTS retries.
    assert.equal(fixture.calls.length, 4);
    // Every silent child was terminated, not leaked (signal deaths leave
    // exitCode null and report signalCode instead).
    const dead = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
    await waitFor(() => fixture.children.length === 4 && fixture.children.every(dead), 2_000);
    // Terminal: after the budget is exhausted no further launch happens.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(service.status().state, 'error');
    assert.equal(fixture.calls.length, 4);
  } finally {
    service.stop();
  }
});

test('a crashing child restarts with a bound, then reports the crash error', async (t) => {
  const fixture = await makeFixture(`console.error('boom'); process.exit(1);\n`);
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, { restartDelayMs: 20 });
  try {
    service.start();
    await waitFor(() => service.status().state === 'error', 6_000);
    const status = service.status();
    assert.equal(status.state, 'error');
    assert.match(status.error ?? '', /反复崩溃/);
    assert.ok(status.logTail && status.logTail.includes('boom'));
    // MAX_RESTARTS bounded the launches: 1 initial + 3 retries.
    assert.equal(fixture.calls.length, 4);
  } finally {
    service.stop();
  }
});

test('manual restart re-boots without an extra recovery launch', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:46000');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, { restartDelayMs: 20 });
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    service.restart();
    assert.equal(service.status().state, 'starting');
    await waitFor(() => service.status().state === 'ready');
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Exactly the initial boot + the manual one: the superseded child's exit
    // must not have scheduled a third recovery launch.
    assert.equal(fixture.calls.length, 2);
  } finally {
    service.stop();
  }
});

test('a restart spawns the replacement only after the old child has exited', async (t) => {
  // P1: killChild() sent SIGTERM and returned, so restart() launched the
  // replacement while the old harness was still shutting down — up to its own
  // 5s drain, with SIGKILL only at 3s. Both processes then held the same
  // DSH_HOME, and the harness's JSON storage (in-memory authoritative,
  // whole-file rewrites) let the dying process's final flush roll back what the
  // new one had already written. A single `+` menu flip reaches this path.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:46003');\n` +
      // Slow to die, so a relaunch that does not wait visibly overlaps it.
      `process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 250); });\n` +
      `setInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const events: string[] = [];
  const children: ChildProcess[] = [];
  const recordingSpawn: SpawnFn = (command, args, options) => {
    const child = spawn(command, args, options);
    const previous = children[children.length - 1];
    if (previous) {
      assert.ok(
        previous.exitCode !== null || previous.signalCode !== null,
        'the old child was still alive when its replacement spawned'
      );
    }
    children.push(child);
    events.push('spawn');
    child.once('exit', () => events.push('exit'));
    return child;
  };
  const service = new DshService({
    spawn: recordingSpawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
  });
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    await service.restart();
    // The exit lands before the next spawn, not merely before the next ready.
    assert.deepEqual(events, ['spawn', 'exit', 'spawn']);
    assert.equal(children.length, 2);
    assert.equal(service.status().state, 'starting');
  } finally {
    service.stop();
  }
});

test('stop terminates the child and settles into disabled', async (t) => {
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:46001');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture);
  service.start();
  await waitFor(() => service.status().state === 'ready');
  service.stop();
  assert.equal(service.status().state, 'disabled');
  const child = fixture.children[0];
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 2_000);
  assert.equal(child.signalCode, 'SIGTERM');
  // The anchor is dropped once the child it names is really gone, so no future
  // start tries to reap this pid.
  const pidFile = path.join(fixture.home, 'hlabs-dsh.pid');
  await waitFor(async () => {
    try {
      await readFile(pidFile, 'utf-8');
      return false;
    } catch {
      return true;
    }
  });
});

test('restart on a never-started service is a no-op', () => {
  const service = new DshService({ spawn });
  service.restart();
  assert.deepEqual(service.status(), {
    ok: false,
    state: 'disabled',
    agentTeam: false,
    agentTeamRequested: true,
    agentTeamAvailable: false,
    codeUsage: true,
  });
});

test("a superseded generation's start timeout must not kill the new child", async (t) => {
  // The fixture stays silent for 100ms before printing the readiness line, so
  // a restart issued right after start() lands inside generation 1's startup
  // window — exactly the sequence where launch() used to overwrite the
  // pending startTimer and leave generation 1's copy as an orphan.
  const fixture = await makeFixture(
    `setTimeout(() => { console.log('dsh web: http://127.0.0.1:46002'); }, 100);\n` +
      `setInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, {
    startTimeoutMs: 300,
    restartDelayMs: 20,
  });
  try {
    service.start();
    await waitFor(() => service.status().state === 'starting');
    service.restart();
    // Generation 2 boots and reaches ready well before gen 1's deadline.
    await waitFor(() => service.status().state === 'ready');
    const gen2 = fixture.children[1];
    // Run well past generation 1's original 300ms deadline: the orphaned
    // timer must be inert, leaving the healthy child alone.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(service.status().state, 'ready');
    assert.equal(gen2.exitCode, null);
    assert.equal(gen2.signalCode, null);
  } finally {
    service.stop();
  }
});

test('the SIGKILL escalation outlasts the harness shutdown grace', () => {
  // P1: the escalation sat at 3s while the harness gives its own tree 5s to
  // dispose (PROCESS_SHUTDOWN_TIMEOUT_MS, dsh/apps/cli/src/process-shutdown.ts).
  // A SIGKILL inside that window kills the child mid-dispose — and a harness
  // killed while holding one of its `<file>.lock` writer locks leaves that lock
  // behind for good. It must also land inside a replacement's wait for the
  // exit, or the replacement spawns onto a home the old process still holds.
  assert.ok(
    SIGKILL_DELAY_MS > 5_000,
    `SIGKILL_DELAY_MS=${SIGKILL_DELAY_MS} must outlast the harness's 5s grace`
  );
  assert.ok(
    SIGKILL_DELAY_MS < CHILD_EXIT_GRACE_MS,
    `SIGKILL_DELAY_MS=${SIGKILL_DELAY_MS} must land before CHILD_EXIT_GRACE_MS=${CHILD_EXIT_GRACE_MS} expires`
  );
});

test('the pidfile anchor outlives a signalled child that is still draining', async (t) => {
  // P1: the startup-timeout path unlinked the pidfile immediately after
  // SIGTERM, while the child could still be alive for up to the harness's own
  // 5s drain. An HLabs that died in that window left a live harness with no
  // anchor at all, so no later start could ever reap it.
  const fixture = await makeFixture(
    // Slow to die, so the window between the signal and the exit is observable.
    `process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 700); });\n` +
      `setInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const service = serviceFor(fixture, { startTimeoutMs: 150, restartDelayMs: 20 });
  const pidFile = path.join(fixture.home, 'hlabs-dsh.pid');
  try {
    service.start();
    await waitFor(() => existsSync(pidFile));
    // Well past the startup deadline: the child has been signalled and is still
    // up, which is exactly when the anchor is the only way to reach it.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const child = fixture.children[0];
    assert.equal(
      child.exitCode,
      null,
      'the child must still be alive for this window to mean anything'
    );
    assert.equal(child.signalCode, null);
    // The record must still name THIS child: a fresh anchor written by a
    // replacement is not the one a survivor would need.
    const record = JSON.parse(await readFile(pidFile, 'utf-8')) as { pid?: number };
    assert.equal(record.pid, child.pid, 'the anchor must not be dropped while its child is alive');
    // And nothing may be spawned onto the home while the signalled child is
    // still draining — two harnesses on one home is the very thing the wait for
    // the exit exists to prevent.
    assert.equal(fixture.children.length, 1, 'the retry must wait for the old child to leave');
  } finally {
    service.stop();
  }
});

test('stale writer locks are swept, a live holder keeps its lock', async (t) => {
  // P1: `withFileLock` never removes a lock it cannot prove is orphaned, so a
  // harness SIGKILLed mid-write poisons that file forever — every later writer
  // waits out its deadline and fails. The recorded holder pid is the proof.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45990');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const staleLock = path.join(fixture.home, 'settings.yaml.lock');
  const liveLock = path.join(fixture.home, 'profiles', 'node_modules.lock');
  await mkdir(path.join(fixture.home, 'profiles'), { recursive: true });
  // A pid that has certainly exited, in the format the harness's lock writes.
  const dead = spawnSync(process.execPath, ['-e', '']);
  assert.ok(dead.pid !== undefined);
  await writeFile(staleLock, `${dead.pid}\n`, 'utf-8');
  // This process stands in for a holder that is still alive.
  await writeFile(liveLock, `${process.pid}\n`, 'utf-8');

  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    await assert.rejects(readFile(staleLock, 'utf-8'), 'the dead holder’s lock must be gone');
    assert.equal(
      (await readFile(liveLock, 'utf-8')).trim(),
      String(process.pid),
      'a live holder must keep its lock'
    );
  } finally {
    service.stop();
  }
});

test('a crash-restart sweeps the writer lock the dead child left behind', async (t) => {
  // The sweep lives in boot(), but the crash-restart timer used to call launch()
  // directly. A harness killed while holding a lock therefore left it in place
  // for good: every later boot waited out its deadline and exited 1, and the
  // restart loop repeated — Code mode never came back until the whole app was
  // restarted. The lock a crash leaves behind is exactly what the sweep exists
  // to clear, and a crash is the one moment it is guaranteed to be stale.
  const fixture = await makeFixture(
    [
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const home = process.env.DSH_HOME;`,
      `const marker = path.join(home, 'crashed.marker');`,
      `if (!fs.existsSync(marker)) {`,
      `  fs.writeFileSync(marker, '1');`,
      `  // Die holding a lock, the way a SIGKILLed harness does.`,
      `  fs.writeFileSync(path.join(home, 'settings.yaml.lock'), process.pid + '\\n');`,
      `  process.exit(1);`,
      `}`,
      `console.log('dsh web: http://127.0.0.1:45993');`,
      `setInterval(() => {}, 1000);`,
      ``,
    ].join('\n')
  );
  t.after(fixture.cleanup);
  const staleLock = path.join(fixture.home, 'settings.yaml.lock');

  const service = serviceFor(fixture, { restartDelayMs: 20 });
  try {
    service.start();
    await waitFor(() => service.status().state === 'ready');
    assert.equal(fixture.children.length, 2, 'the crash was restarted exactly once');
    await assert.rejects(
      readFile(staleLock, 'utf-8'),
      'the dead child’s lock must not survive the restart'
    );
  } finally {
    service.stop();
  }
});

test('an orphaned harness from a dead HLabs instance is still reaped', async (t) => {
  // The counterpart of the foreign-instance guard: identity checking must not
  // decay into "never reap anything". A record whose owning HLabs is gone names
  // an orphan, and the next start still has to clean it up.
  const fixture = await makeFixture(`setInterval(() => {}, 1000);\n`);
  t.after(fixture.cleanup);
  const bin = path.join(fixture.dir, 'bin.js');
  const orphan = spawn(process.execPath, [bin, 'web', '--port', '0'], { stdio: 'ignore' });
  t.after(() => {
    if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill('SIGKILL');
  });
  await waitFor(() => orphan.pid !== undefined);
  // The HLabs that spawned it is gone (this pid has certainly exited).
  const deadOwner = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(deadOwner !== undefined && orphan.pid !== undefined);
  await writeFile(
    path.join(fixture.home, 'hlabs-dsh.pid'),
    `${JSON.stringify({
      pid: orphan.pid,
      owner: deadOwner,
      instance: 'previous-run',
      startedAt: new Date().toISOString(),
    })}\n`,
    'utf-8'
  );

  const service = serviceFor(fixture);
  try {
    service.start();
    await waitFor(() => orphan.exitCode !== null || orphan.signalCode !== null, 5_000);
  } finally {
    service.stop();
  }
});

test('a pidfile naming another live HLabs instance is never reaped', async (t) => {
  // P1: shared `dsh-home` is the documented way to run the harness, and both
  // instances write the same pidfile — so the second one used to read the first
  // one's harness as a stale orphan and SIGTERM it. The record now names the
  // HLabs server that spawned the child, and a live owner means "not mine":
  // nothing is signalled, and the clash is reported instead.
  const fixture = await makeFixture(
    `console.log('dsh web: http://127.0.0.1:45989');\nsetInterval(() => {}, 1000);\n`
  );
  t.after(fixture.cleanup);
  const first = serviceFor(fixture);
  const second = serviceFor(fixture);
  try {
    first.start();
    await waitFor(() => first.status().state === 'ready');
    const record = JSON.parse(
      await readFile(path.join(fixture.home, 'hlabs-dsh.pid'), 'utf-8')
    ) as { owner?: number; startedAt?: string };
    assert.equal(record.owner, process.pid, 'the record must name its owning HLabs instance');

    second.start();
    await waitFor(() => second.status().state === 'ready');
    const child = fixture.children[0];
    assert.equal(child.exitCode, null, "the other instance's harness must not be killed");
    assert.equal(child.signalCode, null);
    // Reported rather than silently papered over, so the upper layer can tell
    // the user to run one version at a time.
    assert.equal(second.status().foreignInstance?.pid, process.pid);
    assert.equal(second.status().foreignInstance?.startedAt, record.startedAt);
  } finally {
    second.stop();
    first.stop();
  }
});

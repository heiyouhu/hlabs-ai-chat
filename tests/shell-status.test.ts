import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const source = await readFile(new URL('../public/shell-status.js', import.meta.url), 'utf8');

/**
 * Run the module inside a fresh jsdom window with a stubbed preload surface.
 * `shell` is what Electron's contextBridge would have exposed.
 */
function run(shell: unknown): {
  dom: JSDOM;
  overlay: () => Element | null;
  emitState: (status: unknown) => void;
} {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Record<string, unknown> & { eval: (code: string) => void };
  if (shell !== undefined) win.hlabsDesktop = shell;

  const listeners: Array<(status: unknown) => void> = [];
  if (shell !== undefined) {
    (shell as Record<string, unknown>).onState = (cb: (status: unknown) => void) => {
      listeners.push(cb);
      return () => undefined;
    };
    // The module always calls getInfo() at startup (port drift is a startup
    // fact, not a lifecycle event), so every stub needs one. Default: nothing
    // to report.
    if (typeof (shell as Record<string, unknown>).getInfo !== 'function') {
      (shell as Record<string, unknown>).getInfo = () =>
        Promise.resolve({ portChanged: false, preferredPort: undefined });
    }
  }
  win.eval(source);
  return {
    dom,
    overlay: () => dom.window.document.getElementById('hlabs-shell-overlay'),
    emitState: (status) => listeners.forEach((cb) => cb(status)),
  };
}

/**
 * The overlay exists to make a dead local server visible. Before this module the
 * preload surface was entirely unconsumed: the window kept showing a
 * working-looking page whose every request failed, with no explanation.
 */
test('an error state shows a recovery overlay with working actions', () => {
  const calls: string[] = [];
  const { dom, overlay, emitState } = run({
    getState: () => Promise.resolve({ state: 'starting' }),
    restartServer: () => {
      calls.push('restart');
      return Promise.resolve({ ok: true });
    },
    openLogs: () => {
      calls.push('logs');
      return Promise.resolve();
    },
    openDataDir: () => {
      calls.push('data');
      return Promise.resolve();
    },
    quit: () => Promise.resolve(),
  });

  assert.equal(overlay(), null, 'no overlay until something goes wrong');

  emitState({ state: 'error', error: 'boom' });
  const el = overlay();
  assert.ok(el, 'a terminal error must surface an overlay');
  assert.equal(dom.window.getComputedStyle(el!).display, 'flex');
  assert.match(el!.textContent ?? '', /boom/);
  assert.equal(el!.getAttribute('role'), 'alertdialog');

  const buttons = Array.from(el!.querySelectorAll('button'));
  assert.equal(buttons.length, 3, 'restart / logs / data');
  buttons[1].click();
  buttons[2].click();
  assert.deepEqual(calls, ['logs', 'data']);
});

test('recovering hides the overlay again', () => {
  const { dom, overlay, emitState } = run({
    getState: () => Promise.resolve({ state: 'ready' }),
    restartServer: () => Promise.resolve({ ok: true }),
    openLogs: () => Promise.resolve(),
    openDataDir: () => Promise.resolve(),
    quit: () => Promise.resolve(),
  });

  emitState({ state: 'error', error: 'down' });
  assert.ok(overlay());
  emitState({ state: 'ready', port: 3001 });
  assert.equal(dom.window.getComputedStyle(overlay()!).display, 'none');
});

test('a failed restart reports why instead of failing silently', async () => {
  const { overlay, emitState } = run({
    getState: () => Promise.resolve({ state: 'ready' }),
    restartServer: () => Promise.resolve({ ok: false, error: 'port in use' }),
    openLogs: () => Promise.resolve(),
    openDataDir: () => Promise.resolve(),
    quit: () => Promise.resolve(),
  });

  emitState({ state: 'error' });
  const el = overlay()!;
  const restart = el.querySelectorAll('button')[0] as HTMLButtonElement;
  restart.click();
  // Let the rejection handler run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(el.textContent ?? '', /port in use/);
  assert.equal(restart.disabled, false, 'the button must become usable again');
});

test('the module is a no-op in a plain browser (no preload surface)', () => {
  const { dom, overlay, emitState } = run(undefined);
  // Nothing to subscribe to, so nothing should have been mounted or thrown.
  emitState({ state: 'error' });
  assert.equal(overlay(), null);
  assert.equal(dom.window.document.body.childElementCount, 0);
});

test('the startup state is applied even without an event', async () => {
  const { overlay } = run({
    getState: () => Promise.resolve({ state: 'error', error: 'already down' }),
    restartServer: () => Promise.resolve({ ok: true }),
    openLogs: () => Promise.resolve(),
    openDataDir: () => Promise.resolve(),
    quit: () => Promise.resolve(),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const el = overlay();
  assert.ok(el, 'a window opened after the server died must still show the state');
  assert.match(el!.textContent ?? '', /already down/);
});

/**
 * Port drift is why a user's conversation list can look empty: the port defines
 * the browser origin and IndexedDB is partitioned by origin. The shell reported
 * the fallback only in its logs. `getInfo()` carries both the flag and the
 * stored preference, and setPreferredPort() is the way back.
 */
test('a port fallback is explained, with a way back to the preferred port', async () => {
  const calls: number[] = [];
  const { dom, overlay } = run({
    getState: () => Promise.resolve({ state: 'ready' }),
    getInfo: () => Promise.resolve({ portChanged: true, preferredPort: 3001 }),
    setPreferredPort: (port: number) => {
      calls.push(port);
      return Promise.resolve({ ok: true });
    },
    restartServer: () => Promise.resolve({ ok: true }),
    openLogs: () => Promise.resolve(),
    openDataDir: () => Promise.resolve(),
    quit: () => Promise.resolve(),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const el = overlay();
  assert.ok(el, 'port drift must be visible');
  assert.match(el!.textContent ?? '', /3001/);
  assert.equal(dom.window.getComputedStyle(el!).display, 'flex');

  // jsdom has no i18n loaded, so the module's own fallback label is used —
  // match either that or the English one rather than depending on which.
  const button = Array.from(el!.querySelectorAll('button')).find((b) =>
    /首选端口|preferred port/i.test(b.textContent ?? '')
  ) as HTMLButtonElement;
  assert.ok(
    button,
    `there must be an action to go back; got: ${Array.from(el!.querySelectorAll('button'))
      .map((b) => b.textContent)
      .join(' | ')}`
  );
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, [3001], 'the preferred port is what gets pinned');
});

test('no port notice when the preferred port was used', async () => {
  const { overlay } = run({
    getState: () => Promise.resolve({ state: 'ready' }),
    getInfo: () => Promise.resolve({ portChanged: false, preferredPort: 3001 }),
    restartServer: () => Promise.resolve({ ok: true }),
    openLogs: () => Promise.resolve(),
    openDataDir: () => Promise.resolve(),
    quit: () => Promise.resolve(),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(overlay(), null, 'a normal start must not show anything');
});

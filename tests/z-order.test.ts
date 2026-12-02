import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// The z-depth scale is a single source of truth in theme.css, and the one
// relationship in it that users actually notice is that a toast must outrank
// every overlay. 「测试连接」 in the settings dialog is the case that exposed a
// violation: the toast that says 连接成功 sat at 999, the dialog at 1000, so the
// one message the user needed was painted underneath the dialog that produced it.
const themeSource = await readFile(new URL('../public/theme.css', import.meta.url), 'utf8');
const stylesSource = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');

/** Read one `--z-*` token's numeric value out of theme.css. */
function token(name: string): number {
  const match = themeSource.match(new RegExp(`--${name}:\\s*(\\d+)`));
  assert.ok(match, `--${name} is not defined in theme.css`);
  return Number(match[1]);
}

test('a toast outranks every overlay layer', () => {
  const toast = token('z-toast');
  for (const layer of [
    'z-capsule',
    'z-chrome',
    'z-float',
    'z-float-top',
    'z-modal',
    'z-modal-raise',
    'z-modal-top',
    'z-modal-top-raise',
  ]) {
    assert.ok(
      toast > token(layer),
      `--z-toast (${toast}) must be above --${layer} (${token(layer)}): ` +
        'a toast reports the result of an action taken inside the overlay that would cover it'
    );
  }
});

test('the toast rule actually consumes the token defined in theme.css', () => {
  // A token nobody reads is a comment. The rule has to name it, or raising the
  // value in theme.css would change nothing on screen.
  const toastRule = stylesSource.match(/\.toast\s*\{[^}]*\}/);
  assert.ok(toastRule, '.toast rule not found in styles.css');
  assert.match(toastRule[0], /z-index:\s*var\(--z-toast\)/);
});

test('the scale stays ordered from capsule to toast', () => {
  const order = [
    'z-capsule',
    'z-chrome',
    'z-float',
    'z-float-top',
    'z-modal',
    'z-modal-raise',
    'z-modal-top',
    'z-modal-top-raise',
    'z-toast',
  ];
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      token(order[i]) > token(order[i - 1]),
      `--${order[i]} (${token(order[i])}) must be above --${order[i - 1]} (${token(order[i - 1])})`
    );
  }
});

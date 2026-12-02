import assert from 'node:assert/strict';
import test from 'node:test';
import { wrapAsync } from '../src/utils/async-handler.js';

/**
 * Express 4 never forwards rejected async handlers to the error middleware —
 * the request would hang forever. wrapAsync closes that gap.
 */
test('wrapAsync forwards a rejected handler to next(err)', async () => {
  const failure = new Error('git-service exploded');
  const handler = wrapAsync(async () => {
    throw failure;
  });
  const passed: unknown[] = [];
  await new Promise<void>((resolve) => {
    handler(
      {} as never,
      { json: () => resolve(), status: () => ({ json: () => resolve() }) } as never,
      (err?: unknown) => {
        passed.push(err);
        resolve();
      }
    );
  });
  assert.equal(passed.length, 1);
  assert.equal(passed[0], failure);
});

test('wrapAsync resolves normally without touching next', async () => {
  let nextCalls = 0;
  const handler = wrapAsync(async (req: unknown, res: unknown, next: unknown) => {
    assert.ok(req && res && next);
  });
  await handler({} as never, {} as never, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 0);
});

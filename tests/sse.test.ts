import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { initSSE, writePing } from '../src/utils/sse.js';

function makeBrokenRes() {
  return {
    writableEnded: false,
    setHeader() {},
    flushHeaders() {},
    write() {
      throw new Error('write EPIPE');
    },
    on() {},
  };
}

test('sendEvent swallows write errors after the client disconnects', () => {
  const res = makeBrokenRes() as never;
  const send = initSSE(res as never);
  assert.doesNotThrow(() => send('agent_delta', { token: 'x' }));
  assert.doesNotThrow(() => send('tool_result', { status: 'ok' }));
});

test('writePing swallows write errors and reports failure', () => {
  const res = makeBrokenRes() as never;
  assert.equal(writePing(res), false);
});

test('writePing reports success when the socket accepts the ping', () => {
  const res = {
    writableEnded: false,
    setHeader() {},
    flushHeaders() {},
    write() {
      return true;
    },
    on() {},
  } as never;
  assert.equal(writePing(res), true);
});

test('res error events are handled and do not crash', () => {
  const res = new EventEmitter() as never;
  const fake = res as {
    writableEnded: boolean;
    setHeader: () => void;
    flushHeaders: () => void;
    write: () => boolean;
  };
  fake.writableEnded = false;
  fake.setHeader = () => {};
  fake.flushHeaders = () => {};
  fake.write = () => true;
  initSSE(res);
  // Without an 'error' listener an EventEmitter throws on emit('error'); the
  // fix must wire res.on('error', ...) so a dead socket can't crash the run.
  assert.doesNotThrow(() => (res as EventEmitter).emit('error', new Error('ECONNRESET')));
});

test('backpressure drop closes the stream and fires onBackpressureDrop once', () => {
  const res: any = {
    writableEnded: false,
    setHeader() {},
    flushHeaders() {},
    write() {
      return false;
    },
    once() {},
    on() {},
    end() {
      res.writableEnded = true;
    },
  };
  let dropped = 0;
  const send = initSSE(res as never, { onBackpressureDrop: () => (dropped += 1) });
  // write() never accepts bytes and 'drain' never fires, so pendingBytes grows
  // past MAX_PENDING_BYTES and the stream must be dropped.
  const chunk = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 9; i++) send('agent_delta', { token: chunk });
  assert.equal(res.writableEnded, true);
  assert.equal(dropped, 1);
  // After the drop every further send is a no-op.
  send('agent_delta', { token: 'late' });
  assert.equal(dropped, 1);
});

test('a stalled stream keeps at most one drain listener', () => {
  const res: any = new EventEmitter();
  res.writableEnded = false;
  res.setHeader = () => {};
  res.flushHeaders = () => {};
  // Refuses every write, so each send takes the !ok branch.
  res.write = () => false;
  const send = initSSE(res as never);
  for (let i = 0; i < 200; i++) send('agent_delta', { token: 'x' });
  assert.equal(res.listenerCount('drain'), 1);
  // The listener is one-shot: once the socket drains it must be free to re-arm.
  res.emit('drain');
  assert.equal(res.listenerCount('drain'), 0);
  send('agent_delta', { token: 'x' });
  assert.equal(res.listenerCount('drain'), 1);
});

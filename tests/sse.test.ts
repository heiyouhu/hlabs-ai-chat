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

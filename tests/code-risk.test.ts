import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  blockOutsideWorkspace,
  shouldApprove,
  toolRisk,
} from '../src/agent/code/risk.js';

const root = '/tmp/hlabs-ws';

describe('code risk matrix', () => {
  it('classifies read as routine and write as risky', () => {
    assert.equal(toolRisk('read', { path: 'src/a.ts' }, root), 'routine');
    assert.equal(toolRisk('ls', {}, root), 'routine');
    // bare grep/find can hit secrets via content — not routine
    assert.equal(toolRisk('grep', { pattern: 'API_KEY' }, root), 'risky');
    assert.equal(toolRisk('find', {}, root), 'risky');
    assert.equal(toolRisk('grep', { pattern: 'x', path: 'src/a.ts' }, root), 'routine');
    assert.equal(toolRisk('write', { path: 'src/a.ts' }, root), 'risky');
    assert.equal(toolRisk('bash', { command: 'npm test' }, root), 'risky');
    assert.equal(toolRisk('bash', { command: 'rm -rf /' }, root), 'sensitive');
  });

  it('respects permission modes', () => {
    assert.equal(shouldApprove('full', 'risky'), false);
    assert.equal(shouldApprove('ask', 'routine'), true);
    assert.equal(shouldApprove('auto', 'routine'), false);
    assert.equal(shouldApprove('auto', 'risky'), true);
  });

  it('blocks outside workspace paths', () => {
    assert.match(
      blockOutsideWorkspace('write', { path: '/etc/passwd' }, root) || '',
      /工作区/
    );
    assert.equal(blockOutsideWorkspace('read', { path: 'src/a.ts' }, root), null);
  });
});

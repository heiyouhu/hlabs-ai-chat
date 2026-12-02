import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeChildEnv } from '../src/utils/safe-env.js';

test('sanitizeChildEnv drops HLabs and secret-looking variables', () => {
  const env = sanitizeChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    HLABS_AGENT_TOKEN: 'top-secret',
    HLABS_WORKSPACE_ROOT: '/tmp/x',
    TAVILY_API_KEY: 'tvly-x',
    DEEPSEEK_API_KEY: 'sk-x',
    OPENAI_API_KEY: 'sk-y',
    VISION_API_KEY: 'sk-z',
    GITHUB_TOKEN: 'ghp_x',
    MY_APP_SECRET: 's',
    DATABASE_PASSWORD: 'p',
    SERVICE_CREDENTIAL: 'c',
    PATH_EXTRA: 'keep-me',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/dev');
  assert.equal(env.PATH_EXTRA, 'keep-me');
  for (const key of [
    'HLABS_AGENT_TOKEN',
    'HLABS_WORKSPACE_ROOT',
    'TAVILY_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'VISION_API_KEY',
    'GITHUB_TOKEN',
    'MY_APP_SECRET',
    'DATABASE_PASSWORD',
    'SERVICE_CREDENTIAL',
  ]) {
    assert.equal(env[key], undefined, `${key} must not leak to subprocesses`);
  }
});

test('sanitizeChildEnv keeps toolchain variables intact', () => {
  const env = sanitizeChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    SHELL: '/bin/zsh',
    NVM_DIR: '/home/dev/.nvm',
    CARGO_HOME: '/home/dev/.cargo',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost',
  });
  assert.equal(env.NVM_DIR, '/home/dev/.nvm');
  assert.equal(env.CARGO_HOME, '/home/dev/.cargo');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.NO_PROXY, 'localhost');
});

test('sanitizeChildEnv strips userinfo from proxy URLs instead of dropping them', () => {
  const env = sanitizeChildEnv({
    HTTP_PROXY: 'http://user:pass@proxy.corp:8080',
    HTTPS_PROXY: 'http://user:pass@proxy.corp:8080',
    ALL_PROXY: 'socks5://alice:secret@socks.corp:1080',
    http_proxy: 'http://bob:pw@other.corp:3128',
    NO_PROXY: 'localhost,.internal',
  });
  // The proxy keeps working without its credentials in the child env.
  assert.equal(env.HTTP_PROXY, 'http://proxy.corp:8080');
  assert.equal(env.HTTPS_PROXY, 'http://proxy.corp:8080');
  assert.equal(env.ALL_PROXY, 'socks5://socks.corp:1080');
  assert.equal(env.http_proxy, 'http://other.corp:3128');
  assert.equal(env.NO_PROXY, 'localhost,.internal');
});

test('sanitizeChildEnv leaves proxy values it cannot parse as a URL untouched', () => {
  const env = sanitizeChildEnv({
    HTTP_PROXY: 'proxy.corp:8080',
  });
  assert.equal(env.HTTP_PROXY, 'proxy.corp:8080');
});

test('sanitizeChildEnv drops cloud credential names without keyword matches', () => {
  const env = sanitizeChildEnv({
    AWS_ACCESS_KEY_ID: 'AKIA…',
    AWS_SECRET_ACCESS_KEY: 'wJalr…',
    GOOGLE_APPLICATION_CREDENTIALS_JSON: '{}',
    SSH_PRIVATE_KEY: '-----BEGIN',
    GPG_PASSPHRASE: 'p',
    MY_ENCRYPTION_KEY: 'k',
    PATH: '/usr/bin',
  });
  for (const key of [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS_JSON',
    'SSH_PRIVATE_KEY',
    'GPG_PASSPHRASE',
    'MY_ENCRYPTION_KEY',
  ]) {
    assert.equal(env[key], undefined, `${key} must not leak to subprocesses`);
  }
  assert.equal(env.PATH, '/usr/bin');
});

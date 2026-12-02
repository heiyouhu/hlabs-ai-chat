/**
 * Environment sanitizer for untrusted subprocesses.
 *
 * Everything model-driven (npm scripts, git, the embedded harness
 * shell) inherits `process.env` by default — which carries every secret HLabs
 * itself holds: `HLABS_AGENT_TOKEN`, provider keys from `.env`, vision keys…
 * A model-driven script must not be able to read them out of its own env.
 *
 * Denylist (not allowlist) on purpose: dev toolchains legitimately depend on
 * many ambient vars (PATH, HOME, NVM_DIR, CARGO_HOME, …) and breaking those
 * would regress real workflows. Secrets follow recognizable naming
 * conventions, so pattern-matching them keeps the blast radius small.
 */

/** Variable names that look like secrets: API keys, tokens, passwords, credentials.
 * Covers cloud naming that lacks an obvious keyword, e.g. AWS_ACCESS_KEY_ID,
 * SSH_PRIVATE_KEY, *_PASSPHRASE — a model-driven subprocess must not read those.
 * Expanded to cover URL-type credentials and PAT variations per review. */
const SECRET_ENV_NAME =
  /(API[_-]?KEY|_KEY\b|\bKEY\b|TOKEN|SECRET|PASSWD|PASSWORD|PASSPHRASE|(?:^|_)PASS\b|CREDENTIAL|(?:^|_)PAT\b|(?:^|_)DSN\b|SENTRY_DSN|(ACCESS|PRIVATE|PUBLIC|ENCRYPTION)[_-]?KEY|(?:DATABASE|REDIS|MONGO|POSTGRES|MYSQL)[_-]?URL)/i;

/** Full prefix reserved by HLabs itself (config + tokens). */
const HLABS_PREFIX = 'HLABS_';

/** Proxy variables whose URL value can embed `user:pass@` credentials. */
const PROXY_VAR = /^(?:HTTPS?|ALL|FTP)_PROXY$/i;

/** `http://user:pass@proxy:8080` → `http://proxy:8080` — the proxy still works,
 *  but its credentials no longer sit in a model-driven subprocess's env. String
 *  surgery rather than a URL round-trip: WHATWG URL re-serialization would also
 *  add a trailing slash to pathless values. */
function stripProxyUserinfo(value: string): string {
  const at = value.lastIndexOf('@');
  const scheme = value.indexOf('://');
  if (at === -1 || scheme === -1 || scheme + 3 > at) return value;
  return value.slice(0, scheme + 3) + value.slice(at + 1);
}

/** Environment safe to hand to a model-driven subprocess. */
export function sanitizeChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith(HLABS_PREFIX)) continue;
    if (SECRET_ENV_NAME.test(key)) continue;
    clean[key] = PROXY_VAR.test(key) ? stripProxyUserinfo(value) : value;
  }
  return clean;
}

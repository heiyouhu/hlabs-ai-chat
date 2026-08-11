import { createApp } from './app.js';
import { config, isProviderConfigured } from './config.js';
import { getAgentRemoteToken } from './utils/agent-auth.js';
import { log } from './utils/logger.js';

const app = createApp();

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const allowRemote = process.env.HLABS_ALLOW_REMOTE === '1';
if (!loopbackHosts.has(config.host) && !allowRemote) {
  log.error(
    `refusing to bind non-loopback host "${config.host}" without HLABS_ALLOW_REMOTE=1 (local-first app has no auth)`
  );
  process.exit(1);
}

const server = app.listen(config.port, config.host, () => {
  log.info(`HLabs v${config.version} running at http://${config.host}:${config.port}`);
  if (!loopbackHosts.has(config.host)) {
    log.warn('server is reachable beyond this machine; agent endpoints require a bearer token');
    const token = getAgentRemoteToken();
    log.info(`HLabs agent remote token: ${token.slice(0, 4)}…(${token.length} chars)`);
  }
  log.info(
    `default provider: ${isProviderConfigured(config.defaultProvider) ? config.defaultProvider.model : 'not configured (frontend custom providers only)'}`
  );
  log.info(`web search: ${config.tavilyApiKey ? 'configured' : 'not configured'}`);
  log.info(
    `work agent: ${config.agent.enabled ? `enabled (root: ${config.agent.workspaceRoot})` : 'disabled'}`
  );
});

let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`received ${signal}, shutting down`);
  server.close(() => process.exit(0));
  // Open SSE streams can hold the server; force-exit after a grace period.
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection', reason);
});

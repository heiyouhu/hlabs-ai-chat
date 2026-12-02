import { Router } from 'express';
import { config, isProviderConfigured } from '../config.js';
import { getDshStatus } from '../services/dsh.js';
import { agentAuth } from '../utils/agent-auth.js';
import { wrapAsync } from '../utils/async-handler.js';

export const healthRouter = Router();

// Same remote-access policy as other APIs: loopback passes, remote needs bearer.
// Previously public, leaking version/model fingerprints to unauthenticated remotes.
healthRouter.use(agentAuth);

healthRouter.get(
  '/api/health',
  wrapAsync(async (_req, res) => {
    // Real liveness probe: a fixed 25ms sleep measures actual event-loop lag
    // (the classic "healthy but wedged" failure mode), plus heap and the
    // embedded harness state. agentAuth keeps the extra detail authenticated.
    const start = process.hrtime.bigint();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const eventLoopLagMs = Math.max(
      0,
      Math.round((Number(process.hrtime.bigint() - start) / 1e6 - 25) * 10) / 10
    );
    res.json({
      version: config.version,
      status: 'ok',
      // Echoed only when the launcher set it: the desktop shell ties readiness
      // to its own child with a per-launch nonce, so its absence here is
      // normal for web deployments and older launchers.
      ...(process.env.HLABS_LAUNCH_NONCE ? { nonce: process.env.HLABS_LAUNCH_NONCE } : {}),
      uptimeSec: Math.round(process.uptime()),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
      eventLoopLagMs,
      dsh: getDshStatus().state,
      defaultProvider: {
        configured: isProviderConfigured(config.defaultProvider),
        model: config.defaultProvider.model,
      },
      vision: { configured: isProviderConfigured(config.vision), model: config.vision.model },
      search: { configured: Boolean(config.tavilyApiKey) },
      codeModeEnabled: config.agent.codeModeEnabled,
    });
  })
);

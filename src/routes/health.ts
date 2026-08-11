import { Router } from 'express';
import { config, isProviderConfigured } from '../config.js';

export const healthRouter = Router();

healthRouter.get('/api/health', (_req, res) => {
  res.json({
    version: config.version,
    status: 'ok',
    defaultProvider: {
      configured: isProviderConfigured(config.defaultProvider),
      model: config.defaultProvider.model,
    },
    vision: { configured: isProviderConfigured(config.vision), model: config.vision.model },
    search: { configured: Boolean(config.tavilyApiKey) },
    agent: {
      enabled: config.agent.enabled,
      codeModeEnabled: config.agent.codeModeEnabled,
    },
  });
});

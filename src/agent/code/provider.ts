import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

const AGENT_DIR = path.join(os.homedir(), '.hlabs', 'code-agent');

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export async function ensureCodeAgentDir(): Promise<string> {
  await fs.mkdir(AGENT_DIR, { recursive: true });
  return AGENT_DIR;
}

export interface HlabsModelInput {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * Build a per-request Pi ModelRuntime + Model bound to the browser-supplied
 * OpenAI-compatible provider credentials.
 */
export async function createHlabsModel(input: HlabsModelInput): Promise<{
  modelRuntime: ModelRuntime;
  model: NonNullable<ReturnType<ModelRuntime['getModel']>>;
  providerId: string;
  agentDir: string;
}> {
  const agentDir = await ensureCodeAgentDir();
  const providerId = `hlabs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });

  modelRuntime.registerProvider(providerId, {
    baseUrl: input.baseUrl.replace(/\/+$/, ''),
    apiKey: input.apiKey || 'none',
    api: 'openai-completions',
    models: [
      {
        id: input.model,
        name: input.model,
        reasoning: true,
        input: ['text', 'image'],
        cost: ZERO_COST,
        contextWindow: 128_000,
        maxTokens: 16_384,
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: true,
        },
      },
    ],
  });

  if (input.apiKey) {
    await modelRuntime.setRuntimeApiKey(providerId, input.apiKey);
  }

  const model = modelRuntime.getModel(providerId, input.model);
  if (!model) {
    throw new Error(`failed to register model ${input.model}`);
  }

  return { modelRuntime, model, providerId, agentDir };
}

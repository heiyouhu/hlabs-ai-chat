import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncDshLlmProvider, _resetModelCatalogCache } from '../src/services/dsh.js';
import { _test as outboundTest } from '../src/utils/outbound.js';

// Hermetic: importing config loads the developer's real .env — drop any live
// model-source config so only the per-test withEnv() values apply, and never
// resolve real DNS or issue a real HTTP request.
for (const key of [
  'HLABS_DSH_LLM_BASE_URL',
  'HLABS_DSH_LLM_API_KEY',
  'HLABS_DSH_LLM_ID',
  'HLABS_DSH_LLM_HEADERS',
]) {
  delete process.env[key];
}
outboundTest.setLookup(async () => ['93.184.216.34']);

const MODEL_SOURCE = 'https://models.example.test/v1';

interface FetchCall {
  url: string;
  headers: Record<string, string>;
}

async function withMockedFetch<T>(
  handler: (call: FetchCall) => Response | Promise<Response>,
  fn: () => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      headers: (init?.headers as Record<string, string>) ?? {},
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
    (globalThis as { __llmFetchCalls?: FetchCall[] }).__llmFetchCalls = calls;
  }
}

function lastCalls(): FetchCall[] {
  return (globalThis as { __llmFetchCalls?: FetchCall[] }).__llmFetchCalls ?? [];
}

async function withEnv(env: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = env[key];
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function makeHome(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'hlabs-dsh-llm-'));
}

const LIST = {
  data: [
    { id: 'gpt-x', display_name: 'GPT X', context_length: 128000, max_output_tokens: 16384 },
    {
      id: 'openrouter-style',
      name: 'OR Style',
      top_provider: { context_length: 200000, max_output_tokens: 8192 },
    },
    { id: 'bare-model' },
    { object: 'model', id: '' }, // no id — must be skipped
  ],
};

test('no HLABS_DSH_LLM_BASE_URL → no-op, nothing fetched or written', async () => {
  const home = await makeHome();
  await withMockedFetch(
    () => new Response('{}'),
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: '' }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.deepEqual(result, { ok: true });
      });
    }
  );
  assert.equal(lastCalls().length, 0);
  await assert.rejects(readFile(path.join(home, 'settings.yaml')));
});

test('syncs models + metadata into a managed llm-pi-ai block and credential ref', async () => {
  const home = await makeHome();
  await writeFile(path.join(home, 'settings.yaml'), 'ui-theme:\n  preference: light\n', 'utf-8');
  await withMockedFetch(
    (_call) =>
      new Response(JSON.stringify(LIST), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      await withEnv(
        {
          HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE,
          HLABS_DSH_LLM_API_KEY: 'sk-test-123',
        },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
          assert.equal(result.models, 3);
        }
      );
    }
  );

  // The first call must be {baseURL}/models with the bearer attached;
  // a second call fetches the models.dev metadata catalog.
  assert.equal(lastCalls()[0].url, `${MODEL_SOURCE}/models`);
  assert.equal(lastCalls()[0].headers.Authorization, 'Bearer sk-test-123');
  assert.ok(lastCalls().length >= 1);

  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  // Sibling block preserved; managed provider entry carries the marker + mapped fields.
  assert.match(settings, /ui-theme:\s*\n\s*preference: light/);
  assert.match(settings, /llm-pi-ai:\s*\n {2}providers:/);
  assert.match(settings, /hlabs-gateway: # managed-by-hlabs/);
  assert.match(settings, /api: openai-completions/);
  assert.match(settings, /baseURL: "https:\/\/models\.example\.test\/v1"/);
  assert.match(settings, /apiKeyEnv: HLABS_GATEWAY_API_KEY/);
  assert.match(settings, /- id: "gpt-x"/);
  assert.match(settings, /name: "GPT X"/);
  assert.match(settings, /contextWindow: 128000/);
  assert.match(settings, /maxTokens: 16384/);
  // top_provider fallbacks mapped on the OpenRouter-style entry
  assert.match(settings, /contextWindow: 200000/);
  // bare entry still listed, without metadata lines
  assert.match(settings, /- id: "bare-model"/);

  const creds = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  assert.match(creds, /HLABS_GATEWAY_API_KEY: "sk-test-123"/);
  const mode = (await stat(path.join(home, '.credentials.yaml'))).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('re-sync replaces the managed entry in place and refreshes the key', async () => {
  const home = await makeHome();
  await writeFile(
    path.join(home, 'settings.yaml'),
    'locale:\n  preference: zh\nllm-pi-ai:\n  providers:\n    hlabs-gateway: # managed-by-hlabs\n      api: openai-completions\n      baseURL: "https://old.example.test/v1"\n      models:\n        - id: "old-model"\nui-theme:\n  preference: light\n',
    'utf-8'
  );
  await withMockedFetch(
    () => new Response(JSON.stringify({ data: [{ id: 'new-model' }] })),
    async () => {
      await withEnv(
        {
          HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE,
          HLABS_DSH_LLM_API_KEY: 'sk-rotated',
        },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
          assert.equal(result.models, 1);
        }
      );
    }
  );

  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.doesNotMatch(settings, /old-model/);
  assert.match(settings, /- id: "new-model"/);
  // Entry replaced in the middle: both sibling top-level blocks survive in order.
  const localeIdx = settings.indexOf('locale:');
  const blockIdx = settings.indexOf('llm-pi-ai:');
  const themeIdx = settings.indexOf('ui-theme:');
  assert.ok(localeIdx < blockIdx && blockIdx < themeIdx);

  const creds = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  assert.match(creds, /HLABS_GATEWAY_API_KEY: "sk-rotated"/);
});

test('merges into an existing llm-pi-ai block, preserving sibling providers', async () => {
  const home = await makeHome();
  // Shape inherited from a standalone harness install: hand-configured provider.
  await writeFile(
    path.join(home, 'settings.yaml'),
    'llm-pi-ai:\n  providers:\n    opencode-go:\n      models:\n        - id: "deepseek-v4-flash"\n          contextWindow: 1000000\n      apiKeyEnv: OPENCODE_GO_API_KEY\npermission:\n  defaultPreset: danger-full-access\n',
    'utf-8'
  );
  await withMockedFetch(
    () => new Response(JSON.stringify(LIST)),
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, true);
        assert.equal(result.models, 3);
      });
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  // Sibling provider and its key ref untouched, our entry added alongside.
  assert.match(settings, /opencode-go:\s*\n\s+models:/);
  assert.match(settings, /- id: "deepseek-v4-flash"/);
  assert.match(settings, /apiKeyEnv: OPENCODE_GO_API_KEY/);
  assert.match(settings, /hlabs-gateway: # managed-by-hlabs/);
  assert.match(settings, /- id: "gpt-x"/);
  // Following top-level block preserved.
  assert.match(settings, /permission:\s*\n\s+defaultPreset: danger-full-access/);
});

test('takes over the configured HLABS_DSH_LLM_ID even without a marker', async () => {
  const home = await makeHome();
  await writeFile(
    path.join(home, 'settings.yaml'),
    'llm-pi-ai:\n  providers:\n    opencode-go:\n      models:\n        - id: "hand-entered"\n',
    'utf-8'
  );
  await withMockedFetch(
    () => new Response(JSON.stringify({ data: [{ id: 'fetched-model' }] })),
    async () => {
      await withEnv(
        {
          HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE,
          HLABS_DSH_LLM_ID: 'opencode-go',
          HLABS_DSH_LLM_API_KEY: 'sk-oc',
        },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
          assert.equal(result.models, 1);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.doesNotMatch(settings, /hand-entered/);
  assert.match(settings, /opencode-go: # managed-by-hlabs/);
  assert.match(settings, /- id: "fetched-model"/);
  assert.match(settings, /apiKeyEnv: OPENCODE_GO_API_KEY/);
  const creds = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  assert.match(creds, /OPENCODE_GO_API_KEY: "sk-oc"/);
});

test('a takeover after an earlier managed sync still backs the entry up', async () => {
  // The backup guard used to scan the WHOLE file for the managed marker, so the
  // marker our first sync stamps on its own entry made every later takeover look
  // like a re-sync of that entry: pointing HLABS_DSH_LLM_ID at a hand-written
  // provider then replaced it with no backup at all.
  _resetModelCatalogCache();
  const home = await makeHome();
  await writeFile(
    path.join(home, 'settings.yaml'),
    'llm-pi-ai:\n' +
      '  providers:\n' +
      '    hand-written:\n' +
      '      models:\n' +
      '        - id: "precious-model"\n',
    'utf-8'
  );
  const handler = (call: FetchCall) =>
    call.url === `${MODEL_SOURCE}/models`
      ? new Response(JSON.stringify({ data: [{ id: 'fetched-model' }] }))
      : new Response(JSON.stringify({}));

  // 1) A managed sync under the default id — stamps `# managed-by-hlabs`.
  await withMockedFetch(handler, async () => {
    await withEnv({ HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE, HLABS_DSH_LLM_ID: '' }, async () => {
      const result = await syncDshLlmProvider(home);
      assert.equal(result.ok, true);
    });
  });
  const afterFirst = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.match(afterFirst, /hlabs-gateway: # managed-by-hlabs/);
  assert.match(afterFirst, /precious-model/);

  // 2) The user switches HLABS_DSH_LLM_ID to take over the hand-written entry.
  await withMockedFetch(handler, async () => {
    await withEnv(
      { HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE, HLABS_DSH_LLM_ID: 'hand-written' },
      async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, true);
      }
    );
  });

  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.doesNotMatch(settings, /precious-model/);
  assert.match(settings, /hand-written: # managed-by-hlabs/);
  const backups = (await readdir(home)).filter((name) => name.startsWith('settings.yaml.bak-'));
  assert.equal(backups.length, 1, 'the taken-over entry must have been backed up');
  const backup = await readFile(path.join(home, backups[0]), 'utf-8');
  assert.match(backup, /precious-model/);
  assert.match(backup, /hlabs-gateway: # managed-by-hlabs/);
});

test('SSRF-blocked base URL is rejected before any request', async () => {
  const home = await makeHome();
  await withMockedFetch(
    () => new Response('{}'),
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: 'http://169.254.169.254/v1' }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /拒绝/);
      });
    }
  );
  assert.equal(lastCalls().length, 0);
});

test('loopback gateways are allowed (local model servers)', async () => {
  const home = await makeHome();
  await withMockedFetch(
    () => new Response(JSON.stringify({ data: [{ id: 'local-model' }] })),
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: 'http://127.0.0.1:11434/v1' }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, true);
        assert.equal(result.models, 1);
      });
    }
  );
});

test('fetch failure reports an error and keeps existing settings', async () => {
  const home = await makeHome();
  await writeFile(path.join(home, 'settings.yaml'), 'ui-theme:\n  preference: light\n', 'utf-8');
  await withMockedFetch(
    () => new Response('nope', { status: 503 }),
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /HTTP 503/);
      });
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.doesNotMatch(settings, /llm-pi-ai/);
});

test('empty model list is rejected without writing a provider block', async () => {
  const home = await makeHome();
  await withMockedFetch(
    () => new Response(JSON.stringify({ data: [] })),
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /未返回任何模型/);
      });
    }
  );
  await assert.rejects(readFile(path.join(home, 'settings.yaml')));
});

test('reuses the stored harness credential when no API key env is set', async () => {
  const home = await makeHome();
  await writeFile(
    path.join(home, '.credentials.yaml'),
    'version: 1\nrefs:\n  OPENCODE_GO_API_KEY: "sk-stored-in-home"\n',
    'utf-8'
  );
  await withMockedFetch(
    () => new Response(JSON.stringify({ data: [{ id: 'm1' }] })),
    async () => {
      await withEnv(
        {
          HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE,
          HLABS_DSH_LLM_ID: 'opencode-go',
          HLABS_DSH_LLM_API_KEY: '',
        },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
        }
      );
    }
  );
  // The fetch authenticated with the stored ref, and the file was not rewritten.
  assert.equal(lastCalls()[0].headers.Authorization, 'Bearer sk-stored-in-home');
  const creds = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  assert.match(creds, /OPENCODE_GO_API_KEY: "sk-stored-in-home"/);
  assert.match(creds, /version: 1\n/); // untouched layout
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.match(settings, /apiKeyEnv: OPENCODE_GO_API_KEY/);
});

test('inherits hand-entered metadata for model ids the gateway describes poorly', async () => {
  const home = await makeHome();
  await writeFile(
    path.join(home, 'settings.yaml'),
    'llm-pi-ai:\n' +
      '  providers:\n' +
      '    opencode-go:\n' +
      '      models:\n' +
      '        - id: deepseek-v4-flash\n' +
      '          name: DeepSeek V4 Flash\n' +
      '          contextWindow: 1000000\n' +
      '          maxTokens: 384000\n',
    'utf-8'
  );
  await withMockedFetch(
    // The gateway lists the same id but discloses no metadata.
    () =>
      new Response(JSON.stringify({ data: [{ id: 'deepseek-v4-flash' }, { id: 'brand-new' }] })),
    async () => {
      await withEnv(
        { HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE, HLABS_DSH_LLM_ID: 'opencode-go' },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
          assert.equal(result.models, 2);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  // Known id: prior metadata carried over; new id: bare entry only.
  assert.match(settings, /- id: "deepseek-v4-flash"\s*\n\s+name: "DeepSeek V4 Flash"/);
  assert.match(settings, /contextWindow: 1000000/);
  assert.match(settings, /maxTokens: 384000/);
  assert.match(settings, /- id: "brand-new"\s*\n {0,10}$/m);
  // Takeover keeps the provider id as its display label (no forced rename).
  assert.doesNotMatch(settings, /displayName/);
});

test('models.dev catalog lights up reasoningEfforts, limits and input modalities', async () => {
  _resetModelCatalogCache();
  const home = await makeHome();
  await writeFile(path.join(home, 'settings.yaml'), 'ui-theme:\n  preference: light\n', 'utf-8');
  const CATALOG = {
    'opencode-go': {
      models: {
        'glm-5.3': {
          name: 'GLM 5.3',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 1000000, output: 131072 },
        },
        'kimi-k3': {
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['none', 'max'] }],
          modalities: { input: ['text', 'image', 'video'], output: ['text'] },
          limit: { context: 1048576, output: 131072 },
        },
        'minimax-m3': {
          reasoning: true,
          reasoning_options: [{ type: 'toggle' }],
          modalities: { input: ['text', 'image', 'video'], output: ['text'] },
        },
        'longcat-2.0': {
          reasoning: true,
          reasoning_options: [{ type: 'toggle' }],
        },
      },
    },
    // Toggle-only providers: effort levels are derived from other providers
    // that publish them for the same model id (intersection of the sets).
    llmgateway: {
      models: {
        'minimax-m3': {
          reasoning: true,
          reasoning_options: [
            {
              type: 'effort',
              values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
            },
          ],
        },
      },
    },
    requesty: {
      models: {
        'minimax-m3': {
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high', 'max'] }],
        },
      },
    },
  };
  await withMockedFetch(
    (call) => {
      if (call.url === 'https://models.dev/api.json') {
        return new Response(JSON.stringify(CATALOG));
      }
      return new Response(
        JSON.stringify({
          data: [{ id: 'glm-5.3' }, { id: 'kimi-k3' }, { id: 'minimax-m3' }, { id: 'longcat-2.0' }],
        })
      );
    },
    async () => {
      await withEnv(
        { HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE, HLABS_DSH_LLM_ID: 'opencode-go' },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
          assert.equal(result.models, 4);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  // glm-5.3: effort map + limits from the catalog.
  assert.match(settings, /- id: "glm-5.3"[\s\S]*?contextWindow: 1000000/);
  assert.match(settings, /reasoningEfforts:\s*\n\s+low: low\s*\n\s+high: high\s*\n\s+max: max/);
  // kimi-k3: 'none' → valueless "off" (send-nothing); video clipped out of input.
  assert.match(settings, /- id: "kimi-k3"[\s\S]*?"off":\s*\n\s+max: max/);
  assert.match(settings, /input:\s*\n\s+- text\s*\n\s+- image/);
  // minimax-m3: toggle-only in its own provider, effort levels derived from
  // llmgateway ∩ requesty = low/medium/high/max (+ off).
  const mini = settings.slice(
    settings.indexOf('- id: "minimax-m3"'),
    settings.indexOf('- id: "longcat-2.0"')
  );
  assert.match(
    mini,
    /reasoningEfforts:\s*\n\s+"off":\s*\n\s+low: low\s*\n\s+medium: medium\s*\n\s+high: high\s*\n\s+max: max/
  );
  // No effort data anywhere: reasoning-capable toggle degrades to off + high.
  const longcat = settings.slice(settings.indexOf('- id: "longcat-2.0"'));
  assert.match(longcat, /reasoningEfforts:\s*\n\s+"off":\s*\n\s+high: high/);
});

test('hand-entered reasoningEfforts and input survive a re-sync the catalog does not know', async () => {
  _resetModelCatalogCache();
  const home = await makeHome();
  await writeFile(
    path.join(home, 'settings.yaml'),
    'llm-pi-ai:\n' +
      '  providers:\n' +
      '    opencode-go:\n' +
      '      models:\n' +
      '        - id: "hand-tuned"\n' +
      '          input:\n' +
      '            - text\n' +
      '            - image\n' +
      '          reasoningEfforts:\n' +
      '            low: low\n' +
      '            high: high\n',
    'utf-8'
  );
  await withMockedFetch(
    () => new Response(JSON.stringify({ data: [{ id: 'hand-tuned' }] })),
    async () => {
      await withEnv(
        { HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE, HLABS_DSH_LLM_ID: 'opencode-go' },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.match(settings, /- id: "hand-tuned"[\s\S]*?input:\s*\n\s+- text\s*\n\s+- image/);
  assert.match(settings, /reasoningEfforts:\s*\n\s+low: low\s*\n\s+high: high/);
});

test('catalog fallback: id missing from the configured provider resolves via siblings/global scan', async () => {
  _resetModelCatalogCache();
  const home = await makeHome();
  await writeFile(path.join(home, 'settings.yaml'), 'ui-theme:\n  preference: light\n', 'utf-8');
  const CATALOG = {
    'some-unrelated': {
      models: {
        'hy3-preview': {
          name: 'HY 3 Preview',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 256000, output: 64000 },
        },
      },
    },
  };
  await withMockedFetch(
    (call) => {
      if (call.url === 'https://models.dev/api.json') {
        return new Response(JSON.stringify(CATALOG));
      }
      return new Response(JSON.stringify({ data: [{ id: 'hy3-preview' }] }));
    },
    async () => {
      await withEnv(
        { HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE, HLABS_DSH_LLM_ID: 'opencode-go' },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
          assert.equal(result.models, 1);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.match(settings, /- id: "hy3-preview"[\s\S]*?name: "HY 3 Preview"/);
  assert.match(settings, /- id: "hy3-preview"[\s\S]*?contextWindow: 256000/);
  assert.match(settings, /reasoningEfforts:\s*\n\s+low: low\s*\n\s+high: high/);
});

test('settings edited while the sync runs are not clobbered (write-time reread)', async () => {
  _resetModelCatalogCache();
  const home = await makeHome();
  await writeFile(path.join(home, 'settings.yaml'), 'ui-theme:\n  preference: light\n', 'utf-8');
  await withMockedFetch(
    (call) => {
      if (call.url === `${MODEL_SOURCE}/models`) {
        // Simulate the harness child writing user settings between the sync's
        // initial read and its final write — the write-time reread must keep
        // both the user edit and the managed block.
        return (async () => {
          await writeFile(
            path.join(home, 'settings.yaml'),
            'ui-theme:\n  preference: dark\nuser-custom:\n  note: keep-me\n',
            'utf-8'
          );
          return new Response(JSON.stringify({ data: [{ id: 'm1' }] }));
        })();
      }
      return new Response(JSON.stringify({}));
    },
    async () => {
      await withEnv({ HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE }, async () => {
        const result = await syncDshLlmProvider(home);
        assert.equal(result.ok, true);
      });
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.match(settings, /preference: dark/);
  assert.match(settings, /note: keep-me/);
  assert.match(settings, /id: "m1"/);
});

test('HLABS_DSH_LLM_HEADERS lands in the managed provider entry', async () => {
  const home = await makeHome();
  await withMockedFetch(
    () =>
      new Response(JSON.stringify(LIST), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      await withEnv(
        {
          HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE,
          HLABS_DSH_LLM_API_KEY: 'sk-test-123',
          HLABS_DSH_LLM_HEADERS: JSON.stringify({ 'x-opencode-session': 'session-abc' }),
        },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  // Provider-level llm-pi-ai `headers`, one indent level inside the entry.
  assert.match(settings, /^ {6}headers:$/m);
  assert.match(settings, /^ {8}x-opencode-session: "session-abc"$/m);
  // It must live inside the entry, before `models:` — the managed entry is
  // rebuilt on every sync, so a header added by hand would not survive.
  const headersAt = settings.indexOf('      headers:');
  const modelsAt = settings.indexOf('      models:');
  assert.ok(headersAt > 0 && modelsAt > headersAt, 'headers precede the model list');
});

test('a malformed HLABS_DSH_LLM_HEADERS is ignored instead of failing the sync', async () => {
  const home = await makeHome();
  await withMockedFetch(
    () =>
      new Response(JSON.stringify(LIST), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      await withEnv(
        {
          HLABS_DSH_LLM_BASE_URL: MODEL_SOURCE,
          HLABS_DSH_LLM_API_KEY: 'sk-test-123',
          HLABS_DSH_LLM_HEADERS: 'not json',
        },
        async () => {
          const result = await syncDshLlmProvider(home);
          assert.equal(result.ok, true);
        }
      );
    }
  );
  const settings = await readFile(path.join(home, 'settings.yaml'), 'utf-8');
  assert.equal(settings.includes('headers:'), false);
});

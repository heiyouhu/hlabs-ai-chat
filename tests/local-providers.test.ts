import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const sourceUrl = new URL('../public/js/local-providers.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');

interface ProviderModel {
  id: string;
  displayName?: string;
  contextLength?: string;
  maxOutputTokens?: string;
  inputTypes?: string[];
}
interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  apiFormat?: string;
  models: (ProviderModel | string)[];
}
interface Settings {
  customProviders: Provider[];
}
interface MergeSummary {
  added: number;
  total: number;
  created: boolean;
}

const localProviders: {
  normalizeBaseUrl: (value: unknown) => string;
  findProviderForBaseUrl: (providers: Provider[], baseUrl: string) => Provider | null;
  mergeDiscoveredProvider: (settings: Settings, discovered: unknown) => MergeSummary;
  applyCatalogMeta: (model: Record<string, unknown>, meta: Record<string, unknown>) => boolean;
  modelNeedsCatalogMeta: (model: Record<string, unknown>) => boolean;
  isPlaceholderContext: (value: unknown) => boolean;
} = (() => {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourceUrl.href });
  return context.HLabsLocalProviders as never;
})();

// The module runs in a vm realm, so everything it returns — the summary object
// and any array it builds — has that realm's prototypes and fails
// `deepStrictEqual` against a local literal. Spread before comparing.
const plain = <T>(value: T): T => Object.assign({}, value);
const list = <T>(value: T[]): T[] => [...value];

const discoveredOllama = {
  id: 'ollama',
  name: 'Ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  models: [
    { id: 'llama3.2:latest', displayName: 'llama3.2:latest' },
    { id: 'qwen2.5-coder:7b', displayName: 'qwen2.5-coder:7b' },
  ],
};

test('a first discovery creates the provider and imports every model', () => {
  const settings: Settings = { customProviders: [] };
  const summary = localProviders.mergeDiscoveredProvider(settings, discoveredOllama);
  assert.deepEqual(plain(summary), { added: 2, total: 2, created: true });
  assert.equal(settings.customProviders.length, 1);
  const provider = settings.customProviders[0];
  assert.equal(provider.name, 'Ollama');
  assert.equal(provider.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(provider.apiKey, '');
  assert.equal(provider.apiFormat, 'chat-completions');
  assert.deepEqual(
    list(provider.models as ProviderModel[]).map((m) => m.id),
    ['llama3.2:latest', 'qwen2.5-coder:7b']
  );
});

test('re-running discovery is idempotent and adds only genuinely new models', () => {
  const settings: Settings = { customProviders: [] };
  localProviders.mergeDiscoveredProvider(settings, discoveredOllama);
  const again = localProviders.mergeDiscoveredProvider(settings, discoveredOllama);
  assert.deepEqual(plain(again), { added: 0, total: 2, created: false });
  assert.equal(settings.customProviders.length, 1, 'must not duplicate the provider');
});

test('base URL matching ignores a trailing slash and case', () => {
  const settings: Settings = {
    customProviders: [
      {
        id: 'mine',
        name: 'My Ollama',
        baseUrl: 'HTTP://127.0.0.1:11434/v1/',
        apiKey: 'keep-me',
        apiFormat: 'anthropic-messages',
        models: [],
      },
    ],
  };
  const summary = localProviders.mergeDiscoveredProvider(settings, discoveredOllama);
  assert.equal(summary.created, false);
  assert.equal(settings.customProviders.length, 1);
  // The user's entries are edited in place, never replaced.
  const provider = settings.customProviders[0];
  assert.equal(provider.id, 'mine');
  assert.equal(provider.name, 'My Ollama');
  assert.equal(provider.apiKey, 'keep-me');
  assert.equal(provider.apiFormat, 'anthropic-messages');
  assert.equal(summary.added, 2);
});

test('a hand-added model survives re-discovery', () => {
  const settings: Settings = { customProviders: [] };
  localProviders.mergeDiscoveredProvider(settings, discoveredOllama);
  const provider = settings.customProviders[0];
  (provider.models as ProviderModel[]).push({
    id: 'my-finetune:latest',
    displayName: 'My fine-tune',
    // The user's own context length must not be reset by discovery.
    ...({ contextLength: '128K' } as Record<string, unknown>),
  });

  const summary = localProviders.mergeDiscoveredProvider(settings, {
    ...discoveredOllama,
    models: [...discoveredOllama.models, { id: 'phi4:latest', displayName: 'phi4:latest' }],
  });

  assert.equal(summary.added, 1);
  const ids = list(provider.models as ProviderModel[]).map((m) => m.id);
  assert.deepEqual(ids, [
    'llama3.2:latest',
    'qwen2.5-coder:7b',
    'my-finetune:latest',
    'phi4:latest',
  ]);
});

test('bare string model ids are accepted', () => {
  const settings: Settings = { customProviders: [] };
  const summary = localProviders.mergeDiscoveredProvider(settings, {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    models: ['mistral-7b'],
  });
  assert.equal(summary.added, 1);
  assert.equal((settings.customProviders[0].models[0] as ProviderModel).id, 'mistral-7b');
});

test('a newly imported model carries the metadata the gateway published', () => {
  const settings: Settings = { customProviders: [] };
  localProviders.mergeDiscoveredProvider(settings, {
    id: 'gateway',
    name: 'My gateway',
    baseUrl: 'https://api.example.com/v1',
    models: [
      {
        id: 'step-5',
        displayName: 'Step-5',
        contextLength: '1000K',
        maxOutputTokens: '16384',
        inputTypes: ['text', 'image'],
      },
    ],
  });
  const model = settings.customProviders[0].models[0] as ProviderModel;
  assert.deepEqual(
    {
      id: model.id,
      displayName: model.displayName,
      contextLength: (model as { contextLength?: string }).contextLength,
      maxOutputTokens: (model as { maxOutputTokens?: string }).maxOutputTokens,
      inputTypes: (model as { inputTypes?: string[] }).inputTypes,
    },
    {
      id: 'step-5',
      displayName: 'Step-5',
      contextLength: '1000K',
      maxOutputTokens: '16384',
      inputTypes: ['text', 'image'],
    }
  );
});

test('re-pulling fills only the metadata an existing model is missing', () => {
  const settings: Settings = { customProviders: [] };
  localProviders.mergeDiscoveredProvider(settings, {
    id: 'gateway',
    name: 'My gateway',
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'm1', displayName: 'm1' }],
  });
  const provider = settings.customProviders[0];
  const existing = provider.models[0] as ProviderModel & Record<string, unknown>;
  // The user typed this window by hand; discovery must not replace it.
  existing.contextLength = '64K';

  const summary = localProviders.mergeDiscoveredProvider(settings, {
    id: 'gateway',
    name: 'My gateway',
    baseUrl: 'https://api.example.com/v1',
    models: [
      {
        id: 'm1',
        displayName: 'm1',
        contextLength: '128K',
        maxOutputTokens: '8192',
        inputTypes: ['text', 'image'],
      },
    ],
  });

  assert.deepEqual(plain(summary), { added: 0, total: 1, created: false });
  const model = provider.models[0] as ProviderModel & Record<string, unknown>;
  assert.equal(model.contextLength, '64K', 'a hand-edited window wins');
  assert.equal(model.maxOutputTokens, '8192', 'a missing field is filled');
  assert.deepEqual(model.inputTypes, ['text', 'image']);
  assert.equal(model.displayName, 'm1');
});

test('an existing model with a value in every field is left untouched', () => {
  const settings: Settings = { customProviders: [] };
  const provider: Provider = {
    id: 'mine',
    name: 'Mine',
    baseUrl: 'https://api.example.com/v1',
    models: [
      {
        id: 'm1',
        displayName: 'Mine',
        contextLength: '32K',
        maxOutputTokens: '1024',
        inputTypes: ['text'],
      },
    ],
  };
  settings.customProviders.push(provider);
  localProviders.mergeDiscoveredProvider(settings, {
    id: 'gateway',
    name: 'Gateway',
    baseUrl: 'https://api.example.com/v1',
    models: [
      {
        id: 'm1',
        displayName: 'Gateway name',
        contextLength: '999K',
        maxOutputTokens: '65536',
        inputTypes: ['text', 'image'],
      },
    ],
  });
  assert.deepEqual(provider.models[0], {
    id: 'm1',
    displayName: 'Mine',
    contextLength: '32K',
    maxOutputTokens: '1024',
    inputTypes: ['text'],
  });
});

test('malformed discovery payloads change nothing', () => {
  const settings: Settings = { customProviders: [] };
  for (const bad of [null, undefined, {}, { baseUrl: '' }, { baseUrl: 42 }]) {
    const summary = localProviders.mergeDiscoveredProvider(settings, bad);
    assert.deepEqual(plain(summary), { added: 0, total: 0, created: false });
  }
  assert.equal(settings.customProviders.length, 0);
});

test('a missing models array yields an empty provider, not a crash', () => {
  const settings: Settings = { customProviders: [] };
  const summary = localProviders.mergeDiscoveredProvider(settings, {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
  });
  assert.deepEqual(plain(summary), { added: 0, total: 0, created: true });
  assert.deepEqual(list(settings.customProviders[0].models), []);
});

test('findProviderForBaseUrl reports null instead of a wrong match', () => {
  const providers: Provider[] = [
    { id: 'a', name: 'A', baseUrl: 'http://127.0.0.1:11434/v1', models: [] },
    { id: 'b', name: 'B', baseUrl: 'https://api.example.com/v1', models: [] },
  ];
  assert.equal(
    localProviders.findProviderForBaseUrl(providers, 'http://127.0.0.1:11434/v1')?.id,
    'a'
  );
  assert.equal(localProviders.findProviderForBaseUrl(providers, 'http://127.0.0.1:9999/v1'), null);
  // A prefix of an existing URL is a different server.
  assert.equal(localProviders.findProviderForBaseUrl(providers, 'http://127.0.0.1:1143'), null);
  assert.equal(localProviders.findProviderForBaseUrl(providers, ''), null);
  assert.equal(localProviders.findProviderForBaseUrl(null as unknown as Provider[], 'x'), null);
});

test('catalog meta replaces the add-model placeholder and fills thinking levels', () => {
  const model: Record<string, unknown> = {
    id: 'step-5-preview',
    displayName: 'step-5-preview',
    contextLength: '200000',
    inputTypes: ['text', 'image'],
  };
  assert.equal(localProviders.modelNeedsCatalogMeta(model), true);
  const changed = localProviders.applyCatalogMeta(model, {
    displayName: 'Step 5 Preview',
    contextLength: '1M',
    maxOutputTokens: '1000000',
    thinking: true,
    thinkingLevels: ['none', 'low', 'medium', 'high'],
  });
  assert.equal(changed, true);
  assert.equal(model.displayName, 'Step 5 Preview');
  assert.equal(model.contextLength, '1M');
  assert.equal(model.maxOutputTokens, '1000000');
  assert.deepEqual([...(model.thinkingLevels as string[])], ['none', 'low', 'medium', 'high']);
  // A hand-edited window is not a placeholder and must survive a second pass.
  model.contextLength = '64K';
  model.catalogChecked = true;
  assert.equal(localProviders.modelNeedsCatalogMeta(model), false);
  assert.equal(
    localProviders.applyCatalogMeta(model, { contextLength: '1M', displayName: 'Other' }),
    false
  );
  assert.equal(model.contextLength, '64K');
  assert.equal(model.displayName, 'Step 5 Preview');
});

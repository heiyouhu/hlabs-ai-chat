/**
 * First-boot seeding of the harness home.
 *
 * The embedded harness gets its own `DSH_HOME` so it never touches the ambient
 * `~/.dsh` a standalone install uses. That home starts empty, so this module
 * writes the settings blocks the embedded profile needs and copies the workspace
 * registry over — once, only when the key is absent, so a later harness or user
 * edit is never overwritten.
 *
 * Split out of services/dsh.ts. `topLevelBlocks` lives here rather than in
 * dsh/yaml-config.ts because the seeding is its only consumer: it exists to ask
 * "is this block already in settings.yaml?", and only seedDshSettings asks.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../../utils/logger.js';

/** Defaults appended when neither the ambient nor the embedded home sets them. */
const DEFAULT_SETTING_BLOCKS: ReadonlyMap<string, string> = new Map([
  // Light theme + zh locale: HLabs is light-only and Chinese, so the embedded
  // UI matches out of the box instead of following the OS theme (a dark
  // system would flash white→dark on first paint).
  ['ui-theme', 'ui-theme:\n  preference: light'],
  ['locale', 'locale:\n  preference: zh'],
]);

/**
 * Split a YAML document into top-level key → raw block text. Column-0
 * `key:` lines (with or without inline value) start a block that runs until
 * the next column-0 key.
 */
function topLevelBlocks(text: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const re = /^([A-Za-z0-9_.-]+):.*$/gm;
  const matches = [...text.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const start = match.index;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    blocks.set(match[1], text.slice(start, end).trimEnd());
  }
  return blocks;
}

/**
 * One-time config inheritance for the embedded harness: on first use it gets
 * the standalone harness's settings (model list, provider config, API keys)
 * so the model selector works immediately — the source code alone cannot
 * provide them, they live in the user's harness home. This is a one-time
 * copy, not a sync: afterwards the two homes evolve independently, and
 * session/conversation data is never copied. Existing keys in the embedded
 * home are never overwritten; `HLABS_DSH_NO_INHERIT=1` disables the copy.
 */
export async function seedDshSettings(home: string, ambientHome: string, inherit: boolean): Promise<void> {
  const settingsPath = path.join(home, 'settings.yaml');
  await mkdir(home, { recursive: true });

  // Credentials first: copy once, only when the embedded home has none.
  if (inherit) {
    const ambientCreds = path.join(ambientHome, '.credentials.yaml');
    const targetCreds = path.join(home, '.credentials.yaml');
    try {
      const creds = await readFile(ambientCreds);
      await writeFile(targetCreds, creds, { flag: 'wx', mode: 0o600 });
      log.debug(`[dsh] inherited credentials into ${targetCreds}`);
    } catch {
      // Source absent, or the embedded home already has its own — keep it.
    }
  }

  const current = await readFile(settingsPath, 'utf-8').catch(() => '');
  const existing = topLevelBlocks(current);
  const additions: string[] = [];

  if (inherit) {
    const ambientSettings = await readFile(path.join(ambientHome, 'settings.yaml'), 'utf-8').catch(
      () => ''
    );
    for (const [key, block] of topLevelBlocks(ambientSettings)) {
      if (!existing.has(key)) additions.push(block);
    }
  }
  for (const [key, block] of DEFAULT_SETTING_BLOCKS) {
    if (!existing.has(key) && !additions.some((b) => b.startsWith(`${key}:`))) {
      additions.push(block);
    }
  }

  if (additions.length === 0) return;
  const merged = current.replace(/\s*$/, '\n') + additions.join('\n') + '\n';
  // 原子替换（与 syncDshLlmProvider 一致）：直写会在崩溃/并发读时暴露半截配置
  const tmpPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, merged, 'utf-8');
  await chmod(tmpPath, 0o600).catch(() => {});
  await rename(tmpPath, settingsPath);
  await chmod(settingsPath, 0o600).catch(() => {});
  log.debug(`[dsh] merged initial settings into ${settingsPath} (${additions.length} blocks)`);
}

/** One directory the workspace picker offers. */
interface WorkspaceEntry {
  path: string;
  title: string;
}

/**
 * The neutral directory Code mode starts in, inside the isolated harness home.
 *
 * Deliberately NOT the HLabs checkout: the harness runs model-driven bash, and
 * anything in its cwd (or registered as a workspace) is readable by the model.
 * A `.env` living next to the server would hand over the provider keys and the
 * agent bearer on the first `cat .env`, which no amount of environment
 * sanitising prevents. Users still point Code mode at a real project through
 * the workspace picker.
 */
export function ensureWorkspaceRoot(home: string): string {
  const root = path.join(home, 'workspace');
  mkdirSync(root, { recursive: true });
  return root;
}

/**
 * The embedded composer renders its model/access-mode controls only once a
 * workspace exists — an empty registry means "模型都选不了". Seed the
 * registry once (inheriting the standalone harness's workspace directories,
 * with every session reference stripped, or the HLabs project dir as the
 * default). Session data is never copied; an existing non-empty registry is
 * never touched.
 */
export async function seedWorkspaces(home: string, ambientHome: string, inherit: boolean): Promise<void> {
  const target = path.join(home, 'storages', 'workspace.json');
  try {
    const current = JSON.parse(await readFile(target, 'utf-8')) as {
      global?: { workspaceIds?: unknown };
    };
    if (Array.isArray(current.global?.workspaceIds) && current.global.workspaceIds.length > 0) {
      return; // the user already has workspaces — keep them
    }
  } catch {
    // missing or unreadable — seed below
  }

  const entries: WorkspaceEntry[] = [];
  if (inherit) {
    try {
      const ambient = JSON.parse(
        await readFile(path.join(ambientHome, 'storages', 'workspace.json'), 'utf-8')
      ) as { tables?: { workspaces?: Record<string, { path?: unknown; title?: unknown }> } };
      for (const ws of Object.values(ambient.tables?.workspaces ?? {})) {
        if (typeof ws?.path === 'string' && typeof ws?.title === 'string') {
          entries.push({ path: ws.path, title: ws.title });
        }
      }
    } catch {
      // no ambient registry — fall through to the default below
    }
  }
  if (entries.length === 0) {
    // Packaged desktop shells pass HLABS_DEFAULT_WORKSPACE (a writable user
    // directory). Everyone else gets the neutral workspace root inside the
    // harness home — never the checkout: registering REPO_ROOT as the default
    // workspace put the server's own `.env` (provider keys, agent bearer) inside
    // the model's readable scope. The picker still lets the user choose a real
    // project explicitly; the default must not be "wherever the secrets are".
    const configured = (process.env.HLABS_DEFAULT_WORKSPACE || '').trim();
    entries.push(
      configured
        ? { path: configured, title: path.basename(configured) || 'HLabs' }
        : { path: ensureWorkspaceRoot(home), title: 'HLabs' }
    );
  }

  const now = new Date().toISOString();
  const ids = entries.map(() => randomUUID());
  const tables = Object.fromEntries(
    ids.map((id, index) => [
      id,
      {
        path: entries[index].path,
        title: entries[index].title,
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      },
    ])
  );
  const registry = JSON.stringify(
    {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ids, archivedSessionIds: [] },
      tables: { workspaces: tables },
    },
    null,
    2
  );

  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, registry + '\n', { encoding: 'utf-8', mode: 0o600 });
    log.debug(`[dsh] seeded ${entries.length} workspace(s) into ${target}`);
  } catch (err) {
    log.warn('[dsh] failed to seed workspaces', err);
  }
}

// ─── Model-source sync (Code 模式模型自动发现) ───

/**
 * The harness never auto-refreshes a provider's model catalog — settings.yaml
 * is the only thing a route serves. When HLABS_DSH_LLM_BASE_URL points at an
 * OpenAI-compatible gateway, HLabs fetches `{baseURL}/models` itself and
 * rewrites the provider entry named by HLABS_DSH_LLM_ID in the harness
 * settings on every boot / manual restart, so the Code-mode model picker
 * stays current without touching the harness UI. Only that one entry is
 * managed — sibling providers (hand-configured or inherited from a standalone
 * harness install) are preserved verbatim; fetch failures keep whatever
 * settings.yaml already has.
 */

/** Marker comment identifying the provider entry this app owns and rewrites. */

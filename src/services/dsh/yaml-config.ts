import { type DiscoveredModel } from './shared.js';
/**
 * The YAML block editors for the harness’s `settings.yaml`.
 *
 * The harness keeps its provider list in a YAML document and HLabs rewrites one
 * block of it (`llm`) to keep the model list in step with the gateway. This is
 * hand-written block surgery rather than a YAML library on purpose: the file is
 * shared with the harness and with a user who may have edited it by hand, so
 * everything outside the managed block has to survive byte for byte, and a
 * general parser/serializer round-trip is exactly what does not guarantee that.
 *
 * Split out of services/dsh.ts.
 */

/** Marker comment identifying the provider entry this app owns and rewrites. */
export const MANAGED_BLOCK_MARKER = 'managed-by-hlabs';


/** Double-quoted YAML scalar safe for arbitrary model ids / URLs / keys. */
export function yamlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}


/**
 * Splice `entryLines` into the llm-pi-ai block's `providers:` map, replacing
 * only the entry named `id` — sibling providers (hand-configured, or inherited
 * from a standalone harness install) are preserved verbatim.
 */
export function mergeIntoLlmBlock(block: string, id: string, entryLines: string[]): string {
  const lines = block.replace(/\n$/, '').split('\n');
  const providersIdx = lines.findIndex((line) => /^ {2}providers:/.test(line));
  if (providersIdx === -1) {
    lines.splice(1, 0, '  providers:', ...entryLines);
  } else if (/^ {2}providers:\s*\{\}\s*$/.test(lines[providersIdx])) {
    lines.splice(providersIdx, 1, '  providers:', ...entryLines);
  } else {
    const idRe = new RegExp(`^    ${id}:`);
    const existingIdx = lines.findIndex((line, idx) => idx > providersIdx && idRe.test(line));
    if (existingIdx === -1) {
      lines.splice(providersIdx + 1, 0, ...entryLines);
    } else {
      // Replace up to the next sibling key (indent ≤ 4 spaces) or block end.
      let end = lines.length;
      for (let i = existingIdx + 1; i < lines.length; i++) {
        if (/^ {0,4}\S/.test(lines[i])) {
          end = i;
          break;
        }
      }
      lines.splice(existingIdx, end - existingIdx, ...entryLines);
    }
  }
  return lines.join('\n') + '\n';
}


/** Upsert the managed provider entry into settings.yaml (creates blocks as needed). */
export function upsertManagedProvider(current: string, id: string, entryLines: string[]): string {
  const matches = [...current.matchAll(/^([A-Za-z0-9_.-]+):.*$/gm)];
  for (let i = 0; i < matches.length; i++) {
    if (matches[i][1] !== 'llm-pi-ai') continue;
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : current.length;
    return (
      current.slice(0, start) +
      mergeIntoLlmBlock(current.slice(start, end), id, entryLines) +
      current.slice(end)
    );
  }
  const base = current.trimEnd();
  return (base ? base + '\n' : '') + 'llm-pi-ai:\n  providers:\n' + entryLines.join('\n') + '\n';
}


/**
 * Read one `refs` value from $DSH_HOME/.credentials.yaml (best effort) so a
 * sync can authenticate with a key the harness home already stores — zero
 * extra configuration when taking over an existing provider.
 */
export function yamlUnescapeDoubleQuoted(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\\\/g, '\\')
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t');
  }
  return value;
}


/**
 * Raw text of one provider entry inside the `llm-pi-ai` block, or undefined
 * when settings.yaml has no such entry. The entry runs from its `    <id>:`
 * line to the next sibling key (indent ≤ 4) or the end of the file — the same
 * boundaries mergeIntoLlmBlock replaces.
 */
export function providerEntryText(current: string, id: string): string | undefined {
  const lines = current.split('\n');
  const idLine = new RegExp(`^ {4}${id}:`);
  const start = lines.findIndex((line) => idLine.test(line));
  if (start === -1) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {0,4}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}


/**
 * Per-model metadata (name / contextWindow / maxTokens) from the provider
 * entry currently in settings.yaml — gateways that don't disclose metadata
 * on /models keep the values the user hand-entered for the same model id.
 */
export function parseExistingModelMeta(current: string, id: string): Map<string, DiscoveredModel> {
  const meta = new Map<string, DiscoveredModel>();
  const idLine = new RegExp(`^ {4}${id}:`);
  let inEntry = false;
  let model: DiscoveredModel | null = null;
  // 正在收集 input 列表 / reasoningEfforts 字典的嵌套行
  let mode: 'none' | 'input' | 'efforts' = 'none';
  for (const line of current.split('\n')) {
    if (!inEntry) {
      if (idLine.test(line)) inEntry = true;
      continue;
    }
    if (/^ {0,4}\S/.test(line)) break; // next sibling provider / top-level block
    const itemMatch = /^ {6,}- id: "?([^"\n]+)"?\s*$/.exec(line);
    if (itemMatch) {
      model = { id: itemMatch[1].trim() };
      meta.set(model.id, model);
      mode = 'none';
      continue;
    }
    if (!model) continue;
    if (/^ +input:\s*$/.test(line)) {
      mode = 'input';
      model.input = [];
      continue;
    }
    if (/^ +reasoningEfforts:\s*$/.test(line)) {
      mode = 'efforts';
      model.reasoningEfforts = {};
      continue;
    }
    if (mode === 'input') {
      const item = /^ {8,}- (\S+)\s*$/.exec(line);
      if (item) {
        if (item[1] === 'text' || item[1] === 'image') model.input?.push(item[1]);
        continue;
      }
      mode = 'none';
    }
    if (mode === 'efforts') {
      const effort = /^ {8,}"?(off|minimal|low|medium|high|xhigh|max)"?:\s*(\S+)?\s*$/.exec(line);
      if (effort) {
        model.reasoningEfforts![effort[1]] = effort[2] ?? null;
        continue;
      }
      mode = 'none';
    }
    const fieldMatch = /^ +(name|contextWindow|maxTokens): (.+?)\s*$/.exec(line);
    if (!fieldMatch) continue;
    const value = fieldMatch[2].replace(/^"|"$/g, '');
    if (fieldMatch[1] === 'name') {
      model.name = value;
    } else {
      const n = Number.parseInt(value, 10);
      if (Number.isInteger(n) && n > 0) {
        model[fieldMatch[1] as 'contextWindow' | 'maxTokens'] = n;
      }
    }
  }
  return meta;
}


/**
 * Fill metadata gaps on the freshly fetched list from the entry it replaces:
 * gateways that don't disclose context/output sizes on /models keep the
 * values already configured for the same model id.
 */
export function inheritModelMeta(
  models: DiscoveredModel[],
  prior: Map<string, DiscoveredModel>
): DiscoveredModel[] {
  for (const model of models) {
    const existing = prior.get(model.id);
    if (!existing) continue;
    if (!model.name && existing.name) model.name = existing.name;
    if (!model.contextWindow && existing.contextWindow) {
      model.contextWindow = existing.contextWindow;
    }
    if (!model.maxTokens && existing.maxTokens) model.maxTokens = existing.maxTokens;
    if ((!model.input || model.input.length === 0) && existing.input?.length) {
      model.input = existing.input;
    }
    if (!model.reasoningEfforts && existing.reasoningEfforts) {
      model.reasoningEfforts = existing.reasoningEfforts;
    }
  }
  return models;
}


/* HLabs prompt library.
 *
 * Saved prompts with `/command` triggers and `{{variable}}` placeholders. Kept
 * as pure functions (no DOM, no storage) so the parsing and interpolation rules
 * are unit-testable, matching the pattern of public/js/project.js.
 *
 * Storage decision: the library lives in the `settings` store under a single
 * `promptLibrary` key rather than in a new object store. `settings` is already
 * in SYNC_TABLES on both sides, so the library syncs across devices and is
 * included in export/import for free — and no IndexedDB version bump (and the
 * migration that comes with it) is needed to ship the feature.
 *
 * Invariants:
 *  - `{{name}}` is the placeholder syntax; a bare `{{` that is not closed is
 *    literal text, not a truncated variable.
 *  - Variables are deduped and ordered by first appearance, so the fill-in form
 *    asks for each one once, in the order the prompt mentions them.
 *  - Commands are matched on a normalized slug (lowercase, `-`/`_`/space all
 *    collapse to `-`) so `/fix-bug` and `/Fix Bug` are the same command.
 */
(function () {
  'use strict';

  const MAX_PROMPTS = 200;
  const MAX_PROMPT_NAME_CHARS = 80;
  const MAX_PROMPT_BODY_CHARS = 20_000;
  const MAX_PROMPT_VARS = 12;
  const MAX_VAR_NAME_CHARS = 40;

  /** `{{name}}` — identifier-ish only; anything else stays literal. */
  const VAR_PATTERN = /\{\{\s*([A-Za-z0-9_\-.\u4e00-\u9fa5]{1,40})\s*\}\}/g;

  function cleanName(value) {
    return String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_PROMPT_NAME_CHARS);
  }

  function cleanBody(value) {
    return String(value == null ? '' : value).slice(0, MAX_PROMPT_BODY_CHARS);
  }

  /** URL/DOM-safe trigger: lowercase, punctuation collapsed to single dashes. */
  function slugify(value) {
    return String(value == null ? '' : value)
      .trim()
      .toLowerCase()
      .replace(/[\s_/\\]+/g, '-')
      .replace(/[^a-z0-9\u4e00-\u9fa5.-]+/g, '')
      .replace(/-{2,}/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, MAX_PROMPT_NAME_CHARS);
  }

  /** Variable names in first-appearance order, deduped, capped. */
  function extractVars(body) {
    const seen = new Set();
    const names = [];
    const text = String(body == null ? '' : body);
    VAR_PATTERN.lastIndex = 0;
    let match;
    while ((match = VAR_PATTERN.exec(text)) !== null) {
      const name = match[1].slice(0, MAX_VAR_NAME_CHARS);
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
      if (names.length >= MAX_PROMPT_VARS) break;
    }
    return names;
  }

  /**
   * Replace `{{name}}` with the supplied values.
   *
   * A variable with no supplied value is left as-is rather than blanked: the
   * user sees exactly what still needs filling in, instead of a prompt that
   * silently lost a section.
   */
  function applyTemplate(body, values) {
    const map = values && typeof values === 'object' ? values : {};
    return String(body == null ? '' : body).replace(VAR_PATTERN, (whole, rawName) => {
      const name = String(rawName).slice(0, MAX_VAR_NAME_CHARS);
      const value = map[name];
      if (value === undefined || value === null || value === '') return whole;
      return String(value);
    });
  }

  function normalizePrompt(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const name = cleanName(entry.name);
    const body = cleanBody(entry.body);
    if (!name || !body) return null;
    const command = slugify(entry.command || name);
    if (!command) return null;
    const id =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim().slice(0, 64)
        : `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return {
      id,
      name,
      command,
      body,
      createdAt: Number(entry.createdAt) || Date.now(),
      updatedAt: Number(entry.updatedAt) || Number(entry.createdAt) || Date.now(),
    };
  }

  /**
   * Normalize a stored library; unusable entries are dropped, never thrown on.
   *
   * `truncated` is the part a caller cannot guess: the cap stopped the scan
   * before the end of the list, so an entry the caller just appended may not be
   * in `prompts`. Silently returning a shorter library is how "已保存" got shown
   * for a prompt the cap had just discarded — the save path must ask.
   */
  function normalizeLibrary(rawLibrary) {
    const list = Array.isArray(rawLibrary)
      ? rawLibrary
      : Array.isArray(rawLibrary?.prompts)
        ? rawLibrary.prompts
        : [];
    const prompts = [];
    const usedIds = new Set();
    const usedCommands = new Set();
    let truncated = false;
    for (const entry of list) {
      if (prompts.length >= MAX_PROMPTS) {
        truncated = true;
        break;
      }
      const prompt = normalizePrompt(entry);
      if (!prompt) continue;
      if (usedIds.has(prompt.id)) continue;
      // A duplicate command is unaddressable (two prompts would answer `/x`),
      // so keep the first and drop the later one rather than shadowing it.
      if (usedCommands.has(prompt.command)) continue;
      usedIds.add(prompt.id);
      usedCommands.add(prompt.command);
      prompts.push(prompt);
    }
    return { prompts, truncated };
  }

  /** Whether the library still has room for one more prompt. */
  function canAddPrompt(rawLibrary) {
    return normalizeLibrary(rawLibrary).prompts.length < MAX_PROMPTS;
  }

  /** Tombstone list cap: deletions far past this are pruned oldest-first. */
  const MAX_TOMBSTONES = 500;

  /**
   * Union-merge two libraries for sync.
   *
   * The library is one settings row, so the sync layer applies it whole-row
   * last-write-wins: two devices that each edited the library would silently
   * lose one side's prompts. The sync apply path calls this instead of taking
   * the remote row wholesale. Prompts union by id (newer `updatedAt` wins, tie
   * → local); deletions ride along as `deletedIds` tombstones so a delete can
   * propagate without the peer resurrecting the entry — an edit newer than its
   * tombstone survives, and the spent tombstone is dropped so the list stays
   * short.
   */
  function mergeLibraries(local, remote) {
    const tombstones = new Map();
    for (const source of [local, remote]) {
      const list = source && Array.isArray(source.deletedIds) ? source.deletedIds : [];
      for (const entry of list) {
        if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
          const at = Number(entry.at) || 0;
          if (at > (tombstones.get(entry.id) ?? 0)) tombstones.set(entry.id, at);
        } else if (typeof entry === 'string' && entry) {
          if (!tombstones.has(entry)) tombstones.set(entry, 0);
        }
      }
    }
    const byId = new Map();
    for (const source of [local, remote]) {
      for (const prompt of normalizeLibrary(source).prompts) {
        const existing = byId.get(prompt.id);
        if (!existing || prompt.updatedAt > existing.updatedAt) byId.set(prompt.id, prompt);
      }
    }
    const prompts = [];
    for (const prompt of byId.values()) {
      const deletedAt = tombstones.get(prompt.id);
      if (deletedAt !== undefined && deletedAt >= prompt.updatedAt) continue;
      tombstones.delete(prompt.id); // the edit outran the delete; keep both short
      prompts.push(prompt);
    }
    const deletedIds = [...tombstones.entries()]
      .slice(0, MAX_TOMBSTONES)
      .map(([id, at]) => ({ id, at }));
    return { prompts, deletedIds };
  }

  /**
   * Prefix matches for the `/` menu, best matches first.
   *
   * Ranking: command prefix > name prefix > substring anywhere. An empty query
   * lists everything (the user just typed `/`).
   */
  function matchCommands(library, query, limit = 8) {
    const prompts = normalizeLibrary(library).prompts;
    const needle = slugify(query);
    const raw = String(query == null ? '' : query)
      .trim()
      .toLowerCase();
    if (!needle && !raw) return prompts.slice(0, limit);
    const scored = [];
    for (const prompt of prompts) {
      let rank = null;
      if (prompt.command.startsWith(needle) && needle) rank = 0;
      else if (prompt.name.toLowerCase().startsWith(raw) && raw) rank = 1;
      else if (needle && prompt.command.includes(needle)) rank = 2;
      else if (raw && prompt.name.toLowerCase().includes(raw)) rank = 3;
      if (rank === null) continue;
      scored.push({ rank, prompt });
    }
    scored.sort((a, b) => a.rank - b.rank);
    return scored.slice(0, limit).map((item) => item.prompt);
  }

  function findCommand(library, command) {
    const slug = slugify(command);
    if (!slug) return null;
    return normalizeLibrary(library).prompts.find((prompt) => prompt.command === slug) || null;
  }

  /**
   * The `/command` fragment the composer should offer completions for.
   *
   * Only fires when the whole text is `/something` — a slash mid-sentence
   * ("and/or") is ordinary prose, and once the user types a space they are
   * writing the request, not the command.
   */
  function slashQueryFrom(text) {
    const value = String(text == null ? '' : text);
    const match = /^\/([^\s/]*)$/.exec(value);
    return match ? match[1] : null;
  }

  /**
   * The `@doc` fragment the composer should offer document completions for.
   *
   * Scans back from the caret only, so `@` works mid-sentence ("总结 @报告")
   * rather than requiring the whole composer to be the mention. Requires a space
   * (or start) before the `@`, so an email address ("a@b.com") is not a trigger,
   * and the mention ends at whitespace.
   */
  function mentionQueryFrom(text, caret) {
    const value = String(text == null ? '' : text);
    const pos = Number.isFinite(caret)
      ? Math.max(0, Math.min(Number(caret), value.length))
      : value.length;
    const upto = value.slice(0, pos);
    const at = upto.lastIndexOf('@');
    if (at < 0) return null;
    const before = at === 0 ? '' : upto[at - 1];
    if (before && !/\s/.test(before)) return null;
    const fragment = upto.slice(at + 1);
    // A mention ends at whitespace: "@report and more" is done being typed.
    if (/[\s\n]/.test(fragment)) return null;
    return { query: fragment, start: at, end: pos };
  }

  window.HLabsPromptLib = {
    MAX_PROMPTS,
    MAX_PROMPT_NAME_CHARS,
    MAX_PROMPT_BODY_CHARS,
    MAX_PROMPT_VARS,
    slugify,
    extractVars,
    applyTemplate,
    normalizePrompt,
    normalizeLibrary,
    mergeLibraries,
    canAddPrompt,
    matchCommands,
    findCommand,
    slashQueryFrom,
    mentionQueryFrom,
  };
})();

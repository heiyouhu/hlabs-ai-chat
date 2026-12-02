/* HLabs project (= folder) primitives.
 *
 * A "project" is the folder a conversation lives in. Two things hang off it:
 * a system-prompt section (`instructions`) and a set of knowledge-base
 * documents (`kbDocIds`). Both are injected per turn — the folder decides the
 * standing context, the conversation can still mount extra docs on top.
 *
 * Dependency-free pure functions (no DOM, no IndexedDB) so the rules that
 * matter — how doc lists merge, which stale ids get pruned, how instructions
 * are clamped — are unit-testable in isolation. Loaded before app.js; exposed
 * as window.HLabsProject.
 */
(function () {
  'use strict';

  // Mirrors MAX_CUSTOM_INSTRUCTIONS_CHARS on the server (utils/validation.ts):
  // the project section travels in the same `personalization` envelope as the
  // global custom instructions, so it must fit the same budget.
  const MAX_PROJECT_NAME_CHARS = 80;
  const MAX_PROJECT_INSTRUCTIONS_CHARS = 10_000;
  const MAX_PROJECT_DOCS = 50;

  /** Collapse whitespace and clamp; non-strings become ''. */
  function cleanName(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, MAX_PROJECT_NAME_CHARS);
  }

  /** Trim and clamp free-form instructions; keeps internal newlines. */
  function cleanInstructions(value) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS);
  }

  /** Deduplicate, drop empties, clamp the count. Order is preserved. */
  function cleanDocIds(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of value) {
      if (typeof raw !== 'string') continue;
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_PROJECT_DOCS) break;
    }
    return out;
  }

  /**
   * Add or remove one document from a project's list, returning a new array.
   *
   * The knowledge drawer drives this from a per-document toggle, so the rule
   * lives here (tested) rather than inline in the DOM handler: adding twice must
   * not duplicate, removing something absent must not disturb the rest, and the
   * 50-document cap has to survive an "add" — it drops the overflow instead of
   * throwing, because a toggle is not a bulk import.
   */
  function toggleDocId(ids, docId, inProject) {
    const id = typeof docId === 'string' ? docId.trim() : '';
    const current = cleanDocIds(ids);
    if (!id) return current;
    const present = current.includes(id);
    // Order is part of the record (it decides the retrieval tie-break), so
    // "already a member" and "not a member" both return the list untouched
    // instead of re-appending the id.
    if (inProject === present) return current;
    if (!inProject) return current.filter((entry) => entry !== id);
    if (current.length >= MAX_PROJECT_DOCS) return current;
    return cleanDocIds([...current, id]);
  }

  /**
   * The user-editable shape of a project, normalized for storage.
   * `name` may legitimately be '' — the caller decides the fallback label so
   * this stays free of i18n.
   */
  function normalizeDraft(draft) {
    return {
      name: cleanName(draft?.name),
      instructions: cleanInstructions(draft?.instructions),
      kbDocIds: cleanDocIds(draft?.kbDocIds),
    };
  }

  /**
   * Doc ids one turn should retrieve from: the project's bound docs plus the
   * conversation's own mounts, deduplicated.
   *
   * `availableDocIds` (when given) prunes ids whose document was deleted: the
   * KB is lazy about cleanup, so a stale id would otherwise be carried through
   * every turn. Project docs come first — they are the folder's baseline, and
   * retrieval scores them independently, so order only affects the tie-break.
   */
  function effectiveDocIds(conversationDocIds, projectDocIds, availableDocIds) {
    const have = availableDocIds ? new Set(availableDocIds) : null;
    const seen = new Set();
    const out = [];
    for (const id of [...cleanDocIds(projectDocIds), ...cleanDocIds(conversationDocIds)]) {
      if (seen.has(id)) continue;
      if (have && !have.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /**
   * The system-prompt section for a project, or '' when the project has no
   * instructions (or there is no project at all).
   */
  function instructionsFor(project) {
    return cleanInstructions(project?.instructions);
  }

  /** True when a project carries standing context of its own. */
  function hasContext(project) {
    if (!project) return false;
    return (
      Boolean(cleanInstructions(project.instructions)) || cleanDocIds(project.kbDocIds).length > 0
    );
  }

  window.HLabsProject = {
    MAX_PROJECT_NAME_CHARS,
    MAX_PROJECT_INSTRUCTIONS_CHARS,
    MAX_PROJECT_DOCS,
    cleanName,
    cleanInstructions,
    cleanDocIds,
    toggleDocId,
    normalizeDraft,
    effectiveDocIds,
    instructionsFor,
    hasContext,
  };
})();

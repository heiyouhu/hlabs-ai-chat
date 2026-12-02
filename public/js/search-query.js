/* HLabs cross-conversation search: query parsing.
 *
 * The search box accepts a term plus optional `folder:` filters, e.g.
 *
 *   folder:研究 违约        → 只在「研究」文件夹里搜「违约」
 *   folder:"合同 研究" 违约  → 引号里可以有空格
 *   folder:研究             → 不搜正文，只列该文件夹的会话
 *   folder:不存在 违约       → 空结果（过滤器不生效比空结果更危险）
 *
 * Pure and DOM-free so the edge cases — an empty `folder:`, an unterminated
 * quote, a stray `folder:` in the middle of a sentence — are unit-testable
 * rather than discovered by hand. Loaded before app.js; exposed as
 * window.HLabsSearchQuery.
 */
(function () {
  'use strict';

  const FOLDER_PREFIX = /(^|\s)folder:(?:"([^"]*)"?|(\S*))/i;

  /**
   * Split a raw search box value into `{ term, folderTerm }`.
   *
   * Only the first `folder:` directive is honoured; a second one stays in the
   * term, which is honest — silently dropping text the user typed would hide
   * what was searched for.
   */
  function parse(raw) {
    let folderTerm = '';
    let seen = false;
    const term = String(raw ?? '')
      .replace(FOLDER_PREFIX, (_match, lead, quoted, bare) => {
        if (seen) return _match;
        seen = true;
        folderTerm = String(quoted ?? bare ?? '').trim();
        // Keep the leading whitespace so two words do not run together.
        return lead;
      })
      .trim();
    return { term, folderTerm };
  }

  /**
   * Does a folder label satisfy the `folder:` term? Substring, case-insensitive,
   * so `folder:合同` matches「合同法研究」.
   */
  function folderMatches(label, folderTerm) {
    const needle = String(folderTerm || '')
      .trim()
      .toLowerCase();
    if (!needle) return true;
    return String(label || '')
      .toLowerCase()
      .includes(needle);
  }

  window.HLabsSearchQuery = { parse, folderMatches };
})();

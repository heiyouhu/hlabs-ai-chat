/**
 * Conversation → Markdown.
 *
 * HLabs keeps conversations in the browser and offers a JSON backup, but JSON
 * is for the app, not for a person: nothing in it can be pasted into a document,
 * read in an editor, or handed to someone else. This module turns a stored
 * conversation into text that survives outside the app — the same content the
 * chat view renders, minus the UI.
 *
 * Pure by construction (no DOM, no storage, no i18n lookups) so it is testable
 * under the vm loader and reusable from any caller. The caller supplies the
 * labels; this module only assembles structure.
 */
(function () {
  'use strict';

  /** One line of `> ` — each source line quoted, blank lines kept as `>`. */
  function quote(text) {
    return String(text == null ? '' : text)
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
  }

  /** `- **title** — url`, or just the url when the title adds nothing. */
  function sourceLine(source, index) {
    const url = String(source?.url || '').trim();
    const title = String(source?.title || '').trim();
    if (!url) return title ? `- ${title}` : '';
    // The chat view renders these as [n] chips; the ordinal keeps the exported
    // text aligned with the citation markers left in the answer body.
    const label = title && title !== url ? title : url;
    const ordinal = Number.isFinite(index) ? `${index + 1}. ` : '';
    return url && title && title !== url
      ? `- ${ordinal}**${label}** — ${url}`
      : `- ${ordinal}${label}`;
  }

  /**
   * Attach the parts a plain `content` string does not carry.
   *
   * Ordered the way a reader needs them: sources first (they are what the
   * answer refers to), then usage, then the model's own thinking last — it is
   * the least useful part to a reader and the longest.
   */
  function assistantExtras(message, labels) {
    const blocks = [];

    const sources = Array.isArray(message?.searchSources) ? message.searchSources : [];
    if (sources.length) {
      const lines = sources.map((source, i) => sourceLine(source, i)).filter(Boolean);
      if (lines.length) {
        blocks.push(`${labels.sources}\n\n${lines.join('\n')}`);
      }
    }

    const analysis = String(message?.searchAnalysis || '').trim();
    if (analysis) blocks.push(`${labels.searchAnalysis}\n\n${quote(analysis)}`);

    const usage = message?.usage;
    const usageText = formatUsage(usage, labels);
    if (usageText) blocks.push(usageText);

    const thinking = String(message?.thinking || '').trim();
    if (thinking) {
      blocks.push(`${labels.thinking}\n\n${quote(thinking)}`);
    }

    return blocks;
  }

  /** `- 输入 1,234 tok · 输出 567 tok` — only the counters the turn reported. */
  function formatUsage(usage, labels) {
    if (!usage || typeof usage !== 'object') return '';
    const parts = [];
    const prompt = Number(usage.prompt_tokens ?? usage.promptTokens ?? NaN);
    const completion = Number(usage.completion_tokens ?? usage.completionTokens ?? NaN);
    const total = Number(usage.total_tokens ?? usage.totalTokens ?? NaN);
    if (Number.isFinite(prompt)) parts.push(`${labels.tokensIn} ${prompt}`);
    if (Number.isFinite(completion)) parts.push(`${labels.tokensOut} ${completion}`);
    if (!parts.length && Number.isFinite(total)) parts.push(`${labels.tokensTotal} ${total}`);
    return parts.length ? `- ${parts.join(' · ')}` : '';
  }

  /** Vision turns: the picture is gone from the export, so say what it was. */
  function imageNote(message, labels) {
    const count = Array.isArray(message?.images) ? message.images.length : 0;
    if (!count) return '';
    return `_${labels.images(count)}_`;
  }

  /**
   * One message. `role` is the stored value (`user` / `assistant`), and the
   * labels carry the human-readable headings so this stays language-agnostic.
   */
  function renderMessage(message, labels) {
    const role = message?.role === 'user' ? labels.you : labels.assistant;
    const content = String(message?.content || '').trim();
    const parts = [`## ${role}`];
    if (content) parts.push(content);

    const note = imageNote(message, labels);
    if (note) parts.push(note);

    if (message?.role !== 'user') {
      parts.push(...assistantExtras(message, labels));
    }

    // Nothing at all: keep the turn visible rather than emitting a bare heading
    // that reads like a rendering bug in the exported document.
    if (parts.length === 1) parts.push(`_${labels.empty}_`);
    return parts.join('\n\n');
  }

  /**
   * A whole conversation: a title, when it happened, then every turn.
   *
   * Timestamps come from the conversation, not the messages — stored messages
   * carry none (see the data model), so per-turn clocks would be invented.
   */
  function renderConversation(conversation, labels) {
    const title = String(conversation?.title || '').trim() || labels.untitled;
    const parts = [`# ${title}`];

    const created = Number(conversation?.createdAt);
    const updated = Number(conversation?.updatedAt);
    if (Number.isFinite(created)) {
      const line =
        Number.isFinite(updated) && updated > created
          ? `_${labels.exportedAt}: ${formatStamp(created)} → ${formatStamp(updated)}_`
          : `_${labels.exportedAt}: ${formatStamp(created)}_`;
      parts.push(line);
    }

    const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
    if (!messages.length) {
      parts.push(`_${labels.noMessages}_`);
    } else {
      for (const message of messages) {
        parts.push(renderMessage(message, labels));
      }
    }

    parts.push(`---\n\n_${labels.footer}_`);
    return parts.join('\n\n') + '\n';
  }

  /**
   * Local time, not ISO: this text is read by a person in a document, and
   * `2026-09-19T08:12:33.000Z` is not what a reader wants to see.
   */
  function formatStamp(ms) {
    const date = new Date(Number(ms));
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}`
    );
  }

  /** A filesystem-safe name for the downloaded file. */
  function fileName(title) {
    const base = String(title || '')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '') // illegal on Windows, awkward everywhere
      .replace(/\s+/g, '-')
      .slice(0, 60);
    return `${base || 'conversation'}.md`;
  }

  window.HLabsExportMarkdown = {
    renderConversation,
    renderMessage,
    fileName,
    formatStamp,
  };
})();

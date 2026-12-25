// Old canvases kept every imported tool call/result as an attachment and a
// complete process trace. Keep the fingerprint (names, counts, touched files
// and token weight), drop the full text, and leave the detail card to read it
// from the source session when the node is opened.
import type { ThoughtNode, ToolSummaryEntry } from '../types';
import { countTokens } from '../utils';

export const isLegacyToolAttachment = (a: { name: string; content?: string }): boolean =>
  a.name.startsWith('tool: ') && (a.content ?? '').startsWith('[call]');

/** Old canvases kept every tool call/result as an attachment. Keep the
 *  fingerprint (names, counts, touched files, token weight) and drop the
 *  full text; the detail card re-reads it from the source session. */
export function migrateLegacyTools(data: ThoughtNode['data']): ThoughtNode['data'] {
  const attachments = data.attachments ?? [];
  const tools = attachments.filter(isLegacyToolAttachment);
  if (tools.length === 0 && (data.processTraces ?? []).every((t) => !t.fullResult || t.status === 'error')) return data;
  const removed = new Set(tools.map((a) => a.id));
  const byName = new Map<string, ToolSummaryEntry>();
  let tokens = 0;
  for (const a of tools) {
    const name = a.name.slice('tool: '.length).replace(/ \(truncated\)$/, '');
    const key = `${name}\u0000${a.op ?? ''}`;
    let entry = byName.get(key);
    if (!entry) {
      entry = { name, count: 0, ...(a.op ? { op: a.op } : {}) };
      byName.set(key, entry);
    }
    entry.count += 1;
    if (a.paths?.length) entry.paths = [...new Set([...(entry.paths ?? []), ...a.paths])];
    tokens += countTokens(a.content);
  }
  const summary = data.toolSummary?.length ? data.toolSummary : [...byName.values()];
  const processTraces = data.processTraces?.map((t) => (
    t.status !== 'error' && t.fullResult !== undefined ? { ...t, fullResult: undefined } : t
  ));
  return {
    ...data,
    attachments: attachments.filter((a) => !removed.has(a.id)),
    excludedAttachmentIds: (data.excludedAttachmentIds ?? []).filter((id) => !removed.has(id)),
    includedAttachmentIds: (data.includedAttachmentIds ?? []).filter((id) => !removed.has(id)),
    ...(summary.length ? { toolSummary: summary, toolTokenCount: data.toolTokenCount ?? tokens, toolDetailsDeferred: true } : {}),
    ...(processTraces ? { processTraces } : {}),
  };
}


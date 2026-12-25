// The subagents a session spawned, when their transcripts live in files of
// their own: Claude Code keeps a sidechain file per agent under
// <session>/subagents/, Codex a child rollout whose header names
// parent_thread_id, and DSH a child session file whose header carries
// origin=subagent and parentSession. Pi's subagent tool needs nothing here —
// the child keeps no session, its run rides the parent's tool result. The
// parent conversation adopts what is found before it builds, and each run
// becomes a branch off the turn that launched it (see adapters/shared.ts).
import type { ImportableConversation } from '../import-chat';
import type { SessionCard } from './discover';
import type { SubagentSession } from '../adapters/shared';

interface LineCollector { feedLine(raw: string): void; toSubagentSession(): SubagentSession | null }

async function collect(c: LineCollector, next: () => Promise<string | null>): Promise<SubagentSession | null> {
  let carry = '';
  for (;;) {
    const chunk = await next();
    if (chunk === null) break;
    const lines = (carry + chunk).split('\n');
    carry = lines.pop() ?? '';
    for (const ln of lines) c.feedLine(ln);
  }
  if (carry) c.feedLine(carry);
  return c.toSubagentSession();
}

// A child transcript is read again on every refresh of its parent (the
// parent's file changes when the child's report lands). Keyed by file size
// and mtime, an unchanged child costs nothing; a changed child re-reads.
const subagentCache = new Map<string, SubagentSession | null>();
const subKey = (rootKey: string, rel: string, size?: number, mtime?: number): string | null =>
  typeof size === 'number' && typeof mtime === 'number'
    ? `${rootKey}\u0000${rel}\u0000${size}\u0000${mtime}`
    : null;

async function cachedSubagent(
  rootKey: string,
  rel: string,
  size: number | undefined,
  mtime: number | undefined,
  read: () => Promise<SubagentSession | null>,
): Promise<SubagentSession | null> {
  const key = subKey(rootKey, rel, size, mtime);
  if (key && subagentCache.has(key)) return subagentCache.get(key) ?? null;
  const result = await read().catch(() => null);
  if (key) {
    if (subagentCache.size > 2000) subagentCache.clear();
    subagentCache.set(key, result);
  }
  return result;
}

/** Give `conv` the transcripts of the subagents it spawned. `cards` (the atlas's scan) is how
 *  Codex and DSH children are found; Claude Code children are found by path alone, so a live
 *  refresh without cards still adopts them. A child that cannot be read leaves the parent as it is. */
export async function withSubagents(
  conv: ImportableConversation | null,
  rootKey: string,
  rel: string,
  cards?: SessionCard[] | null,
): Promise<ImportableConversation | null> {
  if (!conv?.adopt || !conv.sessionId || !window.desktopSessions) return conv;
  const subs: SubagentSession[] = [];
  try {
    const { shellSessionReader } = await import('./canonical');
    if (conv.source === 'claude-code') {
      // <project>/<sessionId>.jsonl → <project>/<sessionId>/subagents/agent-*.jsonl
      const prefix = `${rel.replace(/\.jsonl$/, '')}/subagents/`;
      const files = await window.desktopSessions.list(rootKey);
      const rels = files.map((f) => f.rel).filter((r) => r.startsWith(prefix) && r.endsWith('.jsonl'));
      const listed = new Map(files.map((f) => [f.rel, f]));
      if (rels.length) {
        const { ClaudeSessionCollector } = await import('../adapters/claude-code-session');
        for (const r of rels) {
          const f = listed.get(r);
          const sub = await cachedSubagent(rootKey, r, f?.size, f?.mtime, () =>
            collect(new ClaudeSessionCollector(), shellSessionReader(rootKey, r)));
          if (sub) subs.push(sub);
        }
      }
    } else if (conv.source === 'codex' && cards) {
      const kids = cards.filter((c) => c.runner === 'codex' && c.subagent && c.parentSessionId === conv.sessionId);
      if (kids.length) {
        const { CodexSessionCollector } = await import('../adapters/codex-session');
        for (const k of kids) {
          const sub = await cachedSubagent(k.rootKey, k.rel, k.size, k.mtime, () =>
            collect(new CodexSessionCollector(), shellSessionReader(k.rootKey, k.rel)));
          if (sub) subs.push(sub);
        }
      }
    } else if (conv.source === 'dsh' && cards) {
      const kids = cards.filter((c) => c.runner === 'dsh' && c.subagent && c.parentSessionId === conv.sessionId);
      if (kids.length) {
        const { DshSessionCollector } = await import('../adapters/dsh-session');
        for (const k of kids) {
          const sub = await cachedSubagent(k.rootKey, k.rel, k.size, k.mtime, () =>
            collect(new DshSessionCollector(), shellSessionReader(k.rootKey, k.rel)));
          if (sub) subs.push(sub);
        }
      }
    }
  } catch { /* the parent stands on its own */ }
  if (subs.length) conv.adopt(subs);
  return conv;
}

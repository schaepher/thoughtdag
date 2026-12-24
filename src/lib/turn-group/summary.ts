import { backgroundCall } from '../background-model';
import type { ContextMessage } from '../api';
import type { TurnGroup, TurnRef, SummaryState } from './types';

// Group summary generation (design doc §8.1). Asynchronous and non-blocking:
// a pending / failed summary never blocks showing, expanding, reading items
// or forking (I7). Cache key = hash(turn ids + content version + prompt
// version + model), so an unchanged group never pays twice. A user-edited
// summary is protected from background overwrite.

export const SUMMARY_PROMPT_VERSION = 'tg-summary-v1';

export interface SummaryResult {
  title: string;
  summary: string;
  model: string;
  hash: string;
}

/** Content hash of what the summary reads: turn ids, seq and summaries. */
export function summaryContentHash(turns: TurnRef[]): string {
  const parts = [...turns].sort((a, b) => a.seq - b.seq).map((t) => `${t.id}:${t.seq}:${t.summary}`);
  let h = 5381;
  for (const p of parts) for (let i = 0; i < p.length; i++) h = ((h << 5) + h + p.charCodeAt(i)) | 0;
  return String(h >>> 0);
}

export function summaryCacheKey(group: TurnGroup, turns: TurnRef[], model: string): string {
  return `${group.id}|${summaryContentHash(turns)}|${SUMMARY_PROMPT_VERSION}|${model}`;
}

/** In-memory LRU-ish cache (bounded: metadata only, never bodies). */
const CACHE = new Map<string, SummaryResult>();
const CACHE_CAP = 500;
export function cachedSummary(key: string): SummaryResult | undefined {
  return CACHE.get(key);
}
function remember(key: string, r: SummaryResult): void {
  if (CACHE.size >= CACHE_CAP) {
    const first = CACHE.keys().next().value;
    if (first !== undefined) CACHE.delete(first);
  }
  CACHE.set(key, r);
}
export function clearSummaryCache(): void { CACHE.clear(); }

export function buildSummaryMessages(group: TurnGroup, turns: TurnRef[]): ContextMessage[] {
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  const lines = ordered.map((t) => `${t.seq}. ${t.summary || '(untitled)'}`);
  return [
    {
      role: 'system',
      content: [
        'You title and summarize a contiguous group of conversation turns.',
        'Return STRICT JSON only: {"title":"...","summary":"..."}.',
        'title: short noun phrase (<= 10 words). summary: one or two plain sentences, <= 60 words.',
        'Use only what the lines say; do not invent facts. Write in the language of the lines.',
      ].join(' '),
    },
    { role: 'user', content: `Turns ${group.startSeq}–${group.endSeq}:\n${lines.join('\n')}` },
  ];
}

const parse = (raw: string): { title: string; summary: string } | null => {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as { title?: unknown; summary?: unknown };
    const title = typeof o.title === 'string' ? o.title.trim().slice(0, 80) : '';
    const summary = typeof o.summary === 'string' ? o.summary.trim().slice(0, 400) : '';
    if (!title && !summary) return null;
    return { title, summary };
  } catch { return null; }
};

/** Generate a summary for a group. Throws on failure; the caller maps that
 *  to SummaryState 'failed' without touching membership or the plan. */
export async function generateGroupSummary(group: TurnGroup, turns: TurnRef[], opts: { timeoutMs?: number; model?: string } = {}): Promise<SummaryResult> {
  const key = summaryCacheKey(group, turns, opts.model ?? 'auto');
  const hit = CACHE.get(key);
  if (hit) return hit;
  const r = await backgroundCall(buildSummaryMessages(group, turns), { fast: true, timeoutMs: opts.timeoutMs });
  const parsed = parse(r.text);
  if (!parsed) throw new Error('summary answer was not valid JSON');
  const result: SummaryResult = { ...parsed, model: r.model, hash: summaryContentHash(turns) };
  remember(key, result);
  return result;
}

/** Whether a background summary may overwrite the group's current text.
 *  A manual edit (origin user_manual + non-empty title) is protected. */
export function mayOverwriteSummary(group: TurnGroup): boolean {
  if (group.origin === 'user_manual' && group.title.trim()) return false;
  return group.summaryState !== 'ready' || group.origin !== 'user_manual';
}

/** Apply a summary result to a group, immutably. Marks summaryRev bumped. */
export function applySummary(group: TurnGroup, r: SummaryResult): TurnGroup {
  return {
    ...group,
    title: r.title || group.title,
    summary: r.summary || group.summary,
    summaryState: 'ready' as SummaryState,
    summaryRev: group.summaryRev + 1,
    updatedAt: new Date().toISOString(),
  };
}

/** Mark a group's summary stale (turn content changed / a turn was removed). */
export function markSummaryStale(group: TurnGroup): TurnGroup {
  if (group.summaryState === 'empty') return group;
  return { ...group, summaryState: 'stale', updatedAt: new Date().toISOString() };
}

/** Transition helper for the state machine: empty → pending → ready|failed. */
export function withSummaryState(group: TurnGroup, state: SummaryState): TurnGroup {
  return { ...group, summaryState: state, updatedAt: new Date().toISOString() };
}

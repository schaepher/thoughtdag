import { backgroundCall } from '../background-model';
import type { ContextMessage } from '../api';
import type { GroupPlan, RegroupProposal, TurnGroup, TurnRef } from './types';
import { MAX_GROUP_SIZE, MIN_GROUP_SIZE } from './types';

// Semantic grouping (design doc §4.3, F-06, P1). ONLY ever runs when the user
// explicitly asks: no automatic clustering on append. The model is given the
// minimum context (turn summaries, never full tool results) and returns
// boundaries + optional titles. Everything it proposes is validated here and
// shown as a preview; nothing is written to the active plan until confirmed.

export interface SemanticBoundary {
  startSeq: number;
  endSeq: number;
  title?: string;
  summary?: string;
}

/** Stable content hash of what the model actually reads: turn ids + summaries.
 *  Used as the cache key so an unchanged range never pays for a second call. */
export function semanticInputHash(turns: TurnRef[]): string {
  const parts = [...turns].sort((a, b) => a.seq - b.seq).map((t) => `${t.id}:${t.seq}:${t.summary}`);
  let h = 5381;
  for (const p of parts) for (let i = 0; i < p.length; i++) h = ((h << 5) + h + p.charCodeAt(i)) | 0;
  return String(h >>> 0);
}

/** Validate a proposed boundary list against the turn list. Only contiguous,
 *  non-overlapping, gap-free coverage of the selected range, non-empty groups,
 *  and a size cap are accepted (§4.3). Returns the violations found. */
export function validateBoundaries(boundaries: SemanticBoundary[], turns: TurnRef[]): string[] {
  const errors: string[] = [];
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  if (ordered.length === 0) return ['no turns in range'];
  if (boundaries.length === 0) return ['no boundaries proposed'];
  let expected = ordered[0].seq;
  const last = ordered[ordered.length - 1].seq;
  for (const b of boundaries) {
    if (!Number.isInteger(b.startSeq) || !Number.isInteger(b.endSeq)) { errors.push('boundary is not an integer seq'); continue; }
    if (b.startSeq !== expected) errors.push(`boundary starts at ${b.startSeq}, expected ${expected} (hole or overlap)`);
    if (b.endSeq < b.startSeq) errors.push(`boundary ${b.startSeq}–${b.endSeq} is empty or reversed`);
    const size = b.endSeq - b.startSeq + 1;
    if (size > MAX_GROUP_SIZE) errors.push(`boundary ${b.startSeq}–${b.endSeq} has ${size} turns (max ${MAX_GROUP_SIZE})`);
    if (size < MIN_GROUP_SIZE) errors.push(`boundary ${b.startSeq}–${b.endSeq} is below the minimum size`);
    expected = b.endSeq + 1;
  }
  if (expected - 1 !== last) errors.push(`proposed coverage ends at ${expected - 1}, range ends at ${last}`);
  return errors;
}

/** Build the smallest prompt that can produce boundaries: one line per turn,
 *  its summary only — no response body, no tool result. */
export function buildSemanticMessages(turns: TurnRef[]): ContextMessage[] {
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  const lines = ordered.map((t) => `${t.seq}. ${t.summary || '(untitled)'}`);
  return [
    {
      role: 'system',
      content: [
        'You partition a conversation into contiguous topic groups.',
        'Return STRICT JSON only: {"groups":[{"startSeq":N,"endSeq":M,"title":"...","summary":"..."}]}.',
        'Rules: groups must cover every seq exactly once, in order, with no gaps or overlaps;',
        'each group is non-empty and at most 100 turns; use short titles (<= 12 words) and one-sentence summaries.',
        'Prefer natural topic boundaries over equal sizes. Do not invent facts not present in the lines.',
      ].join(' '),
    },
    { role: 'user', content: `Turns:\n${lines.join('\n')}` },
  ];
}

const parseJson = (raw: string): unknown => {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
};

/** Ask the model for a semantic partition of `turns` (an explicitly selected
 *  contiguous range). Returns raw boundaries; the caller validates + previews. */
export async function requestSemanticBoundaries(turns: TurnRef[], opts: { timeoutMs?: number } = {}): Promise<{ boundaries: SemanticBoundary[]; model: string }> {
  const r = await backgroundCall(buildSemanticMessages(turns), { fast: true, timeoutMs: opts.timeoutMs });
  const parsed = parseJson(r.text) as { groups?: unknown } | null;
  const raw = Array.isArray(parsed?.groups) ? parsed!.groups as Record<string, unknown>[] : [];
  const boundaries: SemanticBoundary[] = raw.map((g) => ({
    startSeq: Number(g.startSeq),
    endSeq: Number(g.endSeq),
    title: typeof g.title === 'string' ? g.title.trim().slice(0, 80) : undefined,
    summary: typeof g.summary === 'string' ? g.summary.trim().slice(0, 240) : undefined,
  }));
  return { boundaries, model: r.model };
}

/** Turn validated boundaries into a previewable proposal (never applied here).
 *  Mirrors the fixed regroup path: a new revision, old groups retired. */
export function proposalFromBoundaries(plan: GroupPlan, turns: TurnRef[], boundaries: SemanticBoundary[], model: string): RegroupProposal {
  const errors = validateBoundaries(boundaries, turns);
  if (errors.length) throw new Error(`invalid semantic boundaries: ${errors[0]}`);
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(ordered.map((t) => [t.seq, t]));
  let nextNo = plan.nextGroupNo;
  const ts = new Date().toISOString();
  const groups: TurnGroup[] = boundaries.map((b) => {
    nextNo += 1;
    const first = bySeq.get(b.startSeq)!;
    const last = bySeq.get(b.endSeq)!;
    return {
      id: `grp-${plan.sessionId}-${nextNo}`,
      sessionId: plan.sessionId,
      planRevision: plan.revision + 1,
      startTurnId: first.id,
      endTurnId: last.id,
      startSeq: b.startSeq,
      endSeq: b.endSeq,
      turnCount: b.endSeq - b.startSeq + 1,
      title: b.title ?? '',
      summary: b.summary ?? '',
      summaryState: b.summary ? 'ready' : 'empty',
      summaryRev: 0,
      groupType: 'semantic',
      state: 'sealed', // a confirmed proposal is a stable snapshot
      origin: 'ai_suggested',
      createdAt: ts,
      updatedAt: ts,
    };
  });
  return {
    id: `proposal-${plan.sessionId}-${plan.revision}-${Date.now()}`,
    model,
    sessionId: plan.sessionId,
    baseRevision: plan.revision,
    groupSize: plan.groupSize,
    groups,
    replaces: plan.groups.map((g) => g.id),
    createdAt: ts,
  };
}

/** Human-readable impact line for the preview dialog: how many groups are
 *  replaced and how many model calls this preview cost (always 1 here). */
export function describeProposal(plan: GroupPlan, proposal: RegroupProposal): { replaces: number; creates: number; modelCalls: number } {
  return { replaces: plan.groups.length, creates: proposal.groups.length, modelCalls: 1 };
}

/** Manual split/merge also produce a proposal (no model call). Merge only
 *  adjacent groups — non-contiguous merges are forbidden by design. */
export function proposalFromManualRanges(plan: GroupPlan, turns: TurnRef[], ranges: SemanticBoundary[]): RegroupProposal {
  return proposalFromBoundaries(plan, turns, ranges, 'manual');
}

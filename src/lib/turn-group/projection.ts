import type { ThoughtNode } from '../../types';
import type { TurnRef, TurnGroup, GroupPlan, TurnStatus, TurnOutline, GroupCard } from './types';

// Projection: the canvas graph is the session's native history. This module
// maps Q&A nodes into the grouping model (Turn refs) and derives the list
// DTOs (GroupCard / TurnOutline). Nothing here parses Markdown, code
// highlighting, diffs or tool results: summaries are plain text and the
// detail (Items) are read only when a turn is opened (L2).

/** A node participates in grouping when it is a Q&A turn: not a frame,
 *  not a content/material node, not an evaluator-only or paradigm artifact. */
const CONTENT_KINDS = new Set(['note', 'file', 'link']);

export function isTurnNode(n: ThoughtNode): boolean {
  const k = n.data.stepKind;
  if (k === 'frame' || k === 'handoff' || k === 'handover' || (k && CONTENT_KINDS.has(k))) return false;
  if (n.data.isEvaluator) return false;
  // A subagent's run is a side branch of its launch turn, not a turn of the
  // conversation: grouping neither counts nor hides it.
  if (n.data.importSource?.subagent) return false;
  // a human/step turn carries a question or response; an empty ask node
  // (awaiting input) is not yet a committed turn
  if (!n.data.question && !n.data.response && !n.data.isLoading) return false;
  return true;
}

/** Stable session key for a node: the imported runner session when present,
 *  else the canvas project id (passed in). */
export function sessionIdOf(n: ThoughtNode, fallback: string): string {
  return n.data.importSource?.sessionId ?? fallback;
}

const nodeStatus = (n: ThoughtNode): TurnStatus => {
  if (n.data.isLoading || n.data.restreaming) return 'running';
  if (n.data.generationFailed) return 'failed';
  return 'completed';
};

/** Plain-text one-line summary for L1: a stored summary, else the question's
 *  first line clipped. Never the full response body. */
export function turnSummary(n: ThoughtNode): string {
  const s = n.data.summaries?.[n.data.responseIndex] ?? n.data.summary;
  const raw = (s || n.data.question || '').replace(/\s+/g, ' ').trim();
  return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
}

/** A turn is forkable only in a settled terminal state; a running turn is
 *  never forkable (design §6.4, conservative mapping). */
export function isForkable(n: ThoughtNode): boolean {
  return nodeStatus(n) === 'completed' && !n.data.isLoading;
}

/** Build the ordered TurnRef list for one session from its Q&A nodes.
 *  Order = node creation order (the native history order the canvas holds). */
export function collectTurns(nodes: ThoughtNode[], sessionId: string, fallbackSession: string): TurnRef[] {
  const mine = nodes.filter((n) => isTurnNode(n) && sessionIdOf(n, fallbackSession) === sessionId);
  return mine.map((n, i) => ({
    id: n.id,
    sessionId,
    threadId: n.data.importSource?.sessionId,
    turnId: n.data.importSource?.itemIds?.[0],
    seq: i + 1,
    status: nodeStatus(n),
    forkable: isForkable(n),
    summary: turnSummary(n),
    itemCount: countItems(n),
    createdAt: n.data.createdAt ?? n.data.askedAt,
  }));
}

/** A mirrored canvas groups the session it was imported from; a native
 *  canvas groups its own unmirrored turns under the local session. */
export function groupingSessionId(sourceSession?: { sessionId?: string }): string {
  return sourceSession?.sessionId ?? 'canvas';
}

export function collectCanvasTurns(nodes: ThoughtNode[], sourceSession?: { sessionId?: string }): TurnRef[] {
  return collectTurns(nodes, groupingSessionId(sourceSession), 'canvas');
}

/** The number of Items a turn carries (user message + answer + tool calls),
 *  computed from metadata only — no body is read. */
export function countItems(n: ThoughtNode): number {
  let c = 0;
  if (n.data.question) c++;
  if (n.data.response) c++;
  c += n.data.attachments?.length ?? 0;
  return c;
}

/** GroupCard DTO (list level): no turns, no items. Title falls back to the
 *  turn range until a semantic summary exists. */
export function toGroupCard(g: TurnGroup): GroupCard {
  const range = `Turn ${g.startSeq}–${g.endSeq}`;
  const title = g.title.trim() || `第 ${g.startSeq}–${g.endSeq} 轮`;
  return {
    id: g.id,
    sessionId: g.sessionId,
    planRevision: g.planRevision,
    startSeq: g.startSeq,
    endSeq: g.endSeq,
    turnCount: g.turnCount,
    title,
    rangeLabel: `${range} · ${g.turnCount} Turns`,
    summary: g.summary,
    summaryState: g.summaryState,
    groupType: g.groupType,
    state: g.state,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}

/** TurnOutline DTO (L1): one row per turn, no Items, no full body. */
export function toTurnOutline(t: TurnRef, forkCount = 0): TurnOutline {
  return {
    id: t.id,
    seq: t.seq,
    summary: t.summary,
    status: t.status,
    itemCount: t.itemCount,
    forkable: t.forkable,
    createdAt: t.createdAt,
    forkCount,
  };
}

/** The turns of a group, in order — the L1 payload. */
export function groupTurns(plan: GroupPlan, turns: TurnRef[], groupId: string): TurnRef[] {
  const g = plan.groups.find((x) => x.id === groupId);
  if (!g) return [];
  return turns.filter((t) => t.seq >= g.startSeq && t.seq <= g.endSeq).sort((a, b) => a.seq - b.seq);
}

/** Status aggregation for a group card: any running → 进行中; any failed →
 *  部分异常; otherwise 已完成. */
export function groupStatus(g: TurnGroup, turns: TurnRef[]): 'running' | 'failed' | 'completed' {
  const members = turns.filter((t) => t.seq >= g.startSeq && t.seq <= g.endSeq);
  if (members.some((t) => t.status === 'running')) return 'running';
  if (members.some((t) => t.status === 'failed')) return 'failed';
  return 'completed';
}

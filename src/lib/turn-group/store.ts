import { get as idbGet, set as idbSet } from 'idb-keyval';
import type { GroupPlan, ForkLink, TurnRef } from './types';
import { emptyPlan, appendTurn, clonePlan, regroup, previewRegroup, applyProposal, validatePlan, clampGroupSize } from './fixed';
import type { RegroupProposal } from './types';

// Turn Group persistence: product metadata only (design doc §5.2). Plans and
// ForkLinks live under one IndexedDB key per canvas project, separate from
// the graph itself — the native history stays the source of truth, and
// turning grouping off never touches it.

const key = (projectId: string) => `thoughtdag:turngroups:${projectId}`;

export interface TurnGroupMeta {
  plans: Record<string, GroupPlan>;
  forkLinks: ForkLink[];
  proposals: Record<string, RegroupProposal>;
}

const emptyMeta = (): TurnGroupMeta => ({ plans: {}, forkLinks: [], proposals: {} });

export async function loadMeta(projectId: string): Promise<TurnGroupMeta> {
  try {
    const raw = await idbGet<TurnGroupMeta>(key(projectId));
    if (!raw || typeof raw !== 'object') return emptyMeta();
    return {
      plans: raw.plans ?? {},
      forkLinks: Array.isArray(raw.forkLinks) ? raw.forkLinks : [],
      proposals: raw.proposals ?? {},
    };
  } catch {
    return emptyMeta();
  }
}

export async function saveMeta(projectId: string, meta: TurnGroupMeta): Promise<void> {
  await idbSet(key(projectId), meta);
}

/** Sync a session's plan against the live turn list: append only new turns
 *  to the OPEN tail (or open a new group), never rewrite sealed groups.
 *  Returns the (possibly updated) plan and whether membership changed. */
export function syncPlan(meta: TurnGroupMeta, sessionId: string, turns: TurnRef[]): { plan: GroupPlan; changed: boolean } {
  let plan = clonePlan(meta.plans[sessionId] ?? emptyPlan(sessionId));
  let changed = false;
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  for (const t of ordered) {
    // only turns past what the plan already covers reach appendTurn
    if (plan.groups.some((g) => t.seq >= g.startSeq && t.seq <= g.endSeq)) continue;
    if (appendTurn(plan, t)) changed = true;
  }
  if (changed) plan = { ...plan, revision: plan.revision + 1 };
  meta.plans[sessionId] = plan;
  return { plan, changed };
}

/** Explicit regroup for a session: preview first, then apply on confirm. */
export function buildRegroupProposal(meta: TurnGroupMeta, sessionId: string, turns: TurnRef[], size: number): RegroupProposal {
  const plan = meta.plans[sessionId] ?? emptyPlan(sessionId, clampGroupSize(size));
  const p = previewRegroup(plan, turns, size);
  meta.proposals[p.id] = p;
  return p;
}

export function commitRegroupProposal(meta: TurnGroupMeta, proposalId: string, turns: TurnRef[]): { ok: true; plan: GroupPlan } | { ok: false; reason: string } {
  const proposal = meta.proposals[proposalId];
  if (!proposal) return { ok: false, reason: 'proposal_not_found' };
  const plan = meta.plans[proposal.sessionId] ?? emptyPlan(proposal.sessionId, proposal.groupSize);
  const res = applyProposal(plan, proposal);
  if (!res.ok) return { ok: false, reason: res.reason };
  const errors = validatePlan(res.plan, turns);
  if (errors.length) return { ok: false, reason: `invalid: ${errors[0]}` };
  meta.plans[proposal.sessionId] = res.plan;
  delete meta.proposals[proposalId];
  return { ok: true, plan: res.plan };
}

/** Recompute a session's plan from scratch after an upstream change landed
 *  in a sealed group (explicit rebuild, §4.5). */
export function rebuildPlan(meta: TurnGroupMeta, sessionId: string, turns: TurnRef[], size?: number): GroupPlan {
  const prev = meta.plans[sessionId];
  const plan = regroup(prev ?? emptyPlan(sessionId, size ?? 20), turns, size ?? prev?.groupSize ?? 20);
  meta.plans[sessionId] = plan;
  return plan;
}

export function recordForkLink(meta: TurnGroupMeta, link: ForkLink): void {
  const i = meta.forkLinks.findIndex((l) => l.idempotencyKey === link.idempotencyKey);
  if (i >= 0) meta.forkLinks[i] = link;
  else meta.forkLinks.push(link);
}

/** Fork links anchored on a given turn — used for group badges and the
 *  per-turn branch line. Anchors are Turn IDs, never Group IDs. */
export function forksOfTurn(meta: TurnGroupMeta, turnId: string): ForkLink[] {
  return meta.forkLinks.filter((l) => l.sourceTurnId === turnId && l.status !== 'failed');
}

export function forksInGroup(meta: TurnGroupMeta, turnIds: string[]): ForkLink[] {
  const set = new Set(turnIds);
  return meta.forkLinks.filter((l) => set.has(l.sourceTurnId) && l.status !== 'failed');
}

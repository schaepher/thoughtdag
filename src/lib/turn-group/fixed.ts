import {
  type GroupPlan, type TurnGroup, type TurnRef, type RegroupProposal,
  DEFAULT_GROUP_SIZE, MIN_GROUP_SIZE, MAX_GROUP_SIZE,
} from './types';

// Fixed grouping: the only default strategy (design doc §4.1). A session
// snapshots its groupSize; a group starts OPEN and takes appended turns
// until it reaches N, then SEALED and the next turn opens a new group.
// Only the OPEN tail's membership may change automatically; every other
// boundary is immutable outside an explicit, previewed regroup.

const nowIso = () => new Date().toISOString();

export function clampGroupSize(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_GROUP_SIZE;
  return Math.min(MAX_GROUP_SIZE, Math.max(MIN_GROUP_SIZE, Math.round(n)));
}

export function emptyPlan(sessionId: string, groupSize: number = DEFAULT_GROUP_SIZE): GroupPlan {
  return {
    sessionId,
    revision: 0,
    groupSize: clampGroupSize(groupSize),
    groups: [],
    retired: [],
    lastSeq: 0,
    nextGroupNo: 0,
  };
}

/** Deep-enough copy so callers holding a stored plan (React state) never
 *  see it mutated in place by appendTurn. */
export function clonePlan(plan: GroupPlan): GroupPlan {
  return {
    ...plan,
    groups: plan.groups.map((g) => ({ ...g })),
    retired: plan.retired.map((g) => ({ ...g })),
  };
}

function newGroup(plan: GroupPlan, turn: TurnRef, groupType: TurnGroup['groupType'], origin: TurnGroup['origin']): TurnGroup {
  plan.nextGroupNo += 1;
  const ts = nowIso();
  return {
    id: `grp-${plan.sessionId}-${plan.nextGroupNo}`,
    sessionId: plan.sessionId,
    planRevision: plan.revision,
    startTurnId: turn.id,
    endTurnId: turn.id,
    startSeq: turn.seq,
    endSeq: turn.seq,
    turnCount: 1,
    title: '',
    summary: '',
    summaryState: 'empty',
    summaryRev: 0,
    groupType,
    state: 'open',
    origin,
    createdAt: ts,
    updatedAt: ts,
  };
}

function sealIfFull(plan: GroupPlan, g: TurnGroup): void {
  if (g.turnCount >= plan.groupSize) g.state = 'sealed';
}

/** The active OPEN FIXED tail, when it is the session's last group. */
export function openTail(plan: GroupPlan): TurnGroup | undefined {
  const last = plan.groups[plan.groups.length - 1];
  return last && last.state === 'open' && last.groupType === 'fixed' ? last : undefined;
}

/** Append one committed turn. Only the OPEN tail may change; anything else
 *  opens a new group. Idempotent per Turn.ID: a repeated delivery never
 *  double-counts or creates a second group. Returns whether membership
 *  changed (the caller bumps revision / persists). */
export function appendTurn(plan: GroupPlan, turn: TurnRef): boolean {
  if (plan.groups.some((g) => g.startTurnId === turn.id || g.endTurnId === turn.id)) return false;
  const inGroup = plan.groups.some((g) => turn.seq >= g.startSeq && turn.seq <= g.endSeq);
  if (inGroup) return false;
  const tail = openTail(plan);
  if (tail) {
    if (turn.seq <= tail.endSeq) return false; // out-of-order delivery: repair path, not append
    tail.endTurnId = turn.id;
    tail.endSeq = turn.seq;
    tail.turnCount = tail.endSeq - tail.startSeq + 1;
    tail.updatedAt = nowIso();
    sealIfFull(plan, tail);
  } else {
    const g = newGroup(plan, turn, 'fixed', 'auto_fixed');
    sealIfFull(plan, g);
    plan.groups.push(g);
  }
  plan.lastSeq = Math.max(plan.lastSeq, turn.seq);
  return true;
}

/** Invariants I1: within one active plan, every group belongs to the
 *  session, members are contiguous in native order, no overlap, no hole,
 *  TurnCount == EndSeq - StartSeq + 1. Returns the list of violations. */
export function validatePlan(plan: GroupPlan, turns: TurnRef[]): string[] {
  const errors: string[] = [];
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  let expectedSeq = 1;
  for (let i = 0; i < plan.groups.length; i++) {
    const g = plan.groups[i];
    if (g.sessionId !== plan.sessionId) errors.push(`${g.id}: belongs to another session`);
    if (g.turnCount !== g.endSeq - g.startSeq + 1) errors.push(`${g.id}: TurnCount ${g.turnCount} != ${g.endSeq - g.startSeq + 1}`);
    if (g.startSeq !== expectedSeq) errors.push(`${g.id}: starts at ${g.startSeq}, expected ${expectedSeq} (hole or overlap)`);
    if (g.endSeq < g.startSeq) errors.push(`${g.id}: endSeq < startSeq`);
    // member ids must resolve to real turns at the claimed seq
    const first = ordered.find((t) => t.seq === g.startSeq);
    const last = ordered.find((t) => t.seq === g.endSeq);
    if (!first || first.id !== g.startTurnId) errors.push(`${g.id}: startTurnId does not match seq ${g.startSeq}`);
    if (!last || last.id !== g.endTurnId) errors.push(`${g.id}: endTurnId does not match seq ${g.endSeq}`);
    if (i < plan.groups.length - 1 && g.state === 'open') errors.push(`${g.id}: non-tail group is still OPEN`);
    expectedSeq = g.endSeq + 1;
  }
  if (ordered.length > 0) {
    const lastTurnSeq = ordered[ordered.length - 1].seq;
    if (plan.lastSeq !== lastTurnSeq) errors.push(`plan.lastSeq ${plan.lastSeq} != last turn seq ${lastTurnSeq}`);
    if (expectedSeq - 1 !== lastTurnSeq) errors.push(`groups cover 1..${expectedSeq - 1}, turns end at ${lastTurnSeq}`);
  } else if (plan.groups.length > 0) {
    errors.push('empty session has groups');
  }
  return errors;
}

/** Explicit regroup: apply a new groupSize to the EXISTING history. Produces
 *  a new revision; old groups are retired (IDs never reused); the covered
 *  groups are SEALED immediately so a confirmed boundary is a stable
 *  snapshot rather than something the next turn rewrites. Fork anchors are
 *  unaffected — they point at Turn IDs, not groups. */
export function regroup(plan: GroupPlan, turns: TurnRef[], newSize: number): GroupPlan {
  const size = clampGroupSize(newSize);
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  const next: GroupPlan = {
    sessionId: plan.sessionId,
    revision: plan.revision + 1,
    groupSize: size,
    groups: [],
    retired: [
      ...plan.retired.map((g) => ({ ...g, state: 'retired' as const })),
      ...plan.groups.map((g) => ({ ...g, state: 'retired' as const })),
    ],
    lastSeq: ordered.length ? ordered[ordered.length - 1].seq : 0,
    nextGroupNo: plan.nextGroupNo,
  };
  const ts = nowIso();
  for (let i = 0; i < ordered.length; i += size) {
    const chunk = ordered.slice(i, i + size);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    next.nextGroupNo += 1;
    const g: TurnGroup = {
      id: `grp-${next.sessionId}-${next.nextGroupNo}`,
      sessionId: next.sessionId,
      planRevision: next.revision,
      startTurnId: first.id,
      endTurnId: last.id,
      startSeq: first.seq,
      endSeq: last.seq,
      turnCount: chunk.length,
      title: '',
      summary: '',
      summaryState: 'empty',
      summaryRev: 0,
      groupType: 'fixed',
      state: 'sealed', // a confirmed regroup is a stable snapshot
      origin: 'user_manual',
      createdAt: ts,
      updatedAt: ts,
    };
    next.groups.push(g);
  }
  // the last group of a regroup stays SEALED too; the NEXT appended turn
  // opens a fresh OPEN tail (no existing group is reopened)
  next.needsRebuild = false;
  return next;
}

/** Preview a regroup without writing anything to the active plan (§6.2). */
export function previewRegroup(plan: GroupPlan, turns: TurnRef[], newSize: number): RegroupProposal {
  const proposed = regroup(plan, turns, newSize);
  return {
    id: `proposal-${plan.sessionId}-${plan.revision}-${Date.now()}`,
    sessionId: plan.sessionId,
    baseRevision: plan.revision,
    groupSize: proposed.groupSize,
    groups: proposed.groups,
    replaces: plan.groups.map((g) => g.id),
    createdAt: nowIso(),
  };
}

/** Apply a proposal only when the base revision still matches; otherwise
 *  the caller must re-preview (version conflict, §4.4). */
export function applyProposal(plan: GroupPlan, proposal: RegroupProposal): { ok: true; plan: GroupPlan } | { ok: false; reason: 'stale_revision' } {
  if (proposal.baseRevision !== plan.revision) return { ok: false, reason: 'stale_revision' };
  const next: GroupPlan = {
    sessionId: plan.sessionId,
    revision: plan.revision + 1,
    groupSize: proposal.groupSize,
    groups: proposal.groups.map((g) => ({ ...g, planRevision: plan.revision + 1 })),
    retired: [
      ...plan.retired.map((g) => ({ ...g, state: 'retired' as const })),
      ...plan.groups.map((g) => ({ ...g, state: 'retired' as const })),
    ],
    lastSeq: plan.lastSeq,
    nextGroupNo: plan.nextGroupNo + proposal.groups.length,
    needsRebuild: false,
  };
  return { ok: true, plan: next };
}

/** The group currently holding a turn, by active plan only. Used for Fork
 *  badges / highlight after a regroup — never persisted on the ForkLink.
 *  Membership is resolved by the turn's seq window when a seq is given,
 *  else by the boundary ids (an interior id needs its seq). */
export function groupOfTurn(plan: GroupPlan, turnId: string, seq?: number): TurnGroup | undefined {
  if (typeof seq === 'number') {
    const bySeq = plan.groups.find((g) => seq >= g.startSeq && seq <= g.endSeq);
    if (bySeq) return bySeq;
  }
  return plan.groups.find((g) => g.startTurnId === turnId || g.endTurnId === turnId);
}

/** Append after a regroup: the last group is SEALED, so the next turn
 *  opens a new OPEN tail and continues with the snapshot size. */
export function ensureOpenTail(plan: GroupPlan): TurnGroup | undefined {
  return openTail(plan);
}

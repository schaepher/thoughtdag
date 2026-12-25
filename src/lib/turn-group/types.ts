// Turn Group — the canvas's first-class navigation structure (design doc
// §2/§5). Session → Turn Group → Turn → Item. Group is a ThoughtDAG display
// layer only: it never rewrites native Turn order, IDs or Items.

export type GroupType = 'fixed' | 'semantic';
export type GroupState = 'open' | 'sealed' | 'retired';
export type SummaryState = 'empty' | 'pending' | 'ready' | 'failed' | 'stale';
export type TurnStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export type ForkStatus = 'pending' | 'ready' | 'failed';

/** One Turn of a Session: a Q&A node projected into the grouping model.
 *  `id` is the stable local Turn.ID (the node id) and never changes. */
export interface TurnRef {
  id: string;
  sessionId: string;
  /** native thread id when the turn came from an imported runner session */
  threadId?: string;
  /** native turn id (first import item id) — never mixed with the local id */
  turnId?: string;
  /** 1-based display order inside the session */
  seq: number;
  status: TurnStatus;
  forkable: boolean;
  summary: string;
  itemCount: number;
  createdAt?: string;
}

export interface TurnGroup {
  id: string;
  sessionId: string;
  planRevision: number;
  startTurnId: string;
  endTurnId: string;
  startSeq: number;
  endSeq: number;
  turnCount: number;
  title: string;
  summary: string;
  summaryState: SummaryState;
  summaryRev: number;
  groupType: GroupType;
  state: GroupState;
  origin: 'auto_fixed' | 'ai_suggested' | 'user_manual';
  createdAt: string;
  updatedAt: string;
}

/** One session's active grouping plan. Explicit regrouping bumps `revision`
 *  and retires old groups; old IDs are never reused. */
export interface GroupPlan {
  sessionId: string;
  revision: number;
  groupSize: number;
  groups: TurnGroup[];
  /** retired groups kept for the rollback window; never returned by the
   *  default read (active groups only) */
  retired: TurnGroup[];
  /** set when an upstream change landed inside a SEALED group: automatic
   *  repair stops and the user must explicitly rebuild */
  needsRebuild?: boolean;
  /** the last seq covered by the plan (for the coverage invariant) */
  lastSeq: number;
  /** monotonic counter for group IDs: retired IDs are never reused */
  nextGroupNo: number;
}

export interface ForkLink {
  id: string;
  sourceSessionId: string;
  /** local Turn.ID — the anchor is a Turn, never a Group */
  sourceTurnId: string;
  targetSessionId: string;
  status: ForkStatus;
  idempotencyKey: string;
  createdAt: string;
  error?: string;
}

/** List DTO for a group card (L0): no turns, no items. */
export interface GroupCard {
  id: string;
  sessionId: string;
  planRevision: number;
  startSeq: number;
  endSeq: number;
  turnCount: number;
  title: string;
  rangeLabel: string;
  summary: string;
  summaryState: SummaryState;
  groupType: GroupType;
  state: GroupState;
  createdAt: string;
  updatedAt: string;
}

/** Lightweight action counts for a group, computed from its turns without loading tool traffic. */
export interface GroupActivityStats {
  toolCount: number;
  /** unique files the group's turns read, edited or wrote */
  fileCount: number;
  /** unique files the group's turns edited or wrote */
  changedFileCount: number;
  subagentCount: number;
}

/** Display-only summary of a non-last group that the canvas shows as one node. */
export interface TurnGroupNodeData {
  groupId: string;
  startSeq: number;
  endSeq: number;
  turnCount: number;
  title: string;
  rangeLabel: string;
  summary: string;
  /** The first turn's one-line summary, shown while no generated summary exists. */
  preview: string;
  status: 'running' | 'failed' | 'completed';
  groupType: GroupType;
  /** what the group's turns did, from their lightweight summaries */
  activity?: GroupActivityStats;
}

/** List DTO for one turn row (L1): no Items, no full body. */
export interface TurnOutline {
  id: string;
  seq: number;
  summary: string;
  status: TurnStatus;
  itemCount: number;
  forkable: boolean;
  createdAt?: string;
  forkCount: number;
}

/** A regroup proposal: previewed, never applied automatically. */
export interface RegroupProposal {
  id: string;
  sessionId: string;
  baseRevision: number;
  groupSize: number;
  groups: TurnGroup[];
  /** groups of the base plan this proposal would replace */
  replaces: string[];
  /** which model produced a semantic proposal (undefined for a fixed regroup) */
  model?: string;
  createdAt: string;
}

export const GROUP_SIZE_PRESETS = [10, 20, 50] as const;
export const DEFAULT_GROUP_SIZE = 20;
export const MIN_GROUP_SIZE = 1;
export const MAX_GROUP_SIZE = 100;

/** Allowed group states for automatic append: only the OPEN FIXED tail. */
export const isOpenFixedTail = (g: TurnGroup): boolean => g.state === 'open' && g.groupType === 'fixed';

import type { ThoughtNode } from '../../types';
import { conclusionOf, footprint, toolFingerprint } from '../turn-insight';
import type { GroupActivityStats, TurnRef, TurnStatus } from './types';

// A read-only view of what one group's turns did. It reads only the
// lightweight fields already on the canvas (question, final answer summary,
// tool summary, file footprint and subagent branch metadata); full tool
// traffic is deliberately left to the per-turn lazy loader.

export interface TurnActivity {
  id: string;
  seq: number;
  question: string;
  outcome: string;
  toolCount: number;
  fileCount: number;
  changedFileCount: number;
  subagentCount: number;
  status: TurnStatus;
}

export interface SubagentActivity {
  id: string;
  agent: string;
  label: string;
  outcome: string;
  parentTurnId: string;
  parentSeq: number;
}

export interface GroupActivity extends GroupActivityStats {
  turnCount: number;
  turns: TurnActivity[];
  subagents: SubagentActivity[];
  /** the last non-empty turn outcome, for a local one-line summary */
  lastOutcome: string;
}

const clean = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

/** The answer's displayed takeaway, else its closing conclusion. */
function outcomeOf(node: ThoughtNode): string {
  const idx = node.data.responseIndex;
  const stored = idx >= 0 ? node.data.summaries?.[idx] : undefined;
  if (clean(stored)) return clean(stored);
  const legacy = clean(node.data.summary);
  if (legacy) return legacy;
  return clean(node.data.response ? conclusionOf(node.data.response) : '');
}

interface GroupScan {
  nodeById: Map<string, ThoughtNode>;
  toolCount: number;
  files: Set<string>;
  changed: Set<string>;
  subagents: SubagentActivity[];
  subagentsByTurn: Map<string, number>;
}

function scanGroup(members: TurnRef[], allNodes: ThoughtNode[]): GroupScan {
  const nodeById = new Map(allNodes.map((n) => [n.id, n]));
  const turnByItem = new Map<string, { id: string; seq: number }>();
  for (const turn of members) {
    const node = nodeById.get(turn.id);
    for (const item of node?.data.importSource?.itemIds ?? []) turnByItem.set(item, { id: turn.id, seq: turn.seq });
  }

  let toolCount = 0;
  const files = new Set<string>();
  const changed = new Set<string>();
  for (const turn of members) {
    const node = nodeById.get(turn.id);
    if (!node) continue;
    for (const mark of toolFingerprint(node.data)) toolCount += mark.count;
    for (const entry of footprint(node.data)) {
      files.add(entry.path);
      if (entry.op === 'write' || entry.op === 'edit') changed.add(entry.path);
    }
  }

  const subagents: SubagentActivity[] = [];
  const subagentsByTurn = new Map<string, number>();
  for (const node of allNodes) {
    const sub = node.data.importSource?.subagent;
    if (!sub) continue;
    const parent = turnByItem.get(sub.of);
    if (!parent) continue;
    subagents.push({
      id: node.id,
      agent: sub.agent,
      label: clean(node.data.question) || node.id,
      outcome: outcomeOf(node),
      parentTurnId: parent.id,
      parentSeq: parent.seq,
    });
    subagentsByTurn.set(parent.id, (subagentsByTurn.get(parent.id) ?? 0) + 1);
  }

  return { nodeById, toolCount, files, changed, subagents, subagentsByTurn };
}

/** Counts for a group node / card; skips per-turn outcome extraction. */
export function groupActivityStats(members: TurnRef[], allNodes: ThoughtNode[]): GroupActivityStats {
  const scan = scanGroup(members, allNodes);
  return {
    toolCount: scan.toolCount,
    fileCount: scan.files.size,
    changedFileCount: scan.changed.size,
    subagentCount: scan.subagents.length,
  };
}

/** The activity view for the group manager: stats plus one row per turn. */
export function buildGroupActivity(members: TurnRef[], allNodes: ThoughtNode[]): GroupActivity {
  const scan = scanGroup(members, allNodes);
  const turns: TurnActivity[] = members.map((turn) => {
    const node = scan.nodeById.get(turn.id);
    const touched = node ? footprint(node.data) : [];
    return {
      id: turn.id,
      seq: turn.seq,
      question: clean(node?.data.question) || turn.summary,
      outcome: node ? outcomeOf(node) : '',
      toolCount: node ? toolFingerprint(node.data).reduce((sum, mark) => sum + mark.count, 0) : 0,
      fileCount: new Set(touched.map((entry) => entry.path)).size,
      changedFileCount: new Set(touched
        .filter((entry) => entry.op === 'write' || entry.op === 'edit')
        .map((entry) => entry.path)).size,
      subagentCount: scan.subagentsByTurn.get(turn.id) ?? 0,
      status: turn.status,
    };
  });
  const lastOutcome = [...turns].reverse().find((turn) => turn.outcome)?.outcome ?? '';
  return {
    toolCount: scan.toolCount,
    fileCount: scan.files.size,
    changedFileCount: scan.changed.size,
    subagentCount: scan.subagents.length,
    turnCount: turns.length,
    turns,
    subagents: scan.subagents,
    lastOutcome,
  };
}

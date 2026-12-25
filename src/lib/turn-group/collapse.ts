import type { ThoughtData, ThoughtEdge, ThoughtNode } from '../../types';
import { LAYOUT_V_GAP } from '../constants';
import { groupStatus, toGroupCard } from './projection';
import { groupActivityStats } from './activity';
import type { GroupPlan, TurnGroup, TurnRef } from './types';

// The canvas projection of a grouping plan: every group except the last is
// represented by one synthetic group node; the last group stays as its
// individual turn nodes. The underlying graph is never rewritten — only the
// rendered graph is collapsed.

export const TURN_GROUP_NODE_PREFIX = 'turn-group:';
export const TURN_GROUP_NODE_WIDTH = 520;
export const TURN_GROUP_NODE_HEIGHT = 144;

export const isTurnGroupNodeId = (id: string): boolean => id.startsWith(TURN_GROUP_NODE_PREFIX);

export interface CollapsedTurnGraph {
  nodes: ThoughtNode[];
  edges: ThoughtEdge[];
  hiddenTurnIds: Set<string>;
  /** turn node id → synthetic group node id */
  turnToGroupNode: Map<string, string>;
  groupNodes: Map<string, ThoughtNode>;
  /** synthetic group node id → group id */
  groupIdByNodeId: Map<string, string>;
}

export function identityTurnGraph(nodes: ThoughtNode[], edges: ThoughtEdge[]): CollapsedTurnGraph {
  return {
    nodes,
    edges,
    hiddenTurnIds: new Set(),
    turnToGroupNode: new Map(),
    groupNodes: new Map(),
    groupIdByNodeId: new Map(),
  };
}

function groupNodeData(g: TurnGroup, turns: TurnRef[], members: TurnRef[], nodes: ThoughtNode[]): ThoughtData {
  const card = toGroupCard(g);
  return {
    question: '',
    response: '',
    responses: [],
    responseIndex: 0,
    isCollapsed: true,
    isEditing: false,
    isEditingResponse: false,
    isLoading: false,
    tokenCount: 0,
    highlights: [],
    highlightMode: 'tag',
    attachments: [],
    excludedAttachmentIds: [],
    includedAttachmentIds: [],
    roleMode: 'inherit',
    isRoot: false,
    isBranch: false,
    turnGroup: {
      groupId: g.id,
      startSeq: g.startSeq,
      endSeq: g.endSeq,
      turnCount: g.turnCount,
      title: card.title,
      rangeLabel: card.rangeLabel,
      summary: card.summary,
      preview: members[0]?.summary ?? '',
      status: groupStatus(g, turns),
      groupType: g.groupType,
      activity: groupActivityStats(members, nodes),
    },
  };
}

export function collapseTurnGroups(
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
  plan: GroupPlan,
  turns: TurnRef[],
  expandedGroupIds?: ReadonlySet<string>,
): CollapsedTurnGraph {
  const collapsed = plan.groups.slice(0, -1).filter((g) => !expandedGroupIds?.has(g.id));
  const emptyResult = identityTurnGraph(nodes, edges);
  if (collapsed.length === 0 || turns.length === 0) return emptyResult;

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodeIndex = new Map(nodes.map((n, i) => [n.id, i]));
  const hiddenTurnIds = new Set<string>();
  const turnToGroupNode = new Map<string, string>();
  const groupNodes = new Map<string, ThoughtNode>();
  const groupIdByNodeId = new Map<string, string>();
  const insertBefore = new Map<number, ThoughtNode[]>();

  for (const g of collapsed) {
    const members = turns.filter((t) => t.seq >= g.startSeq && t.seq <= g.endSeq);
    const memberNodes = members
      .map((t) => nodeById.get(t.id))
      .filter((n): n is ThoughtNode => !!n);
    if (memberNodes.length === 0) continue;

    const groupNodeId = `${TURN_GROUP_NODE_PREFIX}${g.id}`;
    const anchor = memberNodes[memberNodes.length - 1];
    const groupNode: ThoughtNode = {
      id: groupNodeId,
      type: 'thought',
      position: { ...anchor.position },
      width: TURN_GROUP_NODE_WIDTH,
      height: TURN_GROUP_NODE_HEIGHT,
      data: groupNodeData(g, turns, members, nodes),
      draggable: false,
      selectable: false,
      connectable: false,
      deletable: false,
    };
    groupNodes.set(groupNodeId, groupNode);
    groupIdByNodeId.set(groupNodeId, g.id);
    for (const turn of members) {
      hiddenTurnIds.add(turn.id);
      turnToGroupNode.set(turn.id, groupNodeId);
    }
    const firstIndex = Math.min(...memberNodes.map((n) => nodeIndex.get(n.id) ?? Number.POSITIVE_INFINITY));
    if (Number.isFinite(firstIndex)) {
      insertBefore.set(firstIndex, [...(insertBefore.get(firstIndex) ?? []), groupNode]);
    }
  }

  if (groupNodes.size === 0) return emptyResult;

  const outNodes: ThoughtNode[] = [];
  nodes.forEach((node, index) => {
    const inserted = insertBefore.get(index);
    if (inserted) outNodes.push(...inserted);
    if (!hiddenTurnIds.has(node.id)) outNodes.push(node);
  });

  const outEdges: ThoughtEdge[] = [];
  for (const edge of edges) {
    const source = turnToGroupNode.get(edge.source) ?? edge.source;
    const target = turnToGroupNode.get(edge.target) ?? edge.target;
    if (source === target && (source !== edge.source || target !== edge.target)) continue;
    if (source === edge.source && target === edge.target) {
      outEdges.push(edge);
    } else {
      outEdges.push({ ...edge, source, target });
    }
  }

  return { nodes: outNodes, edges: outEdges, hiddenTurnIds, turnToGroupNode, groupNodes, groupIdByNodeId };
}

/**
 * The last group stays as individual turn nodes, but an imported long chain
 * may have been folded into a new column at the tail. Those tail nodes land
 * above the chain instead of below it. When the group is one simple
 * structural chain, return the positions needed to continue it downward in
 * the first node's column. A branched or non-chain group is left untouched.
 */
export function straightenLastGroup(
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
  plan: GroupPlan,
  turns: TurnRef[],
): Map<string, { x: number; y: number }> | null {
  const lastGroup = plan.groups[plan.groups.length - 1];
  if (!lastGroup) return null;

  const members = turns.filter((t) => t.seq >= lastGroup.startSeq && t.seq <= lastGroup.endSeq);
  if (members.length < 2) return null;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const memberNodes = members.map((t) => nodeById.get(t.id));
  if (memberNodes.some((n) => !n)) return null;
  const chain = memberNodes as ThoughtNode[];
  const memberIds = new Set(chain.map((n) => n.id));

  // Only an unbranched sequential path may be straightened; cross-link and
  // watch edges do not make the turn chain a branch.
  const structural = edges.filter((e) => !e.data?.isCrossLink && !e.data?.isWatch
    && memberIds.has(e.source) && memberIds.has(e.target));
  if (structural.length !== chain.length - 1) return null;
  const pairs = new Set(structural.map((e) => `${e.source}\u0000${e.target}`));
  for (let i = 0; i < chain.length - 1; i++) {
    if (!pairs.has(`${chain[i].id}\u0000${chain[i + 1].id}`)) return null;
  }

  const first = chain[0];
  let prefixEnd = 1;
  while (prefixEnd < chain.length
    && chain[prefixEnd].position.x === first.position.x
    && chain[prefixEnd].position.y > chain[prefixEnd - 1].position.y) {
    prefixEnd++;
  }
  if (prefixEnd === chain.length) return null;

  const diffs: number[] = [];
  let maxHeight = 0;
  for (let i = 0; i < chain.length; i++) {
    if (i > 0 && chain[i].position.x === chain[i - 1].position.x) {
      const dy = chain[i].position.y - chain[i - 1].position.y;
      if (dy > 0) diffs.push(dy);
    }
    maxHeight = Math.max(maxHeight, chain[i].measured?.height ?? 0);
  }
  if (diffs.length === 0) return null;
  const step = Math.max(Math.max(...diffs), maxHeight + LAYOUT_V_GAP);
  const lastPrefixY = chain[prefixEnd - 1].position.y;

  const moves = new Map<string, { x: number; y: number }>();
  for (let i = prefixEnd; i < chain.length; i++) {
    const next = { x: first.position.x, y: lastPrefixY + (i - prefixEnd + 1) * step };
    const current = chain[i].position;
    if (current.x !== next.x || current.y !== next.y) moves.set(chain[i].id, next);
  }
  return moves.size > 0 ? moves : null;
}

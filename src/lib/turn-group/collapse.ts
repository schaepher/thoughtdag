import type { ThoughtData, ThoughtEdge, ThoughtNode } from '../../types';
import { groupStatus, toGroupCard } from './projection';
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

function groupNodeData(g: TurnGroup, turns: TurnRef[], members: TurnRef[]): ThoughtData {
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
    },
  };
}

export function collapseTurnGroups(
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
  plan: GroupPlan,
  turns: TurnRef[],
): CollapsedTurnGraph {
  const collapsed = plan.groups.slice(0, -1);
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
      data: groupNodeData(g, turns, members),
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

import type { ThoughtNode } from '../types';

// Which node a canvas should land on when it opens: a running turn first,
// else the node with the latest visible activity. Content nodes never open
// the detail panel, so they are not candidates.
const isContentNode = (node: ThoughtNode): boolean =>
  ['note', 'file', 'link', 'frame'].includes(node.data.stepKind ?? '');

export const isRunningNode = (node: ThoughtNode): boolean =>
  !!node.data.isLoading
  || !!node.data.pendingApprovals?.length
  || !!node.data.agentTrace?.some((entry) => entry.status === 'running');

/** The most recent activity stamp a node carries, in ISO form. */
export function lastActivityAt(node: ThoughtNode): string {
  return [
    node.data.lastGeneratedAt,
    node.data.askedAt,
    node.data.createdAt,
    ...(node.data.editedAts ?? []),
    ...(node.data.agentTrace ?? []).map((entry) => entry.startedAt),
  ].filter((at): at is string => !!at).sort().pop() ?? '';
}

export function pickActiveNode(nodes: ThoughtNode[]): ThoughtNode | null {
  const work = nodes.filter((node) => !node.data.archived && !isContentNode(node));
  const running = work
    .filter(isRunningNode)
    .sort((a, b) => lastActivityAt(b).localeCompare(lastActivityAt(a)));
  if (running.length > 0) return running[0];
  let best: ThoughtNode | null = null;
  let bestAt = '';
  for (const node of work) {
    const at = lastActivityAt(node);
    if (at && at > bestAt) { best = node; bestAt = at; }
  }
  return best;
}

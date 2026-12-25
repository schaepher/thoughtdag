import type { ThoughtNode, ThoughtEdge } from '../types';
import { getDescendantIds } from './graph';
import { COLLAPSED_LAYOUT_HEIGHT, LAYOUT_COL_WIDTH, LAYOUT_H_GAP, LAYOUT_V_GAP } from './constants';

// Estimated rendered height of a node — fallback when React Flow hasn't
// measured the DOM yet (fresh nodes) and for collapse shifting. Every
// variable region of the card is height-capped in CSS (question scrolls at
// 180px, the answer at 400px), so the estimate caps each part the same way
// — an uncapped formula here would keep spreading nodes for content the
// card no longer grows for.
export function estimateNodeHeight(node: ThoughtNode): number {
  if (node.data.isCollapsed) return COLLAPSED_LAYOUT_HEIGHT;
  // Calibrated against measured DOM heights (2026-08): CJK markdown renders
  // ~1px per char at card width before the 400px CSS cap, chrome (header +
  // takeaway line + follow-up input + paddings) runs ~215px, and each
  // highlight row adds its own line. Under-estimating here is what made
  // map-mode relayout overlap once zoomed back in.
  const questionH = Math.min(180, 40 + (node.data.question || '').length / 1.2);
  const responseH = Math.min(400, (node.data.response || '').length / 1.05);
  const highlightsH = (node.data.highlights?.length ?? 0) * 26;
  // tool fingerprints + composition bar render an extra header row on
  // imported turns — un-counted, tool-heavy codex cards overlapped
  const insightH = (node.data.attachments?.length ?? 0) > 0 ? 30 : 0;
  const estimated = 215 + questionH + responseH + highlightsH + insightH;
  return Math.max(260, Math.min(930, estimated));
}

// Height used for layout: the larger of the measured DOM height (React
// Flow's ResizeObserver writes `measured` back through onNodesChange) and
// the estimate. The max matters: while zoomed out, semantic zoom renders
// small thumbnail cards, so `measured` under-reports the full-size height —
// laying out with it would overlap once the user zooms back in. Slightly
// generous spacing beats overlapping cards.
export function nodeHeight(node: ThoughtNode): number {
  return Math.max(node.measured?.height ?? 0, estimateNodeHeight(node));
}

/**
 * Column-Tree layout with collision resolution.
 *
 * Pass 1 — Column assignment:
 *   - Each continuation chain (first non-branch child) inherits the parent's column.
 *   - Additional children (explore / duplicate / distill / regenerate siblings)
 *     are assigned to the next available column to the right.
 *   - Multiple roots each get their own column group.
 *
 * Pass 2 — Vertical positioning:
 *   - Within a column, nodes are placed top-to-bottom in chain order.
 *   - A branch child's y aligns with (or slightly below) its parent's y.
 *
 * Pass 3 — Collision detection & nudge:
 *   - Sort all nodes by y, then by column.
 *   - Any overlap (bbox intersection + padding) pushes the lower node down.
 *   - Iterates until stable (max 5 passes).
 */
/** Legacy mirrors (imported before importer notes became annotations)
 *  wired notes INTO the chain — prev→note→turn — which severs the chain
 *  for layout and no relayout can fix it. Heal the wiring: incoming
 *  edges of a provenance-stamped note re-aim at the turn it annotates,
 *  the note keeps only its outgoing annotation edge. Idempotent; user
 *  notes (no provenance) are untouched. */
export function healLegacyNoteEdges(nodes: ThoughtNode[], edges: ThoughtEdge[]): ThoughtEdge[] {
  const legacy = nodes.filter((n) => n.data.stepKind === 'note' && n.data.importSource
    && edges.some((e) => e.target === n.id));
  if (legacy.length === 0) return edges;
  let out = [...edges];
  for (const note of legacy) {
    const incoming = out.filter((e) => e.target === note.id);
    const onward = out.find((e) => e.source === note.id);
    out = out.filter((e) => e.target !== note.id);
    if (!onward) continue;
    for (const inc of incoming) {
      if (!out.some((e) => e.source === inc.source && e.target === onward.target)) {
        out.push({ ...inc, target: onward.target });
      }
    }
  }
  return out;
}

/** Import annotations (compaction markers) are notes wired as cross-links.
 *  Old canvases wired them into the chain and could accumulate duplicates on
 *  every refresh. Heal the wiring, mark the note edges as annotation links,
 *  and drop duplicate cards by session + text + target. Idempotent: a clean
 *  graph is returned unchanged, so only a canvas that actually needed a
 *  repair triggers a one-time relayout on load. */
export function cleanupImportAnnotations(
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
): { nodes: ThoughtNode[]; edges: ThoughtEdge[]; changed: boolean } {
  const notes = nodes.filter((n) => n.data.stepKind === 'note' && !!n.data.importSource);
  if (notes.length === 0) return { nodes, edges, changed: false };
  const noteIds = new Set(notes.map((n) => n.id));
  let changed = false;
  interface MutableEdge extends ThoughtEdge { data?: NonNullable<ThoughtEdge['data']> }
  const out: MutableEdge[] = [];
  const targetOf = new Map<string, string>();
  for (const edge of edges) {
    if (noteIds.has(edge.source)) targetOf.set(edge.source, targetOf.get(edge.source) ?? edge.target);
  }
  for (const edge of edges) {
    let next = edge;
    if (noteIds.has(edge.source)) {
      if (!edge.data?.isCrossLink) {
        next = { ...edge, data: { ...(edge.data ?? {}), isCrossLink: true } };
        changed = true;
      }
    }
    if (noteIds.has(edge.target)) {
      const target = targetOf.get(edge.target);
      if (target) {
        const duplicate = out.some((e) => e.source === edge.source && e.target === target && !!e.data?.isCrossLink === !!edge.data?.isCrossLink);
        if (!duplicate) {
          out.push({ ...next, id: edge.id, target });
          changed = true;
        } else {
          changed = true;
        }
        continue;
      }
    }
    out.push(next);
  }
  const seen = new Set<string>();
  const removed = new Set<string>();
  const norm = (q: string) => q.trim().replace(/\s+/g, ' ');
  for (const note of notes) {
    const key = `${note.data.importSource?.sessionId ?? ''}\u0000${norm(note.data.question ?? '')}\u0000${targetOf.get(note.id) ?? ''}`;
    if (seen.has(key)) { removed.add(note.id); changed = true; } else seen.add(key);
  }
  if (!changed) return { nodes, edges, changed: false };
  const nextNodes = removed.size ? nodes.filter((n) => !removed.has(n.id)) : nodes;
  const nextEdges = out.filter((e) => !removed.has(e.source) && !removed.has(e.target));
  return { nodes: nextNodes, edges: nextEdges, changed: true };
}

export function autoLayout(allNodes: ThoughtNode[], allEdges: ThoughtEdge[]): ThoughtNode[] {
  if (allNodes.length === 0) return allNodes;
  // Content nodes (notes / files) are user-arranged material: layout never
  // moves them and their edges don't shape the column tree. A node whose
  // only parent is a content node simply roots its own chain.
  const contentIds = new Set(
    allNodes.filter((n) => ['note', 'file', 'link', 'frame'].includes(n.data.stepKind ?? '')).map((n) => n.id)
  );
  const nodes = allNodes.filter((n) => !contentIds.has(n.id));
  const edges = allEdges.filter((e) => !contentIds.has(e.source) && !contentIds.has(e.target));

  const NODE_WIDTH = LAYOUT_COL_WIDTH;
  const H_GAP = LAYOUT_H_GAP;
  const V_GAP = LAYOUT_V_GAP;
  const V_PAD = 24; // extra vertical padding for collision

  // --- Structural edges (no cross-links) ---
  // Structural edges drive the column tree. Cross-links normally don't —
  // BUT if a node's ONLY incoming edge is a cross-link (user deleted the
  // original edge and re-wired by dragging), that link IS its parent chain:
  // adopt it so the node still stacks below its arrow-parent instead of
  // being treated as a detached root. Watch edges are never adopted.
  const structuralEdges = edges.filter((e) => !e.data?.isCrossLink);
  const subagentIds = new Set(nodes.filter((n) => !!n.data.importSource?.subagent).map((n) => n.id));
  const hasStructuralParent = new Set(structuralEdges.map((e) => e.target));
  for (const e of edges) {
    if (e.data?.isCrossLink && !e.data?.isWatch && !hasStructuralParent.has(e.target)) {
      structuralEdges.push(e);
      hasStructuralParent.add(e.target);
    }
  }
  const targetIds = new Set(structuralEdges.map((e) => e.target));
  const roots = nodes.filter((n) => !targetIds.has(n.id));

  const structuralParents = new Map<string, string[]>();
  for (const e of structuralEdges) {
    const list = structuralParents.get(e.target) || [];
    list.push(e.source);
    structuralParents.set(e.target, list);
  }

  // ── Material anchors ──
  // Layout never moves content nodes, but chains GROWN FROM them must obey
  // the arrow grammar: the child starts BELOW its material, roughly under
  // it — not at the canvas top as a free root. (Fixes questions asked from
  // the reader appearing above their file node.)
  const materialAnchors = new Map<string, { x: number; y: number }>();
  const perMaterialCount = new Map<string, number>();
  for (const root of roots) {
    const mats = allEdges
      .filter((e) => e.target === root.id && !e.data?.isCrossLink && contentIds.has(e.source))
      .map((e) => allNodes.find((n) => n.id === e.source))
      .filter((m): m is ThoughtNode => !!m);
    if (mats.length === 0) continue;
    // The chain starts below the LOWEST material, or it collides with the one
    // that hangs furthest down; it takes that same card's x, so the chain
    // hangs from one document and reads as a line rather than floating at the
    // centroid of a row of papers (tried once, #20).
    const lowest = mats.reduce((a, b) =>
      a.position.y + nodeHeight(a) > b.position.y + nodeHeight(b) ? a : b);
    const k = perMaterialCount.get(lowest.id) ?? 0;
    perMaterialCount.set(lowest.id, k + 1);
    materialAnchors.set(root.id, {
      x: lowest.position.x - 60 + k * (LAYOUT_COL_WIDTH + LAYOUT_H_GAP),
      y: lowest.position.y + nodeHeight(lowest) + LAYOUT_V_GAP,
    });
  }

  const childrenMap = new Map<string, string[]>();
  for (const edge of structuralEdges) {
    const list = childrenMap.get(edge.source) || [];
    list.push(edge.target);
    childrenMap.set(edge.source, list);
  }

  // Being explored out is a property of the EDGE, not of the node: a node can
  // be explored out of one parent and continue plainly from another, and to
  // that second parent it is an ordinary continuation.
  const edgeKey = (parent: string, child: string) => `${parent}\u0000${child}`;
  const exploreEdges = new Set(
    edges
      .filter((e) => e.data?.isBranchFromSelection)
      .map((e) => edgeKey(e.source, e.target))
  );

  // Classify children into 3 types:
  // 1. Continuation — first non-explore child, inherits parent column
  // 2. Regenerate siblings — other non-explore children, columns adjacent to parent
  // 3. Explore branches — explored out of THIS parent, columns further out
  function classifyChildren(parentId: string, claimant: Map<string, string>): {
    continuation: string | null;
    regenerates: string[];
    explores: string[];
  } {
    // A merge is laid out by one parent only; the others still draw their
    // arrow to it, they just no longer decide where it sits.
    const children = (childrenMap.get(parentId) || []).filter(
      (c) => (claimant.get(c) ?? parentId) === parentId
    );
    const nonExplore = children.filter((c) => !exploreEdges.has(edgeKey(parentId, c)));
    const explores = children.filter((c) => exploreEdges.has(edgeKey(parentId, c)));
    return {
      continuation: nonExplore[0] ?? null,
      regenerates: nonExplore.slice(1),
      explores,
    };
  }

  // --- Pass 1: Assign columns ---
  // Anchored chains live in VIRTUAL columns pinned to their material's x —
  // the grid formula never sees them, collision grouping still does.
  const VIRT_BASE = 100000;

  function assignAllColumns(claimant: Map<string, string>) {
    const nodeColumn = new Map<string, number>();
    let nextColumn = 0;
    let nextVirt = VIRT_BASE;
    const colXOverride = new Map<number, number>();
    const colX = (col: number) => colXOverride.get(col) ?? col * (NODE_WIDTH + H_GAP);

    function assignColumns(nodeId: string, col: number) {
      if (nodeColumn.has(nodeId)) return;
      nodeColumn.set(nodeId, col);

      const { continuation, regenerates, explores } = classifyChildren(nodeId, claimant);

      if (continuation) assignColumns(continuation, col);

      // Regenerate siblings: columns immediately adjacent (col+1, col+2, ...).
      // On an ANCHORED chain (virtual column) the sibling must take a fresh
      // virtual column pinned beside the chain — arithmetic on a virtual
      // column id would land in the grid formula at x ≈ 62 million, and
      // feeding it into nextColumn would catapult every later root after it.
      for (let i = 0; i < regenerates.length; i++) {
        let regenCol: number;
        if (col >= VIRT_BASE) {
          regenCol = nextVirt++;
          colXOverride.set(regenCol, colX(col) + (i + 1) * (NODE_WIDTH + H_GAP));
        } else {
          regenCol = col + 1 + i;
          nextColumn = Math.max(nextColumn, regenCol + 1);
        }
        assignColumns(regenerates[i], regenCol);
      }

      // Explore branches: after all regenerate columns (anchored chains keep
      // them beside the chain too, past the sibling columns). A turn's
      // subagent children share ONE column beside it — five children must
      // not push the fifth five columns away from its parent.
      let exploreOffset = 0;
      const subExplores = explores.filter((id) => subagentIds.has(id));
      const normalExplores = explores.filter((id) => !subagentIds.has(id));
      for (const ec of normalExplores) {
        let exploreCol: number;
        if (col >= VIRT_BASE) {
          exploreCol = nextVirt++;
          colXOverride.set(exploreCol, colX(col) + (regenerates.length + 1 + exploreOffset) * (NODE_WIDTH + H_GAP));
          exploreOffset++;
        } else {
          exploreCol = nextColumn;
          nextColumn++;
        }
        assignColumns(ec, exploreCol);
      }
      if (subExplores.length > 0) {
        let exploreCol: number;
        if (col >= VIRT_BASE) {
          exploreCol = nextVirt++;
          colXOverride.set(exploreCol, colX(col) + (regenerates.length + 1 + exploreOffset) * (NODE_WIDTH + H_GAP));
        } else {
          exploreCol = nextColumn;
          nextColumn++;
        }
        for (const ec of subExplores) assignColumns(ec, exploreCol);
      }
    }

    for (const root of roots) {
      const anchor = materialAnchors.get(root.id);
      if (anchor) {
        const virtCol = nextVirt++;
        colXOverride.set(virtCol, anchor.x);
        assignColumns(root.id, virtCol);
      } else {
        const rootCol = nextColumn;
        nextColumn++;
        assignColumns(root.id, rootCol);
      }
    }

    // A claimant sitting on a chain the walk never reaches would strand the
    // merge with no column at all. Fall back to the median parent that DID get
    // one, and repeat: placing one merge can unlock another below it.
    for (let guard = 0; guard < nodes.length; guard++) {
      let progressed = false;
      for (const node of nodes) {
        if (nodeColumn.has(node.id)) continue;
        const cols = (structuralParents.get(node.id) || [])
          .map((p) => nodeColumn.get(p))
          .filter((c): c is number => c !== undefined)
          .sort((a, b) => a - b);
        if (!cols.length) continue;
        assignColumns(node.id, cols[Math.floor((cols.length - 1) / 2)]);
        progressed = true;
      }
      if (!progressed) break;
    }

    return { nodeColumn, colX };
  }

  // ── Which parent owns a merge ──
  // A conversation has a main line. A node with several parents sits under
  // the parent it was CONTINUED from — the source of the first structural
  // edge that reached it, which is the order a person wires things: the
  // follow-up is asked from one node, the other sources are connected after.
  // Centring the node among its parents (tried once, #20) reads well as a
  // picture and badly as a conversation: the main line vanishes into the
  // middle. Edge order is stable under any permutation of the node array, so
  // the same graph lays out the same way however it arrives. Only a parent the
  // node continues from may own it; one that explored it out stands beside it.
  const claimant = new Map<string, string>();
  for (const [child, ps] of structuralParents) {
    if (ps.length < 2) continue;
    const continued = ps.filter((p) => !exploreEdges.has(edgeKey(p, child)));
    const pool = continued.length ? continued : ps;
    claimant.set(child, pool[0]);
  }
  const { nodeColumn, colX } = assignAllColumns(claimant);

  // --- Pass 2: Vertical positioning ---
  const nodeHeightMap = new Map<string, number>();
  for (const node of nodes) {
    nodeHeightMap.set(node.id, nodeHeight(node));
  }

  const positioned = new Map<string, { x: number; y: number }>();

  // BFS in topological order to assign y
  const visited = new Set<string>();
  const queue: string[] = [...roots.map((r) => r.id)];

  // Roots start at y=0; material-anchored roots start under their material
  for (const rootId of queue) {
    const col = nodeColumn.get(rootId) ?? 0;
    const anchor = materialAnchors.get(rootId);
    positioned.set(rootId, { x: colX(col), y: anchor?.y ?? 0 });
    visited.add(rootId);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const parentPos = positioned.get(current)!;
    const parentHeight = nodeHeightMap.get(current) || 220;

    const { continuation, regenerates, explores } = classifyChildren(current, claimant);

    if (continuation && !visited.has(continuation)) {
      visited.add(continuation);
      const col = nodeColumn.get(continuation) ?? 0;
      positioned.set(continuation, {
        x: colX(col),
        y: parentPos.y + parentHeight + V_GAP,
      });
      queue.push(continuation);
    }

    // Regenerate siblings: same y as continuation (they're alternative answers)
    const continuationY = parentPos.y + parentHeight + V_GAP;
    for (const rc of regenerates) {
      if (visited.has(rc)) continue;
      visited.add(rc);
      const col = nodeColumn.get(rc) ?? 0;
      positioned.set(rc, {
        x: colX(col),
        y: continuationY,
      });
      queue.push(rc);
    }

    // Explore branches: start at parent's y (slight offset for visible edge)
    let subagentY = parentPos.y + parentHeight * 0.25;
    for (const ec of explores) {
      if (visited.has(ec)) continue;
      visited.add(ec);
      const col = nodeColumn.get(ec) ?? 0;
      const isSub = subagentIds.has(ec);
      positioned.set(ec, {
        x: colX(col),
        y: isSub ? subagentY : parentPos.y + parentHeight * 0.25,
      });
      if (isSub) subagentY += (nodeHeightMap.get(ec) || 220) + V_GAP;
      queue.push(ec);
    }
  }

  // Same story for y: a merge reached only through its claimant may still be
  // unplaced. Sit it below the lowest parent that was placed, so the arrow
  // keeps pointing downward instead of the node collapsing to the origin.
  for (let guard = 0; guard < nodes.length; guard++) {
    let progressed = false;
    for (const node of nodes) {
      if (positioned.has(node.id)) continue;
      const ps = (structuralParents.get(node.id) || []).filter((p) => positioned.has(p));
      if (!ps.length) continue;
      const bottom = Math.max(
        ...ps.map((p) => positioned.get(p)!.y + (nodeHeightMap.get(p) || 220))
      );
      positioned.set(node.id, { x: colX(nodeColumn.get(node.id) ?? 0), y: bottom + V_GAP });
      progressed = true;
    }
    if (!progressed) break;
  }

  // Handle any orphan nodes (shouldn't happen, but safety)
  for (const node of nodes) {
    if (!positioned.has(node.id)) {
      positioned.set(node.id, { x: 0, y: 0 });
    }
  }

  // ── A merge clears every parent it reads ──
  // Pass 2 hands a node its y from the single parent that walked to it, so a
  // synthesis could sit level with — or above — the other sources feeding it
  // and the arrow pointed back up the canvas. Whichever parent is chosen, the
  // node belongs below the LOWEST one. Only merges need this (a single-parent
  // chain is already correct by construction), and explore branches are
  // exempt: they are meant to sit alongside their parent, not beneath it.
  for (let pass = 0; pass < 5; pass++) {
    let moved = false;
    for (const node of nodes) {
      const pos = positioned.get(node.id);
      if (!pos) continue;
      const all = (structuralParents.get(node.id) || []).filter((p) => positioned.has(p));
      if (all.length < 2) continue;
      // Two rules, one for each kind of arrow into this node. A parent it
      // CONTINUES from must be cleared entirely. A parent that EXPLORED it out
      // is meant to stand beside it — no clearance owed, but the child must
      // still never float above that parent's top edge.
      const continued = all.filter((p) => !exploreEdges.has(`${p}\u0000${node.id}`));
      const explored = all.filter((p) => exploreEdges.has(`${p}\u0000${node.id}`));
      let floor = -Infinity;
      for (const p of continued) {
        floor = Math.max(floor, positioned.get(p)!.y + (nodeHeightMap.get(p) || 220) + V_GAP);
      }
      for (const p of explored) {
        floor = Math.max(floor, positioned.get(p)!.y);
      }
      if (floor > -Infinity && pos.y < floor) {
        const delta = floor - pos.y;
        pos.y = floor;
        // The whole subtree travels with it, not only the part sharing this
        // column. An explore branch is given a column of its own, so a
        // column-restricted shift left it where it was and the child came to
        // rest above the parent that spawned it. Dedupe first: a descendant
        // reachable by two paths must not be moved twice.
        for (const dId of new Set(getDescendantIds(node.id, structuralEdges))) {
          const dPos = positioned.get(dId);
          if (dPos) dPos.y += delta;
        }
        moved = true;
      }
    }
    if (!moved) break;
  }

  // --- Pass 3: Collision resolution ---
  // Group nodes by column, sort by y within each column, push down overlaps
  const columnNodes = new Map<number, string[]>();
  for (const node of nodes) {
    const col = nodeColumn.get(node.id) ?? 0;
    const list = columnNodes.get(col) || [];
    list.push(node.id);
    columnNodes.set(col, list);
  }

  for (let pass = 0; pass < 5; pass++) {
    let moved = false;

    for (const [, colNodeIds] of columnNodes) {
      // Sort by current y
      colNodeIds.sort((a, b) => (positioned.get(a)!.y) - (positioned.get(b)!.y));

      for (let i = 1; i < colNodeIds.length; i++) {
        const prevId = colNodeIds[i - 1];
        const currId = colNodeIds[i];
        const prevPos = positioned.get(prevId)!;
        const currPos = positioned.get(currId)!;
        const prevHeight = nodeHeightMap.get(prevId) || 220;

        const minY = prevPos.y + prevHeight + V_PAD;
        if (currPos.y < minY) {
          const delta = minY - currPos.y;
          currPos.y = minY;
          moved = true;

          // Push all descendants down too. Not only the ones sharing this
          // column: an explore branch is given a column of its own, and
          // leaving it behind stranded a child above the parent it came from.
          // Dedupe — a descendant reachable by two paths moves once.
          for (const dId of new Set(getDescendantIds(currId, structuralEdges))) {
            const dPos = positioned.get(dId);
            if (dPos) dPos.y += delta;
          }
        }
      }
    }

    if (!moved) break;
  }

  // --- Pass 4: Serpentine fold ---
  // A pure PATH component (every node ≤1 structural child — the shape of
  // an imported session chain) taller than FOLD_HEIGHT wraps into
  // newspaper columns: within a column order and vertical alignment hold
  // (the layout law, extended, not broken — folding a line is not
  // shuffling its words), columns advance in reading order, and
  // zoom-to-fit sees a page instead of a hair. Folding only happens when
  // nothing else occupies the space to the right — a canvas with branches
  // or side material keeps its tall single line rather than colliding.
  // Columns are balanced by total height first; a compaction boundary is
  // only preferred when it lands near that balanced column height. Folding
  // early at every chapter marker made a short first column and stretched
  // the wires between the remaining cards.
  const FOLD_HEIGHT = 8000;
  const FOLD_COL_GAP = 180; // folded columns breathe wider than branch columns
  // importer-owned notes (provenance-stamped) annotate turns via an edge;
  // those targets are the preferred fold points
  const importerNotes = allNodes.filter((n) => n.data.stepKind === 'note' && n.data.importSource);
  const noteTargets = new Set(
    allEdges.filter((e) => importerNotes.some((n) => n.id === e.source)).map((e) => e.target)
  );
  for (const root of roots) {
    const chain: string[] = [];
    let cur: string | undefined = root.id;
    let pure = true;
    while (cur) {
      chain.push(cur);
      const kids: string[] = childrenMap.get(cur) || [];
      if (kids.length > 1) { pure = false; break; }
      cur = kids[0];
    }
    if (!pure || chain.length < 8) continue;
    const chainSet = new Set(chain);
    const first = positioned.get(chain[0])!;
    const lastId = chain[chain.length - 1];
    const totalH = positioned.get(lastId)!.y + (nodeHeightMap.get(lastId) || 220) - first.y;
    if (totalH <= FOLD_HEIGHT) continue;
    const rightOccupied = nodes.some((n) => !chainSet.has(n.id) && positioned.get(n.id)!.x > first.x + NODE_WIDTH / 2);
    if (rightOccupied) continue;
    const columns = Math.max(1, Math.ceil(totalH / FOLD_HEIGHT));
    const perColumn = totalH / columns;
    let foldCol = 0;
    let y = first.y;
    for (const id of chain) {
      const h = nodeHeightMap.get(id) || 220;
      const used = y - first.y;
      const mustFold = used + h > FOLD_HEIGHT;
      const targetFold = used + h > perColumn;
      const chapterFold = noteTargets.has(id)
        && used >= perColumn * 0.8
        && used <= perColumn * 1.2;
      if ((mustFold || targetFold || chapterFold) && y !== first.y) { foldCol++; y = first.y; }
      const p = positioned.get(id)!;
      p.x = first.x + foldCol * (NODE_WIDTH + FOLD_COL_GAP);
      p.y = y;
      y += h + V_GAP;
    }
  }

  // --- Pass 5: Importer-note placement ---
  // The layout law, refined: USER content (notes, files, frames the user
  // arranged) is never moved — but importer-OWNED notes (provenance-
  // stamped) are the mirror's own annotations, and the mirror may re-seat
  // them on every relayout. Preference order: the gutter left of the turn
  // they annotate → directly above it (a chapter heading when the turn
  // opens a folded column) → stacked above the column top.
  const solidRects = nodes.map((n) => {
    const p = positioned.get(n.id)!;
    return { x: p.x, y: p.y, w: NODE_WIDTH, h: nodeHeightMap.get(n.id) || 220 };
  });
  const NOTE_W = 460;
  const NOTE_H = 130;
  const collides = (x: number, y: number) =>
    solidRects.some((r) => x < r.x + r.w && x + NOTE_W > r.x && y < r.y + r.h && y + NOTE_H > r.y);
  const colTopStacks = new Map<number, number>();
  for (const note of importerNotes) {
    const targetId = allEdges.find((e) => e.source === note.id)?.target;
    const tp = targetId ? positioned.get(targetId) : undefined;
    if (!tp) continue;
    let x = tp.x - 520;
    let y = tp.y;
    if (collides(x, y)) { x = tp.x; y = tp.y - NOTE_H - 40; }
    if (collides(x, y)) {
      const colKey = Math.round(tp.x);
      const colMinY = Math.min(...nodes.filter((n) => Math.round(positioned.get(n.id)!.x) === colKey).map((n) => positioned.get(n.id)!.y));
      const k = colTopStacks.get(colKey) ?? 0;
      colTopStacks.set(colKey, k + 1);
      x = tp.x;
      y = colMinY - NOTE_H - 40 - k * (NOTE_H + 30);
    }
    positioned.set(note.id, { x, y });
  }

  // Frames are not part of the column tree, and layout never touches them:
  // a frame is a region the user drew, and it stays exactly where it was
  // drawn whatever layout does to the nodes. (0.4.15 to 0.5.16 re-wrapped a
  // frame around the members it held before layout; two frames whose
  // members share one conversation tree come out of the column pass
  // interleaved, the re-wrapped frame then spans the other's nodes, and the
  // centre rule hands those nodes over on the next pass, #64.) Nodes that
  // layout moves out of a frame are the user's to re-frame, by dragging the
  // frame.
  return allNodes.map((node) => {
    const pos = positioned.get(node.id);
    return pos ? { ...node, position: pos } : node;
  });
}

/**
 * Restore-time normalization for subagent branches: an old canvas may have
 * its children spread across several columns (one per run), leaving a long
 * line from the launching turn. Put every child of a turn in ONE column
 * immediately beside it, stacked top to bottom. Only subagent nodes move;
 * every other node keeps exactly where the user left it.
 */
export function normalizeSubagentPositions(nodes: ThoughtNode[], edges: ThoughtEdge[]): ThoughtNode[] {
  const subIds = new Set(nodes.filter((n) => !!n.data.importSource?.subagent).map((n) => n.id));
  if (subIds.size === 0) return nodes;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parentOf = new Map<string, string>();
  for (const e of edges) {
    if (!subIds.has(e.target) || subIds.has(e.source)) continue;
    if (byId.has(e.source) && !parentOf.has(e.target)) parentOf.set(e.target, e.source);
  }
  for (const id of subIds) {
    if (parentOf.has(id)) continue;
    const of = byId.get(id)?.data.importSource?.subagent?.of;
    const parent = nodes.find((n) => n.data.importSource?.itemIds?.includes(of ?? ''));
    if (parent) parentOf.set(id, parent.id);
  }
  const groups = new Map<string, ThoughtNode[]>();
  for (const n of nodes) {
    if (!subIds.has(n.id)) continue;
    const p = parentOf.get(n.id);
    if (!p || !byId.has(p)) continue;
    const list = groups.get(p) ?? [];
    list.push(n);
    groups.set(p, list);
  }
  if (groups.size === 0) return nodes;
  const positions = new Map(nodes.map((n) => [n.id, { ...n.position }]));
  const STEP = LAYOUT_COL_WIDTH + LAYOUT_H_GAP;
  for (const [parentId, kids] of groups) {
    const pp = positions.get(parentId)!;
    const x = pp.x + STEP;
    let y = pp.y;
    for (const kid of kids) {
      const h = nodeHeight(kid);
      // keep clear of unrelated nodes already sitting at this spot
      const clash = (cy: number) => nodes.some((o) => {
        if (o.id === kid.id || o.id === parentId || kids.includes(o)) return false;
        if (o.data.stepKind === 'frame') return false;
        const p = positions.get(o.id)!;
        const w = o.width ?? o.measured?.width ?? LAYOUT_COL_WIDTH;
        const oh = nodeHeight(o);
        return x < p.x + w + 24 && x + LAYOUT_COL_WIDTH + 24 > p.x && cy < p.y + oh + 24 && cy + h + 24 > p.y;
      });
      let guard = 0;
      while (clash(y) && guard++ < 200) y += h + LAYOUT_V_GAP;
      positions.set(kid.id, { x, y });
      y += h + LAYOUT_V_GAP;
    }
  }
  return nodes.map((n) => {
    const p = positions.get(n.id);
    if (!p || (p.x === n.position.x && p.y === n.position.y)) return n;
    return { ...n, position: p };
  });
}

/**
 * Seat freshly added nodes and leave every other node where it is. Asking a
 * follow-up, exploring, merging or regenerating used to re-run autoLayout
 * over the whole canvas, which put back every card the user had dragged
 * (the questions hanging from a document jumped under the lowest document).
 * Only the one-click relayout rearranges the canvas now.
 *
 * A new node takes the offset the column tree would give it, measured from
 * where its parent sits NOW: below it for a continuation (below the lowest
 * parent it continues from, for a merge), one column right for a second
 * child, beside it for a branch explored out, under its lowest material for
 * a chain grown from documents, right of the canvas for a new root. If that
 * spot is taken it moves right a column at a time. `newIds` are seated in
 * order, so a batch (fan-out) fills the columns one after another.
 */
export function placeNewNodes(allNodes: ThoughtNode[], allEdges: ThoughtEdge[], newIds: string[]): ThoughtNode[] {
  const pending = new Set(newIds);
  const placed = new Map<string, { x: number; y: number }>();
  const byId = new Map(allNodes.map((n) => [n.id, n]));
  const isContent = (n: ThoughtNode) => ['note', 'file', 'link', 'frame'].includes(n.data.stepKind ?? '');
  const pos = (n: ThoughtNode) => placed.get(n.id) ?? n.position;
  // A parent this very action folded still carries its expanded measurement.
  const footprint = (n: ThoughtNode) => (n.data.isCollapsed ? estimateNodeHeight(n) : nodeHeight(n));
  const STEP = LAYOUT_COL_WIDTH + LAYOUT_H_GAP;
  const PAD = 24;
  const isExplore = (e: ThoughtEdge) => !!e.data?.isBranchFromSelection;

  // Same parent rule as autoLayout: structural edges, or the one reference
  // a re-wired node hangs from; watch edges never place anything.
  const parentEdges = (id: string) => {
    const solid = allEdges.filter((e) => e.target === id && !e.data?.isCrossLink);
    return solid.length ? solid : allEdges.filter((e) => e.target === id && e.data?.isCrossLink && !e.data?.isWatch).slice(0, 1);
  };
  const claimantOf = (id: string) => {
    const ps = parentEdges(id).filter((e) => byId.has(e.source) && !isContent(byId.get(e.source)!));
    return (ps.find((e) => !isExplore(e)) ?? ps[0])?.source;
  };

  for (const id of newIds) {
    const node = byId.get(id);
    if (!node) continue;
    pending.delete(id);
    const others = allNodes.filter((n) => n.id !== id && !pending.has(n.id) && n.data.stepKind !== 'frame');
    const ins = parentEdges(id).filter((e) => byId.has(e.source));
    const thoughtIns = ins.filter((e) => !isContent(byId.get(e.source)!));
    const materials = ins.map((e) => byId.get(e.source)!).filter(isContent);
    let at: { x: number; y: number };
    if (thoughtIns.length) {
      const owner = byId.get(claimantOf(id)!)!;
      const op = pos(owner);
      const below = op.y + footprint(owner) + LAYOUT_V_GAP;
      const ownerEdge = thoughtIns.find((e) => e.source === owner.id)!;
      if (isExplore(ownerEdge)) {
        at = { x: op.x + STEP, y: op.y + footprint(owner) * 0.25 };
      } else {
        const hasContinuation = allEdges.some((e) => e.source === owner.id && e.target !== id && !isExplore(e)
          && !e.data?.isCrossLink && !pending.has(e.target) && claimantOf(e.target) === owner.id);
        if (hasContinuation) {
          at = { x: op.x + STEP, y: below };
        } else {
          // a merge clears every parent it continues from and never rises
          // above one that explored it out
          let y = below;
          for (const e of thoughtIns) {
            const p = byId.get(e.source)!;
            y = Math.max(y, isExplore(e) ? pos(p).y : pos(p).y + footprint(p) + LAYOUT_V_GAP);
          }
          at = { x: op.x, y };
        }
      }
    } else if (materials.length) {
      const lowest = materials.reduce((a, b) => (pos(a).y + footprint(a) > pos(b).y + footprint(b) ? a : b));
      at = { x: pos(lowest).x - 60, y: pos(lowest).y + footprint(lowest) + LAYOUT_V_GAP };
    } else if (others.length) {
      at = {
        x: Math.max(...others.map((n) => pos(n).x + (n.measured?.width ?? n.width ?? LAYOUT_COL_WIDTH))) + LAYOUT_H_GAP,
        y: Math.min(...others.map((n) => pos(n).y)),
      };
    } else {
      at = { x: 0, y: 0 };
    }

    // An answer still to come grows the card by up to its 400px cap.
    const h = footprint(node) + (node.data.response ? 0 : 400);
    const clash = (x: number, y: number) => others.some((o) => {
      const p = pos(o);
      const w = o.measured?.width ?? o.width ?? LAYOUT_COL_WIDTH;
      return x < p.x + w + PAD && x + LAYOUT_COL_WIDTH + PAD > p.x && y < p.y + footprint(o) + PAD && y + h + PAD > p.y;
    });
    for (let guard = 0; guard < 200 && clash(at.x, at.y); guard++) at = { x: at.x + STEP, y: at.y };
    placed.set(id, at);
  }

  return allNodes.map((n) => {
    const p = placed.get(n.id);
    return p ? { ...n, position: p } : n;
  });
}

import { set as idbSet } from 'idb-keyval';
import { useStore, stripTransient } from '../../store';
import {
  useProjects, switchProject, adoptImportedProject, createProject, projectStorageKey,
  patchLedgerEntry, registerLedgerEntry, removeLedgerEntry, subscribedSessionIds, type ProjectMeta,
} from '../../store/projects';
import { useUiStore, toast } from '../ui-store';
import { t, fmt } from '../../i18n';
import { generateId } from '../../utils';
import { nodeHeight } from '../layout';
import { LAYOUT_V_GAP } from '../constants';
import { getDescendantIds } from '../graph';
import type { ThoughtNode, ThoughtEdge } from '../../types';

// The canonical-canvas contract, chapter edition. One canvas = one line
// of thought; sessions are its physical chapters. Routing order:
//   1. SUBSCRIBED session (main / chapter / branch ledger) → open the
//      canvas, append only the turns past that entry's ledger.
//   2. UNREGISTERED session whose opening carries a live anchor → MOUNT
//      it: mode=branch hangs sideways at the anchor node (a side
//      experiment), mode=continue extends the main line below it (the
//      next chapter after context surgery) — and register it, which is
//      what makes every later arrival idempotent.
//   3. Otherwise → a fresh canvas subscribing to this session.
// Appending and mounting never move an existing node.

const APPEND_GAP = 190;

/** Importer-owned notes (compaction markers and the like) annotate the
 *  chain; they are never Q&A turns and never advance the turn ledger. */
const isImportAnnotation = (n: ThoughtNode): boolean =>
  n.data.importAnnotation != null || (!!n.data.importSource && n.data.stepKind === 'note');

const isQaTurn = (n: ThoughtNode): boolean =>
  !!n.data.importSource && !isImportAnnotation(n) && n.data.stepKind !== 'note';

const normalizeQuestion = (q: string): string => q.trim().replace(/\s+/g, ' ');
const firstIdOf = (n: ThoughtNode): string | undefined => n.data.importSource?.itemIds?.[0];
const userIdsOf = (n: ThoughtNode): string[] => n.data.importSource?.userMessageIds ?? [];

/** Identity, not merely position: the first message id, the explicit user
 *  message ids, and the question wording an older card may already carry. */
function matchesTurn(node: ThoughtNode, turn: ThoughtNode): boolean {
  const a = firstIdOf(node), b = firstIdOf(turn);
  if (a && b && a === b) return true;
  const au = userIdsOf(node), bu = userIdsOf(turn);
  if (au.length && bu.length && au.some((id) => bu.includes(id))) return true;
  const nq = normalizeQuestion(node.data.question ?? '');
  const tq = normalizeQuestion(turn.data.question ?? '');
  if (!nq || !tq) return false;
  // Legacy Codex cards concatenated independent user messages; a card that
  // starts with this turn's question is that turn's card, and the rest is
  // recovered as its own card.
  return nq === tq || nq.startsWith(tq + ' ');
}

function pristine(node: ThoughtNode): boolean {
  const src = node.data.source;
  return !!src && node.data.question === src.question && (node.data.response ?? '') === (src.response ?? '');
}

function tracesSignature(traces: ThoughtNode['data']['processTraces']): string {
  return JSON.stringify(traces ?? []);
}


export type CanonicalResult =
  | { kind: 'imported'; nodeCount: number }
  | { kind: 'opened' } // already mirrored, nothing new
  | { kind: 'appended'; turns: number }
  | { kind: 'mounted'; mode: 'branch' | 'continue'; turns: number }
  | null; // not a runner session

export async function importOrAppendSession(text: string): Promise<CanonicalResult> {
  const { anyRunnerSessionConversation } = await import('../adapters');
  const conv = await anyRunnerSessionConversation(text);
  return importOrAppendConversation(conv);
}

/** Chunked reader over the shell's readRange — the road for any size. */
export function shellSessionReader(rootKey: string, rel: string): () => Promise<string | null> {
  const CHUNK = 8 * 1024 * 1024;
  let start = 0;
  let done = false;
  return async () => {
    if (done) return null;
    const r = await window.desktopSessions!.readRange(rootKey, rel, start, CHUNK);
    start = r.nextStart;
    if (r.eof) done = true;
    return r.text;
  };
}

interface LedgerHit {
  project: ProjectMeta;
  entry: { sessionId: string; importedCount: number; tailNodeId: string };
}

function findSubscription(sessionId: string | undefined): LedgerHit | null {
  if (!sessionId) return null;
  for (const p of useProjects.getState().projects) {
    const ss = p.sourceSession;
    if (!ss) continue;
    if (ss.sessionId === sessionId) return { project: p, entry: ss };
    const ch = ss.chapters?.find((c) => c.sessionId === sessionId);
    if (ch) return { project: p, entry: ch };
    const br = ss.branches?.find((b) => b.sessionId === sessionId);
    if (br) return { project: p, entry: br };
  }
  return null;
}

/** Place a segment of freshly built nodes under/beside an anchor, above
 *  the collision floor of its column band. Never moves existing nodes. */
function placeSegment(
  store: { nodes: ThoughtNode[] },
  nodes: ThoughtNode[],
  innerEdges: ThoughtEdge[],
  anchorNode: ThoughtNode,
  sideways: boolean,
): { moved: ThoughtNode[]; edges: ThoughtEdge[] } {
  const baseX = anchorNode.position.x + (sideways ? 560 : 0);
  const bandLeft = baseX - 40;
  const bandRight = baseX + 580;
  const floor = store.nodes.reduce((acc, n) => {
    const w = n.width ?? n.measured?.width ?? 540;
    if (n.position.x + w < bandLeft || n.position.x > bandRight) return acc;
    const h = n.height ?? n.measured?.height ?? 300;
    return Math.max(acc, n.position.y + h);
  }, sideways ? anchorNode.position.y - 300 : anchorNode.position.y + (anchorNode.height ?? 140));
  const dx = baseX - nodes[0].position.x;
  const dy = Math.max(floor + APPEND_GAP, sideways ? anchorNode.position.y : -Infinity) - nodes[0].position.y;
  const moved = nodes.map((n): ThoughtNode => ({ ...n, position: { x: n.position.x + dx, y: n.position.y + dy } }));
  const edges: ThoughtEdge[] = [
    { id: generateId(), source: anchorNode.id, target: moved[0].id, type: 'smoothstep' } as ThoughtEdge,
    ...innerEdges,
  ];
  return { moved, edges };
}

export interface OpenOptions {
  /** Centre the canvas on the session's tail when nothing new arrived. An
   *  explicit open wants that (the person asked to see it); the live sweep
   *  does not (a session refreshing while the person works elsewhere must
   *  not drag the camera back every few seconds). Default true. */
  focusOnRefresh?: boolean;
}

export async function importOrAppendConversation(conv: import('../import-chat').ImportableConversation | null, opts: OpenOptions = {}): Promise<CanonicalResult> {
  if (!conv) return null;

  const built = conv.build();
  const qa = built.nodes.filter(isQaTurn);
  const tailQaId = qa.at(-1)?.id ?? built.nodes.at(-1)?.id ?? '';
  if (built.nodes.length === 0) return null;

  // ── 1. subscribed somewhere? open + idempotent append ──
  const hit = findSubscription(conv.sessionId);
  if (hit) return appendPastLedger(conv, built, qa, tailQaId, hit, opts);

  // ── 1a. provenance adoption: a canvas that still HOLDS this
  //       session's mirror nodes but lost its ledger entry (a healed
  //       or legacy subscription) is the session's home. Re-register at
  //       the exact break point — the LAST surviving mirrored turn — so
  //       reopening continues there instead of splitting the mirror
  //       across a second canvas. Turns pruned BEFORE the break point
  //       stay pruned (importedCount covers them); a pruned TAIL does
  //       come back — the rebuilt ledger cannot know it once reached
  //       further, and a split canvas would be the worse failure. ──
  if (conv.sessionId) {
    const claim = await findProvenanceClaim(conv.sessionId);
    if (claim) {
      let lastIdx = -1;
      let tailNode = '';
      qa.forEach((n, i) => {
        const k = n.data.importSource?.itemIds?.[0];
        const nid = k ? claim.byFirstId.get(k) : undefined;
        if (nid) { lastIdx = i; tailNode = nid; }
      });
      if (lastIdx >= 0) {
        await registerLedgerEntry(claim.projectId, 'chapter', {
          sessionId: conv.sessionId, runner: conv.source, importedCount: lastIdx + 1, tailNodeId: tailNode,
        });
        const adopted = findSubscription(conv.sessionId);
        if (adopted) return appendPastLedger(conv, built, qa, tailQaId, adopted, opts);
      }
    }
  }

  // ── 2. anchor-first mounting: the return half of the experiment loop,
  //       command-free — the anchor travels in the opening message ──
  if (conv.sessionId && qa.length > 0) {
    const { parseAnchor } = await import('../experiment-loop');
    const anchor = parseAnchor(qa[0].data.question ?? '');
    if (anchor && useProjects.getState().projects.some((p) => p.id === anchor.project)) {
      await switchProject(anchor.project);
      const store = useStore.getState();
      const meta = useProjects.getState().projects.find((p) => p.id === anchor.project)!;
      let anchorNode = store.nodes.find((n) => n.id === anchor.node) ?? null;
      if (!anchorNode && anchor.mode === 'continue' && meta.sourceSession?.sessionId) {
        // a chapter continues the MAIN line: fall back to its living tail
        const ss = meta.sourceSession;
        anchorNode = store.nodes.find((n) => n.id === ss.tailNodeId)
          ?? store.nodes.filter((n) => n.data.importSource?.sessionId === ss.sessionId).at(-1) ?? null;
      }
      // native canvases mount too — the ledger grows an empty-main
      // container on registration; no subscription is required to host
      if (anchorNode) {
        // The opening turn REPLAYS what the canvas already holds (the
        // compiled context, anchor included) — mounted verbatim, every
        // continue would nest the previous opener one level deeper.
        // Compress it to a departure marker; the reply stays.
        const opener = built.nodes.find((n) => n.data.importSource && n.data.stepKind !== 'note');
        if (opener && parseAnchor(opener.data.question ?? '')) {
          const mark = t('exp.openerMark');
          opener.data = { ...opener.data, question: mark, source: opener.data.source ? { ...opener.data.source, question: mark } : opener.data.source };
        }
        const inSet = new Set(built.nodes.map((n) => n.id));
        const innerEdges = built.edges.filter((e) => inSet.has(e.source) && inSet.has(e.target));
        const sideways = anchor.mode !== 'continue';
        const seg = placeSegment(store, built.nodes, innerEdges, anchorNode, sideways);
        if (sideways) {
          const firstQa = seg.moved.find((n) => n.data.importSource && n.data.stepKind !== 'note');
          if (firstQa) firstQa.data = { ...firstQa.data, isBranch: true };
        }
        store.pushHistory();
        useStore.setState((s) => ({ nodes: [...s.nodes, ...seg.moved], edges: [...s.edges, ...seg.edges] }));
        store.pushHistory();
        await registerLedgerEntry(anchor.project, sideways ? 'branch' : 'chapter', {
          sessionId: conv.sessionId, runner: conv.source, importedCount: qa.length,
          tailNodeId: tailQaId, anchorNodeId: anchorNode.id,
        });
        useUiStore.getState().setArrivalFocusNodeId(seg.moved[seg.moved.length - 1].id);
        return { kind: 'mounted', mode: sideways ? 'branch' : 'continue', turns: qa.length };
      }
      // anchor target unreachable — fall through to an honest plain import
    }
  }

  // ── 3. a fresh canvas subscribing to this session ──
  const id = crypto.randomUUID();
  await idbSet(projectStorageKey(id), JSON.stringify({ state: { nodes: stripTransient(built.nodes), edges: built.edges }, version: 1 }));
  useUiStore.getState().setArrivalFocusNodeId(built.nodes[built.nodes.length - 1].id);
  await adoptImportedProject(id, conv.title.slice(0, 60), 'chat', conv.sessionId ? {
    sourceSession: { sessionId: conv.sessionId, runner: conv.source, importedCount: qa.length, tailNodeId: tailQaId },
  } : undefined);
  return { kind: 'imported', nodeCount: built.nodes.length };
}

/** The MANUAL road into a canvas: mount an arbitrary session onto a
 *  chosen canvas's main-line tail (the anchored road is automatic; this
 *  one is for "I want these sessions to meet" — the join entry the map
 *  offers). Registers as a chapter, so growth appends idempotently. */
export async function mountConversationToProject(
  conv: import('../import-chat').ImportableConversation | null,
  projectId: string,
): Promise<CanonicalResult> {
  if (!conv || !conv.sessionId) return null;
  if (findSubscription(conv.sessionId)) return importOrAppendConversation(conv); // already lives somewhere
  const built = conv.build();
  const qa = built.nodes.filter(isQaTurn);
  if (built.nodes.length === 0) return null;
  await switchProject(projectId);
  const store = useStore.getState();
  const meta = useProjects.getState().projects.find((p) => p.id === projectId);
  if (!meta) return null;
  const ss = meta.sourceSession;
  const anchorNode = (ss?.sessionId ? store.nodes.find((n) => n.id === ss.tailNodeId)
    ?? store.nodes.filter((n) => isQaTurn(n) && n.data.importSource?.sessionId === ss.sessionId).at(-1) : null)
    ?? store.nodes.at(-1) ?? null;
  if (!anchorNode) return null;
  const inSet = new Set(built.nodes.map((n) => n.id));
  const innerEdges = built.edges.filter((e) => inSet.has(e.source) && inSet.has(e.target));
  const seg = placeSegment(store, built.nodes, innerEdges, anchorNode, false);
  store.pushHistory();
  useStore.setState((s) => ({ nodes: [...s.nodes, ...seg.moved], edges: [...s.edges, ...seg.edges] }));
  store.pushHistory();
  await registerLedgerEntry(projectId, 'chapter', {
    sessionId: conv.sessionId, runner: conv.source, importedCount: qa.length,
    tailNodeId: qa.at(-1)?.id ?? built.nodes.at(-1)!.id, anchorNodeId: anchorNode.id,
  });
  useUiStore.getState().setArrivalFocusNodeId(seg.moved[seg.moved.length - 1].id);
  return { kind: 'mounted', mode: 'continue', turns: qa.length };
}

/** Which canvas still holds mirror nodes of this session? Active canvas
 *  first (it is in memory and the user's likely target), then the rest
 *  by recency from their stored graphs. Returns the mirrored turns'
 *  first item ids mapped to node ids — the break-point evidence. */
async function findProvenanceClaim(sessionId: string): Promise<{ projectId: string; byFirstId: Map<string, string> } | null> {
  const { projects, activeId } = useProjects.getState();
  const ordered = [...projects].sort((a, b) => (a.id === activeId ? -1 : b.id === activeId ? 1 : b.updatedAt - a.updatedAt));
  for (const p of ordered) {
    // the meta fingerprint answers "not here" without parsing the
    // stored graph; a legacy meta (no fingerprint) takes the slow path
    // once and gets its fingerprint backfilled below
    if (p.id !== activeId && p.provenanceSessions && !p.provenanceSessions.includes(sessionId)) continue;
    let nodes: ThoughtNode[];
    if (p.id === activeId) {
      nodes = useStore.getState().nodes;
    } else {
      try {
        const { get: idbGet } = await import('idb-keyval');
        const raw = await idbGet(projectStorageKey(p.id));
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        nodes = (parsed?.state?.nodes ?? []) as ThoughtNode[];
      } catch { continue; }
    }
    if (p.id !== activeId && !p.provenanceSessions) {
      const sids = [...new Set(nodes.map((n) => n.data.importSource?.sessionId).filter((x): x is string => !!x))];
      useProjects.setState((s) => ({
        projects: s.projects.map((q) => (q.id === p.id ? { ...q, provenanceSessions: sids } : q)),
      }));
    }
    const byFirstId = new Map<string, string>();
    for (const n of nodes) {
      if (isQaTurn(n) && n.data.importSource?.sessionId === sessionId) {
        const k = n.data.importSource.itemIds?.[0];
        if (k) byFirstId.set(k, n.id);
      }
    }
    if (byFirstId.size > 0) return { projectId: p.id, byFirstId };
  }
  return null;
}

async function appendPastLedger(
  conv: import('../import-chat').ImportableConversation,
  built: { nodes: ThoughtNode[]; edges: ThoughtEdge[] },
  qa: ThoughtNode[],
  tailQaId: string,
  hit: LedgerHit,
  opts: OpenOptions = {},
): Promise<CanonicalResult> {
  await switchProject(hit.project.id);
  const store = useStore.getState();
  const survivors = store.nodes.filter((n) => isQaTurn(n) && n.data.importSource?.sessionId === conv.sessionId);
  const anchor = store.nodes.find((n) => n.id === hit.entry.tailNodeId)
    ?? survivors.at(-1) ?? null;

  // Match every built turn to its surviving canvas card by identity, not by
  // the ledger count: counts drift (a live claim, a deleted card, a history
  // replayed from compaction) while a message id does not. Matched cards
  // refresh in place when untouched by the user, including process/tool
  // data; unmatched turns are the missing rounds to fill.
  let nodes = [...store.nodes];
  let edges = [...store.edges];
  const used = new Set<string>();
  const canvasByBuiltId = new Map<string, string>();
  const missing: ThoughtNode[] = [];
  let anyUpdate = false;
  const updated = new Map<string, ThoughtNode>();

  for (const turn of qa) {
    const match = survivors.find((n) => !used.has(n.id) && matchesTurn(n, turn));
    if (!match) {
      missing.push(turn);
      continue;
    }
    used.add(match.id);
    canvasByBuiltId.set(turn.id, match.id);
    if (!pristine(match)) continue;
    const fd = turn.data;
    const blanking = (fd.response ?? '').trim() === '' && (match.data.response ?? '').trim() !== '';
    const textChanged = !blanking && (fd.question !== match.data.question || (fd.response ?? '') !== (match.data.response ?? ''));
    const oldAtts = match.data.attachments ?? [];
    const newAtts = fd.attachments ?? [];
    const attachmentsGrew = newAtts.length > oldAtts.length && oldAtts.every((a, i) => newAtts[i]?.name === a.name);
    const processChanged = (fd.processText ?? '') !== (match.data.processText ?? '');
    const tracesChanged = tracesSignature(fd.processTraces) !== tracesSignature(match.data.processTraces);
    const processTextsChanged = JSON.stringify(fd.processTexts ?? null) !== JSON.stringify(match.data.processTexts ?? null);
    const toolsChanged = JSON.stringify(fd.toolSummary ?? null) !== JSON.stringify(match.data.toolSummary ?? null)
      || (fd.toolTokenCount ?? 0) !== (match.data.toolTokenCount ?? 0);
    const agentChanged = JSON.stringify(fd.agentSession ?? null) !== JSON.stringify(match.data.agentSession ?? null);
    // The freshly built turn is the authority on its identity; keeping the
    // legacy order (turn id first) would hide the user-message id from the
    // next match and move a fork boundary off the turn id.
    const mergedSource = fd.importSource ? { ...fd.importSource } : match.data.importSource;
    const sourceChanged = JSON.stringify(mergedSource) !== JSON.stringify(match.data.importSource);
    if (!textChanged && !attachmentsGrew && !processChanged && !tracesChanged && !sourceChanged && !processTextsChanged && !toolsChanged && !agentChanged) continue;
    const attachments = textChanged ? fd.attachments : (attachmentsGrew ? [...oldAtts, ...newAtts.slice(oldAtts.length)] : match.data.attachments);
    const next: ThoughtNode = {
      ...match,
      data: {
        ...match.data,
        ...(textChanged ? {
          question: fd.question, response: fd.response, responses: fd.responses, responseIndex: fd.responseIndex,
          tokenCount: fd.tokenCount, source: fd.source ?? { question: fd.question, response: fd.response },
        } : {}),
        ...(textChanged || attachmentsGrew ? { attachments } : {}),
        ...(processChanged && fd.processText !== undefined ? { processText: fd.processText } : {}),
        ...(processTextsChanged && fd.processTexts !== undefined ? { processTexts: fd.processTexts } : {}),
        ...(tracesChanged && fd.processTraces !== undefined ? { processTraces: fd.processTraces } : {}),
        ...(toolsChanged && fd.toolSummary !== undefined ? { toolSummary: fd.toolSummary, toolTokenCount: fd.toolTokenCount, toolDetailsDeferred: fd.toolDetailsDeferred ?? match.data.toolDetailsDeferred } : {}),
        ...(agentChanged && fd.agentSession !== undefined ? { agentSession: fd.agentSession } : {}),
        ...(sourceChanged ? { importSource: mergedSource } : {}),
      },
    };
    updated.set(match.id, next);
    if (textChanged) anyUpdate = true;
  }
  if (updated.size > 0) nodes = nodes.map((n) => updated.get(n.id) ?? n);

  // Fill missing turns. A missing turn can sit in the middle (a history
  // recovered across compaction): insert it between its built parent and
  // the already-mapped child, shifting that child's subtree down so the
  // arrow order stays intact and no earlier card is rewritten.
  const builtById = new Map(built.nodes.map((n) => [n.id, n]));
  const added: string[] = [];
  const pushEdge = (source: string, target: string, template?: ThoughtEdge): void => {
    if (!source || !target) return;
    if (edges.some((e) => e.source === source && e.target === target && !e.data?.isCrossLink)) return;
    edges.push({
      id: generateId(), source, target, type: 'smoothstep',
      ...(template?.sourceHandle ? { sourceHandle: template.sourceHandle } : {}),
      ...(template?.targetHandle ? { targetHandle: template.targetHandle } : {}),
      ...(template?.style ? { style: template.style } : {}),
      ...(template?.markerEnd ? { markerEnd: template.markerEnd } : {}),
      ...(template?.data && !template.data.isBranchFromSelection ? { data: template.data } : {}),
    } as ThoughtEdge);
  };
  const shiftSubtree = (rootId: string, delta: number): void => {
    const ids = new Set([rootId, ...getDescendantIds(rootId, edges)]);
    nodes = nodes.map((n) => (ids.has(n.id) ? { ...n, position: { x: n.position.x, y: n.position.y + delta } } : n));
  };

  for (const turn of missing) {
    const created: ThoughtNode = {
      ...turn,
      position: { ...turn.position },
      data: { ...turn.data },
    };
    const parentBuilt = built.edges
      .filter((e) => e.target === turn.id && !e.data?.isCrossLink)
      .map((e) => builtById.get(e.source))
      .find((n): n is ThoughtNode => !!n && isQaTurn(n));
    const childBuilt = built.edges
      .filter((e) => e.source === turn.id && !e.data?.isCrossLink)
      .map((e) => builtById.get(e.target))
      .find((n): n is ThoughtNode => !!n && isQaTurn(n) && canvasByBuiltId.has(n.id));
    const parentCanvas = parentBuilt ? canvasByBuiltId.get(parentBuilt.id) : undefined;
    const parentNode = parentCanvas ? nodes.find((n) => n.id === parentCanvas) : anchor;
    const childCanvas = childBuilt ? canvasByBuiltId.get(childBuilt.id) : undefined;
    const childNode = childCanvas ? nodes.find((n) => n.id === childCanvas) : undefined;
    const height = nodeHeight(created);
    if (parentNode) {
      const parentEdge = childNode ? edges.find((e) => e.source === parentNode.id && e.target === childNode.id && !e.data?.isCrossLink) : undefined;
      const y = parentNode.position.y + nodeHeight(parentNode) + LAYOUT_V_GAP;
      if (childNode && parentEdge) {
        shiftSubtree(childNode.id, height + LAYOUT_V_GAP);
        edges = edges.filter((e) => e.id !== parentEdge.id);
        pushEdge(parentNode.id, created.id, parentEdge);
        pushEdge(created.id, childNode.id, parentEdge);
      } else {
        pushEdge(parentNode.id, created.id);
      }
      created.position = { x: parentNode.position.x, y };
    } else if (childNode) {
      created.position = { x: childNode.position.x - 60, y: Math.max(0, childNode.position.y - height - LAYOUT_V_GAP) };
      pushEdge(created.id, childNode.id);
    } else {
      const maxX = nodes.length ? Math.max(...nodes.map((n) => n.position.x)) : 0;
      created.position = { x: maxX + 560, y: 0 };
      if (anchor) pushEdge(anchor.id, created.id);
    }
    nodes.push(created);
    canvasByBuiltId.set(turn.id, created.id);
    added.push(created.id);
  }

  if (updated.size > 0 || added.length > 0) {
    if (added.length > 0) store.pushHistory();
    useStore.setState({ nodes, edges });
    if (added.length > 0) useStore.getState().pushHistory();
    useStore.getState().recomputeStaleness();
  }

  if (added.length > 0 || anyUpdate) {
    await patchLedgerEntry(hit.project.id, conv.sessionId!, {
      importedCount: qa.length,
      tailNodeId: canvasByBuiltId.get(tailQaId) ?? anchor?.id ?? added.at(-1) ?? '',
    });
  }
  if (opts.focusOnRefresh !== false) {
    useUiStore.getState().setArrivalFocusNodeId(added.at(-1) ?? canvasByBuiltId.get(tailQaId) ?? anchor?.id ?? null);
  }
  return added.length > 0 ? { kind: 'appended', turns: added.length } : { kind: 'opened' };
}


/** How much of this canvas is one of a kind? Coverage is a RELATIONSHIP
 *  question: only nodes whose provenance matches the MAIN subscribed
 *  session count as rebuildable (recast rebuilds the main line only).
 *  Chapters, branches, foreign-provenance pastes, hand-made nodes and
 *  drifted text are all unique here — conservative on purpose. */
export type CanvasUniqueness = 'native' | 'pristine-mirror' | 'diverged-mirror';

export async function canvasUniqueness(projectId: string): Promise<CanvasUniqueness> {
  const { projects, activeId } = useProjects.getState();
  const meta = projects.find((p) => p.id === projectId);
  if (!meta?.sourceSession) return 'native';
  if ((meta.sourceSession.chapters?.length ?? 0) > 0 || (meta.sourceSession.branches?.length ?? 0) > 0) {
    return 'diverged-mirror'; // a multi-session composition is always unique
  }
  let nodes: ThoughtNode[];
  if (projectId === activeId) {
    nodes = useStore.getState().nodes;
  } else {
    const { get: idbGet } = await import('idb-keyval');
    const raw = await idbGet(projectStorageKey(projectId));
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      nodes = (parsed?.state?.nodes ?? []) as ThoughtNode[];
    } catch { return 'diverged-mirror'; } // unreadable — warn high, never low
  }
  const sid = meta.sourceSession.sessionId;
  const mirror = nodes.filter((n) => isQaTurn(n) && n.data.importSource?.sessionId === sid);
  const diverged =
    nodes.some((n) => !n.data.importSource)
    || nodes.some((n) => n.data.importSource && n.data.importSource.sessionId !== sid)
    || mirror.filter((n) => n.data.source).length < meta.sourceSession.importedCount
    || mirror.some((n) => n.data.source && (n.data.question !== n.data.source.question || n.data.response !== n.data.source.response));
  return diverged ? 'diverged-mirror' : 'pristine-mirror';
}

export { subscribedSessionIds };

/** Deletion IS unsubscription. After nodes are removed, any subscribed
 *  session with no surviving mirror node on the ACTIVE canvas loses its
 *  ledger entry: listening stops, nothing regrows from a canvas the
 *  user just weeded. (Undo restores the nodes but not the entry — the
 *  toast points at the atlas, where reopening resubscribes.) */
export async function unsubscribeOrphanedSessions(): Promise<void> {
  // never judge a ledger before its canvas exists: boot hydration races
  // this call on startup, and an un-hydrated store reads as "zero
  // mirror nodes" — which once mass-unsubscribed healthy canvases.
  // After the await, an empty canvas is the truth, not an artifact.
  const { bootProjects } = await import('../../store/projects');
  await bootProjects();
  const { projects, activeId } = useProjects.getState();
  const meta = projects.find((p) => p.id === activeId);
  if (!meta?.sourceSession) return;
  const subscribed = subscribedSessionIds(meta);
  if (subscribed.length === 0) return;
  const alive = new Set<string>();
  for (const n of useStore.getState().nodes) {
    if (!isQaTurn(n)) continue;
    const sid = n.data.importSource?.sessionId;
    if (sid) alive.add(sid);
  }
  const orphaned = subscribed.filter((sid) => !alive.has(sid));
  if (orphaned.length === 0) return;
  for (const sid of orphaned) await removeLedgerEntry(meta.id, sid);
  // identity is announced, not implied: when the last subscription goes,
  // the canvas says out loud that it is native again
  const after = useProjects.getState().projects.find((p) => p.id === meta.id);
  const key = after?.sourceSession ? 'toast.unsubscribed' : 'toast.unsubscribedNative';
  toast('info', fmt(t(key), { n: orphaned.length }), 8000);
}

/** Curate several sessions onto ONE canvas. Every session mounts as an
 *  EQUAL chapter (empty-main container, no main line), laid out as
 *  side-by-side columns with NO cross-links: the sessions share no
 *  context, and a wire is context, so drawing one would be a lie — the
 *  joins are the curator's to wire. Each chapter keeps its own ledger
 *  entry, so every session listens and appends independently. Sessions
 *  already subscribed elsewhere are skipped (one session, one canvas). */
export async function mergeSessionsIntoProject(
  convs: (import('../import-chat').ImportableConversation | null)[],
  projectId?: string,
): Promise<{ mounted: number; skipped: number; projectId: string } | null> {
  const real = convs.filter((c): c is NonNullable<(typeof convs)[number]> => !!c && !!c.sessionId);
  if (real.length === 0) return null;
  const pid = projectId
    ?? await createProject(fmt(t('atlas.mergedName'), { title: real[0].title.slice(0, 24), n: real.length }));
  await switchProject(pid);
  useStore.getState().pushHistory();
  let mounted = 0, skipped = 0;
  for (const conv of real) {
    const sid = conv.sessionId!; // narrowed by the filter above
    if (findSubscription(sid)) { skipped++; continue; }
    const built = conv.build();
    if (built.nodes.length === 0) { skipped++; continue; }
    const qa = built.nodes.filter(isQaTurn);
    const cur = useStore.getState().nodes;
    const rightEdge = cur.reduce((acc, n) => Math.max(acc, n.position.x + (n.width ?? n.measured?.width ?? 540)), -Infinity);
    const topEdge = cur.reduce((acc, n) => Math.min(acc, n.position.y), Infinity);
    const chainLeft = Math.min(...built.nodes.map((n) => n.position.x));
    const chainTop = Math.min(...built.nodes.map((n) => n.position.y));
    const dx = (Number.isFinite(rightEdge) ? rightEdge + 180 : 0) - chainLeft;
    const dy = (Number.isFinite(topEdge) ? topEdge : 0) - chainTop;
    const moved = built.nodes.map((n): ThoughtNode => ({ ...n, position: { x: n.position.x + dx, y: n.position.y + dy } }));
    const inSet = new Set(moved.map((n) => n.id));
    const innerEdges = built.edges.filter((e) => inSet.has(e.source) && inSet.has(e.target));
    useStore.setState((st) => ({ nodes: [...st.nodes, ...moved], edges: [...st.edges, ...innerEdges] }));
    await registerLedgerEntry(pid, 'chapter', {
      sessionId: sid, runner: conv.source, importedCount: qa.length,
      tailNodeId: qa.at(-1)?.id ?? moved[moved.length - 1].id,
    });
    mounted++;
  }
  useStore.getState().pushHistory();
  const last = useStore.getState().nodes.at(-1);
  if (mounted > 0 && last) useUiStore.getState().setArrivalFocusNodeId(last.id);
  return { mounted, skipped, projectId: pid };
}

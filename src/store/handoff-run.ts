// Automatic handoff before a new user request, for Codex and DSH agent
// turns. The chain is real nodes: previous turn -> handoff -> handover ->
// the request the person just sent. The handoff node continues or reads the
// old session and produces the document; the handover node starts a brand
// new session with only that document; the request then continues the new
// session. The node kinds are 'handoff' and 'handover' so the canvas can
// render them as distinct compact markers and exclude them from turn counts.

import type { StoreApi } from 'zustand';
import type { ThoughtEdge, ThoughtNode, ThoughtData } from '../types';
import type { StoreState } from './types';
import { generateId } from '../utils';
import { placeNewNodes } from '../lib/layout';
import { COLORS } from '../lib/constants';
import { buildContext } from './context-builder';
import { shownStaleIds } from '../lib/stale-judge';
import { runNodeGeneration } from './streaming';
import { toast, useUiStore, recallSnapshot, thinkingSnapshot } from '../lib/ui-store';
import { getModelsOnce } from '../lib/use-models';
import { runtimeOf } from '../lib/agents/agent-runtime';
import { handoffFileName, handoffPrompt, handoverPrompt, turnsSinceHandover } from '../lib/agents/handoff';
import { t } from '../i18n';

type Set = StoreApi<StoreState>['setState'];
type Get = StoreApi<StoreState>['getState'];

const locks = new Set<string>();

/** Shape shared by the two machine-written nodes. They are ordinary Q&A
 *  nodes for the store, so they keep versions, agent provenance and the
 *  process panel; only their prompt and kind differ. */
function machineData(stepKind: 'handoff' | 'handover', model: string, question: string, extra: Partial<ThoughtData>): ThoughtData {
  const now = new Date().toISOString();
  return {
    question,
    createdAt: now,
    askedAt: now,
    model,
    response: '',
    responses: [],
    responseIndex: -1,
    isCollapsed: false,
    isEditing: false,
    isEditingResponse: false,
    isLoading: true,
    tokenCount: 0,
    highlights: [],
    highlightMode: 'tag',
    attachments: [],
    excludedAttachmentIds: [],
    includedAttachmentIds: [],
    roleMode: 'inherit',
    isRoot: false,
    isBranch: false,
    webSearch: useUiStore.getState().webSearchEnabled,
    scholarSearch: useUiStore.getState().scholarSearchEnabled,
    thinking: thinkingSnapshot(model),
    stepKind,
    ...recallSnapshot(),
    ...extra,
  };
}

function wire(source: string, target: string, branch: boolean, branchYRatio?: number): ThoughtEdge {
  const base = {
    id: `edge-${source}-${target}`,
    source,
    target,
    type: 'smoothstep' as const,
    animated: false,
  };
  if (branch) {
    return {
      ...base,
      sourceHandle: 'branch',
      targetHandle: 'left',
      style: { stroke: COLORS.warm, strokeWidth: 2 },
      markerEnd: { type: 'arrowclosed' as const, color: COLORS.warm, width: 18, height: 18 },
      data: { isBranchFromSelection: true, branchYRatio: branchYRatio ?? 0.5 },
    };
  }
  return {
    ...base,
    sourceHandle: 'continue',
    targetHandle: 'top',
    style: { stroke: COLORS.accent, strokeWidth: 2 },
    markerEnd: { type: 'arrowclosed' as const, color: COLORS.accent, width: 18, height: 18 },
    data: {},
  };
}

function addNode(set: Set, node: ThoughtNode, edge: ThoughtEdge): void {
  set((state) => {
    const nodes = placeNewNodes([...state.nodes, node], [...state.edges, edge], [node.id]);
    return { nodes, edges: [...state.edges, edge], selectedNodeId: node.id };
  });
}

/** Mark a handoff/handover node failed when no usable document came back. */
function failedText(node: ThoughtNode | undefined): boolean {
  const d = node?.data;
  const text = (d?.response ?? '').trim();
  if (!text || d?.generationFailed) return true;
  return text === t('node.failedPlaceholder') || text === t('node.stoppedPlaceholder') || text === t('node.emptyResponse');
}

/** Resolve the model that will receive the person's request. A pinned model
 *  on the line wins; then the global picker; then the server default. */
export async function resolveHandoffModel(inheritedModel?: string): Promise<string | undefined> {
  if (inheritedModel) return inheritedModel;
  const selected = useUiStore.getState().selectedModel ?? undefined;
  if (selected) return selected;
  return (await getModelsOnce().catch(() => null))?.default ?? undefined;
}

/** Before the next request, insert and run handoff -> handover when the
 *  canvas is configured for it and the chain has reached the turn count.
 *  Returns the node the request should hang from (the handover on success,
 *  the failed handoff when the document could not be produced), plus the
 *  pinned model both machine nodes used. */
export async function maybeAutoHandoff(
  set: Set,
  get: Get,
  input: { parentId?: string; inheritedModel?: string; focus: string; branchContext?: string; branchYRatio?: number },
): Promise<{ parentId: string; model: string } | { busy: true } | null> {
  const { parentId, focus, branchContext } = input;
  if (!parentId || !window.desktopAgents) return null;
  // Dynamic: projects.ts subscribes to the main store at module load, and
  // this module is reached from the store's import graph (llm slice).
  const { useProjects } = await import('./projects');
  const projects = useProjects.getState();
  const meta = projects.projects.find((p) => p.id === projects.activeId);
  if (!meta || meta.kind === 'paradigm') return null;
  const threshold = Number(meta.handoffTurns ?? 0);
  if (!(threshold > 0)) return null;
  if (turnsSinceHandover(parentId, get().nodes, get().edges) < threshold) return null;
  const model = await resolveHandoffModel(input.inheritedModel);
  if (!model) return null;
  const runtime = runtimeOf(model);
  if (runtime !== 'codex' && runtime !== 'dsh') return null;
  if (!window.desktopAgents) return null;
  // Do not let two requests on one canvas start overlapping handoff chains.
  if (locks.has(meta.id)) return { busy: true };

  locks.add(meta.id);
  try {
    const now = new Date().toString();
    const prompt = handoffPrompt(now, focus, branchContext);
    const handoffId = generateId();
    const parentContext = buildContext(parentId, get().nodes, get().edges, undefined, undefined, undefined, shownStaleIds(get()));
    const handoff = {
      id: handoffId,
      type: 'thought' as const,
      position: { x: 0, y: 0 },
      dragHandle: '.drag-handle',
      data: machineData('handoff', model, t('handoff.nodeLabel'), {
        handoffFocus: focus,
        handoffPrompt: prompt,
        isBranch: !!branchContext,
        ...(branchContext ? { branchContext } : {}),
      }),
    } satisfies ThoughtNode;
    addNode(set, handoff, wire(parentId, handoffId, !!branchContext, input.branchYRatio));

    await runNodeGeneration(set, get, handoffId, {
      question: prompt,
      messages: [...parentContext.messages, { role: 'user', content: prompt }],
      images: parentContext.images,
      sources: parentContext.sources,
    });

    const handoffAfter = get().nodes.find((n) => n.id === handoffId);
    const doc = (handoffAfter?.data.response ?? '').trim();
    if (!handoffAfter || failedText(handoffAfter)) {
      // Leave the failed marker in the chain: deleting it would orphan any
      // session/ledger it already adopted. The request still runs from it.
      toast('error', t('handoff.autoFailed'));
      return { parentId: handoffId, model };
    }

    // The host confines this write to <tmpdir>/thoughtdag-handoffs. The
    // document itself is already in the node's response, so a failed write
    // still leaves the handover with the full text.
    let handoffFile: string | undefined;
    const write = window.desktopAgents.writeHandoff;
    if (typeof write === 'function') {
      try { handoffFile = (await write.call(window.desktopAgents, handoffFileName(handoffId), doc))?.path ?? undefined; } catch { /* toast below */ }
    }
    if (handoffFile) {
      set((state) => ({
        nodes: state.nodes.map((n) => n.id === handoffId ? { ...n, data: { ...n.data, handoffFile } } : n),
      }));
    } else if (typeof write === 'function') {
      toast('info', t('handoff.fileFailed'));
    }

    const handoverId = generateId();
    const handoverNow = new Date().toString();
    const handoverPromptText = handoverPrompt(handoverNow, doc, handoffFile);
    const handover = {
      id: handoverId,
      type: 'thought' as const,
      position: { x: 0, y: 0 },
      dragHandle: '.drag-handle',
      data: machineData('handover', model, t('handoff.handoverLabel'), {
        handoffPrompt: handoverPromptText,
        handoffSourceId: handoffId,
        ...(handoffFile ? { handoffFile } : {}),
      }),
    } satisfies ThoughtNode;
    addNode(set, handover, wire(handoffId, handoverId, false));
    await runNodeGeneration(set, get, handoverId, {
      question: handoverPromptText,
      messages: [{ role: 'user', content: handoverPromptText }],
      images: [],
      sources: [],
    });
    return { parentId: handoverId, model };
  } finally {
    locks.delete(meta.id);
  }
}

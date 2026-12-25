import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createIdbObjectStorage } from '../lib/persistence';
import { isViewerMode } from '../lib/viewer';
import type { ThoughtNode } from '../types';
import type { StoreState, PersistedState } from './types';
import { buildContext } from './context-builder';
import { autoLayout, cleanupImportAnnotations, normalizeSubagentPositions } from '../lib/layout';
import { createHistorySlice } from './slices/history';
import { createNodeSlice } from './slices/nodes';
import { createLlmSlice } from './slices/llm';
import { createRoleSlice } from './slices/roles';
import { createHighlightSlice } from './slices/highlights';
import { createAttachmentSlice } from './slices/attachments';
import { createEvaluatorSlice } from './slices/evaluator';
import { createEventSlice } from './slices/events';
import { migrateLegacyTools } from '../lib/legacy-tools';

// Reset transient UI flags — applied both when persisting and when rehydrating,
// so a refresh mid-stream/mid-edit never restores a node stuck in loading state.
export function stripTransient(nodes: ThoughtNode[]): ThoughtNode[] {
  return nodes.map((n) => {
    const migrated = migrateLegacyTools(n.data);
    return {
      ...n,
      selected: false,
      data: {
        ...migrated,
        isLoading: false,
        isEditing: false,
        isEditingResponse: false,
        restreaming: undefined,
        pendingApprovals: undefined,
        agentTrace: undefined,
        liveText: undefined,
        toolDetails: undefined,
        toolDetailsLoaded: undefined,
        attachments: (migrated.attachments || []).map((a) =>
          a.isExtracting ? { ...a, isExtracting: false } : a
        ),
      },
    };
  });
}

export const useStore = create<StoreState>()(persist((...a) => ({
  ...createHistorySlice(...a),
  ...createNodeSlice(...a),
  ...createLlmSlice(...a),
  ...createRoleSlice(...a),
  ...createHighlightSlice(...a),
  ...createAttachmentSlice(...a),
  ...createEvaluatorSlice(...a),
  ...createEventSlice(...a),
}), {
  // Placeholder name — bootProjects() (src/store/projects.ts) points this at
  // the active project's key via persist.setOptions() before rehydrating.
  name: 'thoughtdag',
  version: 1,
  skipHydration: true,
  // Viewer mode is a guest session: nothing it does may touch local storage —
  // decided HERE at store creation so no early set() can race a later swap.
  storage: isViewerMode
    ? { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    : createIdbObjectStorage<PersistedState>(),
  // Persist only the graph. Undo history (full-graph snapshots ×50) and
  // selection are session-scoped and would bloat the stored payload.
  partialize: (state): PersistedState => ({
    nodes: stripTransient(state.nodes),
    edges: state.edges.map((e) => (e.selected ? { ...e, selected: false } : e)),
    events: state.events,
  }),
  merge: (persisted, current) => {
    const p = (persisted ?? { nodes: [], edges: [] }) as PersistedState;
    let nodes = stripTransient(p.nodes ?? []);
    let edges = (p.edges ?? []).map((e) => (e.selected ? { ...e, selected: false } : e));
    // Old canvases wired compaction notes into the chain and could have
    // duplicate notes. Repair once, then re-seat the cards in their arrow
    // order; clean canvases are left exactly as the user arranged them.
    const cleaned = cleanupImportAnnotations(nodes, edges);
    if (cleaned.changed) {
      nodes = autoLayout(cleaned.nodes, cleaned.edges);
      edges = cleaned.edges;
    } else {
      nodes = cleaned.nodes;
      edges = cleaned.edges;
    }
    // Old canvases may have subagent branches spread one per column; bring
    // each turn's children back beside it (the user's other nodes stay put).
    nodes = normalizeSubagentPositions(nodes, edges);
    return {
      ...current,
      nodes,
      edges,
      events: p.events ?? [],
      // The restored graph becomes the base snapshot of the undo stack.
      history: [{ nodes, edges }], // shallow baseline — updates never mutate
      historyIndex: 0,
    };
  },
  // Surface rehydration failures — zustand's hydrate() swallows them silently,
  // which would leave the app stuck behind the hydration gate.
  onRehydrateStorage: () => (_state, error) => {
    if (error) console.error('[thoughtdag] rehydration failed:', error);
  },
}));

// Staleness watcher: whenever the graph itself changes (any source — edits,
// generation, undo, project switch, rehydration), recompute which answers
// now predate their upstream. Debounced so streaming chunks coalesce.
let staleTimer: ReturnType<typeof setTimeout> | undefined;
useStore.subscribe((s, prev) => {
  if (s.nodes === prev.nodes && s.edges === prev.edges) return;
  clearTimeout(staleTimer);
  staleTimer = setTimeout(() => useStore.getState().recomputeStaleness(), 400);
});

// Debug: expose store for testing (DEV only)
if (import.meta.env.DEV && typeof window !== 'undefined') {
  Object.assign(window, { __store: useStore, __buildContext: buildContext });
  // the bundle compiler rides along for protocol fixture tests
  void import('../lib/context-bundle').then((m) => {
    Object.assign(window, { __compileBundle: m.compileContextBundle, __graphSnapshotHash: m.graphSnapshotHash });
  });
}

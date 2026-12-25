import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../store';
import { useProjects } from '../../store/projects';
import { appendTurn, clonePlan, emptyPlan } from './fixed';
import { collectCanvasTurns, groupingSessionId } from './projection';
import { loadMeta, saveMeta, type TurnGroupMeta } from './store';
import type { GroupPlan, TurnRef } from './types';

interface LoadedMeta {
  projectId: string;
  meta: TurnGroupMeta;
}

export interface TurnGroupsRuntime {
  projectId: string;
  sessionId: string;
  turns: TurnRef[];
  meta: TurnGroupMeta | null;
  plan: GroupPlan;
  commitPlan: (next: GroupPlan | ((current: GroupPlan) => GroupPlan)) => void;
  updateMeta: (next: TurnGroupMeta | ((current: TurnGroupMeta) => TurnGroupMeta)) => void;
}

// The active canvas's persisted grouping plan, shared by the canvas
// projection and the turn-groups panel. The plan is derived from the live
// turns on every render and only its membership is persisted.
export function useTurnGroups(): TurnGroupsRuntime {
  const nodes = useStore((s) => s.nodes);
  const projectId = useProjects((s) => s.activeId) ?? '';
  const sourceSession = useProjects((s) => s.projects.find((p) => p.id === s.activeId)?.sourceSession);
  const [loaded, setLoaded] = useState<LoadedMeta | null>(null);
  const loadedRef = useRef<LoadedMeta | null>(null);

  const applyLoaded = useCallback((next: LoadedMeta | null) => {
    loadedRef.current = next;
    setLoaded(next);
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    void loadMeta(projectId).then((m) => {
      if (alive) applyLoaded({ projectId, meta: m });
    });
    return () => { alive = false; };
  }, [projectId, applyLoaded]);

  const meta = loaded && loaded.projectId === projectId ? loaded.meta : null;
  const sessionId = groupingSessionId(sourceSession);
  const turns = useMemo(() => collectCanvasTurns(nodes, sourceSession), [nodes, sourceSession]);

  const plan = useMemo(() => {
    if (!meta) return emptyPlan(sessionId);
    const p = clonePlan(meta.plans[sessionId] ?? emptyPlan(sessionId));
    let changed = false;
    for (const turn of turns) {
      if (p.groups.some((g) => turn.seq >= g.startSeq && turn.seq <= g.endSeq)) continue;
      if (appendTurn(p, turn)) changed = true;
    }
    return changed ? { ...p, revision: p.revision + 1 } : p;
  }, [meta, sessionId, turns]);

  useEffect(() => {
    if (!meta) return;
    const stored = meta.plans[sessionId];
    if (stored && stored.revision === plan.revision && stored.groups.length === plan.groups.length
      && stored.groups.every((g, i) => g.id === plan.groups[i].id && g.endSeq === plan.groups[i].endSeq)) return;
    const next = { ...meta, plans: { ...meta.plans, [sessionId]: plan } };
    // Keep the functional updaters current without making this effect a
    // render-triggering state write; the derived plan already exposes it.
    loadedRef.current = { projectId, meta: next };
    void saveMeta(projectId, next);
  }, [meta, plan, sessionId, projectId]);

  const updateMeta = useCallback((updater: TurnGroupMeta | ((current: TurnGroupMeta) => TurnGroupMeta)) => {
    const prev = loadedRef.current;
    if (!prev || prev.projectId !== projectId) return;
    const nextMeta = typeof updater === 'function' ? updater(prev.meta) : updater;
    applyLoaded({ projectId, meta: nextMeta });
    void saveMeta(projectId, nextMeta);
  }, [applyLoaded, projectId]);

  const commitPlan = useCallback((updater: GroupPlan | ((current: GroupPlan) => GroupPlan)) => {
    const prev = loadedRef.current;
    if (!prev || prev.projectId !== projectId) return;
    const current = prev.meta.plans[sessionId] ?? emptyPlan(sessionId);
    const nextPlan = typeof updater === 'function' ? updater(current) : updater;
    const nextMeta = { ...prev.meta, plans: { ...prev.meta.plans, [sessionId]: nextPlan } };
    applyLoaded({ projectId, meta: nextMeta });
    void saveMeta(projectId, nextMeta);
  }, [applyLoaded, projectId, sessionId]);

  return { projectId, sessionId, turns, meta, plan, commitPlan, updateMeta };
}

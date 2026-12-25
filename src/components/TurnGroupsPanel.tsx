import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, GitBranch, Layers, Loader2, Maximize2, Minimize2, RefreshCw, Sparkles, Split, X } from 'lucide-react';
import { useStore } from '../store';
import { useUiStore, toast } from '../lib/ui-store';
import { useT, fmt } from '../i18n';
import { Markdown } from './Markdown';
import ProcessSection from './focus-panel/ProcessSection';
import type { ThoughtNode } from '../types';
import { toGroupCard, toTurnOutline, groupTurns, groupStatus } from '../lib/turn-group/projection';
import { validatePlan, previewRegroup, applyProposal } from '../lib/turn-group/fixed';
import type { TurnRef, TurnGroup, ForkLink, RegroupProposal, GroupPlan } from '../lib/turn-group/types';
import { GROUP_SIZE_PRESETS } from '../lib/turn-group/types';
import { forkCountForTurns, forkFromTurn, checkForkable } from '../lib/turn-group/fork';
import { makeNativeFork } from '../lib/turn-group/native-fork';
import { requestSemanticBoundaries, proposalFromBoundaries, describeProposal } from '../lib/turn-group/semantic';
import { generateGroupSummary, applySummary, withSummaryState, mayOverwriteSummary } from '../lib/turn-group/summary';
import type { TurnGroupsRuntime } from '../lib/turn-group/use-turn-groups';
import { buildGroupActivity, type GroupActivity, type TurnActivity } from '../lib/turn-group/activity';

// Turn Groups panel — the L0/L1/L2 progressive presentation (design §3.1).
//
//   L0  a group card: title/range/summary/status; no turn rows, no items
//   L1  expand: the group's TurnOutline list in a VIRTUAL list (only the
//       visible rows are mounted); no Items, no full body
//   L2  open a turn: a detail drawer, paginated Items
//
// Collapsing a group UNMOUNTS its list, drawer and subscriptions (I5) — the
// expanded subtree is simply not rendered. Late responses are dropped by a
// generation counter.

const ROW_H = 66;
const OVERSCAN = 3;

/** A virtual list: only rows inside the viewport (+overscan) mount. */
function VirtualTurnList({ turns, activityById, onOpen, forkCounts, onFork, forkingId }: {
  turns: TurnRef[];
  activityById: Map<string, TurnActivity>;
  onOpen: (turn: TurnRef) => void;
  forkCounts: Map<string, number>;
  onFork: (turn: TurnRef) => void;
  forkingId: string | null;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(330);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const end = Math.min(turns.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);
  const visible = turns.slice(start, end);

  return (
    <div
      ref={ref}
      className="max-h-[330px] overflow-y-auto mt-1.5"
      onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
      role="list"
      aria-label={t('tg.turnList')}
    >
      <div style={{ height: turns.length * ROW_H, position: 'relative' }}>
        {visible.map((turn, i) => {
          const outline = toTurnOutline(turn, forkCounts.get(turn.id) ?? 0);
          const forkable = outline.forkable;
          const activity = activityById.get(turn.id);
          const question = activity?.question || outline.summary || '…';
          const outcome = activity?.outcome || '';
          const actions = [
            (activity?.toolCount ?? 0) > 0 ? fmt(t('tg.activityTools'), { n: activity!.toolCount }) : '',
            (activity?.fileCount ?? 0) > 0 ? fmt(t('tg.activityFiles'), { n: activity!.fileCount }) : '',
            (activity?.changedFileCount ?? 0) > 0 ? fmt(t('tg.activityChanged'), { n: activity!.changedFileCount }) : '',
            (activity?.subagentCount ?? 0) > 0 ? fmt(t('tg.activitySubagents'), { n: activity!.subagentCount }) : '',
          ].filter(Boolean);
          return (
            <div
              key={turn.id}
              role="listitem"
              style={{ position: 'absolute', top: (start + i) * ROW_H, height: ROW_H, left: 0, right: 0 }}
              className="flex items-start gap-2 px-2 py-1.5 border-b border-line/50"
              data-turn-row={turn.id}
            >
              <span className="mt-0.5 text-2xs font-mono text-ink-faint w-8 shrink-0">{outline.seq}</span>
              <button
                className="flex-1 min-w-0 text-left group"
                onClick={() => onOpen(turn)}
                onDoubleClick={() => onOpen(turn)}
                title={[question, outcome].filter(Boolean).join('\n')}
                data-turn-open={turn.id}
              >
                <div className="text-xs text-ink truncate group-hover:text-accent transition-colors">{question}</div>
                {outcome && outcome !== question && (
                  <div className="mt-0.5 text-2xs text-ink-muted line-clamp-1">{outcome}</div>
                )}
                {actions.length > 0 && (
                  <div className="mt-0.5 flex items-center gap-1.5 truncate text-2xs text-ink-faint">
                    {actions.map((action) => <span key={action} className="shrink-0">{action}</span>)}
                  </div>
                )}
              </button>
              <span className="mt-0.5 text-2xs text-ink-faint shrink-0">{t(`tg.status.${outline.status}` as 'tg.status.completed')}</span>
              {outline.forkCount > 0 && (
                <span className="text-2xs text-accent shrink-0 inline-flex items-center gap-0.5" title={t('tg.forkBadge')}>
                  <GitBranch size={11} strokeWidth={1.75} />{outline.forkCount}
                </span>
              )}
              {/* Fork belongs to the TURN, never the group; a running turn is
                  disabled here and re-checked server-side (design §6.4). */}
              <button
                className="shrink-0 text-2xs text-ink-faint hover:text-accent disabled:opacity-30 disabled:cursor-not-allowed inline-flex items-center gap-0.5 transition-colors"
                onClick={(e) => { e.stopPropagation(); onFork(turn); }}
                disabled={!forkable || forkingId === turn.id}
                title={forkable ? t('tg.fork') : t('tg.forkUnavailable')}
                aria-label={`${t('tg.fork')} ${outline.seq}`}
                data-turn-fork={turn.id}
              >
                {forkingId === turn.id ? <Loader2 size={12} className="animate-spin" /> : <Split size={12} strokeWidth={1.75} />}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** L2: the turn detail drawer — full Items, rendered only while open. */
function TurnDetailDrawer({ node, onClose, onLocate }: { node: ThoughtNode; onClose: () => void; onLocate: (id: string) => void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);

  // The detail lives after the group's virtual list and subagent block, so
  // it can open below the drawer's visible area. Bring it into view.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      ref.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [node.id]);

  return (
    <div ref={ref} className="mt-2 border border-line rounded-xl bg-surface p-3" data-turn-detail={node.id}>
      <div className="flex items-center gap-2 mb-2">
        <span className="text-2xs font-semibold text-ink-muted uppercase tracking-wide">{t('tg.detail')}</span>
        <div className="flex-1" />
        <button
          onClick={() => { onClose(); onLocate(node.id); }}
          className="text-2xs text-accent bg-accent/10 hover:bg-accent/20 rounded-full px-2 py-0.5 transition-colors"
          data-turn-locate
        >
          {t('tlov.locate')}
        </button>
        <button onClick={onClose} className="text-ink-faint hover:text-ink" aria-label={t('tg.closeDetail')}>
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>
      <div className="text-xs text-ink-muted mb-1">{t('tg.question')}</div>
      <p className="text-sm text-ink whitespace-pre-wrap break-words mb-3">{node.data.question}</p>
      <div className="text-xs text-ink-muted mb-1">{t('tg.answer')}</div>
      <div className="max-h-[320px] overflow-y-auto text-sm">
        <Markdown>{node.data.response}</Markdown>
      </div>
      <div className="mt-3">
        <ProcessSection nodeId={node.id} data={node.data} />
      </div>
    </div>
  );
}

/** Preview dialog: a regroup / semantic proposal is shown and confirmed —
 *  it is never applied silently (design §4.3). */
function ProposalPreview({ plan, proposal, onCancel, onApply }: {
  plan: GroupPlan;
  proposal: RegroupProposal;
  onCancel: () => void;
  onApply: () => void;
}) {
  const t = useT();
  const impact = describeProposal(plan, proposal);
  return (
    <div className="absolute inset-0 z-20 bg-ink/25 flex items-center justify-center p-4" onClick={onCancel}>
      <div className="bg-card border border-line rounded-2xl shadow-xl w-[420px] max-h-[70%] flex flex-col" onClick={(e) => e.stopPropagation()} data-proposal-preview>
        <div className="px-4 pt-3.5 pb-2.5 border-b border-line">
          <div className="text-sm font-semibold text-ink">{t('tg.previewTitle')}</div>
          <div className="text-2xs text-ink-muted mt-0.5">
            {fmt(t('tg.previewImpact'), { replaces: impact.replaces, creates: impact.creates, calls: impact.modelCalls })}
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-2 space-y-1.5">
          {proposal.groups.map((g) => (
            <div key={g.id} className="text-xs border border-line rounded-lg px-2.5 py-1.5" data-proposal-group={g.id}>
              <div className="flex items-center gap-2">
                <span className="font-medium text-ink truncate">{g.title || `第 ${g.startSeq}–${g.endSeq} 轮`}</span>
                <span className="text-2xs text-ink-faint shrink-0">Turn {g.startSeq}–{g.endSeq}</span>
              </div>
              {g.summary && <p className="text-2xs text-ink-muted mt-0.5 line-clamp-2">{g.summary}</p>}
            </div>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-line">
          <button onClick={onCancel} className="text-xs text-ink-muted hover:text-ink px-3 py-1.5 rounded-lg hover:bg-wash transition-colors" data-proposal-cancel>
            {t('tg.cancel')}
          </button>
          <button onClick={onApply} className="text-xs bg-accent hover:bg-accent-strong text-white px-3 py-1.5 rounded-lg transition-colors" data-proposal-apply>
            {t('tg.apply')}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function TurnGroupsPanel({ turnGroups, onLocate }: {
  turnGroups: TurnGroupsRuntime;
  onLocate: (nodeId: string) => void;
}) {
  const open = useUiStore((s) => s.turnGroupsOpen);
  const setOpen = useUiStore((s) => s.setTurnGroupsOpen);
  const focusRequest = useUiStore((s) => s.turnGroupFocusRequest);
  const canvasExpandedIds = useUiStore((s) => s.canvasExpandedTurnGroups);
  const toggleCanvasGroup = useUiStore((s) => s.toggleTurnGroupOnCanvas);
  const nodes = useStore((s) => s.nodes);
  const t = useT();
  const { turns, meta, plan, commitPlan, updateMeta } = turnGroups;

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [detailTurnId, setDetailTurnId] = useState<string | null>(null);
  const [proposal, setProposal] = useState<RegroupProposal | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // 'semantic' | groupId being summarized
  const [forkingId, setForkingId] = useState<string | null>(null);

  const links = useMemo<ForkLink[]>(() => meta?.forkLinks ?? [], [meta]);

  const forkCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of links) if (l.status !== 'failed') m.set(l.sourceTurnId, (m.get(l.sourceTurnId) ?? 0) + 1);
    return m;
  }, [links]);
  const activityByGroup = useMemo<Map<string, GroupActivity>>(() => {
    const map = new Map<string, GroupActivity>();
    if (!open) return map;
    for (const g of plan.groups) map.set(g.id, buildGroupActivity(groupTurns(plan, turns, g.id), nodes));
    return map;
  }, [open, plan, turns, nodes]);

  // An explicit locate/focus asks the manager to reveal this group's card.
  useEffect(() => {
    if (!focusRequest) return;
    const { groupId } = focusRequest;
    setExpanded((prev) => {
      if (prev.has(groupId)) return prev;
      const next = new Set(prev);
      next.add(groupId);
      return next;
    });
    const frame = requestAnimationFrame(() => {
      const el = document.querySelector(`[data-group-card="${CSS.escape(groupId)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);

  if (!open) return null;
  const close = () => setOpen(false);

  const toggleGroup = (g: TurnGroup) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(g.id)) {
        next.delete(g.id);
        // collapsing closes any open detail and unmounts its subtree (I5)
        setDetailTurnId(null);
      } else next.add(g.id);
      return next;
    });
  };

  // ── explicit regroup at a new N (preview, then apply) ──
  const openRegroupPreview = (size: number) => {
    setProposal(previewRegroup(plan, turns, size));
  };

  // ── semantic grouping: user-triggered, preview, then apply (§4.3) ──
  const runSemantic = async () => {
    if (busy || turns.length === 0) return;
    setBusy('semantic');
    try {
      const { boundaries, model } = await requestSemanticBoundaries(turns);
      setProposal(proposalFromBoundaries(plan, turns, boundaries, model));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const applyCurrentProposal = () => {
    if (!proposal) return;
    const res = applyProposal(plan, proposal);
    if (!res.ok) {
      toast('error', t('tg.staleProposal'));
      setProposal(null);
      return;
    }
    commitPlan(res.plan);
    setProposal(null);
    setExpanded(new Set());
    setDetailTurnId(null);
  };

  // ── group summary: async, non-blocking, never overwrites a manual edit ──
  const summarize = async (g: TurnGroup) => {
    if (busy) return;
    const members = groupTurns(plan, turns, g.id);
    if (members.length === 0) return;
    if (!mayOverwriteSummary(g)) {
      toast('info', t('tg.summaryProtected'));
      return;
    }
    setBusy(g.id);
    commitPlan((cur) => ({ ...cur, groups: cur.groups.map((x) => (x.id === g.id ? withSummaryState(x, 'pending') : x)) }));
    try {
      const r = await generateGroupSummary(g, members);
      commitPlan((cur) => ({ ...cur, groups: cur.groups.map((x) => (x.id === g.id ? applySummary(x, r) : x)) }));
    } catch (e) {
      commitPlan((cur) => ({ ...cur, groups: cur.groups.map((x) => (x.id === g.id ? withSummaryState(x, 'failed') : x)) }));
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // ── fork from a concrete turn; server-side re-check inside forkFromTurn ──
  const forkTurn = async (turn: TurnRef) => {
    if (!meta || forkingId) return;
    const node = nodes.find((n) => n.id === turn.id);
    const check = checkForkable(turn, node);
    if (!check.ok) { toast('error', check.message); return; }
    setForkingId(turn.id);
    const key = `fork:${turn.sessionId}:${turn.id}:${Date.now()}`;
    const result = await forkFromTurn(
      { sessionId: turn.sessionId, turnId: turn.id, idempotencyKey: key },
      {
        turns, nodes, links: meta.forkLinks,
        record: (link) => {
          updateMeta((cur) => {
            const i = cur.forkLinks.findIndex((x) => x.idempotencyKey === link.idempotencyKey);
            const nextLinks = i >= 0
              ? cur.forkLinks.map((x) => (x.idempotencyKey === link.idempotencyKey ? link : x))
              : [...cur.forkLinks, link];
            return { ...cur, forkLinks: nextLinks };
          });
        },
        nativeFork: makeNativeFork(),
      },
    );
    setForkingId(null);
    if (!result.ok) toast('error', result.message);
    else toast('success', t('tg.forked'));
  };

  const detailNode = detailTurnId ? nodes.find((n) => n.id === detailTurnId) : undefined;
  const violations = validatePlan(plan, turns);
  const lastGroupId = plan.groups[plan.groups.length - 1]?.id;

  return createPortal((
    <div
      className="fixed right-3 top-16 bottom-3 z-30 w-[560px] max-w-[calc(100vw-24px)] bg-card rounded-2xl border border-line shadow-2xl overflow-hidden flex flex-col max-md:inset-0 max-md:z-[60] max-md:w-full max-md:max-w-none max-md:rounded-none max-md:border-0 max-md:pt-[var(--tdag-safe-top)] max-md:pb-[var(--tdag-safe-bottom)]"
      data-turn-groups
    >
        <div className="flex items-center gap-2 px-5 py-3 border-b border-line shrink-0 max-md:gap-1.5 max-md:px-3">
          <Layers size={15} strokeWidth={1.75} className="text-accent" />
          <span className="whitespace-nowrap text-sm font-semibold text-ink">{t('tg.manager')}</span>
          <span className="text-2xs text-ink-faint max-md:hidden">{plan.groups.length} {t('tg.groups')}</span>
          <div className="flex-1" />
          <select
            className="text-2xs text-ink-muted bg-surface border border-line rounded-lg px-1.5 py-1"
            value={plan.groupSize}
            onChange={(e) => openRegroupPreview(Number(e.target.value))}
            title={t('tg.groupSize')}
            data-group-size
          >
            {GROUP_SIZE_PRESETS.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <button
            onClick={() => void runSemantic()}
            disabled={busy !== null || turns.length === 0}
            className="text-2xs text-accent bg-accent/10 hover:bg-accent/20 disabled:opacity-40 rounded-full px-2.5 py-1 inline-flex items-center gap-1 transition-colors"
            title={t('tg.semanticTitle')}
            data-semantic-group
          >
            {busy === 'semantic' ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} strokeWidth={1.75} />}
            {t('tg.semantic')}
          </button>
          <button onClick={close} className="text-ink-faint hover:text-ink w-7 h-7 rounded-lg hover:bg-wash flex items-center justify-center transition-colors" aria-label={t('tg.close')}>
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3 space-y-2">
          {plan.groups.length === 0 && <p className="text-xs text-ink-faint italic py-2">{t('tg.empty')}</p>}
          {violations.length > 0 && (
            <p className="text-2xs text-red-500" data-tg-violations>{violations[0]}</p>
          )}
          {plan.groups.map((g) => {
            const card = toGroupCard(g);
            const isExpanded = expanded.has(g.id);
            const members = groupTurns(plan, turns, g.id);
            const status = groupStatus(g, turns);
            const forkCount = forkCountForTurns(links, members.map((m) => m.id));
            const summarizing = busy === g.id;
            const isCanvasExpanded = canvasExpandedIds.includes(g.id);
            const activity = activityByGroup.get(g.id);
            const activityById = new Map((activity?.turns ?? []).map((turn) => [turn.id, turn]));
            const summaryText = card.summary || activity?.lastOutcome || '';
            return (
              <div key={g.id} className="border border-line rounded-xl bg-surface" data-group-card={g.id}>
                <div
                  className="flex items-start gap-2 px-3 py-2.5 cursor-pointer select-none"
                  role="button"
                  tabIndex={0}
                  aria-expanded={isExpanded}
                  aria-label={`${isExpanded ? t('tg.collapse') : t('tg.expand')} ${card.rangeLabel}`}
                  onClick={() => toggleGroup(g)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(g); } }}
                >
                  <button
                    className="mt-0.5 text-ink-faint hover:text-accent shrink-0"
                    onClick={(e) => { e.stopPropagation(); toggleGroup(g); }}
                    aria-label={isExpanded ? t('tg.collapse') : t('tg.expand')}
                    data-group-toggle={g.id}
                  >
                    {isExpanded ? <ChevronDown size={15} strokeWidth={1.75} /> : <ChevronRight size={15} strokeWidth={1.75} />}
                  </button>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-ink truncate">{card.title}</span>
                      <span className="text-2xs text-ink-faint shrink-0">{card.rangeLabel}</span>
                    </div>
                    {summaryText && <p className="text-2xs text-ink-muted mt-0.5 line-clamp-2">{summaryText}</p>}
                    <div className="flex items-center gap-2 mt-1 text-2xs text-ink-faint">
                      <span>{t(`tg.status.${status}` as 'tg.status.completed')}</span>
                      {card.groupType === 'semantic' && <span className="text-accent">{t('tg.semantic')}</span>}
                      {g.summaryState === 'pending' && <span className="text-ink-faint">{t('tg.summaryPending')}</span>}
                      {g.summaryState === 'failed' && <span className="text-red-500">{t('tg.summaryFailed')}</span>}
                      {g.summaryState === 'stale' && <span className="text-warm">{t('tg.summaryStale')}</span>}
                      {g.summaryState === 'ready' && <span title={t('tg.summaryReady')}>✦</span>}
                      {forkCount > 0 && (
                        <span className="text-accent inline-flex items-center gap-0.5" title={t('tg.forkBadge')} data-group-fork-badge={g.id}>
                          <GitBranch size={11} strokeWidth={1.75} />{forkCount}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-ink-faint" data-group-activity={g.id}>
                      <span>{fmt(t('tg.activityTurns'), { n: activity?.turnCount ?? g.turnCount })}</span>
                      <span>{fmt(t('tg.activityTools'), { n: activity?.toolCount ?? 0 })}</span>
                      <span>{fmt(t('tg.activityFiles'), { n: activity?.fileCount ?? 0 })}</span>
                      {(activity?.changedFileCount ?? 0) > 0 && (
                        <span>{fmt(t('tg.activityChanged'), { n: activity?.changedFileCount ?? 0 })}</span>
                      )}
                      {(activity?.subagentCount ?? 0) > 0 && (
                        <span>{fmt(t('tg.activitySubagents'), { n: activity?.subagentCount ?? 0 })}</span>
                      )}
                    </div>
                  </div>
                  {g.id !== lastGroupId && (
                    <button
                      className={`shrink-0 mt-0.5 rounded p-0.5 transition-colors ${isCanvasExpanded ? 'text-accent bg-accent/10' : 'text-ink-faint hover:text-accent'}`}
                      onClick={(e) => { e.stopPropagation(); toggleCanvasGroup(g.id); }}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
                      aria-label={`${isCanvasExpanded ? t('tg.canvasCollapse') : t('tg.canvasExpand')} ${card.rangeLabel}`}
                      aria-pressed={isCanvasExpanded}
                      title={isCanvasExpanded ? t('tg.canvasCollapse') : t('tg.canvasExpand')}
                      data-group-canvas-toggle={g.id}
                    >
                      {isCanvasExpanded ? <Minimize2 size={13} strokeWidth={1.75} /> : <Maximize2 size={13} strokeWidth={1.75} />}
                    </button>
                  )}
                  <button
                    className="shrink-0 mt-0.5 text-ink-faint hover:text-accent disabled:opacity-40"
                    onClick={(e) => { e.stopPropagation(); void summarize(g); }}
                    disabled={busy !== null || members.length === 0}
                    title={t('tg.summarize')}
                    aria-label={`${t('tg.summarize')} ${card.rangeLabel}`}
                    data-group-summarize={g.id}
                  >
                    {summarizing ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} strokeWidth={1.75} />}
                  </button>
                </div>

                {isExpanded && (
                  <div className="px-3 pb-2.5" data-group-body={g.id}>
                    <VirtualTurnList
                      turns={members}
                      activityById={activityById}
                      forkCounts={forkCounts}
                      onOpen={(turn) => setDetailTurnId(turn.id)}
                      onFork={(turn) => void forkTurn(turn)}
                      forkingId={forkingId}
                    />
                    {(activity?.subagents.length ?? 0) > 0 && (
                      <div className="mt-2 rounded-lg border border-line/60 bg-wash/50 px-2.5 py-1.5" data-group-subagents={g.id}>
                        <div className="text-2xs font-semibold text-ink-faint uppercase tracking-wide">{t('tg.subagents')}</div>
                        <div className="mt-1 space-y-1">
                          {activity!.subagents.map((subagent) => (
                            <div key={subagent.id} className="min-w-0">
                              <div className="flex items-center gap-1.5 text-2xs">
                                <button
                                  className="min-w-0 truncate text-left text-accent hover:underline"
                                  onClick={() => onLocate(subagent.id)}
                                  title={subagent.label}
                                  data-group-subagent={subagent.id}
                                >
                                  {subagent.label}
                                </button>
                                <span className="shrink-0 text-ink-faint">{fmt(t('tg.subagentFromTurn'), { n: subagent.parentSeq })}</span>
                              </div>
                              {subagent.outcome && (
                                <p className="mt-0.5 text-2xs text-ink-muted line-clamp-2">{subagent.outcome}</p>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {detailTurnId && members.some((m) => m.id === detailTurnId) && detailNode && (
                      <TurnDetailDrawer node={detailNode} onClose={() => setDetailTurnId(null)} onLocate={onLocate} />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {proposal && (
          <ProposalPreview
            plan={plan}
            proposal={proposal}
            onCancel={() => setProposal(null)}
            onApply={applyCurrentProposal}
          />
        )}
    </div>
  ), document.body);
}

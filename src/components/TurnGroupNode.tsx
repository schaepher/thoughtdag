import { useEffect } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { ChevronRight, Layers } from 'lucide-react';
import type { ThoughtNode as ThoughtNodeType } from '../types';
import { fmt, useT } from '../i18n';
import { useUiStore } from '../lib/ui-store';
import { useZoomTier } from '../lib/use-map-mode';

// A non-last turn group on the canvas: one compact node standing in for all
// of its turn nodes. Clicking immediately unfolds its real turn nodes on the
// canvas; the group manager is a separate, explicit place to read its details.
export default function TurnGroupNode({ id, data }: NodeProps<ThoughtNodeType>) {
  const t = useT();
  const tier = useZoomTier();
  const glyphTier = tier === 'glyph';
  const zoomedOut = tier !== 'work';
  const updateNodeInternals = useUpdateNodeInternals();
  const group = data.turnGroup;

  useEffect(() => { updateNodeInternals(id); }, [glyphTier, id, updateNodeInternals]);

  if (!group) return null;

  const unfold = () => {
    useUiStore.getState().toggleTurnGroupOnCanvas(group.groupId);
  };
  const body = group.summary || group.preview;

  return (
    <div
      className={glyphTier
        ? 'relative flex h-full w-full cursor-pointer items-center justify-center'
        : 'relative flex h-full w-full cursor-pointer flex-col overflow-hidden rounded-xl border border-accent/30 bg-card px-4 py-3 text-left shadow-sm transition-colors hover:border-accent/60 hover:bg-accent/[0.03]'}
      role="button"
      tabIndex={0}
      aria-label={`${t('tg.title')} ${group.rangeLabel}`}
      title={`${t('tg.title')} · ${group.rangeLabel} · ${t('tg.canvasExpandHint')}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        unfold();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        unfold();
      }}
      data-turn-group-node={group.groupId}
    >
      <Handle
        type="target"
        position={Position.Top}
        id="top"
        isConnectable={false}
        className={`!bg-accent !border-2 !border-white tdag-handle ${zoomedOut ? '!w-6 !h-6 tdag-handle-lg' : '!w-3.5 !h-3.5'}`}
      />
      <Handle
        type="target"
        position={Position.Left}
        id="left"
        isConnectable={false}
        className="!bg-transparent !w-0 !h-0 !border-0 !pointer-events-none"
        style={glyphTier ? { top: '50%', left: 'calc(50% - 56px)' } : { top: '40%' }}
      />

      {glyphTier ? (
        <span
          className="flex h-28 w-28 items-center justify-center rounded-[2rem] border-4 border-card bg-accent text-white shadow-lg"
          data-turn-group-glyph={group.groupId}
        >
          <Layers size={60} strokeWidth={2} />
        </span>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <Layers size={15} strokeWidth={1.75} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-semibold text-ink">{group.title}</span>
                {group.groupType === 'semantic' && (
                  <span className="shrink-0 text-2xs text-accent">{t('tg.semantic')}</span>
                )}
              </div>
              <div className="truncate text-2xs text-ink-faint">{group.rangeLabel}</div>
            </div>
            <ChevronRight size={15} strokeWidth={1.75} className="shrink-0 text-ink-faint" />
          </div>

          <div className="mt-1 min-h-0 flex-1">
            {body && (
              <p className={`line-clamp-2 text-xs leading-relaxed ${group.summary ? 'text-ink-muted' : 'italic text-ink-faint'}`}>
                {body}
              </p>
            )}
          </div>

          <div className="mt-1 flex items-center gap-2 text-2xs text-ink-faint">
            <span>{t(`tg.status.${group.status}` as 'tg.status.completed')}</span>
            {group.activity && (
              <span className="ml-auto flex items-center gap-2" data-turn-group-activity={group.groupId}>
                <span>{fmt(t('tg.activityTurns'), { n: group.turnCount })}</span>
                <span>{fmt(t('tg.activityTools'), { n: group.activity.toolCount })}</span>
                <span>{fmt(t('tg.activityChanged'), { n: group.activity.changedFileCount })}</span>
                <span>{fmt(t('tg.activitySubagents'), { n: group.activity.subagentCount })}</span>
              </span>
            )}
          </div>
        </>
      )}

      <Handle
        type="source"
        position={Position.Bottom}
        id="continue"
        isConnectable={false}
        className={`!bg-accent !border-2 !border-white tdag-handle ${zoomedOut ? '!w-6 !h-6 tdag-handle-lg' : '!w-3.5 !h-3.5'}`}
      />
      <Handle
        type="source"
        position={Position.Right}
        id="branch"
        isConnectable={false}
        className="!bg-transparent !w-0 !h-0 !border-0 !pointer-events-none"
        style={glyphTier ? { top: '50%', left: 'calc(50% + 56px)', right: 'auto' } : { top: '50%' }}
      />
    </div>
  );
}

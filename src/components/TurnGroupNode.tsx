import { useEffect, useRef } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { ChevronRight, Layers } from 'lucide-react';
import type { ThoughtNode as ThoughtNodeType } from '../types';
import { useT } from '../i18n';
import { useUiStore } from '../lib/ui-store';
import { useZoomTier } from '../lib/use-map-mode';

// A single click must wait out a possible second click: the panel it opens
// can cover the node, and a double-click has to still reach this node to
// unfold the group in place.
const GROUP_INFO_CLICK_DELAY_MS = 250;

// A non-last turn group on the canvas: one compact node standing in for all
// of its turn nodes. Clicking opens the group in the Turn Groups panel;
// double-clicking unfolds its real turn nodes on the canvas.
export default function TurnGroupNode({ id, data }: NodeProps<ThoughtNodeType>) {
  const t = useT();
  const tier = useZoomTier();
  const glyphTier = tier === 'glyph';
  const zoomedOut = tier !== 'work';
  const updateNodeInternals = useUpdateNodeInternals();
  const group = data.turnGroup;
  const clickTimer = useRef<number | null>(null);

  useEffect(() => { updateNodeInternals(id); }, [glyphTier, id, updateNodeInternals]);
  useEffect(() => () => {
    if (clickTimer.current !== null) window.clearTimeout(clickTimer.current);
  }, []);

  if (!group) return null;

  const cancelPendingOpen = () => {
    if (clickTimer.current !== null) {
      window.clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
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
        cancelPendingOpen();
        clickTimer.current = window.setTimeout(() => {
          clickTimer.current = null;
          useUiStore.getState().focusTurnGroup(group.groupId);
        }, GROUP_INFO_CLICK_DELAY_MS);
      }}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        cancelPendingOpen();
        useUiStore.getState().toggleTurnGroupOnCanvas(group.groupId);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        cancelPendingOpen();
        useUiStore.getState().focusTurnGroup(group.groupId);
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

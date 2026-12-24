import { useEffect, useRef, useState } from 'react';
import { FileOutput, ChevronDown } from 'lucide-react';
import { useT, fmt } from '../../i18n';
import { useUiStore } from '../../lib/ui-store';
import { useProjects, setProjectHandoffTurns } from '../../store/projects';
import { runtimeOf } from '../../lib/agents/agent-runtime';

// How often a Codex / DSH line hands off to a fresh session. Per canvas:
// 0 (the default) is off. Kept beside the working-directory and permission
// chips because it is a property of the canvas's agent turns, not of a node.
export default function AgentHandoffChip() {
  const t = useT();
  const selectedModel = useUiStore((s) => s.selectedModel);
  const activeId = useProjects((s) => s.activeId);
  const turns = useProjects((s) => s.projects.find((p) => p.id === s.activeId)?.handoffTurns ?? 0);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(String(turns));
  const rootRef = useRef<HTMLDivElement>(null);
  const runtime = runtimeOf(selectedModel);
  const visible = !!window.desktopAgents && (runtime === 'codex' || runtime === 'dsh');

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  if (!visible || !activeId) return null;

  const start = () => {
    setDraft(String(turns));
    setOpen((v) => !v);
  };
  const save = async () => {
    const n = Math.max(0, Math.min(500, Math.trunc(Number(draft) || 0)));
    await setProjectHandoffTurns(activeId, n);
    setOpen(false);
  };
  const shown = turns > 0 ? fmt(t('handoff.autoTurns'), { n: turns }) : t('handoff.autoOff');

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={(e) => { e.stopPropagation(); start(); }}
        className="bg-card/90 backdrop-blur border border-line rounded-lg h-8 px-2.5 flex items-center gap-1.5 shadow-sm hover:bg-wash transition-colors text-xs text-ink"
        title={t('handoff.autoTitle')}
        data-agent-handoff-chip={turns}
      >
        <FileOutput size={14} strokeWidth={1.75} className="text-ink-faint shrink-0" />
        <span className="whitespace-nowrap">{t('handoff.auto')}: {shown}</span>
        <ChevronDown size={12} strokeWidth={1.75} className="text-ink-faint shrink-0" />
      </button>
      {open && (
        <div
          className="absolute right-0 top-full mt-1.5 w-[320px] bg-card border border-line rounded-xl shadow-lg p-3 z-50 animate-fade-in"
          onClick={(e) => e.stopPropagation()}
          data-agent-handoff-menu
        >
          <p className="text-2xs text-ink-faint uppercase tracking-wider font-medium">{t('handoff.autoTitle')}</p>
          <label className="block text-xs text-ink-muted mt-2" htmlFor="handoff-turns">
            {t('handoff.autoTurnsLabel')}
          </label>
          <div className="flex items-center gap-2 mt-1">
            <input
              id="handoff-turns"
              type="number"
              min={0}
              max={500}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } }}
              className="w-24 bg-wash border border-line rounded-md px-2 py-1 text-sm text-ink focus:outline-none focus:border-accent"
              data-agent-handoff-input
              autoFocus
            />
            <button onClick={() => void save()} className="bg-accent hover:bg-accent-strong text-white text-xs px-3 py-1.5 rounded-lg transition-colors" data-agent-handoff-save>
              {t('common.save')}
            </button>
          </div>
          <p className="text-2xs text-ink-faint leading-relaxed mt-2">{t('handoff.autoHint')}</p>
        </div>
      )}
    </div>
  );
}

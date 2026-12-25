import { useEffect, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ClipboardCopy, Copy, Ellipsis, FileDown, GitFork, RefreshCw, Split, Square, Trash2, Undo2 } from 'lucide-react';
import { useStore } from '../../store';
import { contextChainMarkdown, downloadMarkdown, copyText } from '../../lib/export';
import ModelPicker from '../ui/ModelPicker';
import FanOutModal from '../FanOutModal';
import { toast } from '../../lib/ui-store';
import { useT } from '../../i18n';

// Compact action strip: the two actions you actually reach for (regenerate,
// archive) plus the model chip, everything else behind "…". Perspectives
// (once = candidates, follow = reviewers) live here until the palette lands.

export default function HeaderActions({ nodeId, isLoading }: { nodeId: string; isLoading: boolean }) {
  const regenerate = useStore((s) => s.regenerate);
  const rerunNode = useStore((s) => s.rerunNode);
  const stopGeneration = useStore((s) => s.stopGeneration);
  const duplicateNode = useStore((s) => s.duplicateNode);
  const deleteNode = useStore((s) => s.deleteNode);
  const setSelectedNodeId = useStore((s) => s.setSelectedNodeId);
  const setNodeModel = useStore((s) => s.setNodeModel);
  const nodeModel = useStore((s) => s.nodes.find((n) => n.id === nodeId)?.data.model);
  const specialNode = useStore((s) => {
    const k = s.nodes.find((n) => n.id === nodeId)?.data.stepKind;
    return k === 'handoff' || k === 'handover';
  });
  const setArchived = useStore((s) => s.setArchived);
  const isArchived = useStore((s) => !!s.nodes.find((n) => n.id === nodeId)?.data.archived);
  const nodeQuestion = useStore((s) => s.nodes.find((n) => n.id === nodeId)?.data.question ?? '');
  // fine tier of recoverability: a mirror node that drifted from its
  // frozen source snapshot can be put back — text only, never structure
  const diverged = useStore((s) => {
    const n = s.nodes.find((x) => x.id === nodeId);
    return !!n?.data.source && (n.data.question !== n.data.source.question || n.data.response !== n.data.source.response);
  });
  const t = useT();

  const revertToSource = () => {
    const s = useStore.getState();
    const node = s.nodes.find((x) => x.id === nodeId);
    if (!node?.data.source) return;
    s.pushHistory();
    useStore.setState((st) => ({
      nodes: st.nodes.map((n) => (n.id === nodeId
        ? { ...n, data: { ...n.data, question: n.data.source!.question, response: n.data.source!.response } } : n)),
    }));
    s.pushHistory();
    toast('success', t('panel.reverted'));
  };

  const [menuOpen, setMenuOpen] = useState(false);
  const [fanOutOpen, setFanOutOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', handler);
    return () => window.removeEventListener('mousedown', handler);
  }, [menuOpen]);

  const iconBtn = 'text-ink-faint hover:text-ink hover:bg-line/50 rounded-lg w-8 h-8 max-md:w-auto max-md:h-10 max-md:px-3 max-md:gap-1.5 max-md:text-xs max-md:font-medium flex items-center justify-center transition-colors';
  const menuItem = 'w-full text-left px-3 py-2 text-xs text-ink-muted hover:bg-wash transition-colors flex items-center gap-2 max-md:min-h-10';

  return (
    <div className="relative flex items-center gap-1 shrink-0 max-md:w-full max-md:flex-wrap max-md:gap-2">
      {isLoading ? (
        <button
          onClick={() => stopGeneration(nodeId)}
          title={t('actions.stop')}
          className="text-white bg-red-500 hover:bg-red-600 rounded-lg w-8 h-8 max-md:w-auto max-md:h-10 max-md:px-3 max-md:gap-1.5 max-md:text-xs max-md:font-medium flex items-center justify-center transition-colors"
        >
          <Square size={12} strokeWidth={1.75} fill="currentColor" />
          <span className="md:hidden">{t('actions.stop')}</span>
        </button>
      ) : !specialNode ? (
        <button
          data-panel-regenerate
          onClick={() => void rerunNode(nodeId, {})}
          disabled={isLoading}
          title={isLoading ? t('node.generatingTitle') : t('common.regenerate')}
          className={`${iconBtn} max-md:hidden disabled:opacity-25 disabled:cursor-not-allowed`}
        >
          <RefreshCw size={16} strokeWidth={1.75} className={isLoading ? 'animate-spin' : ''} />
          <span className="md:hidden">{t('common.regenerate')}</span>
        </button>
      ) : null}
      <button
        data-panel-archive
        onClick={() => setArchived([nodeId], !isArchived)}
        title={isArchived ? t('archive.restoreTitle') : t('archive.title')}
        className={isArchived
          ? 'text-amber-600 bg-amber-500/10 rounded-lg w-8 h-8 flex items-center justify-center transition-colors max-md:hidden'
          : `${iconBtn} max-md:hidden`}
      >
        {isArchived ? <ArchiveRestore size={16} strokeWidth={1.75} /> : <Archive size={16} strokeWidth={1.75} />}
        <span className="md:hidden">{isArchived ? t('archive.restore') : t('archive.label')}</span>
      </button>
      <div className="max-md:hidden">
        <ModelPicker compact value={nodeModel} onChange={(m) => setNodeModel(nodeId, m)} />
      </div>

      <div ref={menuRef} className="relative max-md:ml-auto">
        <button
          data-panel-more
          onClick={() => setMenuOpen((v) => !v)}
          title={t('panel.more')}
          aria-expanded={menuOpen}
          className={`${iconBtn} ${menuOpen ? 'bg-line/50 text-ink' : ''}`}
        >
          <Ellipsis size={17} strokeWidth={1.75} />
          <span className="md:hidden">{t('mobile.more')}</span>
        </button>
        {menuOpen && (
          <div data-panel-more-menu className="absolute right-0 top-full mt-1 bg-card border border-line rounded-xl shadow-lg py-1 w-[210px] z-30 animate-fade-in">
            <div className="md:hidden">
              {!specialNode && !isLoading && (
                <button
                  data-panel-menu-regenerate
                  className={menuItem}
                  onClick={() => { setMenuOpen(false); void rerunNode(nodeId, {}); }}
                  title={t('common.regenerate')}
                >
                  <RefreshCw size={15} strokeWidth={1.75} /> {t('common.regenerate')}
                </button>
              )}
              <button
                data-panel-menu-archive
                className={menuItem}
                onClick={() => { setMenuOpen(false); setArchived([nodeId], !isArchived); }}
                title={isArchived ? t('archive.restoreTitle') : t('archive.title')}
              >
                {isArchived ? <ArchiveRestore size={15} strokeWidth={1.75} /> : <Archive size={15} strokeWidth={1.75} />}
                {isArchived ? t('archive.restore') : t('archive.label')}
              </button>
              <div className="border-t border-line my-1" />
            </div>
            {!specialNode && (
              <button className={menuItem} onClick={() => { setMenuOpen(false); setFanOutOpen(true); }} title={t('fanout.entryTitle')}>
                <Split size={15} strokeWidth={1.75} /> {t('fanout.entry')}
              </button>
            )}
            {!specialNode && (
              <button className={menuItem} onClick={() => { setMenuOpen(false); void regenerate(nodeId); }} title={t('actions.regenBranchTitle')}>
                <GitFork size={15} strokeWidth={1.75} /> {t('actions.regenBranch')}
              </button>
            )}
            <button className={menuItem} onClick={() => { setMenuOpen(false); duplicateNode(nodeId); }}>
              <Copy size={15} strokeWidth={1.75} /> {t('common.duplicate')}
            </button>
            <button className={menuItem} onClick={() => { setMenuOpen(false); downloadMarkdown(contextChainMarkdown(nodeId)); }} title={t('actions.exportTitle')}>
              <FileDown size={15} strokeWidth={1.75} /> {t('common.exportMd')}
            </button>
            <button className={menuItem} onClick={() => { setMenuOpen(false); void copyText(contextChainMarkdown(nodeId)); }} title={t('actions.copyTitle')}>
              <ClipboardCopy size={15} strokeWidth={1.75} /> {t('actions.copyMd')}
            </button>
            {diverged && (
              <button className={menuItem} onClick={() => { setMenuOpen(false); revertToSource(); }} data-revert-source>
                <Undo2 size={15} strokeWidth={1.75} /> {t('panel.revertToSource')}
              </button>
            )}
            <div className="border-t border-line my-1" />
            <button
              className="w-full text-left px-3 py-2 text-xs text-red-500 hover:bg-red-50 transition-colors flex items-center gap-2"
              onClick={() => { setMenuOpen(false); deleteNode(nodeId); setSelectedNodeId(null); }}
            >
              <Trash2 size={15} strokeWidth={1.75} /> {t('common.delete')}
            </button>
          </div>
        )}
      </div>

      {fanOutOpen && (
        <FanOutModal parentId={nodeId} initialQuestion={nodeQuestion} onClose={() => setFanOutOpen(false)} />
      )}
    </div>
  );
}

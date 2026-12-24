import { useEffect, useState } from 'react';
import { Check, Copy, FolderOpen, Loader2, Pencil, SquareTerminal, Pin, X } from 'lucide-react';
import { useT } from '../../i18n';
import { useProjects, setProjectAgentCwd } from '../../store/projects';
import { toast } from '../../lib/ui-store';
import { copyText } from '../../lib/export';
import { isImeComposing } from '../../utils';
import type { ThoughtData } from '../../types';

// Where an agent turn ran, kept in view: the runtime, the working directory,
// whether the turn continued a session. The directory is a fact of the turn
// and is not edited here; one click makes it the canvas's working directory
// for the next turns (then regenerate, if that is the intent), one opens it.

const RUNTIME_LABEL: Record<string, string> = { pi: 'Pi', dsh: 'DeepSeek Harness', 'claude-code': 'Claude Code', codex: 'Codex' };

export default function AgentSessionLine({ data }: { data: ThoughtData }) {
  const t = useT();
  const activeId = useProjects((s) => s.activeId);
  const chosen = useProjects((s) => s.projects.find((p) => p.id === s.activeId)?.agentCwd);
  const runner = data.agentSession?.runtime ?? data.importSource?.runner;
  const cwd = data.agentSession?.cwd ?? data.importSource?.cwd ?? null;
  const sessionId = data.agentSession?.sessionId ?? data.importSource?.sessionId ?? null;
  // the pin is offered only when this directory is not already the canvas's:
  // neither the chosen one nor the canvas's own workspace by default
  const isOwnWorkspace = !chosen && !!activeId && !!cwd && cwd.endsWith(`/workspaces/${activeId}`);
  const canPin = !!window.desktopAgents && !!activeId && chosen !== cwd && !isOwnWorkspace;
  const short = cwd ? cwd.split('/').filter(Boolean).slice(-2).join('/') : '';
  const isCodex = runner === 'codex' && !!sessionId;
  const isDsh = runner === 'dsh' && !!sessionId;
  const dshTitle = isDsh && window.desktopAgents?.dshSessionMeta && window.desktopAgents?.dshSessionName ? window.desktopAgents : null;
  const titleLane = isCodex || !!dshTitle;
  const canEditTitle = isCodex ? !!window.desktopSessions?.codexThreadName : !!dshTitle?.dshSessionName;
  const [, setBridgeTick] = useState(0);
  const [title, setTitle] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);

  // The agents bridge can arrive after this panel first renders in the local
  // web app; subscribe once so a DSH title row appears when it does.
  useEffect(() => {
    const bump = () => setBridgeTick((v) => v + 1);
    window.addEventListener('td:agents-ready', bump);
    return () => window.removeEventListener('td:agents-ready', bump);
  }, []);

  // Codex keeps the title in its thread store; DSH keeps it in the session
  // log and writes it through a resumed session. Both read the name the
  // runtime's own record carries, never a label invented on the canvas.
  useEffect(() => {
    let cancelled = false;
    setTitle(null);
    setEditingTitle(false);
    if (!titleLane) return;
    void (async () => {
      let name: string | null = null;
      if (isCodex) {
        const bridge = window.desktopSessions;
        if (!bridge) return;
        if (bridge.codexThreads) {
          const threads = await bridge.codexThreads().catch(() => null);
          name = (threads ?? []).find((thread) => thread.sessionId === sessionId)?.name ?? null;
        }
        // A thread that is not in the list (older rollout, private thread store)
        // can still answer its own metadata by id.
        if (name === null && bridge.codexThreadMeta && sessionId) {
          const meta = await bridge.codexThreadMeta(sessionId).catch(() => null);
          name = meta?.name ?? null;
        }
      } else if (dshTitle && sessionId) {
        const meta = await dshTitle.dshSessionMeta?.(sessionId).catch(() => null);
        name = meta?.name ?? null;
      }
      if (!cancelled) setTitle(name);
    })();
    return () => { cancelled = true; };
  }, [titleLane, isCodex, isDsh, sessionId, dshTitle]);

  const startTitleEdit = () => {
    setTitleDraft(title ?? '');
    setEditingTitle(true);
  };
  const saveTitle = async () => {
    const next = titleDraft.trim();
    if (!next || savingTitle || !sessionId) return;
    setSavingTitle(true);
    try {
      let result: { ok: boolean; error?: string; name?: string } | undefined;
      if (isCodex) {
        const bridge = window.desktopSessions;
        if (!bridge?.codexThreadName) throw new Error(t('agent.sessionTitleFailed'));
        const threads = await bridge.codexThreads?.().catch(() => null);
        const threadId = threads?.find((thread) => thread.sessionId === sessionId)?.id ?? sessionId;
        result = await bridge.codexThreadName(threadId, next);
      } else if (isDsh) {
        result = await window.desktopAgents?.dshSessionName?.(sessionId, next, cwd ?? undefined);
      }
      if (!result?.ok) throw new Error(result?.error || t('agent.sessionTitleFailed'));
      setTitle(result.name ?? next);
      setEditingTitle(false);
      toast('success', t('agent.sessionTitleSaved'), 3000);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e), 6000);
    } finally {
      setSavingTitle(false);
    }
  };

  if (!runner || (!cwd && !sessionId)) return null;

  return (
    <div className="rounded-xl border border-line bg-card px-3 py-2 text-xs min-w-0" data-agent-session-line>
      <div className="flex items-center gap-2 min-w-0">
        <span className="text-2xs font-medium text-ink-muted bg-wash rounded-md px-1.5 py-0.5 shrink-0">{RUNTIME_LABEL[runner] ?? runner}</span>
        {data.agentSession?.effort && <span className="text-2xs font-mono text-ink-faint shrink-0" title={t('agent.effortTitle')} data-agent-session-effort>{data.agentSession.effort}</span>}
        {cwd && <FolderOpen size={13} strokeWidth={1.75} className="text-ink-faint shrink-0" />}
        {cwd && <span className="font-mono text-ink-muted truncate flex-1 min-w-0" title={cwd} data-agent-session-cwd={cwd}>{short}</span>}
        {!cwd && <span className="flex-1 min-w-0" />}
        {data.agentSession?.continued && <span className="text-2xs text-ink-faint shrink-0" title={t(data.agentSession.forked ? 'agent.forkedTitle' : 'agent.continuedTitle')}>{data.agentSession.forked ? `↳ ${t('agent.forked')}` : `↩ ${t('agent.continued')}`}</span>}
        {cwd && window.desktopLocal && (
          <button onClick={() => void window.desktopLocal!.open(cwd)} className="text-ink-faint hover:text-accent shrink-0" title={t('agent.openDir')}>
            <FolderOpen size={14} strokeWidth={1.75} />
          </button>
        )}
        {sessionId && window.desktopSessions && (
          <button onClick={() => void window.desktopSessions!.openInCli(runner, cwd, sessionId, 'terminal')} className="text-ink-faint hover:text-accent shrink-0" title={t('agent.openInTerminal')}>
            <SquareTerminal size={14} strokeWidth={1.75} />
          </button>
        )}
        {canPin && cwd && (
          <button
            onClick={() => { void setProjectAgentCwd(activeId!, cwd).then(() => toast('success', t('agent.useAsCwdDone'), 4000)); }}
            className="text-ink-faint hover:text-accent shrink-0"
            title={t('agent.useAsCwd')}
            data-agent-session-pin
          >
            <Pin size={14} strokeWidth={1.75} />
          </button>
        )}
      </div>
      {sessionId && (
        <div className="mt-1.5 pt-1.5 border-t border-line/60 space-y-1">
          {titleLane && (
            <div className="flex items-center gap-1.5 min-w-0" data-agent-session-title>
              <span className="text-2xs text-ink-faint shrink-0">{t('agent.sessionTitle')}</span>
              {editingTitle ? (
                <>
                  <input
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') { setEditingTitle(false); return; }
                      if (e.key === 'Enter' && !isImeComposing(e)) {
                        e.preventDefault();
                        void saveTitle();
                      }
                    }}
                    autoFocus
                    maxLength={200}
                    placeholder={t('agent.sessionTitlePlaceholder')}
                    className="flex-1 min-w-0 text-xs text-ink bg-wash border border-accent rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-accent/20"
                    data-agent-session-title-input
                  />
                  <button onClick={() => { setEditingTitle(false); setTitleDraft(''); }} className="text-ink-faint hover:text-ink shrink-0" title={t('common.cancel')}>
                    <X size={13} strokeWidth={1.75} />
                  </button>
                  <button
                    onClick={() => void saveTitle()}
                    disabled={!titleDraft.trim() || savingTitle}
                    className="text-accent hover:text-accent-strong disabled:opacity-30 shrink-0"
                    title={t('agent.saveTitle')}
                    data-agent-session-title-save
                  >
                    {savingTitle ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} strokeWidth={2} />}
                  </button>
                </>
              ) : (
                <>
                  <span
                    className={`flex-1 min-w-0 truncate ${title ? 'text-ink' : 'text-ink-faint italic'}`}
                    title={title ?? t('agent.sessionTitlePlaceholder')}
                    data-agent-session-title-text
                  >
                    {title || t('agent.sessionTitleEmpty')}
                  </span>
                  {canEditTitle && (
                    <button onClick={startTitleEdit} className="text-ink-faint hover:text-accent shrink-0" title={t('agent.editTitle')} data-agent-session-title-edit>
                      <Pencil size={12} strokeWidth={1.75} />
                    </button>
                  )}
                </>
              )}
            </div>
          )}
          <div className="flex items-center gap-1.5 min-w-0" data-agent-session-id>
            <span className="text-2xs text-ink-faint shrink-0">{t('agent.sessionId')}</span>
            <code className="font-mono text-ink-muted truncate flex-1 min-w-0" title={sessionId}>{sessionId}</code>
            <button onClick={() => void copyText(sessionId)} className="text-ink-faint hover:text-accent shrink-0" title={t('agent.copySessionId')} data-agent-session-id-copy>
              <Copy size={12} strokeWidth={1.75} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

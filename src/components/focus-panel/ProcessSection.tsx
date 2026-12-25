import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ListTree } from 'lucide-react';
import { useT } from '../../i18n';
import { Markdown } from '../Markdown';
import { AgentTrace } from '../ui/AgentTrace';
import { loadToolDetails } from '../../lib/atlas/tool-details';
import type { ThoughtData } from '../../types';

// The agent's working half: mid-turn narration and the tool steps it took.
// Kept apart from the formal answer so a long tool run never reads as the
// answer. The canvas state carries only the tool SUMMARY (names, counts,
// files); the full call/result traffic is read from the source session when
// this card is expanded. A runtime may stream provisional text before it
// knows whether the wait is narration or the answer; it is shown here until
// that is settled. The card always exists (empty included), starts
// collapsed, and follows the tail while it is open.
export default function ProcessSection({ nodeId, data }: { nodeId: string; data: ThoughtData }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const repliesRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const processText = data.processText ?? '';
  const processTexts = useMemo(() => data.processTexts ?? [], [data.processTexts]);
  const liveText = data.liveText ?? '';
  const deferred = !!data.toolDetailsDeferred && !data.toolDetailsLoaded;
  const summarySteps = useMemo(() => (data.toolSummary ?? []).reduce((n, s) => n + s.count, 0), [data.toolSummary]);
  const traces = useMemo(() => {
    if (data.agentTrace?.length) return data.agentTrace;
    if (data.toolDetails?.length) return data.toolDetails;
    return data.processTraces ?? [];
  }, [data.agentTrace, data.toolDetails, data.processTraces]);
  const hasContent = !!processText || processTexts.length > 0 || !!liveText || traces.length > 0 || summarySteps > 0;
  const stepCount = traces.length || summarySteps;

  const scrollToBottom = () => {
    for (const el of [repliesRef.current, toolsRef.current?.querySelector<HTMLElement>('[data-agent-trace-list]')]) {
      if (el) el.scrollTop = el.scrollHeight;
    }
  };

  // Opening jumps to the latest narration and tool step; new content keeps
  // following while the card is open. Both groups are independent scrollers.
  useEffect(() => {
    if (!open) return;
    scrollToBottom();
  }, [open, processText, processTexts, liveText, traces]);

  // Only an opened card asks the session file for the full tool traffic;
  // the click that opens it starts the read, so nothing is prefetched.
  const startLoad = () => {
    if (!deferred || loading) return;
    setLoading(true);
    setFailed(false);
    loadToolDetails(nodeId).then(() => {
      setLoading(false);
    }).catch(() => {
      setLoading(false);
      setFailed(true);
    });
  };

  return (
    <div className="panel-card px-4 py-3" data-process-section>
      <details className="group" open={open} onToggle={(e) => { const next = e.currentTarget.open; setOpen(next); if (next) startLoad(); }}>
        <summary className="text-2xs font-semibold text-sky-600 cursor-pointer hover:text-sky-500 transition-colors flex items-center gap-1.5 select-none">
          <ChevronRight size={12} strokeWidth={1.75} className="transition-transform group-open:rotate-90" />
          <ListTree size={12} strokeWidth={1.75} />
          {t('panel.process')}
          {stepCount > 0 && <span className="text-ink-faint font-normal">({stepCount})</span>}
        </summary>
        <div className="mt-2 space-y-2">
          {!hasContent ? (
            <p className="text-xs text-ink-faint italic" data-process-empty>{t('process.empty')}</p>
          ) : (
            <>
              <div className="rounded-xl border border-line bg-wash/60 px-3 py-2" data-process-replies>
                <div className="text-2xs font-semibold text-ink-faint mb-1">{t('process.replies')}</div>
                <div ref={repliesRef} className="max-h-[260px] overflow-y-auto nowheel nopan pr-1">
                  {(processText || processTexts.length > 0) && (
                    <div className="markdown-body text-sm text-ink leading-relaxed">
                      <Markdown base={data.importSource?.cwd}>{[processText, ...processTexts].filter(Boolean).join('\n\n')}</Markdown>
                    </div>
                  )}
                  {liveText && (
                    <div data-process-live className={processText ? 'mt-2 pt-2 border-t border-line/60' : ''}>
                      <div className="markdown-body text-sm text-ink leading-relaxed">
                        <Markdown base={data.importSource?.cwd}>{liveText}</Markdown>
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-2xs text-ink-faint">
                        <span className="inline-block w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />
                        {t('process.live')}
                      </div>
                    </div>
                  )}
                  {!processText && processTexts.length === 0 && !liveText && (
                    <p className="text-xs text-ink-faint italic">{t('process.noReplies')}</p>
                  )}
                </div>
              </div>
              <div ref={toolsRef} data-process-tools>
                {deferred && loading && (
                  <p className="text-xs text-ink-faint italic" data-process-loading>{t('process.loading')}</p>
                )}
                {deferred && !loading && failed && (
                  <p className="text-xs text-ink-faint italic" data-process-failed>{t('process.loadFailed')}</p>
                )}
                {(!deferred || data.toolDetailsLoaded) && traces.length > 0 && <AgentTrace entries={traces} />}
              </div>
            </>
          )}
        </div>
      </details>
    </div>
  );
}

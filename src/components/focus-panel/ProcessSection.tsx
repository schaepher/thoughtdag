import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ListTree } from 'lucide-react';
import { useT } from '../../i18n';
import { Markdown } from '../Markdown';
import { AgentTrace } from '../ui/AgentTrace';
import type { ThoughtData } from '../../types';

// The agent's working half: mid-turn narration and the tool steps it took.
// Kept apart from the formal answer so a long tool run never reads as the
// answer. A runtime may stream provisional text before it knows whether the
// wait is narration or the answer; it is shown here until that is settled.
// The card itself always exists (empty included), starts collapsed like the
// other inspection cards, and follows the tail while it is open.
export default function ProcessSection({ data }: { data: ThoughtData }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const repliesRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const processText = data.processText ?? '';
  const liveText = data.liveText ?? '';
  const traces = useMemo(() => (data.agentTrace?.length ? data.agentTrace : data.processTraces ?? []), [data.agentTrace, data.processTraces]);
  const hasContent = !!processText || !!liveText || traces.length > 0;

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
  }, [open, processText, liveText, traces]);

  return (
    <div className="panel-card px-4 py-3" data-process-section>
      <details className="group" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="text-2xs font-semibold text-sky-600 cursor-pointer hover:text-sky-500 transition-colors flex items-center gap-1.5 select-none">
          <ChevronRight size={12} strokeWidth={1.75} className="transition-transform group-open:rotate-90" />
          <ListTree size={12} strokeWidth={1.75} />
          {t('panel.process')}
          {traces.length > 0 && <span className="text-ink-faint font-normal">({traces.length})</span>}
        </summary>
        <div className="mt-2 space-y-2">
          {!hasContent ? (
            <p className="text-xs text-ink-faint italic" data-process-empty>{t('process.empty')}</p>
          ) : (
            <>
              <div className="rounded-xl border border-line bg-wash/60 px-3 py-2" data-process-replies>
                <div className="text-2xs font-semibold text-ink-faint mb-1">{t('process.replies')}</div>
                <div ref={repliesRef} className="max-h-[260px] overflow-y-auto nowheel nopan pr-1">
                  {processText && (
                    <div className="markdown-body text-sm text-ink leading-relaxed">
                      <Markdown base={data.importSource?.cwd}>{processText}</Markdown>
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
                  {!processText && !liveText && (
                    <p className="text-xs text-ink-faint italic">{t('process.noReplies')}</p>
                  )}
                </div>
              </div>
              <div ref={toolsRef} data-process-tools>
                <AgentTrace entries={traces} />
              </div>
            </>
          )}
        </div>
      </details>
    </div>
  );
}

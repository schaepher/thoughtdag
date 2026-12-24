import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Loader2, SquareTerminal, X } from 'lucide-react';
import { useT, fmt } from '../../i18n';
import { copyText } from '../../lib/export';
import { formatStamp } from '../../utils';
import type { AgentTraceEntry } from '../../types';

// What the agent is doing, one row per tool call, newest at the bottom.
// The list is a fixed three-row viewport; every row opens the complete call
// and result. The finished turn keeps the same entries as processTraces.

function statusLabel(t: ReturnType<typeof useT>, status: AgentTraceEntry['status']): string {
  return t(status === 'running' ? 'agent.statusRunning' : status === 'error' ? 'agent.statusError' : 'agent.statusOk');
}

function statusIcon(status: AgentTraceEntry['status']) {
  if (status === 'running') return <Loader2 size={11} className="animate-spin shrink-0 text-accent" />;
  if (status === 'ok') return <Check size={11} className="shrink-0 text-emerald-600" />;
  return <X size={11} className="shrink-0 text-red-500" />;
}

/** A value as the table shows it: nested objects are one whole JSON value,
 *  never flattened into invented multi-level columns. */
function tableValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

/** exec_command's call content is a JSON object; everything else stays text. */
function execCommandRows(entry: AgentTraceEntry, raw: string): [string, string][] | null {
  if (entry.name !== 'exec_command' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, tableValue(value)]);
  } catch {
    return null;
  }
}

function TraceCallTable({ rows }: { rows: [string, string][] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-card" data-agent-trace-table>
      <table className="w-full border-collapse text-xs">
        <tbody>
          {rows.map(([key, value]) => (
            <tr key={key} className="border-b border-line/60 last:border-0 align-top">
              <th scope="row" className="align-top text-left font-mono font-medium text-ink-muted whitespace-nowrap py-2 px-3 w-px border-r border-line/60">{key}</th>
              <td className="align-top py-2 px-3 min-w-[240px] text-ink">
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{value}</pre>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TraceDialog({ entry, onClose }: { entry: AgentTraceEntry; onClose: () => void }) {
  const t = useT();
  const raw = entry.fullQuery ?? entry.query ?? '';
  const rows = useMemo(() => execCommandRows(entry, raw), [entry, raw]);
  const result = entry.fullResult ?? '';
  const errorSummary = entry.error && entry.error !== result ? entry.error : '';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal((
    <div
      className="fixed inset-0 z-[80] bg-ink/30 backdrop-blur-[2px] flex items-center justify-center p-4 animate-fade-in"
      onClick={onClose}
      data-agent-trace-dialog
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${entry.name} ${t('agent.trace')}`}
        className="bg-surface border border-line rounded-2xl shadow-2xl w-[min(920px,94vw)] max-h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 px-5 py-3 border-b border-line bg-card shrink-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0 text-sm font-semibold text-ink">
              {statusIcon(entry.status)}
              <span className="font-mono truncate">{entry.name}</span>
              <span className={`text-2xs font-normal shrink-0 ${entry.status === 'error' ? 'text-red-600' : 'text-ink-faint'}`}>{statusLabel(t, entry.status)}</span>
            </div>
            <div className="text-2xs text-ink-faint mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
              {entry.startedAt && <span>{t('agent.traceStarted')}: {formatStamp(entry.startedAt)}</span>}
              {entry.endedAt && <span>{t('agent.traceEnded')}: {formatStamp(entry.endedAt)}</span>}
            </div>
          </div>
          <button onClick={onClose} title={t('common.close')} className="text-ink-faint hover:text-ink shrink-0 w-7 h-7 rounded-lg hover:bg-wash flex items-center justify-center transition-colors" data-agent-trace-close>
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-5 select-text">
          <section data-agent-trace-call>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <h3 className="text-xs font-semibold text-ink-muted">{t('agent.callContent')}</h3>
              <button
                onClick={() => void copyText(raw)}
                disabled={!raw}
                className="text-2xs text-ink-faint hover:text-accent disabled:opacity-30 flex items-center gap-1 shrink-0"
                title={t('agent.copyRawJson')}
                data-agent-trace-copy
              >
                <Copy size={12} strokeWidth={1.75} /> {t('agent.copyRawJson')}
              </button>
            </div>
            {rows ? (
              <TraceCallTable rows={rows} />
            ) : raw ? (
              <pre className="rounded-xl border border-line bg-wash/60 px-3 py-2 text-xs text-ink font-mono whitespace-pre-wrap break-words leading-relaxed">{raw}</pre>
            ) : (
              <p className="text-xs text-ink-faint italic">{t('agent.callEmpty')}</p>
            )}
          </section>
          <section data-agent-trace-result>
            <h3 className="text-xs font-semibold text-ink-muted mb-1.5">{t('agent.resultContent')}</h3>
            {errorSummary && (
              <div className="mb-2 rounded-lg border border-red-100 bg-red-50 px-3 py-2 text-xs text-red-600 whitespace-pre-wrap break-words">{errorSummary}</div>
            )}
            {result ? (
              <pre className="rounded-xl border border-line bg-wash/60 px-3 py-2 text-xs text-ink font-mono whitespace-pre-wrap break-words leading-relaxed">{result}</pre>
            ) : errorSummary ? null : (
              <p className="text-xs text-ink-faint italic">{t('agent.resultEmpty')}</p>
            )}
          </section>
        </div>
      </div>
    </div>
  ), document.body);
}

export function AgentTrace({ entries, compact }: { entries: AgentTraceEntry[]; compact?: boolean }) {
  const t = useT();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? entries.find((e) => e.id === selectedId) ?? null : null;

  // A turn reset can drop the entry the dialog was showing: close it too.
  useEffect(() => {
    if (selectedId && !entries.some((e) => e.id === selectedId)) setSelectedId(null);
  }, [entries, selectedId]);

  return (
    <div className={`rounded-xl bg-wash/70 ${compact ? 'px-3 py-2' : 'px-3 py-2.5'}`} data-agent-trace>
      <div className="text-2xs text-ink-faint mb-1 flex items-center gap-1.5">
        <SquareTerminal size={12} strokeWidth={1.75} /> {t('agent.trace')}
        {entries.length > 0 && <span className="ml-auto">{fmt(t('agent.traceCount'), { n: entries.length })}</span>}
      </div>
      {entries.length === 0 ? (
        <p className="text-2xs text-ink-faint italic" data-agent-trace-empty>{t('agent.traceEmpty')}</p>
      ) : (
        <ol className="max-h-[72px] overflow-y-auto nowheel nopan pr-1" data-agent-trace-list>
          {entries.map((e) => (
            <li key={e.id} className="h-6">
              <button
                type="button"
                onClick={(ev) => { ev.stopPropagation(); setSelectedId(e.id); }}
                className={`w-full h-full flex items-center gap-1.5 min-w-0 text-left text-2xs font-mono transition-colors hover:text-ink ${
                  e.status === 'error' ? 'text-red-600 dark:text-red-400' : 'text-ink-muted'
                }`}
                title={e.error ?? undefined}
                data-agent-trace-row
              >
                {statusIcon(e.status)}
                <span className="shrink-0 text-ink">{e.name}</span>
                <span className="truncate">{e.query}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {selected && <TraceDialog entry={selected} onClose={() => setSelectedId(null)} />}
    </div>
  );
}

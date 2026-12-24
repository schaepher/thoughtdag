import type { ImportableConversation } from '../import-chat';
import { buildGraphFromTurns, type CodexTurn } from './codex-session';

// Tier 2 read path: `codex app-server` speaks for the thread store —
// real names, fork lineage, structured turns. This adapter projects a
// thread/read result into the SAME CodexTurn shape the rollout
// collector produces, so everything downstream (canonical routing,
// ledger idempotence, uniqueness) works unchanged. Files stay the
// import truth when both exist: this road is for what files cannot
// tell (a thread's name) or do not hold (a fork with no rollout).

const TOOL_RESULT_LIMIT = 4000;

interface ThreadItem {
  type?: string;
  id?: string;
  text?: string;
  phase?: string | null;
  query?: string;
  content?: Array<{ type?: string; text?: string }>;
  results?: unknown[];
  [k: string]: unknown;
}
interface ThreadTurn { id?: string; items?: ThreadItem[] }
export interface AppServerThread {
  id?: string; sessionId?: string; name?: string | null; preview?: string | null;
  turns?: ThreadTurn[];
}

const clip = (s: string): string => (s.length > TOOL_RESULT_LIMIT ? `${s.slice(0, TOOL_RESULT_LIMIT)}\n…[truncated, ${s.length} chars total]` : s);

const hasTurnContent = (turn: CodexTurn | null): boolean =>
  !!turn && !!(turn.question || turn.response || turn.processText || turn.tools.length);

export function threadToTurns(thread: AppServerThread): CodexTurn[] {
  const turns: CodexTurn[] = [];
  let pendingCompaction = false;
  for (const t of thread.turns ?? []) {
    let current: CodexTurn | null = null;
    const ensure = (): CodexTurn => {
      if (!current) {
        current = { question: '', response: '', itemIds: t.id ? [t.id] : [], tools: [] };
        if (pendingCompaction) {
          current.compactionBefore = '[Compaction] The source runner compacted its history here. Everything above reached later turns only as a summary.';
          pendingCompaction = false;
        }
      }
      return current;
    };
    const flush = () => {
      if (hasTurnContent(current)) turns.push(current!);
      current = null;
    };
    for (const it of t.items ?? []) {
      const ty = it.type ?? '';
      const id = typeof it.id === 'string' ? it.id : '';
      if (ty === 'userMessage') {
        const text = (it.content ?? []).filter((c) => c.type === 'text' && c.text).map((c) => c.text).join('\n');
        if (!text.trim()) continue;
        // Independent user messages are independent cards; the turn id stays
        // on each so a fork can still name the native boundary.
        if (hasTurnContent(current)) flush();
        const entry = ensure();
        entry.question = text;
        entry.itemIds = [...new Set([...(id ? [id] : []), ...(t.id ? [t.id] : [])])];
        if (id) entry.userMessageIds = [...new Set([...(entry.userMessageIds ?? []), id])];
      } else if (ty === 'agentMessage') {
        const text = typeof it.text === 'string' ? it.text : '';
        if (text.trim()) {
          const entry = ensure();
          if (it.phase === 'commentary') entry.processText = entry.processText ? `${entry.processText}\n\n${text}` : text;
          else entry.response = entry.response ? `${entry.response}\n\n${text}` : text;
        }
      } else if (ty === 'reasoning') {
        // private reasoning never re-enters context; projected out
      } else if (ty === 'contextCompaction') {
        pendingCompaction = true;
      } else if (ty === 'webSearch') {
        const full = JSON.stringify(it.results ?? []);
        ensure().tools.push({ name: 'webSearch', call: String(it.query ?? ''), result: clip(full), fullCall: String(it.query ?? ''), fullResult: full, truncated: full.length > TOOL_RESULT_LIMIT });
      } else if (ty === 'commandExecution') {
        const command = typeof it.command === 'string' ? it.command : '';
        const cwd = typeof it.cwd === 'string' ? it.cwd : '';
        const raw = JSON.stringify({ command, ...(cwd ? { cwd } : {}) });
        const full = typeof it.aggregatedOutput === 'string' ? it.aggregatedOutput : '';
        ensure().tools.push({ name: 'exec_command', call: raw, result: clip(full), fullCall: raw, fullResult: full, truncated: full.length > TOOL_RESULT_LIMIT, op: 'run' });
      } else if (ty) {
        // unknown tool-ish item: keep it honest and prunable
        const rest = { ...it };
        delete rest.type;
        delete rest.id;
        const body = JSON.stringify(rest);
        if (body.length > 4) ensure().tools.push({ name: ty, call: '', result: clip(body), fullResult: body, truncated: body.length > TOOL_RESULT_LIMIT });
      }
    }
    flush();
  }
  return turns;
}

export function appServerThreadConversation(thread: AppServerThread | null): ImportableConversation | null {
  if (!thread?.sessionId) return null;
  const turns = threadToTurns(thread);
  if (turns.length === 0) return null;
  const sid = thread.sessionId;
  return {
    title: (thread.name ?? '').trim() || String(thread.preview ?? '').split('\n')[0].slice(0, 60) || `codex ${sid.slice(0, 8)}`,
    messageCount: turns.length,
    source: 'codex',
    sessionId: sid,
    build: () => buildGraphFromTurns(turns, sid),
  };
}

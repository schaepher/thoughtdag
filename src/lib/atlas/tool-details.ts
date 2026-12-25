// Full tool records for ONE opened node, read from the runner's session file
// on demand. The canvas state keeps only the turn's tool fingerprint
// (toolSummary + counts); this module fetches the calls and results when the
// Process card is opened, so a canvas with hundreds of imported turns never
// parks their entire tool traffic in the page.
import { useStore } from '../../store';
import { collectRunnerTurns } from '../adapters';
import { processTracesFromTools } from '../adapters/shared';
import { shellSessionReader } from './canonical';
import type { AgentTraceEntry, ThoughtNode } from '../../types';

interface FoundFile { rootKey: string; rel: string }

const baseName = (rel: string): string => rel.split('/').pop() ?? rel;

/** Locate the file that holds a session, preferring its own file over one of
 *  its subagents' files (a path-wide substring match would find
 *  `<parent>/subagents/agent-*.jsonl` first). */
async function findSessionFile(sessionId: string): Promise<FoundFile | null> {
  const bridge = window.desktopSessions;
  if (!bridge || !sessionId) return null;
  const roots = await bridge.roots().catch(() => []);
  for (const r of roots) {
    if (!r.exists) continue;
    const files = await bridge.list(r.key).catch(() => []);
    const exact = files.find((f) => {
      const b = baseName(f.rel);
      return b === `${sessionId}.jsonl`
        || b === `agent-${sessionId}.jsonl`
        || f.rel === `${sessionId}/session.jsonl.zstd`;
    });
    if (exact) return { rootKey: r.key, rel: exact.rel };
    const loose = files.find((f) => {
      const b = baseName(f.rel);
      return b.includes(sessionId) || f.rel.startsWith(`${sessionId}/`);
    });
    if (loose) return { rootKey: r.key, rel: loose.rel };
  }
  return null;
}

function processTextsOf(turns: { processText?: string; processTexts?: string[] }[]): string[] {
  const out: string[] = [];
  for (const t of turns) {
    if (t.processText) out.push(t.processText);
    for (const p of t.processTexts ?? []) if (p) out.push(p);
  }
  return [...new Set(out.filter((x) => x.trim()))];
}

const norm = (s: string): string => s.trim().replace(/\s+/g, ' ');

function turnMatches(node: ThoughtNode, turn: { itemIds: string[]; question: string }): boolean {
  const ids = node.data.importSource?.itemIds ?? [];
  if (ids.length && turn.itemIds.some((id) => ids.includes(id))) return true;
  const q = norm(node.data.source?.question ?? node.data.question ?? '');
  return !!q && !!turn.question && norm(turn.question) === q;
}

async function readDetails(node: ThoughtNode): Promise<{ traces: AgentTraceEntry[]; processTexts: string[] }> {
  const src = node.data.importSource;
  const runner = node.data.agentSession?.runtime ?? src?.runner ?? '';
  const child = !!src?.subagent;
  if (!runner) return { traces: [], processTexts: [] };
  // A file-backed child (DSH, Codex, Claude Code) reads its OWN transcript,
  // named by agentSession; the parent session id in importSource keeps the
  // mirror anchor, never the detail read.
  if (!child || node.data.agentSession?.sessionId) {
    const sessionId = node.data.agentSession?.sessionId ?? src?.sessionId ?? '';
    if (!sessionId) return { traces: [], processTexts: [] };
    const file = await findSessionFile(sessionId);
    if (!file) return { traces: [], processTexts: [] };
    const collected = await collectRunnerTurns(runner, shellSessionReader(file.rootKey, file.rel)).catch(() => null);
    if (!collected) return { traces: [], processTexts: [] };
    const turns = child
      ? collected.turns
      : collected.turns.filter((t) => turnMatches(node, t));
    const chosen = turns.length ? turns : (child ? collected.turns : []);
    const tools = chosen.flatMap((t) => t.tools);
    return {
      traces: processTracesFromTools(tools, node.data.importSource?.itemIds?.[0]),
      processTexts: processTextsOf(chosen),
    };
  }
  // A child with no transcript file of its own kept its tools inline in the
  // parent's tool result (Pi's subagent tool). The parent file still holds
  // them: find the launching turn and its run, then read that run's details.
  const parentSid = src?.sessionId ?? '';
  if (!parentSid) return { traces: [], processTexts: [] };
  const file = await findSessionFile(parentSid);
  if (!file) return { traces: [], processTexts: [] };
  const collected = await collectRunnerTurns(runner, shellSessionReader(file.rootKey, file.rel)).catch(() => null);
  if (!collected) return { traces: [], processTexts: [] };
  const of = src?.subagent?.of ?? '';
  const parentTurn = collected.turns.find((t) => of && (t.itemIds[0] === of || t.itemIds.includes(of)))
    ?? collected.turns.find((t) => (t.subagents ?? []).some((r) => r.itemIds.some((id) => src?.itemIds?.includes(id))));
  const label = (node.data.question ?? '').trim();
  const run = parentTurn?.subagents?.find((r) => r.itemIds.some((id) => src?.itemIds?.includes(id)))
    ?? parentTurn?.subagents?.find((r) => label === `[${r.agent}] ${r.task}`.trim());
  if (!run) return { traces: [], processTexts: [] };
  return {
    traces: processTracesFromTools(run.tools ?? [], src?.itemIds?.[0]),
    processTexts: run.processTexts ?? [],
  };
}

// The detail cache holds ONE node: switching the selection drops the old
// records instead of keeping every visited node's traffic in memory.
let current: { nodeId: string; promise: Promise<void> } | null = null;

export function releaseToolDetails(nodeId?: string): void {
  if (current && (!nodeId || current.nodeId === nodeId)) current = null;
  if (!nodeId) return;
  useStore.setState((s) => ({
    nodes: s.nodes.map((n) => {
      if (n.id !== nodeId) return n;
      if (n.data.toolDetails === undefined && n.data.toolDetailsLoaded === undefined) return n;
      const rest = { ...n.data };
      delete rest.toolDetails;
      delete rest.toolDetailsLoaded;
      return {
        ...n,
        data: {
          ...rest,
          ...(rest.processTraces?.length ? { processTraces: rest.processTraces.filter((t) => t.status === 'error') } : {}),
        },
      };
    }),
  }));
}

/** Fetch (once) the full tool details + child narration for the open node.
 *  Safe to call repeatedly; a second call for the same node reuses the run. */
export function loadToolDetails(nodeId: string): Promise<void> {
  if (current?.nodeId === nodeId) return current.promise;
  const run = (async () => {
    let node: ThoughtNode | undefined;
    useStore.setState((s) => {
      node = s.nodes.find((n) => n.id === nodeId);
      return s;
    });
    if (!node) return;
    if (node.data.toolDetailsLoaded) return;
    const { traces, processTexts } = await readDetails(node);
    useStore.setState((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== nodeId) return n;
        const nextProcess = !n.data.processTexts?.length && !n.data.processText && processTexts.length
          ? { processTexts, processText: processTexts.join('\n\n') }
          : {};
        return { ...n, data: { ...n.data, ...nextProcess, toolDetails: traces, toolDetailsLoaded: true } };
      }),
    }));
  })();
  current = { nodeId, promise: run };
  return run;
}

/** Exposed for tests: resolve the detail of a file without mutating state. */
export async function readToolDetailsForTest(node: ThoughtNode): Promise<{ traces: AgentTraceEntry[]; processTexts: string[] }> {
  return readDetails(node);
}

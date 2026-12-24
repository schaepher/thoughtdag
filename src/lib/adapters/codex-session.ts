import type { ThoughtNode, ThoughtEdge } from '../../types';
import { makeNode, type ImportableConversation } from '../import-chat';
import { autoLayout } from '../layout';
import { generateId } from '../../utils';
import {
  turnsToBranch, seedPlaque, seatTurnWork, dropSelfCommandTurns, markImporterNote, toolOpOf, clipText,
  TOOL_CALL_LIMIT, ARTIFACT_CALL_LIMIT, TOOL_RESULT_LIMIT, type RunnerTool, attachSubagentBranches, adoptSubagentSessions, type SubagentRun, type SubagentSession
} from './shared';

// Codex session importer — Tier 1 (read-only) of the second runner adapter.
// A session lives as a rollout JSONL under ~/.codex/sessions/; each line is
// {timestamp, type, payload}. Two parallel channels record the same run:
// event_msg (UI event stream) and response_item (what the MODEL actually
// saw). This importer projects from response_item — the context surface —
// which is exactly what a context-repair tool should show.
//
// Projection rules (v0):
//   - Turns are explicit: turn_context / task_started carry turn_id.
//   - question = the turn's response_item message role=user (input_text).
//   - response = role=assistant output_text, in order (commentary and
//     final answer both lived in the model's context — both project).
//   - function_call pairs with function_call_output by call_id into one
//     atomic attachment (same grammar as the Claude Code adapter).
//   - reasoning items are ENCRYPTED upstream — dropped, and honestly
//     undroppable anyway. Their size is not: the token_count events carry
//     a running reasoning_output_tokens total, and each turn keeps the
//     share spent while it ran.
//   - role=developer messages (sandbox/permission boilerplate re-sent each
//     turn) are runner template, not conversation — dropped.
//   - MAX_TURNS tail cap + note, compaction-free (Codex compacts via its
//     own mechanisms not visible in the rollout — nothing to mark yet).
// The source rollout is never written — read-only by contract.

/** apply_patch names its files in the patch header — deterministic, no
 *  command parsing. Other codex tools touch files only through shell
 *  commands, which this importer does not guess at. */
function patchPaths(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim());
  return out;
}

interface RolloutLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    // session_meta
    id?: string;
    cwd?: string;
    originator?: string;
    // turn boundaries
    turn_id?: string;
    // messages
    role?: string;
    content?: Array<{ type?: string; text?: string }>;
    message?: string;
    // tools (function_call pair and the newer custom_tool_call pair)
    name?: string;
    arguments?: string;
    input?: string;
    call_id?: string;
    output?: unknown;
    // token_count events
    info?: { total_token_usage?: { reasoning_output_tokens?: number }; last_token_usage?: { reasoning_output_tokens?: number } } | null;
    // compacted
    replacement_history?: unknown[];
    // response_item/message
    phase?: string | null;
    internal_chat_message_metadata_passthrough?: {
      turn_id?: string; create_time?: number; content_item_kinds?: string[];
    };
  };
}

export interface CodexTurn {
  question: string;
  response: string;
  itemIds: string[];
  tools: RunnerTool[];
  at?: string;
  compactionBefore?: string;
  /** child threads adopted onto this turn (Codex names the parent in the child's header, never the child in the parent) */
  subagents?: SubagentRun[];
  reasoningTokens?: number;
  /** assistant commentary belonging to this turn, separated from the final answer */
  processText?: string;
  /** the user message ids that opened this card */
  userMessageIds?: string[];
}

const clip = clipText;

const partText = (content: Array<{ type?: string; text?: string }> | undefined): string =>
  (content ?? []).filter((p) => p.text && (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text'))
    .map((p) => p.text).join('\n');

// System context injected UNDER the user role (<recommended_plugins>,
// <environment_context>, stray </image> markers…) is runner template, not
// conversation — the same judgment as developer messages. A real user
// opening with an XML-ish tag is vanishingly rare; erring here costs one
// prompt's first block, erring the other way floods the canvas.
const INJECTED = /^\s*<\/?[a-zA-Z_][\w-]*[^>]*>/;
const isInjectedUserText = (text: string): boolean =>
  INJECTED.test(text)
  || text.trimStart().startsWith('# AGENTS.md instructions for ')
  // Codex's compaction summary is carried as a user message; it is context
  // machinery, never a question the person asked.
  || text.trimStart().startsWith('Another language model started to solve this problem')
  || text.trimStart().startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION');
const userPartText = (content: Array<{ type?: string; text?: string }> | undefined): string =>
  (content ?? []).filter((p) => p.text && (p.type === 'input_text' || p.type === 'text') && !isInjectedUserText(p.text))
    .map((p) => p.text).join('\n');

// custom_tool_call_output.output arrives as parts; function_call_output
// as a string — one reader for both shapes
const outputText = (output: unknown): string => {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return (output as Array<{ text?: string }>).map((p) => p?.text ?? '').filter(Boolean).join('\n');
  return output == null ? '' : JSON.stringify(output);
};

/** Streaming turn collector: lines go in one at a time (a 619MB rollout
 *  is a real file — no path may hold the whole text), turns accumulate
 *  small (tool results clipped on entry). The whole adapter runs on this;
 *  the string-based entry points below are thin wrappers. */
export class CodexSessionCollector {
  private turns: CodexTurn[] = [];
  private pendingCalls = new Map<string, { name: string; call: string; fullCall: string; paths: string[]; op: RunnerTool['op']; turn: CodexTurn }>();
  private current: CodexTurn | null = null;
  /** The turn ids of the run currently being read, kept for cards that open
      on a user message or a tool-only segment. */
  private activeTurnIds: string[] = [];
  private pendingCompaction: string | undefined;
  private sessionId: string | null = null;
  private cwd = '';
  private day = '';
  private sawItems = false;
  private firstQuestion: string | null = null;
  private parentThreadId: string | null = null;
  private startedAt: string | null = null;
  // the session's running reasoning total, as of the last token_count
  // (unknown before the first: a resumed rollout opens on a total that
  // includes runs recorded in earlier files)
  private reasoningSoFar = -1;

  feedLine(raw: string): void {
    const t = raw.trim();
    if (!t) return;
    let line: RolloutLine;
    try { line = JSON.parse(t) as RolloutLine; } catch { return; }
    this.feed(line);
  }

  private flush(): void {
    const c = this.current;
    if (c && (c.question || c.response || c.processText || c.tools.length)) this.turns.push(c);
    this.current = null;
  }

  private ensure(): CodexTurn {
    if (!this.current) {
      this.current = { question: '', response: '', itemIds: [...new Set(this.activeTurnIds)], tools: [] };
      if (this.pendingCompaction) {
        this.current.compactionBefore = this.pendingCompaction;
        this.pendingCompaction = undefined;
      }
    }
    return this.current;
  }

  private appendText(turn: CodexTurn, field: 'response' | 'processText', text: string): void {
    turn[field] = turn[field] ? `${turn[field]}\n\n${text}` : text;
  }

  private feed(line: RolloutLine): void {
    const p = line.payload ?? {};
    if (line.type === 'session_meta' && p.id && !this.sessionId) {
      this.sessionId = p.id;
      this.cwd = p.cwd ?? '';
      this.day = (p as { timestamp?: string }).timestamp?.slice(0, 10) ?? '';
      this.parentThreadId = (p as { parent_thread_id?: string }).parent_thread_id ?? null;
      this.startedAt = (p as { timestamp?: string }).timestamp ?? line.timestamp ?? null;
      return;
    }
    if (line.type === 'response_item' || line.type === 'event_msg') this.sawItems = true;
    if (line.type === 'compacted') {
      // The runner replaced its live history with a summary here. Keep the
      // boundary visible and replay the surviving history: the post-compaction
      // window can carry a user message that the raw pre-boundary records no
      // longer expose. Merge by user message / turn identity, never as
      // another copy of cards the rollout already has.
      this.flush();
      this.pendingCompaction = '[Compaction] The source runner compacted its history here. Everything above this point reached later turns only as a summary.';
      if (Array.isArray(p.replacement_history) && p.replacement_history.length > 0) {
        this.mergeHistoryTurns(this.historyTurns(p.replacement_history));
      }
      return;
    }
    if (line.type === 'turn_context' || (line.type === 'event_msg' && p.type === 'task_started')) {
      this.flush();
      this.activeTurnIds = p.turn_id ? [p.turn_id] : [];
      return;
    }
    if (line.type === 'event_msg' && p.type === 'token_count') {
      // the total only grows within one run; the file's first total and a
      // total below the last one (a fresh process) step by their own call
      const total = p.info?.total_token_usage?.reasoning_output_tokens;
      if (typeof total !== 'number') return;
      const step = this.reasoningSoFar >= 0 && total >= this.reasoningSoFar ? total - this.reasoningSoFar : (p.info?.last_token_usage?.reasoning_output_tokens ?? 0);
      this.reasoningSoFar = total;
      const t = this.current ?? this.turns.at(-1);
      if (step > 0 && t) t.reasoningTokens = (t.reasoningTokens ?? 0) + step;
      return;
    }
    if (line.type !== 'response_item') return;
    if (p.type === 'message') {
      const meta = p.internal_chat_message_metadata_passthrough;
      const turnId = typeof meta?.turn_id === 'string' && meta.turn_id ? meta.turn_id : null;
      if (turnId) this.activeTurnIds = [turnId];
      if (p.role === 'user') {
        // A real user message always carries `user.text` when the runner
        // records content kinds; environment blocks and compaction summaries
        // do not, and are never questions.
        const kinds = meta?.content_item_kinds;
        const realUser = !Array.isArray(kinds) || kinds.includes('user.text');
        const text = realUser ? userPartText(p.content) : '';
        if (text.trim()) {
          // One Codex "turn" can hold several independent user messages. A
          // new user message opens its own card; the turn id only merges the
          // replies and tools that follow it.
          if (this.current && (this.current.question || this.current.response || this.current.processText || this.current.tools.length)) this.flush();
          if (!this.firstQuestion) this.firstQuestion = text.trim();
          const ids = p.id ? [p.id, ...this.activeTurnIds] : [...this.activeTurnIds];
          this.current = {
            question: text, response: '', itemIds: [...new Set(ids)], tools: [],
            ...(p.id ? { userMessageIds: [p.id] } : {}),
            ...(line.timestamp ? { at: line.timestamp } : {}),
          };
          if (this.pendingCompaction) {
            this.current.compactionBefore = this.pendingCompaction;
            this.pendingCompaction = undefined;
          }
        }
      } else if (p.role === 'assistant') {
        const text = partText(p.content);
        if (text.trim()) {
          const t = this.ensure();
          this.appendText(t, p.phase === 'commentary' ? 'processText' : 'response', text);
        }
      }
      // role=developer: runner boilerplate, dropped
    } else if ((p.type === 'function_call' || p.type === 'custom_tool_call') && p.call_id && p.name) {
      const raw = String(p.arguments ?? p.input ?? '');
      const op = toolOpOf(p.name);
      const call = clip(raw, op === 'edit' || op === 'write' ? ARTIFACT_CALL_LIMIT : TOOL_CALL_LIMIT);
      // apply_patch names its files in the header; view_image names one in
      // its JSON arguments — both structured, neither guessed from a shell line
      const viewed = op === 'read' ? (() => { try { const a = JSON.parse(raw) as { path?: string }; return typeof a.path === 'string' && a.path ? [a.path] : []; } catch { return []; } })() : [];
      const turn = this.current ?? this.ensure();
      this.pendingCalls.set(p.call_id, { name: p.name, call: call.text, fullCall: raw, paths: op === 'edit' ? patchPaths(raw) : viewed, op, turn });
    } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && p.call_id) {
      const reg = this.pendingCalls.get(p.call_id);
      if (reg) {
        const fullResult = outputText(p.output);
        const res = clip(fullResult, TOOL_RESULT_LIMIT);
        reg.turn.tools.push({
          name: reg.name, call: reg.call, result: res.text, truncated: res.truncated,
          fullCall: reg.fullCall, fullResult,
          ...(reg.paths.length ? { paths: reg.paths } : {}), op: reg.op, nativeCallId: p.call_id,
        });
        this.pendingCalls.delete(p.call_id);
      }
    }
  }

  /** The post-compaction window as turns, read through this same collector
   *  so phases, tools and user-message splitting behave identically. */
  private historyTurns(items: unknown[]): CodexTurn[] {
    const replay = new CodexSessionCollector();
    replay.sessionId = this.sessionId;
    replay.sawItems = true;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const payload = item as NonNullable<RolloutLine['payload']>;
      const meta = payload.internal_chat_message_metadata_passthrough;
      // A summary can be encoded as a user-role message; only real user text
      // (or a message with no metadata to tell) opens a card, and the text
      // filter in userPartText drops the summary prefix as well.
      if (payload.role === 'user' && Array.isArray(meta?.content_item_kinds) && !meta.content_item_kinds.includes('user.text')) continue;
      const ms = typeof meta?.create_time === 'number' && meta.create_time > 0 ? meta.create_time * 1000 : null;
      replay.feed({
        type: 'response_item',
        ...(ms ? { timestamp: new Date(ms).toISOString() } : {}),
        payload,
      });
    }
    replay.flush();
    return replay.turns;
  }

  /** Merge a surviving history into the cards already read, preserving the
   *  history's order around matched cards and filling gaps it exposes. */
  private mergeHistoryTurns(history: CodexTurn[]): void {
    if (history.length === 0) return;
    const existing = this.turns;
    const used = new Set<number>();
    const matches = new Map<CodexTurn, number>();
    for (const h of history) {
      let idx = -1;
      if (h.userMessageIds?.length) {
        for (let i = 0; i < existing.length; i++) {
          if (!used.has(i) && existing[i].userMessageIds?.some((id) => h.userMessageIds!.includes(id))) { idx = i; break; }
        }
      }
      if (idx < 0) {
        for (let i = 0; i < existing.length; i++) {
          if (used.has(i)) continue;
          const e = existing[i];
          // Different explicit user messages stay different cards even when
          // they share one Codex turn id.
          if (e.userMessageIds?.length && h.userMessageIds?.length) continue;
          if (e.itemIds.some((id) => h.itemIds.includes(id))) { idx = i; break; }
          if (e.question.trim() && e.question.trim() === h.question.trim()) { idx = i; break; }
        }
      }
      matches.set(h, idx);
      if (idx >= 0) {
        used.add(idx);
        const e = existing[idx];
        if (!e.question.trim() && h.question) e.question = h.question;
        else if (h.question && e.userMessageIds?.some((id) => h.userMessageIds?.includes(id)) && h.question.length > e.question.length) e.question = h.question;
        if (!e.at && h.at) e.at = h.at;
        if (!e.response && h.response) e.response = h.response;
        if (!e.processText && h.processText) e.processText = h.processText;
        if (!e.reasoningTokens && h.reasoningTokens) e.reasoningTokens = h.reasoningTokens;
        for (const tool of h.tools) {
          if (!e.tools.some((t) => (tool.nativeCallId && t.nativeCallId === tool.nativeCallId) || (t.name === tool.name && t.call === tool.call && t.result === tool.result))) e.tools.push(tool);
        }
        e.itemIds = [...new Set([...e.itemIds, ...h.itemIds])];
        if (h.userMessageIds?.length) e.userMessageIds = [...new Set([...(e.userMessageIds ?? []), ...h.userMessageIds])];
      }
    }
    // Unmatched surviving turns are gaps the raw rollout did not carry. Put
    // them before the next matched card in history order (or at the end).
    const before = new Map<CodexTurn, CodexTurn[]>();
    const tail: CodexTurn[] = [];
    let nextAnchor: CodexTurn | null = null;
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      const idx = matches.get(h) ?? -1;
      if (idx >= 0) { nextAnchor = existing[idx]; continue; }
      if (nextAnchor) {
        const list = before.get(nextAnchor) ?? [];
        list.unshift(h);
        before.set(nextAnchor, list);
      } else {
        tail.unshift(h);
      }
    }
    const merged: CodexTurn[] = [];
    for (const e of existing) {
      merged.push(...(before.get(e) ?? []), e);
    }
    merged.push(...tail);
    this.turns = merged;
  }

  finish(): { sessionId: string; title: string; turns: CodexTurn[]; subagent: boolean; cwd?: string } | null {
    this.flush();
    if (!this.sessionId || !this.sawItems) return null;
    // A segment without a question is not a turn — it is the previous
    // answer's tool machinery, split off by an intermediate
    // turn_context / task_started scheduling marker. Fold it back in:
    // the canvas shows turns of the CONVERSATION, not the runner's
    // scheduling. A compaction mark on a folded segment survives by
    // moving onto the next real turn; a leading orphan (nothing to fold
    // into) stays as it is.
    const folded: CodexTurn[] = [];
    let carriedCompaction: string | undefined;
    for (const turn of this.turns) {
      const prev = folded[folded.length - 1];
      if (!turn.question.trim() && prev) {
        if (turn.compactionBefore) carriedCompaction = carriedCompaction ?? turn.compactionBefore;
        if (turn.response) prev.response = prev.response ? `${prev.response}\n\n${turn.response}` : turn.response;
        if (turn.processText) prev.processText = prev.processText ? `${prev.processText}\n\n${turn.processText}` : turn.processText;
        prev.tools.push(...turn.tools);
        prev.itemIds.push(...turn.itemIds);
        if (turn.userMessageIds?.length) prev.userMessageIds = [...new Set([...(prev.userMessageIds ?? []), ...turn.userMessageIds])];
        if (turn.reasoningTokens) prev.reasoningTokens = (prev.reasoningTokens ?? 0) + turn.reasoningTokens;
      } else {
        if (carriedCompaction && !turn.compactionBefore) turn.compactionBefore = carriedCompaction;
        carriedCompaction = undefined;
        folded.push(turn);
      }
    }
    this.turns = folded;
    // the rollout file does NOT carry the thread's display name (that
    // lives in the app-server thread store) — the first real user prompt
    // is the closest honest stand-in
    const dir = this.cwd.split('/').filter(Boolean).pop();
    const title = this.firstQuestion?.split('\n')[0].slice(0, 60)
      || ['codex', dir, this.day].filter(Boolean).join(' · ');
    return { sessionId: this.sessionId, title, turns: dropSelfCommandTurns(this.turns), subagent: !!this.parentThreadId, ...(this.cwd ? { cwd: this.cwd } : {}) };
  }

  toConversation(): ImportableConversation | null {
    const s = this.finish();
    if (!s || s.turns.length === 0) return null;
    return {
      title: s.title,
      messageCount: s.turns.length,
      source: 'codex',
      sessionId: s.sessionId,
      build: () => buildGraphFromTurns(s.turns, s.sessionId, s.cwd),
      adopt: (subs) => adoptSubagentSessions(s.turns, subs),
    };
  }

  /** This rollout as a child thread's transcript, for the parent named in its header to adopt. */
  toSubagentSession(): SubagentSession | null {
    const s = this.finish();
    if (!s || s.turns.length === 0 || !s.subagent) return null;
    const first = s.turns[0];
    const at = first.at ?? this.startedAt ?? undefined;
    return { runner: 'codex', sessionId: s.sessionId, firstQuestion: this.firstQuestion ?? first.question, turns: s.turns, ...(s.cwd ? { cwd: s.cwd } : {}), ...(at ? { at } : {}) };
  }
}

function collectFromText(text: string): CodexSessionCollector {
  const c = new CodexSessionCollector();
  for (const raw of text.split('\n')) c.feedLine(raw);
  return c;
}

export function buildGraphFromTurns(turns: CodexTurn[], sessionId: string, cwd?: string): { nodes: ThoughtNode[]; edges: ThoughtEdge[] } {
  const origin = cwd ? { cwd } : {};
  // faithful projection: EVERY turn imports — no tail cap (see the Claude
  // Code adapter for the rationale; the rule is runner-agnostic).
  const nodes: ThoughtNode[] = [];
  const edges: ThoughtEdge[] = [];
  let prev: ThoughtNode | null = null;

  for (const turn of turns) {
    // annotation, not chain link — see the Claude Code adapter's note
    let noteToWire: ThoughtNode | null = null;
    if (turn.compactionBefore) {
      const note = makeNode(turn.compactionBefore, '', false);
      note.data.stepKind = 'note';
      note.data.importSource = { runner: 'codex', sessionId, itemIds: [], ...origin };
      markImporterNote(note);
      nodes.push(note);
      noteToWire = note;
    }
    const node = makeNode(turn.question || '(tool-only turn)', turn.response, prev === null);
    node.data.importSource = { runner: 'codex', sessionId, itemIds: turn.itemIds, ...(turn.userMessageIds?.length ? { userMessageIds: turn.userMessageIds } : {}), ...origin };
    node.data.source = { question: node.data.question, response: node.data.response };
    seatTurnWork(node, turn);
    seedPlaque(node);
    nodes.push(node);
    if (prev) edges.push({ id: generateId(), source: prev.id, target: node.id, type: 'smoothstep' } as ThoughtEdge);
    if (noteToWire) edges.push({ id: generateId(), source: noteToWire.id, target: node.id, type: 'smoothstep', data: { isCrossLink: true } } as ThoughtEdge);
    attachSubagentBranches(node, turn, nodes, edges, 'codex', sessionId, cwd);
    prev = node;
  }

  return { nodes: autoLayout(nodes, edges), edges };
}

/** Harvest: a short Codex experiment session hangs off the node it was
 *  compiled from — same runner-agnostic branch builder as Claude Code. */
export function codexSessionAsBranch(
  text: string,
  anchorNode: { id: string; x: number; y: number },
): { nodes: ThoughtNode[]; edges: ThoughtEdge[]; turnCount: number } | null {
  const s = collectFromText(text).finish();
  if (!s) return null;
  return turnsToBranch(s.turns, s.sessionId, 'codex', anchorNode, s.cwd);
}

/** The importable-conversation wrapper the import modal consumes. */
export function codexSessionConversation(text: string): ImportableConversation | null {
  return collectFromText(text).toConversation();
}

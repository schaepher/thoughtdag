import type { ThoughtNode, ThoughtEdge } from '../../types';
import { makeNode, type ImportableConversation } from '../import-chat';
import { autoLayout } from '../layout';
import { generateId, countTokens } from '../../utils';
import {
  turnsToBranch, seedPlaque, seatTurnWork, dropSelfCommandTurns, toolOpOf, clipText,
  toolPaths, toolScope, renderCall as renderArgCall,
  attachSubagentBranches, adoptSubagentSessions,
  ARTIFACT_CALL_LIMIT, TOOL_CALL_LIMIT, TOOL_RESULT_LIMIT,
  type RunnerTool, type SubagentRun, type SubagentSession,
} from './shared';

// DeepSeek Harness session importer — the continuity layer's READ
// direction for the DSH runner. A session lives as a zstd-compressed
// JSONL under ~/.dsh/sessions/<encoded-cwd>/<session-id>/session[.v3].jsonl.zstd
// (the session format version rides in the file name from format V3 on)
// (the desktop shell decompresses before this reader sees a line). Each
// line is ONE event; every event carries a monotonic seq, and turn/step
// boundaries ride explicit events (turn/start, step/start, step/end).
// The file is append-only: durable facts, never rewritten.
//
// Projection rules (v0, deliberately honest about what it drops):
//   - A TURN = one REAL user message plus everything the model did until
//     the next real user message → one Q/A node. "Real" is decided by the
//     event's source.kind: DSH INJECTS user-role messages for runtime
//     context snapshots (source.kind "plugin") and skill catalogs
//     ("skill-catalog") ahead of every turn. Those are runner template,
//     not conversation — same judgment as Codex developer messages — and
//     are dropped; only source.kind "user" opens a turn.
//   - The final answer is the last step's assistant message only when that
//     step carried no tool calls; earlier assistant steps (and any step that
//     called tools) are process narration, kept apart in processText. This is
//     DSH's own turn rule. reasoning parts are counted, not kept: the canvas
//     never forwards thinking downstream (same rule as the Claude Code
//     adapter; DSH's own agent, which always declares tools, does carry it
//     into later turns).
//   - Tool calls pair with their results by callId into atomic text
//     attachments on the turn's node (tool/call arguments + tool/result
//     text); a call that names a file (read / write / edit) records that
//     path as its footprint.
//   - Most file work in DSH happens INSIDE run_code: the code calls
//     tools.read / tools.edit / tools.write, and each such sub-call is
//     logged as tool/code-dispatch with its own name, arguments and result.
//     A dispatch that names a file becomes a tool of its own (keyed by the
//     sub-call id) — that is the turn's real footprint, and the reason
//     `why <file>` finds DSH turns at all. Shell, search and bookkeeping
//     dispatches stay folded inside the root run_code attachment (its code
//     already shows them). Unknown event types are noise to this projector.
//   - A subagent tool's activation names the child; `subagent/catalog` maps
//     that name to the child's own session id. The child transcript (header
//     origin=subagent, parentSession) is adopted by the atlas and becomes a
//     branch beside the turn that launched it, like Claude Code and Codex.
//   - The source session file is never written — read-only by contract.

interface DshPart { type?: string; text?: string }

interface DshUserMessage {
  type: 'user/message';
  seq: number;
  time?: number;
  data: {
    content?: DshPart[];
    source?: { kind?: string };
    id?: string;
  };
}

interface DshAssistantMessage {
  type: 'assistant/message';
  seq: number;
  time?: number;
  data: {
    turn: number;
    step: number;
    message: { content?: DshPart[]; id?: string };
  };
}

interface DshToolCall {
  type: 'tool/call';
  seq: number;
  time?: number;
  data: {
    turn: number;
    step: number;
    callId: string;
    name: string;
    arguments: string;
  };
}

interface DshToolResult {
  type: 'tool/result';
  seq: number;
  time?: number;
  data: {
    turn: number;
    step: number;
    message: { source?: { callId?: string }; content?: unknown };
    /** the harness's error record when the tool threw (FsError etc.) */
    error?: unknown;
    /** activation metadata on a subagent launch result */
    meta?: { kind?: string; name?: string };
  };
}

interface DshSubagentCatalog {
  type: 'subagent/catalog';
  seq: number;
  time?: number;
  data: { childId?: string; name?: string; label?: string; childCreatedAt?: number; mode?: string };
}

interface DshCodeDispatch {
  type: 'tool/code-dispatch' | 'tool/ptc-dispatch';
  data: {
    rootCallId?: string; parentCallId?: string; subCallId?: string;
    name?: string; arguments?: unknown; isError?: boolean; content?: unknown;
  };
}

interface DshSessionLine {
  type?: string;
  id?: string;
  cwd?: string;
  origin?: string;
  seq?: number;
  time?: number;
  data?: {
    title?: string;
    source?: { kind?: string };
    content?: unknown;
    message?: { content?: unknown; source?: unknown; id?: string };
    callId?: string;
    name?: string;
    arguments?: string;
    turn?: number;
    step?: number;
  };
}

/** Whether a top-level tool/result reports failure: the harness marks the
 *  tool-result part `isError` and, for thrown errors, adds `data.error`. */
function resultFailed(data: DshToolResult['data'] | undefined): boolean {
  if (!data) return false;
  if (data.error) return true;
  const parts = data.message?.content;
  return Array.isArray(parts) && parts.some((p) => !!p && typeof p === 'object' && (p as { isError?: unknown }).isError === true);
}

/** Text under a DSH message: content is an array of parts, text parts may
 *  nest one level deep inside tool-result blocks. Images become an honest
 *  marker, never base64 noise on a canvas card. */
function partsText(content: unknown, depth = 0): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || depth > 2) return '';
  return content.map((p) => {
    if (!p || typeof p !== 'object') return '';
    const o = p as DshPart;
    if (o.type === 'text' && typeof o.text === 'string') return o.text;
    if (o.type === 'image') return '[image omitted]';
    // reasoning is not the answer (the collector counts it apart) — drop it
    // here, before the nested fallback below could re-admit its `text`
    // field as if it were a text part.
    if (o.type === 'reasoning') return '';
    return partsText(o.text ?? (o as { content?: unknown }).content, depth + 1);
  }).filter(Boolean).join('\n');
}

/** run_code carries the code it ran as a JSON string of {code,
 *  description} — render the CODE (that is what ran). A file tool renders
 *  the way every runner's does (a Write shows its file, an Edit its diff);
 *  anything else keeps its raw JSON arguments. */
function renderRootCall(name: string, argumentsJson: string, args: unknown): { text: string; truncated: boolean } {
  const op = toolOpOf(name);
  if (op === 'run' || /^run_code$/i.test(name)) {
    const a = (args ?? {}) as { code?: string };
    return clipText(typeof a.code === 'string' ? a.code : argumentsJson, ARTIFACT_CALL_LIMIT);
  }
  const body = args && typeof args === 'object' ? renderArgCall(name, args) : argumentsJson;
  return clipText(body, op === 'write' || op === 'edit' ? ARTIFACT_CALL_LIMIT : TOOL_CALL_LIMIT);
}

const parseArgs = (json: string | undefined): unknown => { try { return JSON.parse(json ?? ''); } catch { return undefined; } };

interface DshTurn {
  question: string;
  response: string;
  /** assistant commentary before the final reply (earlier steps and tool-calling steps) */
  processText?: string;
  itemIds: string[];
  tools: RunnerTool[];
  at?: string;
  reasoningTokens?: number;
  /** the subagent runs this turn launched, in call order */
  subagents?: SubagentRun[];
}

interface DshPendingTool {
  name: string;
  call: string;
  fullCall: string;
  truncated: boolean;
  op: RunnerTool['op'];
  paths: string[];
  url?: string;
  locator?: RunnerTool['locator'];
  at?: string;
}

/** One committed assistant message as DSH records it. `toolCalls` is true
 *  when this step carried a tool-call block; DSH's final reply is the last
 *  step's assistant message only when that step has no tool calls. */
interface DshAssistantStep { text: string; toolCalls: boolean }

/** Streaming turn collector — one line in at a time (a DSH session can
 *  run tens of thousands of events; no path may hold it whole). */
export class DshSessionCollector {
  private turns: DshTurn[] = [];
  private assistantSteps: DshAssistantStep[] = [];
  private pendingTools = new Map<string, DshPendingTool>();
  private subagentRuns = new Map<string, SubagentRun>();
  private subagentChildIds = new Map<string, string>();
  private current: DshTurn | null = null;
  private sessionId: string | null = null;
  private cwd: string | null = null;
  private title: string | null = null;
  private firstQuestion: string | null = null;
  private isSubagent = false;

  feedLine(raw: string): void {
    const t = raw.trim();
    if (!t) return;
    let line: DshSessionLine;
    try { line = JSON.parse(t) as DshSessionLine; } catch { return; }
    this.feed(line);
  }

  private flush(): void {
    const c = this.current;
    const steps = this.assistantSteps;
    this.assistantSteps = [];
    if (c) {
      const last = steps.at(-1);
      const final = last && !last.toolCalls && last.text.trim() ? last : null;
      c.response = final ? last!.text.trim() : '';
      const earlier = steps.filter((step) => step !== final && step.text.trim()).map((step) => step.text.trim());
      if (earlier.length) c.processText = earlier.join('\n\n');
      if (c.question || c.response || c.processText || c.tools.length) this.turns.push(c);
    }
    this.current = null;
  }

  private ensure(): DshTurn {
    if (!this.current) this.current = { question: '', response: '', itemIds: [], tools: [] };
    return this.current;
  }

  private feed(line: DshSessionLine): void {
    // a Pi header is also `type: "session"`; DSH's carries createdAt (a number),
    // Pi's a string timestamp and format version ≥ 3 — not ours
    if (line.type === 'session' && line.id && !('timestamp' in line)) {
      if (!this.sessionId) this.sessionId = line.id;
      if (line.cwd && !this.cwd) this.cwd = line.cwd;
      if (line.origin === 'subagent') this.isSubagent = true;
      return;
    }
    if (line.type === 'session/title' && line.data?.title && !this.title) {
      this.title = line.data.title;
      return;
    }
    if (line.type === 'subagent/catalog') {
      const cat = line as unknown as DshSubagentCatalog;
      const name = cat.data?.name;
      const childId = cat.data?.childId;
      if (name && childId) {
        this.subagentChildIds.set(name, childId);
        const run = this.subagentRuns.get(name);
        if (run && !run.itemIds.includes(childId)) run.itemIds.push(childId);
      }
      return;
    }
    // The ONLY turn opener: a user-role message a human actually sent.
    // DSH prefixes each turn with plugin/skill-catalog injections that
    // also ride user/message events — those never open or append a turn.
    if (line.type === 'user/message') {
      const um = line as unknown as DshUserMessage;
      const kind = um.data?.source?.kind;
      if (kind && kind !== 'user') return;
      const text = partsText(um.data?.content).trim();
      if (!text) return;
      if (!this.firstQuestion) this.firstQuestion = text.split('\n')[0].slice(0, 80);
      this.flush();
      const t = this.ensure();
      t.question = text;
      t.itemIds = [um.data?.id ?? `u${um.seq}`];
      if (um.time) t.at = new Date(um.time).toISOString();
      return;
    }
    if (line.type === 'assistant/message' && this.current) {
      const am = line as unknown as DshAssistantMessage;
      const parts = am.data?.message?.content;
      const text = partsText(parts).trim();
      const id = am.data?.message?.id;
      if (id) this.current.itemIds.push(id);
      for (const p of Array.isArray(parts) ? parts as DshPart[] : []) {
        if (p?.type === 'reasoning' && typeof p.text === 'string' && p.text) this.current.reasoningTokens = (this.current.reasoningTokens ?? 0) + countTokens(p.text);
      }
      // DSH's own rule for a turn: the last assistant step is the answer only
      // when it carried no tool calls; earlier steps are process narration.
      const toolCalls = Array.isArray(parts) && (parts as DshPart[]).some((p) => p?.type === 'tool-call');
      this.assistantSteps.push({ text, toolCalls });
      return;
    }
    if (line.type === 'tool/call') {
      const tc = line as unknown as DshToolCall;
      if (!tc.data?.callId || !tc.data?.name) return;
      const op = /^run_code$/i.test(tc.data.name) ? 'run' : toolOpOf(tc.data.name);
      const args = parseArgs(tc.data.arguments);
      const call = renderRootCall(tc.data.name, tc.data.arguments ?? '', args);
      const scope = op === 'run' ? {} : toolScope(args);
      this.pendingTools.set(tc.data.callId, {
        name: tc.data.name, call: call.text, fullCall: tc.data.arguments ?? call.text,
        truncated: call.truncated, op, paths: op === 'run' ? [] : toolPaths(args), ...scope,
        ...(tc.time ? { at: new Date(tc.time).toISOString() } : {}),
      });
      return;
    }
    if (line.type === 'tool/result') {
      const tr = line as unknown as DshToolResult;
      const callId = tr.data?.message?.source?.callId;
      if (!callId) return;
      const reg = this.pendingTools.get(callId);
      if (!reg) return;
      const fullResult = partsText(tr.data?.message?.content);
      const res = clipText(fullResult, TOOL_RESULT_LIMIT);
      const t = this.ensure();
      // a call the harness answered with an error changed nothing: it stays
      // in the trace (the error text is what the model saw) but names no
      // file, so it never becomes a footprint (#50)
      const failed = resultFailed(tr.data);
      t.tools.push({
        name: reg.name, call: reg.call, result: res.text, truncated: reg.truncated || res.truncated,
        fullCall: reg.fullCall, fullResult,
        ...(failed ? { status: 'error' } : {}),
        op: failed ? 'other' : reg.op, nativeCallId: callId,
        ...(failed ? {} : { ...(reg.paths.length ? { paths: reg.paths } : {}), ...(reg.url ? { url: reg.url } : {}), ...(reg.locator ? { locator: reg.locator } : {}) }),
      });
      if (tr.data?.meta?.kind === 'activation' && tr.data.meta.name) {
        this.recordSubagent(reg, callId, tr.data.meta.name);
      }
      this.pendingTools.delete(callId);
      return;
    }
    // A file operation dispatched from inside run_code (see the header): its
    // own tool, its own footprint. Dispatches that name no file fold into
    // the root call.
    // DSH 0.1.5's PTC preset (programmatic tool calls inside run_code) logs the
    // same shape under tool/ptc-dispatch (#46); both are one nested call each
    if (line.type === 'tool/code-dispatch' || line.type === 'tool/ptc-dispatch') {
      const d = (line as unknown as DshCodeDispatch).data;
      if (!d?.name || !d.subCallId) return;
      const paths = toolPaths(d.arguments);
      const scope = toolScope(d.arguments);
      if (!paths.length && !scope.url) return;
      if (d.isError === true) {
        // the nested call failed (old_string not found, permission refused,
        // a stale read): the file is as it was, so the attempt is a trace
        // line with its error and no footprint (#50)
        const attempt = clipText(renderArgCall(d.name, d.arguments), TOOL_CALL_LIMIT);
        const err = clipText(partsText(d.content), TOOL_RESULT_LIMIT);
        this.ensure().tools.push({ name: d.name, call: attempt.text, result: err.text, truncated: attempt.truncated || err.truncated, op: 'other', nativeCallId: d.subCallId });
        return;
      }
      const op = toolOpOf(d.name);
      const call = clipText(renderArgCall(d.name, d.arguments), op === 'write' || op === 'edit' ? ARTIFACT_CALL_LIMIT : TOOL_CALL_LIMIT);
      const res = clipText(partsText(d.content), TOOL_RESULT_LIMIT);
      this.ensure().tools.push({
        name: d.name, call: call.text, result: res.text, truncated: call.truncated || res.truncated,
        op, nativeCallId: d.subCallId, ...(paths.length ? { paths } : {}), ...(scope.url ? { url: scope.url } : {}), ...(scope.locator ? { locator: scope.locator } : {}),
      });
      return;
    }
    // turn/step boundaries, request/*, permission/preset, sandbox/mode,
    // approval/policy, agent-preset/selected, agent/inbox/spliced,
    // llm/retry, *-chunks… — scheduling or transport, not conversation.
  }

  /** A subagent activation result names the child; the child's session id
   *  comes from the catalog event, which can arrive on either side of it. */
  private recordSubagent(reg: DshPendingTool, callId: string, name: string): void {
    const existing = this.subagentRuns.get(name);
    if (existing) {
      if (!existing.itemIds.includes(callId)) existing.itemIds.push(callId);
      return;
    }
    const args = parseArgs(reg.fullCall) as { description?: unknown; prompt?: unknown } | undefined;
    const description = typeof args?.description === 'string' && args.description.trim() ? args.description.trim() : name;
    const prompt = typeof args?.prompt === 'string' ? args.prompt : undefined;
    const run: SubagentRun = {
      agent: name,
      task: description,
      output: '',
      itemIds: [callId],
      ...(prompt ? { match: prompt } : {}),
      ...(reg.at ? { at: reg.at } : {}),
    };
    const childId = this.subagentChildIds.get(name);
    if (childId) run.itemIds.push(childId);
    (this.ensure().subagents ??= []).push(run);
    this.subagentRuns.set(name, run);
  }

  finish(): { sessionId: string; title: string; turns: DshTurn[]; cwd?: string } | null {
    this.flush();
    if (!this.sessionId) return null;
    const asked = this.firstQuestion ?? null;
    const title = this.title ?? asked ?? `session ${this.sessionId.replace(/^session-/, '').slice(0, 8)}`;
    return { sessionId: this.sessionId, title, turns: dropSelfCommandTurns(this.turns), ...(this.cwd ? { cwd: this.cwd } : {}) };
  }

  /** This file as a subagent's transcript, for its parent to adopt. */
  toSubagentSession(): SubagentSession | null {
    if (!this.isSubagent) return null;
    const s = this.finish();
    if (!s || s.turns.length === 0) return null;
    const first = s.turns[0];
    return {
      runner: 'dsh',
      sessionId: s.sessionId,
      // A DSH child is given a prompt wrapper, so its text differs from
      // the parent's; pairing uses the catalog child id instead.
      firstQuestion: first.question,
      turns: s.turns,
      ...(s.cwd ? { cwd: s.cwd } : {}),
      ...(first.at ? { at: first.at } : {}),
    };
  }

  toConversation(): ImportableConversation | null {
    const s = this.finish();
    if (!s || s.turns.length === 0) return null;
    return {
      title: s.title,
      messageCount: s.turns.length,
      source: 'dsh',
      sessionId: s.sessionId,
      build: () => buildGraphFromTurns(s.turns, s.sessionId, s.cwd),
      adopt: (subs) => adoptSubagentSessions(s.turns, subs),
    };
  }
}

function collectFromText(text: string): DshSessionCollector {
  const c = new DshSessionCollector();
  for (const raw of text.split('\n')) c.feedLine(raw);
  return c;
}

export function buildGraphFromTurns(turns: DshTurn[], sessionId: string, cwd?: string): { nodes: ThoughtNode[]; edges: ThoughtEdge[] } {
  const origin = cwd ? { cwd } : {};
  // faithful projection: EVERY turn imports — no tail cap (see the Claude
  // Code adapter for the rationale; the rule is runner-agnostic).
  const nodes: ThoughtNode[] = [];
  const edges: ThoughtEdge[] = [];
  let prev: ThoughtNode | null = null;

  for (const turn of turns) {
    const node = makeNode(turn.question || '(tool-only turn)', turn.response, prev === null);
    node.data.importSource = { runner: 'dsh', sessionId, itemIds: turn.itemIds, ...origin };
    node.data.source = { question: node.data.question, response: node.data.response };
    seatTurnWork(node, turn);
    seedPlaque(node);
    nodes.push(node);
    attachSubagentBranches(node, turn, nodes, edges, 'dsh', sessionId, cwd);
    if (prev) edges.push({ id: generateId(), source: prev.id, target: node.id, type: 'smoothstep' } as ThoughtEdge);
    prev = node;
  }

  return { nodes: autoLayout(nodes, edges), edges };
}

/** Harvest: a short DSH experiment session hangs off the node it was
 *  compiled from — same runner-agnostic branch builder as the others. */
export function dshSessionAsBranch(
  text: string,
  anchorNode: { id: string; x: number; y: number },
): { nodes: ThoughtNode[]; edges: ThoughtEdge[]; turnCount: number } | null {
  const s = collectFromText(text).finish();
  if (!s) return null;
  return turnsToBranch(s.turns, s.sessionId, 'dsh', anchorNode, s.cwd);
}

/** The importable-conversation wrapper the import modal / canonical
 *  router consumes. */
export function dshSessionConversation(text: string): ImportableConversation | null {
  return collectFromText(text).toConversation();
}

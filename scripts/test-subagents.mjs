#!/usr/bin/env node
// Subagent fan-out on the canvas: a Pi turn whose `subagent` tool ran three agents becomes one turn
// node with three branch children; a Claude Code turn that launched an Agent gets a child too, and
// adopting the agent's own sidechain file gives that child its tool footprint. A child never takes
// the main column: the next turn still continues the chain. DSH names its child in the parent's
// catalog and keeps the transcript in that child's own session file, which the atlas hides and the
// parent adopts as a branch.
//
// Run: node scripts/test-subagents.mjs
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const dir = mkdtempSync(join(tmpdir(), 'td-subagents-'));
const entry = join(dir, 'entry.mjs');
writeFileSync(entry, `
  export { PiSessionCollector } from '${process.cwd()}/src/lib/adapters/pi-session.ts';
  export { ClaudeSessionCollector } from '${process.cwd()}/src/lib/adapters/claude-code-session.ts';
  export { DshSessionCollector } from '${process.cwd()}/src/lib/adapters/dsh-session.ts';
  export { CodexSessionCollector } from '${process.cwd()}/src/lib/adapters/codex-session.ts';
  export { adoptSubagentSessions } from '${process.cwd()}/src/lib/adapters/shared.ts';
  export { cardFromHead } from '${process.cwd()}/src/lib/atlas/discover.ts';
`);
const out = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' } });
const { PiSessionCollector, ClaudeSessionCollector, DshSessionCollector, CodexSessionCollector, adoptSubagentSessions, cardFromHead } = await import(out);

// ── Pi: three parallel runs in one tool result, details carried whole ──
const pi = new PiSessionCollector();
const L = (o) => pi.feedLine(JSON.stringify(o));
L({ type: 'session', version: 3, id: 'pi-1', timestamp: '2026-09-29T10:00:00.000Z', cwd: '/w' });
L({ type: 'message', id: 'u1', parentId: null, timestamp: 1, message: { role: 'user', content: [{ type: 'text', text: '把三块的调查分给三个人' }] } });
L({ type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: '分头去查。' }, { type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { tasks: [{ agent: 'scout', task: '查 A' }, { agent: 'scout', task: '查 B' }, { agent: 'reviewer', task: '看 C' }] } }] } });
L({ type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent', content: [{ type: 'text', text: '(3 results)' }],
  details: { mode: 'parallel', results: [
    { agent: 'scout', task: '查 A', messages: [
      { role: 'user', content: [{ type: 'text', text: '查 A' }] },
      { role: 'assistant', content: [{ type: 'text', text: '先读入口。' }, { type: 'toolCall', id: 'sa1', name: 'read', arguments: { path: '/w/a.ts' } }] },
      { role: 'toolResult', toolCallId: 'sa1', content: [{ type: 'text', text: 'export const a = 1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'A 是这样' }] },
    ] },
    { agent: 'scout', task: '查 B', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'B 是那样' }] }] },
    { agent: 'reviewer', task: '看 C', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'C 没问题' }] }] },
  ] } } });
L({ type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: '汇总：A 这样，B 那样，C 没问题。' }] } });
L({ type: 'message', id: 'u2', parentId: 'a2', message: { role: 'user', content: [{ type: 'text', text: '那下一步呢' }] } });
L({ type: 'message', id: 'a3', parentId: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: '先做 A。' }] } });
const g = pi.toConversation().build();
const turns = g.nodes.filter((n) => n.data.importSource && !n.data.importSource.subagent);
const kids = g.nodes.filter((n) => n.data.importSource?.subagent);
assert.equal(turns.length, 2, 'two turns');
assert.equal(kids.length, 3, 'three subagent children');
assert.deepEqual(kids.map((k) => k.data.question), ['[scout] 查 A', '[scout] 查 B', '[reviewer] 看 C']);
assert.deepEqual(kids.map((k) => k.data.response), ['A 是这样', 'B 是那样', 'C 没问题']);
assert.ok(kids.every((k) => k.data.isBranch), 'children are branch nodes');
assert.ok((kids[0].data.processTexts ?? []).includes('先读入口。'), 'a Pi child keeps its narration in processTexts');
assert.ok((kids[0].data.toolSummary ?? []).some((x) => x.name === 'read' && x.paths?.includes('/w/a.ts')), 'a Pi child keeps its tool fingerprint');
assert.equal(kids[0].data.toolDetailsDeferred, true);
assert.ok(!(kids[0].data.attachments ?? []).some((a) => a.name.startsWith('tool: ')), 'a Pi child keeps no tool attachments');
const t1 = turns[0], t2 = turns[1];
assert.ok(kids.every((k) => k.data.importSource.subagent.of === t1.data.importSource.itemIds[0]), 'children name their turn');
assert.ok(kids.every((k) => g.edges.some((e) => e.source === t1.id && e.target === k.id && e.data?.isBranchFromSelection)), 'branch edges from the turn');
assert.ok(g.edges.some((e) => e.source === t1.id && e.target === t2.id && !e.data?.isBranchFromSelection), 'the next turn continues the chain');
assert.equal(t2.position.x, t1.position.x, 'the next turn keeps the main column');
assert.ok(kids.every((k) => k.position.x > t1.position.x), 'children sit beside, not below');
assert.equal(new Set(kids.map((k) => k.data.importSource.itemIds[0])).size, 3, 'each child has its own id');
assert.equal(t1.data.response, '分头去查。\n\n汇总：A 这样，B 那样，C 没问题。', 'the parent keeps its whole answer');
console.log('pi: 3 subagent runs → 3 branch children, chain intact');

// ── Pi without details: one run, the result text is its answer ──
const pi2 = new PiSessionCollector();
const L2 = (o) => pi2.feedLine(JSON.stringify(o));
L2({ type: 'session', version: 3, id: 'pi-2', timestamp: '2026-09-29T10:00:00.000Z', cwd: '/w' });
L2({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '让 scout 看看' }] } });
L2({ type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'subagent', arguments: { agent: 'scout', task: '看看仓库' } }] } });
L2({ type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'c', toolName: 'subagent', content: [{ type: 'text', text: '仓库有三个包' }] } });
L2({ type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: '三个包。' }] } });
const g2 = pi2.toConversation().build();
const k2 = g2.nodes.filter((n) => n.data.importSource?.subagent);
assert.equal(k2.length, 1); assert.equal(k2[0].data.question, '[scout] 看看仓库'); assert.equal(k2[0].data.response, '仓库有三个包');
console.log('pi: a single run without details reads the result text');

// ── Claude Code: an Agent call, then its sidechain file adopted ──
const cc = new ClaudeSessionCollector();
const C = (o) => cc.feedLine(JSON.stringify(o));
C({ type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'cc-1', cwd: '/w', timestamp: '2026-09-29T10:00:00.000Z', message: { role: 'user', content: '摸清目录' } });
C({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'text', text: '派一个探索代理。' }, { type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { subagent_type: 'Explore', description: '摸清目录', prompt: '在 /w 下列出所有包' } }] } });
C({ type: 'user', uuid: 'u1b', parentUuid: 'a1', sessionId: 'cc-1', timestamp: '2026-09-29T10:00:30.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '三个包：a、b、c' }] } });
C({ type: 'assistant', uuid: 'a2', parentUuid: 'u1b', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'text', text: '有三个包。' }] } });
C({ type: 'user', uuid: 'u2', parentUuid: 'a2', sessionId: 'cc-1', timestamp: '2026-09-29T10:01:00.000Z', message: { role: 'user', content: '先看 a' } });
C({ type: 'assistant', uuid: 'a3', parentUuid: 'u2', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'text', text: 'a 是入口。' }] } });
const conv = cc.toConversation();
// the child's own file: sidechain top to bottom
const side = new ClaudeSessionCollector();
const S = (o) => side.feedLine(JSON.stringify(o));
S({ type: 'user', uuid: 's1', parentUuid: null, isSidechain: true, agentId: 'agent-x', sessionId: 'cc-1', cwd: '/w', timestamp: '2026-09-29T10:00:05.000Z', message: { role: 'user', content: '在 /w 下列出所有包' } });
S({ type: 'assistant', uuid: 's2', parentUuid: 's1', isSidechain: true, agentId: 'agent-x', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'Bash', input: { command: 'ls /w' } }] } });
S({ type: 'user', uuid: 's3', parentUuid: 's2', isSidechain: true, agentId: 'agent-x', sessionId: 'cc-1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'a b c' }] } });
S({ type: 'assistant', uuid: 's4', parentUuid: 's3', isSidechain: true, agentId: 'agent-x', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'text', text: '三个包：a、b、c' }] } });
const sub = side.toSubagentSession();
assert.ok(sub && sub.sessionId === 'agent-x' && sub.firstQuestion === '在 /w 下列出所有包', 'the sidechain file reads as a subagent session');
conv.adopt([sub]);
const g3 = conv.build();
const ccTurns = g3.nodes.filter((n) => n.data.importSource && !n.data.importSource.subagent);
const ccKids = g3.nodes.filter((n) => n.data.importSource?.subagent);
assert.equal(ccTurns.length, 2); assert.equal(ccKids.length, 1);
assert.equal(ccKids[0].data.question, '[Explore] 摸清目录');
assert.equal(ccKids[0].data.response, '三个包：a、b、c');
assert.deepEqual(ccKids[0].data.importSource.itemIds, ['toolu_1', 'agent-x'], 'call id first, the child session id once adopted');
assert.ok((ccKids[0].data.toolSummary ?? []).length >= 1, 'the child carries the sidechain tool fingerprint');
assert.equal(ccKids[0].data.toolDetailsDeferred, true, 'the child detail is deferred to its session file');
assert.ok(!(ccKids[0].data.attachments ?? []).some((a) => a.name.startsWith('tool: ')), 'tool traffic is not kept as attachments');
assert.equal(ccTurns[1].position.x, ccTurns[0].position.x, 'the next turn keeps the main column');
console.log('claude-code: Agent call → child; sidechain adopted with its tools');

// ── Codex: the parent never names the child; a child is paired by time with the turn it started under ──
const turnsByTime = [
  { question: 'q1', response: 'r1', itemIds: ['t1'], tools: [], at: '2026-09-29T10:00:00.000Z' },
  { question: 'q2', response: 'r2', itemIds: ['t2'], tools: [], at: '2026-09-29T10:05:00.000Z' },
];
adoptSubagentSessions(turnsByTime, [
  { runner: 'codex', sessionId: 'child-1', firstQuestion: '查依赖', at: '2026-09-29T10:02:00.000Z', turns: [{ question: '查依赖', response: '十二个依赖', itemIds: ['c1'], tools: [{ name: 'exec_command', call: 'npm ls', result: '…', truncated: false, op: 'run' }] }] },
  { runner: 'codex', sessionId: 'child-2', firstQuestion: '跑测试', at: '2026-09-29T10:06:00.000Z', turns: [{ question: '跑测试', response: '全过', itemIds: ['c2'], tools: [] }] },
]);
assert.equal(turnsByTime[0].subagents?.length, 1); assert.equal(turnsByTime[0].subagents[0].output, '十二个依赖'); assert.equal(turnsByTime[0].subagents[0].tools?.length, 1);
assert.equal(turnsByTime[1].subagents?.length, 1); assert.equal(turnsByTime[1].subagents[0].task, '跑测试');
console.log('codex: children paired by time with the turn they started under');


// ── Codex: the child rollout names its parent; its narration and tools land on the branch ──
const cxParent = new CodexSessionCollector();
const CP = (o) => cxParent.feedLine(JSON.stringify(o));
CP({ type: 'session_meta', payload: { id: 'cx-parent', cwd: '/w', timestamp: '2026-12-01T10:00:00Z' } });
CP({ type: 'turn_context', payload: { turn_id: 'pt1' }, timestamp: '2026-12-01T10:00:00Z' });
CP({ type: 'response_item', timestamp: '2026-12-01T10:00:01Z', payload: { type: 'message', id: 'pu1', role: 'user', content: [{ type: 'input_text', text: '检查前端网络' }] } });
CP({ type: 'response_item', timestamp: '2026-12-01T10:00:02Z', payload: { type: 'message', id: 'pa1', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '已安排子代理。' }] } });
const cxChild = new CodexSessionCollector();
const CC = (o) => cxChild.feedLine(JSON.stringify(o));
CC({ type: 'session_meta', payload: { id: 'cx-child', cwd: '/w', parent_thread_id: 'cx-parent', timestamp: '2026-12-01T10:00:30Z' } });
CC({ type: 'turn_context', payload: { turn_id: 'ct1' }, timestamp: '2026-12-01T10:00:30Z' });
CC({ type: 'response_item', timestamp: '2026-12-01T10:00:30Z', payload: { type: 'message', id: 'cu1', role: 'user', content: [{ type: 'input_text', text: '检查前端网络' }] } });
CC({ type: 'response_item', timestamp: '2026-12-01T10:00:31Z', payload: { type: 'message', id: 'ca1', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '开始检查。' }] } });
CC({ type: 'response_item', timestamp: '2026-12-01T10:00:32Z', payload: { type: 'function_call', name: 'exec_command', call_id: 'cx-c1', arguments: '{"cmd":"ls /w/frontend"}' } });
CC({ type: 'response_item', timestamp: '2026-12-01T10:00:33Z', payload: { type: 'function_call_output', call_id: 'cx-c1', output: 'net.js' } });
CC({ type: 'response_item', timestamp: '2026-12-01T10:00:34Z', payload: { type: 'message', id: 'ca2', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '前端只连接配置的服务器。' }] } });
const cxChildSub = cxChild.toSubagentSession();
assert.ok(cxChildSub && cxChildSub.sessionId === 'cx-child', 'a Codex child rollout reads as a subagent transcript');
const cxConv = cxParent.toConversation();
cxConv.adopt([cxChildSub]);
const cxGraph = cxConv.build();
const cxMain = cxGraph.nodes.filter((n) => n.data.importSource && !n.data.importSource.subagent);
const cxKids = cxGraph.nodes.filter((n) => n.data.importSource?.subagent);
assert.equal(cxMain.length, 1, 'the parent turn stays one card');
assert.equal(cxKids.length, 1, 'the child rollout becomes a branch card');
assert.equal(cxKids[0].data.agentSession?.sessionId, 'cx-child', 'the Codex branch card names its own session');
assert.ok((cxKids[0].data.processTexts ?? []).includes('开始检查。'), 'Codex child narration is kept in processTexts');
assert.equal(cxKids[0].data.toolDetailsDeferred, true);
assert.ok((cxKids[0].data.toolSummary ?? []).length >= 1);
assert.ok(!(cxKids[0].data.attachments ?? []).some((a) => a.name.startsWith('tool: ')), 'Codex child keeps no tool attachments');
console.log('codex: child rollout → branch with its own session id, narration and tool summary');

// ── DSH: catalog links the run to the child; its wrapped prompt never matches ──
const DSH_PARENT = 'session-dsh-parent';
const DSH_CHILD = 'child-dsh-a';
const DSH_PROMPT = 'Audit the frontend network paths; read only.';
const DSH_CHILD_PROMPT = `${DSH_PROMPT}\n\nYou are a subagent. Report to your parent.`;
const byIdTurns = [{
  question: 'parent', response: '', itemIds: ['u'], tools: [],
  subagents: [{ agent: 'frontend-audit', task: 'Audit frontend', output: '', itemIds: ['call-1', DSH_CHILD], match: DSH_PROMPT }],
}];
adoptSubagentSessions(byIdTurns, [{
  runner: 'dsh', sessionId: DSH_CHILD, firstQuestion: DSH_CHILD_PROMPT,
  turns: [{ question: DSH_CHILD_PROMPT, response: 'report', itemIds: ['c'], tools: [] }],
}]);
assert.equal(byIdTurns[0].subagents[0].output, 'report',
  'a DSH child is paired by its catalog session id, not by the wrapped prompt');
console.log('dsh: catalog child id pairs the transcript');

const dshParent = new DshSessionCollector();
const DP = (o) => dshParent.feedLine(JSON.stringify(o));
DP({ type: 'session', version: 4, id: DSH_PARENT, createdAt: 1, cwd: '/w' });
DP({ type: 'user/message', seq: 1, time: 1, data: { id: 'u1', source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: '请并行检查两个目录。' }] } });
DP({ type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'am1', role: 'assistant', content: [{ type: 'text', text: '分头检查。' }, { type: 'tool-call', id: 'call-1', name: 'subagent', arguments: JSON.stringify({ description: 'Audit frontend', name: 'frontend-audit', prompt: DSH_PROMPT }) }] } } });
DP({ type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 1, callId: 'call-1', name: 'subagent', arguments: JSON.stringify({ description: 'Audit frontend', name: 'frontend-audit', prompt: DSH_PROMPT }) } });
DP({ type: 'subagent/catalog', seq: 4, time: 4, data: { version: 3, childId: DSH_CHILD, childCreatedAt: 5, mode: 'continuable', label: 'Audit frontend', name: 'frontend-audit' } });
DP({ type: 'tool/result', seq: 5, time: 5, data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1', content: [{ type: 'text', text: 'started subagent frontend-audit' }], isError: false }, meta: { kind: 'activation', name: 'frontend-audit' } } });
DP({ type: 'assistant/message', seq: 6, data: { turn: 1, step: 2, message: { id: 'am2', role: 'assistant', content: [{ type: 'text', text: '两个审计已开始。' }] } } });
DP({ type: 'user/message', seq: 7, time: 7, data: { id: 'settled-1', source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent frontend-audit finished…', stopReason: 'completed', senderSessionId: DSH_CHILD }, role: 'user', content: [{ type: 'text', text: 'Background subagent frontend-audit finished…' }, { type: 'text', text: 'Its closing message:' }, { type: 'text', text: '子代理报告（来自通知）' }] } });
DP({ type: 'assistant/message', seq: 8, data: { turn: 1, step: 3, message: { id: 'am3', role: 'assistant', content: [{ type: 'text', text: '审计结论已收齐。' }] } } });

const dshChild = new DshSessionCollector();
const DC = (o) => dshChild.feedLine(JSON.stringify(o));
DC({ type: 'session', version: 4, id: DSH_CHILD, createdAt: 5, cwd: '/w', parentSession: DSH_PARENT, origin: 'subagent', delegationDepth: 1, agentPreset: 'standard' });
DC({ type: 'user/message', seq: 1, time: 6, data: { id: 'cu1', source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: DSH_CHILD_PROMPT }] } });
DC({ type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'cam1', role: 'assistant', content: [{ type: 'text', text: '开始检查。' }, { type: 'tool-call', id: 'cc1', name: 'read', arguments: JSON.stringify({ file_path: '/w/frontend/net.js' }) }] } } });
DC({ type: 'tool/call', seq: 3, time: 8, data: { turn: 1, step: 1, callId: 'cc1', name: 'read', arguments: JSON.stringify({ file_path: '/w/frontend/net.js' }) } });
DC({ type: 'tool/result', seq: 4, time: 9, data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'cc1' }, content: [{ type: 'text', text: 'fetch(url)' }] } } });
DC({ type: 'assistant/message', seq: 5, data: { turn: 1, step: 2, message: { id: 'cam2', role: 'assistant', content: [{ type: 'text', text: '子代理报告：只连接用户配置的服务器。' }] } } });

const childSub = dshChild.toSubagentSession();
assert.ok(childSub && childSub.runner === 'dsh' && childSub.sessionId === DSH_CHILD && childSub.firstQuestion === DSH_CHILD_PROMPT,
  'a DSH child session reads as a subagent transcript');
assert.equal(dshParent.toSubagentSession(), null, 'a DSH root session is not a subagent transcript');
const dshSide = new DshSessionCollector();
for (const l of [
  { type: 'session', version: 4, id: 'side-dsh-1', createdAt: 1, cwd: '/w', origin: 'side' },
  { type: 'user/message', seq: 1, time: 1, data: { id: 'su1', source: { kind: 'user' }, content: [{ type: 'text', text: 'side question' }] } },
  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'sam1', content: [{ type: 'text', text: 'side answer' }] } } },
]) dshSide.feedLine(JSON.stringify(l));
assert.equal(dshSide.toSubagentSession(), null, 'a DSH side session is not a subagent transcript');

const parentConv = dshParent.toConversation();
parentConv.adopt([childSub]);
const dshGraph = parentConv.build();
const dshMain = dshGraph.nodes.filter((n) => n.data.importSource && !n.data.importSource.subagent);
const dshKids = dshGraph.nodes.filter((n) => n.data.importSource?.subagent);
assert.equal(dshMain.length, 1, 'a DSH settlement notice does not open a second parent turn');
assert.equal(dshMain[0].data.response, '审计结论已收齐。');
assert.equal(dshKids.length, 1, 'one DSH child branch');
assert.equal(dshKids[0].data.question, '[frontend-audit] Audit frontend');
assert.equal(dshKids[0].data.response, '子代理报告：只连接用户配置的服务器。');
assert.ok(dshKids[0].data.isBranch, 'the DSH child is a branch node');
assert.deepEqual(dshKids[0].data.importSource.itemIds, ['call-1', DSH_CHILD]);
assert.ok((dshKids[0].data.toolSummary ?? []).length >= 1, 'the DSH child branch carries its tool fingerprint');
assert.equal(dshKids[0].data.toolDetailsDeferred, true, 'the DSH child detail is deferred');
assert.equal(dshKids[0].data.agentSession?.sessionId, DSH_CHILD, 'the DSH child card names its own session, not the parent');
assert.ok((dshKids[0].data.processTexts ?? []).includes('开始检查。'), 'the DSH child narration is kept in processTexts');
assert.ok(!(dshKids[0].data.attachments ?? []).some((a) => a.name.startsWith('tool: ')), 'the DSH child does not keep tool attachments');
assert.equal(dshKids[0].data.importSource.subagent.of, 'u1');
console.log('dsh: catalog + child session → one branch with its own tools');

// ── DSH atlas cards: a child session is machinery, not a conversation ──
const dshHead = (id, extra = {}) => [
  { type: 'session', version: 4, id, createdAt: 1, cwd: '/w', ...extra },
  { type: 'session/title', data: { title: id } },
].map((o) => JSON.stringify(o)).join('\n');
const parentCard = cardFromHead('dsh-sessions', 'p/session.v4.jsonl.zstd', dshHead(DSH_PARENT), 1, 10000);
const childCard = cardFromHead('dsh-sessions', 'p/session.v4.jsonl.zstd', dshHead(DSH_CHILD, { parentSession: DSH_PARENT, origin: 'subagent', delegationDepth: 1 }), 1, 10000);
const sideCard = cardFromHead('dsh-sessions', 'p/session.v4.jsonl.zstd', dshHead('side-dsh-1', { origin: 'side' }), 1, 10000);
assert.equal(parentCard.runner, 'dsh');
assert.ok(!parentCard.subagent && !parentCard.parentSessionId, 'a DSH root card is a normal card');
assert.equal(childCard.subagent, true, 'a DSH subagent file is hidden as a child card');
assert.equal(childCard.parentSessionId, DSH_PARENT, 'the DSH child names its parent');
assert.ok(!sideCard.subagent, 'a DSH side session is not a subagent card');
console.log('dsh: atlas marks child sessions and keeps their parent link');

rmSync(dir, { recursive: true, force: true });
console.log('ok');

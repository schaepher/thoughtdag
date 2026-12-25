#!/usr/bin/env node
// What an agent turn hands downstream, and what it spent: each runner's
// importer counts the turn's thinking (Claude Code, Pi and DSH from the
// thinking text, Codex from the running reasoning total in its token_count
// events) and keeps the count, not the text; a turn's tool steps arrive
// switched off, so a question asked below it reads the answer and the one
// line naming the files it touched, and switching the record on brings
// every call and result back. The turn bar reads the same state: solid for
// what goes downstream, hatched for what stays.
//
// Run: node scripts/test-turn-context.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'tdag-turn-'));
const bundle = join(tmp, 'turn.mjs');
const STUBS = {
  attachments: 'export const attachmentFingerprint = (a) => `${a.name}|${a.size}|${a.content?.substring(0, 100)}`;',
};
await build({
  stdin: {
    contents: `
      export { ClaudeSessionCollector } from './lib/adapters/claude-code-session';
      export { PiSessionCollector } from './lib/adapters/pi-session';
      export { DshSessionCollector } from './lib/adapters/dsh-session';
      export { CodexSessionCollector } from './lib/adapters/codex-session';
      export { turnComposition, thinkingTokens, toolStepIds } from './lib/turn-insight';
      export { buildContext } from './store/context-builder';
      export { countTokens } from './utils';
      export { migrateLegacyTools } from './lib/legacy-tools';`,
    resolveDir: join(ROOT, 'src'),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  define: { 'import.meta.env.VITE_API_BASE': '""', 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' },
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /\/attachments$/ }, (a) => ({ path: a.path.split('/').pop(), namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
    },
  }],
});
const m = await import(pathToFileURL(bundle).href);
rmSync(tmp, { recursive: true, force: true });
const { ClaudeSessionCollector, PiSessionCollector, DshSessionCollector, CodexSessionCollector, turnComposition, thinkingTokens, toolStepIds, buildContext, countTokens, migrateLegacyTools } = m;

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`);
};
const feed = (c, lines) => { for (const l of lines) c.feedLine(JSON.stringify(l)); return c; };
const THINK_A = 'First I should look at the parser, then check where the tokens are counted. '.repeat(20);
const THINK_B = 'The read shows the counter; the answer is the estimate. '.repeat(10);
const qaNodes = (built) => built.nodes.filter((n) => n.data.importSource && n.data.stepKind !== 'note');

// ── Claude Code: thinking counted from its text, tools arrive switched off ──
const cc = feed(new ClaudeSessionCollector(), [
  { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 's-cc', cwd: '/w', timestamp: '2026-10-27T10:00:00Z', message: { role: 'user', content: 'Where are tokens counted?' } },
  // one message over two lines, both repeating its usage: 900 billed, the visible part a tool call
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 's-cc', message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: THINK_A, signature: 'x' }], usage: { output_tokens: 900 } } },
  { type: 'assistant', uuid: 'a2', parentUuid: 'a1', sessionId: 's-cc', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/w/src/utils.ts' } }], usage: { output_tokens: 900 } } },
  { type: 'user', uuid: 'r1', parentUuid: 'a2', sessionId: 's-cc', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'export function countTokens(text) { /* cjk + latin/4 */ }\n'.repeat(30) }] } },
  // an older line without usage: its thinking summary is all there is to count
  { type: 'assistant', uuid: 'a3', parentUuid: 'r1', sessionId: 's-cc', message: { id: 'm2', role: 'assistant', content: [{ type: 'thinking', thinking: THINK_B, signature: 'y' }, { type: 'text', text: 'In src/utils.ts: CJK one token each, Latin four characters a token.' }] } },
]);
const ccBuilt = cc.toConversation().build();
const [ccTurn] = qaNodes(ccBuilt);
const toolCallVisible = countTokens(JSON.stringify({ file_path: '/w/src/utils.ts' })) + 8;
check('Claude Code: a message\'s thinking is its billed output beyond what it wrote, counted once over its lines; a line without usage falls back to the summary', ccTurn.data.reasoningTokens?.[0] === (900 - toolCallVisible) + countTokens(THINK_B), JSON.stringify(ccTurn.data.reasoningTokens));
check('Claude Code: the thinking text itself is not kept', !JSON.stringify(ccTurn.data).includes('First I should look at the parser'));
const ids = toolStepIds(ccTurn.data);
check('Claude Code: the tool step is summarized, not kept as an attachment', !ids.length && (ccTurn.data.toolSummary ?? []).reduce((n, x) => n + x.count, 0) === 1 && ccTurn.data.toolDetailsDeferred === true, JSON.stringify(ccTurn.data.toolSummary));
check('Claude Code: the tool record arrives switched off', ccTurn.data.toolForwarded === false, JSON.stringify(ccTurn.data.toolForwarded));

// a question asked below the turn
const child = {
  id: 'child', type: 'thought', position: { x: 0, y: 400 },
  data: { ...ccTurn.data, question: 'And for code blocks?', response: '', responses: [], responseIndex: -1, attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [], importSource: undefined, reasoningTokens: undefined },
};
const graph = (turn) => ({ nodes: [turn, child], edges: [{ id: 'e1', source: turn.id, target: 'child', type: 'smoothstep' }] });
const textOf = (r) => r.messages.map((x) => x.content).join('\n');
const off = textOf(buildContext('child', graph(ccTurn).nodes, graph(ccTurn).edges));
check('switched off: the question below reads the answer', off.includes('CJK one token each'));
check('switched off: it reads which files the turn touched', off.includes('[Files this turn touched in /w') && off.includes('utils.ts'), off.slice(0, 400));
check('switched off: no call or result reaches it', !off.includes('[Execution record') && !off.includes('cjk + latin/4'));
check('thinking never reaches it', !off.includes('look at the parser'));
const onTurn = { ...ccTurn, data: { ...ccTurn.data, toolForwarded: true } };
const on = textOf(buildContext('child', graph(onTurn).nodes, graph(onTurn).edges));
check('switched on: the turn\'s tool summary reaches it', on.includes('[Execution record') && on.includes('Read') && on.includes('utils.ts'));
check('switched on: the full result stays in the session file, not the prompt', !on.includes('cjk + latin/4'));
check('switched on: thinking still never reaches it', !on.includes('look at the parser'));

// ── the turn bar reads the same state ──
const cOff = turnComposition(ccTurn.data);
check('bar: a switched-off record is held, none of it forwarded', cOff.toolForwarded === 'none' && cOff.toolForwardedTokens === 0 && cOff.tool > 0);
check('bar: the thinking count shows', cOff.think === ccTurn.data.reasoningTokens[0]);
const cOn = turnComposition(onTurn.data);
check('bar: a switched-on record is all forwarded', cOn.toolForwarded === 'all' && cOn.toolForwardedTokens === cOn.tool);
const twoNames = { ...ccTurn.data, toolSummary: [{ name: 'Read', count: 1, op: 'read', paths: ['/w/a.ts'] }, { name: 'Bash', count: 1, op: 'run' }], toolTokenCount: 20, toolForwarded: false };
const cSome = turnComposition(twoNames);
check('bar: two summarized tools are counted and held when not forwarded', cSome.toolForwarded === 'none' && cSome.toolSteps === 2 && cSome.toolStepsForwarded === 0 && cSome.tool === 20);
check('thinking of a live answer counts from its text, ahead of any stored count', thinkingTokens({ reasonings: [undefined, 'abcdefgh'], reasoningTokens: [500, 999], responseIndex: 1 }) === 2);
check('thinking of an imported version reads the stored count', thinkingTokens({ reasonings: undefined, reasoningTokens: [500], responseIndex: 0 }) === 500);
check('a turn with no tool steps has no bar', turnComposition({ ...ccTurn.data, attachments: [], toolSummary: undefined, toolTokenCount: undefined }) === null);

// ── Pi: thinking blocks ──
const pi = feed(new PiSessionCollector(), [
  { type: 'session', version: 3, id: 'pi-1', timestamp: '2026-10-27T10:00:00.000Z', cwd: '/w' },
  { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'List the files' }] } },
  { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: THINK_A }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }] } },
  { type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'a.ts\nb.ts' }] } },
  { type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: THINK_B }, { type: 'text', text: 'Two files.' }], usage: { reasoning: 777 } } },
]);
const [piTurn] = qaNodes(pi.toConversation().build());
check('Pi: the provider\'s reasoning count where recorded, the thinking text elsewhere', piTurn.data.reasoningTokens?.[0] === countTokens(THINK_A) + 777, JSON.stringify(piTurn.data.reasoningTokens));
check('Pi: tool steps are summarized and switched off', !toolStepIds(piTurn.data).length && (piTurn.data.toolSummary ?? []).length === 1 && piTurn.data.toolForwarded === false);

// ── DSH: reasoning parts ──
const dsh = feed(new DshSessionCollector(), [
  { type: 'session', id: 'session-d1', createdAt: 1, cwd: '/w' },
  { type: 'user/message', seq: 1, time: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'What changed?' }] } },
  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'am1', content: [{ type: 'reasoning', text: THINK_A }, { type: 'text', text: 'Nothing yet.' }] } } },
  { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, message: { id: 'am2', content: [{ type: 'reasoning', text: '' }, { type: 'text', text: 'Done.' }] } } },
]);
const [dshTurn] = qaNodes(dsh.toConversation().build());
check('DSH: reasoning parts counted, empty ones add nothing', dshTurn.data.reasoningTokens?.[0] === countTokens(THINK_A), JSON.stringify(dshTurn.data.reasoningTokens));
check('DSH: the reasoning is not in the answer', !dshTurn.data.response.includes('look at the parser'));
check('DSH: earlier assistant steps are process narration, the last step is the answer', dshTurn.data.response === 'Done.' && dshTurn.data.processText === 'Nothing yet.', JSON.stringify({ response: dshTurn.data.response, process: dshTurn.data.processText }));
const dshTools = feed(new DshSessionCollector(), [
  { type: 'session', id: 'session-d2', createdAt: 1, cwd: '/w' },
  { type: 'user/message', seq: 1, time: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'List them.' }] } },
  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'am1', content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } } },
  { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, message: { id: 'am2', content: [{ type: 'text', text: 'Two files.' }] } } },
]);
const [dshToolsTurn] = qaNodes(dshTools.toConversation().build());
check('DSH: a tool-calling step\'s text is narration, not the answer', dshToolsTurn.data.response === 'Two files.' && dshToolsTurn.data.processText === 'Let me look.', JSON.stringify({ response: dshToolsTurn.data.response, process: dshToolsTurn.data.processText }));
const dshOpen = feed(new DshSessionCollector(), [
  { type: 'session', id: 'session-d3', createdAt: 1, cwd: '/w' },
  { type: 'user/message', seq: 1, time: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run it.' }] } },
  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'am1', content: [{ type: 'text', text: 'Running it now.' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } } },
]);
const [dshOpenTurn] = qaNodes(dshOpen.toConversation().build());
check('DSH: a turn ending on a tool step has no final answer', dshOpenTurn.data.response === '' && dshOpenTurn.data.processText === 'Running it now.', JSON.stringify({ response: dshOpenTurn.data.response, process: dshOpenTurn.data.processText }));
const dshRead = feed(new DshSessionCollector(), [
  { type: 'session', id: 'session-d4', createdAt: 1, cwd: '/w' },
  { type: 'user/message', seq: 1, time: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the entry file.' }] } },
  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'am1', content: [{ type: 'text', text: 'Let me read it.' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/w/frontend/net.js"}' }] } } },
  { type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"/w/frontend/net.js"}' } },
  { type: 'tool/result', seq: 4, time: 4, data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'fetch(url)' }] } } },
  { type: 'assistant/message', seq: 5, data: { turn: 1, step: 2, message: { id: 'am2', content: [{ type: 'text', text: 'It reads the configured URL.' }] } } },
]);
const [dshReadTurn] = qaNodes(dshRead.toConversation().build());
check('DSH: a tool step is summarized with its file footprint, not kept as an attachment',
  (dshReadTurn.data.toolSummary ?? [])[0]?.name === 'read'
  && (dshReadTurn.data.toolSummary ?? [])[0]?.paths?.includes('/w/frontend/net.js')
  && dshReadTurn.data.toolDetailsDeferred === true
  && !(dshReadTurn.data.attachments ?? []).some((a) => a.name.startsWith('tool: '))
  && (dshReadTurn.data.processTraces ?? []).length === 0,
  JSON.stringify(dshReadTurn.data.toolSummary));
const dshChild = {
  id: 'dsh-child', type: 'thought', position: { x: 0, y: 400 },
  data: { ...dshReadTurn.data, question: 'What does it read?', response: '', responses: [], responseIndex: -1, attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [], importSource: undefined, reasoningTokens: undefined },
};
const dshCtx = buildContext('dsh-child', [dshReadTurn, dshChild], [{ id: 'e1', source: dshReadTurn.id, target: 'dsh-child', type: 'smoothstep' }]);
check('DSH: the next question still reads the files the turn touched', dshCtx.messages.some((x) => x.content.includes('[Files this turn touched in /w') && x.content.includes('net.js')) && dshCtx.messages.every((x) => !x.content.includes('fetch(url)')), JSON.stringify(dshCtx.messages.map((x) => x.content.slice(0, 120))));
check('DSH: its process narration is not in the answer context', dshCtx.messages.every((x) => !x.content.includes('Let me read it.')));


// ── old canvases: tool attachments become a fingerprint, success bodies drop ──
const legacy = {
  attachments: [{ id: 't1', name: 'tool: Read', type: 'text/plain', size: 20, content: '[call] {"file_path":"/w/a.ts"}\n[result]\nconst a = 1', paths: ['/w/a.ts'], op: 'read' }],
  excludedAttachmentIds: ['t1'],
  includedAttachmentIds: [],
  processTraces: [
    { id: 'e1', name: 'Read', query: 'a.ts', fullQuery: '{"file_path":"/w/a.ts"}', fullResult: 'const a = 1', status: 'ok', startedAt: 't' },
    { id: 'e2', name: 'Bash', query: 'false', fullQuery: 'false', fullResult: 'boom', status: 'error', error: 'boom', startedAt: 't' },
  ],
};
const migrated = migrateLegacyTools(legacy);
check('legacy canvas: tool attachments become a tool summary', (migrated.attachments ?? []).length === 0 && migrated.toolSummary?.[0]?.name === 'Read' && migrated.toolSummary?.[0]?.count === 1 && migrated.toolSummary?.[0]?.paths?.includes('/w/a.ts') && migrated.toolDetailsDeferred === true && migrated.toolTokenCount > 0);
check('legacy canvas: excluded/included ids are cleaned with the removed attachments', migrated.excludedAttachmentIds.length === 0 && migrated.includedAttachmentIds.length === 0);
check('legacy canvas: a successful trace body is cleared, an error body stays', migrated.processTraces[0].fullResult === undefined && migrated.processTraces[1].fullResult === 'boom');
const untouched = { attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [], processTraces: [] };
check('legacy canvas: a clean node is returned untouched', migrateLegacyTools(untouched) === untouched);

// ── Codex: the running total in token_count events ──
const tc = (total, last) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { reasoning_output_tokens: total }, last_token_usage: { reasoning_output_tokens: last } } } });
const codex = feed(new CodexSessionCollector(), [
  { type: 'session_meta', payload: { id: 'cx-1', cwd: '/w', timestamp: '2026-10-27T10:00:00Z' } },
  tc(1000, 1000), // an earlier session's total, before this file's first turn: no turn to own it
  { type: 'turn_context', payload: { turn_id: 't1' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the test' }] } },
  { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"npm test"}' } },
  tc(1300, 300),
  tc(1300, 300), // the same event twice: counted once
  { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: '1 failing' } },
  { type: 'turn_context', payload: { turn_id: 't1b' } }, // a scheduling split: folds back into the turn
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed.' }] } },
  tc(1450, 150),
  { type: 'turn_context', payload: { turn_id: 't2' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Thanks' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Welcome.' }] } },
  tc(1460, 10),
]);
const cx = qaNodes(codex.toConversation().build());
check('Codex: a turn keeps the reasoning it spent, a split folded back in, a repeated event once', cx[0].data.reasoningTokens?.[0] === 450, JSON.stringify(cx.map((n) => n.data.reasoningTokens)));
check('Codex: the next turn keeps its own', cx[1].data.reasoningTokens?.[0] === 10);
check('Codex: tool steps are summarized and switched off', !toolStepIds(cx[0].data).length && (cx[0].data.toolSummary ?? []).length === 1 && cx[0].data.toolForwarded === false);
const resumed = feed(new CodexSessionCollector(), [
  { type: 'session_meta', payload: { id: 'cx-2', cwd: '/w', timestamp: '2026-10-27T11:00:00Z' } },
  { type: 'turn_context', payload: { turn_id: 'r1' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'On it.' }] } },
  tc(173000, 40), // a resumed rollout: the total carries earlier files' reasoning
  tc(173060, 60),
]);
const [rs] = qaNodes(resumed.toConversation().build());
check('Codex: a resumed rollout counts its own calls, not the total it opened on', rs.data.reasoningTokens?.[0] === 100, JSON.stringify(rs.data.reasoningTokens));

// ── Codex: commentary is process, the final answer is the response ──
const longResult = 'output line\n'.repeat(700) + 'tail';
const commentary = feed(new CodexSessionCollector(), [
  { type: 'session_meta', payload: { id: 'cx-commentary', cwd: '/w', timestamp: '2026-10-27T12:00:00Z' } },
  { type: 'turn_context', payload: { turn_id: 'turn-1' } },
  { type: 'response_item', payload: { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'First question' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-1', content_item_kinds: ['user.text'] } } },
  { type: 'response_item', payload: { type: 'message', id: 'a1', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Working on it.' }] } },
  { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"npm test"}' } },
  { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: longResult } },
  { type: 'response_item', payload: { type: 'message', id: 'a2', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Final answer' }] } },
  { type: 'response_item', payload: { type: 'message', id: 'u2', role: 'user', content: [{ type: 'input_text', text: 'Second question' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-1', content_item_kinds: ['user.text'] } } },
  { type: 'response_item', payload: { type: 'message', id: 'a3', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Second answer' }] } },
]);
const commentaryBuilt = qaNodes(commentary.toConversation().build());
check('Codex: two user messages in one turn become two cards', commentaryBuilt.length === 2 && commentaryBuilt[0].data.question === 'First question' && commentaryBuilt[1].data.question === 'Second question', JSON.stringify(commentaryBuilt.map((n) => n.data.question)));
check('Codex: commentary is process, not the answer', commentaryBuilt[0].data.processText === 'Working on it.' && commentaryBuilt[0].data.response === 'Final answer', JSON.stringify({ process: commentaryBuilt[0].data.processText, answer: commentaryBuilt[0].data.response }));
const trace = commentaryBuilt[0].data.processTraces?.[0];
check('Codex: a successful tool keeps no full trace on the canvas', trace === undefined, JSON.stringify(trace));
check('Codex: the tool summary keeps the name, count and token weight', (commentaryBuilt[0].data.toolSummary ?? [])[0]?.name === 'exec_command' && (commentaryBuilt[0].data.toolSummary ?? [])[0]?.count === 1 && (commentaryBuilt[0].data.toolTokenCount ?? 0) > 0);
check('Codex: no tool attachment is parked in canvas state', !(commentaryBuilt[0].data.attachments ?? []).some((a) => a.name.startsWith('tool: ')));
check('Codex: process and answer stay separate in context', !textOf(buildContext(commentaryBuilt[0].id, commentaryBuilt, [])).includes('Working on it.') && textOf(buildContext(commentaryBuilt[0].id, commentaryBuilt, [])).includes('Final answer'));

// ── Codex: a compaction window replays its surviving user history ──
const userItem = (id, text, turnId = 'turn-c') => ({ type: 'response_item', payload: { type: 'message', id, role: 'user', content: [{ type: 'input_text', text }], internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ['user.text'] } } });
const compactionWorld = feed(new CodexSessionCollector(), [
  { type: 'session_meta', payload: { id: 'cx-compact', cwd: '/w', timestamp: '2026-10-27T13:00:00Z' } },
  { type: 'turn_context', payload: { turn_id: 'turn-c' } },
  userItem('msg-u1', 'Old question'),
  { type: 'response_item', payload: { type: 'message', id: 'msg-a1', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Old answer' }] } },
  { type: 'compacted', payload: {
    message: 'Another language model started to solve this problem',
    replacement_history: [
      { type: 'message', id: 'msg-u1', role: 'user', content: [{ type: 'input_text', text: 'Old question' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-c', content_item_kinds: ['user.text'] } },
      // this user prompt survived only in the compacted window
      { type: 'message', id: 'msg-u-missing', role: 'user', content: [{ type: 'input_text', text: 'Missing prompt from before compaction' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-c', content_item_kinds: ['user.text'] } },
      { type: 'message', id: 'msg-summary', role: 'user', content: [{ type: 'input_text', text: 'Another language model started to solve this problem\ncompaction summary' }] },
    ],
  } },
  { type: 'turn_context', payload: { turn_id: 'turn-d' } },
  userItem('msg-u3', 'After compaction', 'turn-d'),
  { type: 'response_item', payload: { type: 'message', id: 'msg-a3', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Post-compaction answer' }] } },
]);
const compactedBuilt = compactionWorld.toConversation().build();
const compactedQa = qaNodes(compactedBuilt);
check('Codex: compaction history adds the missing user prompt and does not duplicate matched cards', compactedQa.map((n) => n.data.question).join('|') === 'Old question|Missing prompt from before compaction|After compaction', JSON.stringify(compactedQa.map((n) => n.data.question)));
check('Codex: the compaction summary is not a question', !compactedQa.some((n) => n.data.question.includes('compaction summary')));
const compactedNote = compactedBuilt.nodes.find((n) => n.data.stepKind === 'note' && n.data.importAnnotation);
check('Codex: the compaction card is marked as an annotation', !!compactedNote && compactedNote.data.importAnnotation === 'compaction');
const compactedEdge = compactedBuilt.edges.find((e) => e.source === compactedNote?.id);
check('Codex: the compaction note is a cross-link annotation, not a chain parent', !!compactedEdge?.data?.isCrossLink, JSON.stringify(compactedEdge?.data));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

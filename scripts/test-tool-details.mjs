#!/usr/bin/env node
// The detail road: a node's full tool records are read from its own
// session file by one runner-specific streaming collector, without building
// the whole conversation graph. DSH is the reference path here.
//
// Run: node scripts/test-tool-details.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

const dir = mkdtempSync(join(tmpdir(), 'td-tool-details-'));
const entry = join(dir, 'entry.mjs');
writeFileSync(entry, `
  export { collectRunnerTurns } from '${process.cwd()}/src/lib/adapters/index.ts';
  export { processTracesFromTools } from '${process.cwd()}/src/lib/adapters/shared.ts';
`);
const out = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' } });
const { collectRunnerTurns, processTracesFromTools } = await import(out);

const lines = [
  { type: 'session', version: 4, id: 'session-dsh-tools', createdAt: 1, cwd: '/w' },
  { type: 'user/message', seq: 1, time: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '读一下入口文件。' }] } },
  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'am1', content: [{ type: 'text', text: '先读入口。' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/w/frontend/net.js' }) }] } } },
  { type: 'tool/call', seq: 3, time: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/w/frontend/net.js' }) } },
  { type: 'tool/result', seq: 4, time: 3, data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'fetch(url)' }] } } },
  { type: 'assistant/message', seq: 5, data: { turn: 1, step: 2, message: { id: 'am2', content: [{ type: 'text', text: '只读取配置的地址。' }] } } },
  { type: 'user/message', seq: 6, time: 4, data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '再看缓存。' }] } },
  { type: 'assistant/message', seq: 7, data: { turn: 2, step: 1, message: { id: 'am3', content: [{ type: 'text', text: '缓存是内存表。' }] } } },
];
const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const chunks = [text.slice(0, Math.floor(text.length / 2)), text.slice(Math.floor(text.length / 2)), null];
const read = async () => chunks.shift();
const collected = await collectRunnerTurns('dsh', read);
assert.ok(collected, 'the DSH detail reader recognizes the session');
assert.equal(collected.sessionId, 'session-dsh-tools');
assert.equal(collected.turns.length, 2, 'both turns are read');
const t1 = collected.turns[0];
assert.equal(t1.question, '读一下入口文件。');
assert.equal(t1.processText, '先读入口。');
assert.equal(t1.tools.length, 1);
assert.equal(t1.tools[0].name, 'read');
assert.deepEqual(t1.tools[0].paths, ['/w/frontend/net.js']);
assert.equal(t1.tools[0].fullResult, 'fetch(url)');
const traces = processTracesFromTools(t1.tools, 'u1');
assert.equal(traces.length, 1);
assert.equal(traces[0].name, 'read');
assert.equal(traces[0].fullQuery, JSON.stringify({ file_path: '/w/frontend/net.js' }));
assert.equal(traces[0].fullResult, 'fetch(url)');
assert.equal(traces[0].query, '/w/frontend/net.js');
const child = await collectRunnerTurns('dsh', (() => {
  const childText = [
    { type: 'session', version: 4, id: 'session-dsh-child', createdAt: 1, cwd: '/w', origin: 'subagent', parentSession: 'session-dsh-tools' },
    { type: 'user/message', seq: 1, time: 1, data: { id: 'cu1', source: { kind: 'user' }, content: [{ type: 'text', text: '检查网络。' }] } },
    { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'cam1', content: [{ type: 'text', text: '正在检查。' }, { type: 'tool-call', id: 'cc1', name: 'read', arguments: '{}' }] } } },
    { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, message: { id: 'cam2', content: [{ type: 'text', text: '只连接配置的服务器。' }] } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  const queue = [childText, null];
  return async () => queue.shift();
})());
assert.ok(child && child.sessionId === 'session-dsh-child');
assert.equal(child.turns[0].processText, '正在检查。', 'a child detail read keeps its narration');
assert.equal(child.turns[0].response, '只连接配置的服务器。');

// Codex: the same one-runner reader keeps the command, its result and commentary.
const cxText = [
  { type: 'session_meta', timestamp: '2026-12-01T10:00:00Z', payload: { id: 'cx-tools', cwd: '/w' } },
  { type: 'turn_context', timestamp: '2026-12-01T10:00:00Z', payload: { turn_id: 't1' } },
  { type: 'response_item', timestamp: '2026-12-01T10:00:01Z', payload: { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: '跑一下测试' }] } },
  { type: 'response_item', timestamp: '2026-12-01T10:00:02Z', payload: { type: 'message', id: 'a1', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '先跑测试。' }] } },
  { type: 'response_item', timestamp: '2026-12-01T10:00:03Z', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"npm test"}' } },
  { type: 'response_item', timestamp: '2026-12-01T10:00:04Z', payload: { type: 'function_call_output', call_id: 'c1', output: '1 failing' } },
  { type: 'response_item', timestamp: '2026-12-01T10:00:05Z', payload: { type: 'message', id: 'a2', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '有 1 个失败。' }] } },
].map((l) => JSON.stringify(l)).join('\n') + '\n';
const cxQueue = [cxText.slice(0, 400), cxText.slice(400), null];
const cxCollected = await collectRunnerTurns('codex', async () => cxQueue.shift());
assert.ok(cxCollected && cxCollected.sessionId === 'cx-tools');
assert.equal(cxCollected.turns[0].processText, '先跑测试。');
assert.equal(cxCollected.turns[0].tools[0].name, 'exec_command');
assert.equal(cxCollected.turns[0].tools[0].fullResult, '1 failing');

rmSync(dir, { recursive: true, force: true });
console.log('ok  tool details: one runner-specific streaming read keeps DSH and Codex calls, results and narration');

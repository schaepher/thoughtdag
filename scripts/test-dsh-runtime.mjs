import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const runtimePath = require.resolve('../runtime/agents/dsh.cjs');

// A stand-in `dsh` that speaks just enough ACP for the runtime: session/new,
// list, resume, close, set_config_option, prompt, request_permission and a
// cancellable prompt. It records every request so the tests can check what the
// runtime actually asked the real protocol for.
const FAKE = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');
const logFile = __LOG__;
const starts = __STARTS__;
const catalogFile = __CATALOG__;
const sessionRoot = path.join(process.env.DSH_HOME, 'sessions');
const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + '\\n');
const args = process.argv.slice(2);
fs.appendFileSync(starts, JSON.stringify({
  pid: process.pid, argv: args,
  guard: process.env.DSH_PERMISSION_MODE ?? null,
  preset: process.env.THOUGHTDAG_DSH_PERMISSION ?? null,
  bridge: !!process.env.THOUGHTDAG_DSH_BRIDGE_URL,
  fork: !!process.env.THOUGHTDAG_DSH_FORK,
}) + '\\n');
assert.equal(args[0], '--profile');
assert.equal(args[1], 'acp');
assert.equal(args[2], '--patch');
assert.ok(fs.existsSync(args[3]), 'the runtime patch is shipped');
if (args.length > 4) {
  assert.equal(args[4], '--patch');
  assert.ok(fs.existsSync(args[5]), 'the auto-review patch is shipped');
  assert.equal(args.length, 6);
}
const forkSpec = process.env.THOUGHTDAG_DSH_FORK ? JSON.parse(process.env.THOUGHTDAG_DSH_FORK) : null;
const renameSpec = process.env.THOUGHTDAG_DSH_RENAME ? JSON.parse(process.env.THOUGHTDAG_DSH_RENAME) : null;
let model = '["deepseek-official","deepseek-v4-flash"]';
let effort = 'high';
let sessionNewCount = 0;
const options = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [
    { group: 'deepseek-official', name: 'DeepSeek API', options: [
      { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
      { value: '["deepseek-official","deepseek-v4-pro"]', name: 'deepseek-v4-pro' },
    ] },
    { group: 'lm', name: 'Local models', options: [
      { value: '["lm","qwen3"]', name: 'qwen3' },
    ] },
  ] },
  { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: effort, options: [
    { value: 'off', name: 'Off' }, { value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' },
  ] },
];
const readCatalog = () => { try { return JSON.parse(fs.readFileSync(catalogFile, 'utf8')); } catch { return []; } };
const writeCatalog = (list) => fs.writeFileSync(catalogFile, JSON.stringify(list));
const sessionFile = (cwd, id) => {
  const dir = path.join(sessionRoot, 'workspace', id);
  fs.mkdirSync(dir, { recursive: true });
  const header = JSON.stringify({ type: 'session', id, cwd, createdAt: 1 }) + '\\n';
  const title = JSON.stringify({ type: 'session/title', seq: 1, time: 2, data: { title: 'Test session' } }) + '\\n';
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(header + title)));
};
if (forkSpec) {
  const list = readCatalog();
  list.push({ sessionId: 'session-forked-fake', cwd: '/fake/fork' });
  writeCatalog(list);
  sessionFile('/fake/fork', 'session-forked-fake');
  fs.writeFileSync(forkSpec.out, JSON.stringify({ ok: true, sessionId: 'session-forked-fake' }));
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
let nextServerId = 1000;
const pending = new Map();
const waiting = new Map();
const reply = (id, result) => send({ id, result });
const error = (id, message) => send({ id, error: { code: -32603, message } });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
    return;
  }
  if (msg.id === undefined) {
    if (msg.method === 'session/cancel') {
      log({ method: 'session/cancel', params: msg.params });
      const w = waiting.get(msg.params.sessionId);
      if (w) { waiting.delete(msg.params.sessionId); w(); }
    }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') { log({ method }); reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } } }); return; }
  if (method === 'session/list') { log({ method }); reply(id, { sessions: readCatalog() }); return; }
  if (method === 'session/new') {
    const id2 = 'session-' + randomUUID();
    log({ method, params, sessionId: id2 });
    const list = readCatalog(); list.push({ sessionId: id2, cwd: params.cwd }); writeCatalog(list);
    sessionFile(params.cwd, id2);
    let config = options();
    if (process.env.FAKE_DSH_SLOW_LISTING === '1' && ++sessionNewCount === 1) {
      config = [{ ...config[0], options: [{ ...config[0].options[0], options: [config[0].options[0].options[0]] }] }, config[1]];
    }
    reply(id, { sessionId: id2, configOptions: config });
    return;
  }
  if (method === 'session/resume') {
    log({ method, params });
    if (!readCatalog().some((s) => s.sessionId === params.sessionId)) { error(id, 'session is not resumable: ' + params.sessionId); return; }
    reply(id, { configOptions: options() });
    if (renameSpec && renameSpec.sessionId === params.sessionId) {
      fs.writeFileSync(renameSpec.out, JSON.stringify({ ok: true, title: renameSpec.title + '!' }));
    }
    return;
  }
  if (method === 'session/set_config_option') {
    log({ method, params });
    if (params.configId === 'model') model = params.value;
    if (params.configId === 'reasoning_effort') effort = params.value;
    reply(id, { configOptions: options() });
    return;
  }
  if (method === 'session/close') { log({ method, params }); reply(id, {}); return; }
  if (method === 'session/prompt') {
    log({ method, params });
    const text = (params.prompt || []).map((b) => b.text || '').join('\\n');
    if (text.includes('WAIT')) {
      waiting.set(params.sessionId, () => reply(id, { stopReason: 'cancelled' }));
      return;
    }
    void (async () => {
      if (text.includes('FAIL')) { error(id, 'the model call failed'); return; }
    const bridge = process.env.THOUGHTDAG_DSH_BRIDGE_URL;
    if (bridge && text.includes('LIVE')) {
      for (const frame of [
        { type: 'live', text: 'live ' },
        { type: 'live', text: 'narration' },
        { type: 'live-process', text: 'live narration' },
      ]) {
        const live = await fetch(bridge + '/stream', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.THOUGHTDAG_DSH_BRIDGE_TOKEN },
          body: JSON.stringify({ ...frame, sessionId: params.sessionId, attemptId: 'attempt-live', turn: 1, step: 1 }),
        });
        assert.equal(live.status, 200, 'the runtime accepts live assistant narration');
      }
    }
    if (bridge && text.includes('ASK')) {
      const response = await fetch(bridge + '/question', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.THOUGHTDAG_DSH_BRIDGE_TOKEN },
        body: JSON.stringify({ sessionId: params.sessionId, questions: [{ id: 'q1', question: 'Proceed?', header: 'Confirm', options: [{ label: 'Yes' }, { label: 'No' }] }] }),
      });
      const answer = await response.json();
      log({ questionAnswer: answer });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-ask', content: { type: 'text', text: 'asked: ' + JSON.stringify(answer) } } } });
      reply(id, { stopReason: 'end_turn' });
      return;
    }
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'thinking' } } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: text.includes('LIVE') ? 'live narration' : 'checking' } } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'bash', kind: 'other', status: 'in_progress', rawInput: { command: 'echo hi' } } } });
      const reqId = nextServerId++;
      const answer = new Promise((resolve) => pending.set(reqId, resolve));
      send({ id: reqId, method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall: { toolCallId: 'call-1' }, options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ] } });
      const given = await answer;
      log({ permission: given.result ?? given.error ?? null });
      const allowed = given.result?.outcome?.outcome === 'selected' && given.result.outcome.optionId === 'allow-once';
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ok' : 'denied' } }] } } });
      if (bridge && text.includes('LIVE')) {
        for (const frame of [
          { type: 'live', text: 'answer: ' },
          { type: 'live', text: 'LIVE hello' },
          { type: 'live-clear' },
        ]) {
          await fetch(bridge + '/stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.THOUGHTDAG_DSH_BRIDGE_TOKEN },
            body: JSON.stringify({ ...frame, sessionId: params.sessionId, attemptId: 'attempt-final', turn: 1, step: 2 }),
          });
        }
      }
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'answer: ' + text } } } });
      reply(id, { stopReason: 'end_turn' });
    })();
    return;
  }
  error(id, 'unexpected method ' + method);
});
rl.on('close', () => { setTimeout(() => process.exit(0), 20); });
`;

function fixture(t, { slowListing = false } = {}) {
  const root = realpathSync(tmpdir());
  const prefix = realpathSync(mkdtempSync(join(root, 'thoughtdag dsh runtime ')));
  const work = join(prefix, 'work');
  const dshHome = join(prefix, 'home');
  mkdirSync(work, { recursive: true });
  mkdirSync(join(dshHome, 'sessions'), { recursive: true });
  const logFile = join(prefix, 'requests.log');
  const starts = join(prefix, 'starts.log');
  const catalogFile = join(prefix, 'catalog.json');
  const oldPath = process.env.PATH;
  const oldHome = process.env.DSH_HOME;
  const oldSlow = process.env.FAKE_DSH_SLOW_LISTING;
  process.env.PATH = `${prefix}${delimiter}${oldPath ?? ''}`;
  process.env.DSH_HOME = dshHome;
  if (slowListing) process.env.FAKE_DSH_SLOW_LISTING = '1';
  else delete process.env.FAKE_DSH_SLOW_LISTING;
  let runtime;
  t.after(() => {
    runtime?.shutdown();
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldSlow === undefined) delete process.env.FAKE_DSH_SLOW_LISTING; else process.env.FAKE_DSH_SLOW_LISTING = oldSlow;
    assert.equal(dirname(prefix), root);
    rmSync(prefix, { recursive: true, force: true });
  });
  writeFileSync(join(prefix, 'dsh'), FAKE
    .replace('__LOG__', JSON.stringify(logFile))
    .replace('__STARTS__', JSON.stringify(starts))
    .replace('__CATALOG__', JSON.stringify(catalogFile)), { mode: 0o755 });
  delete require.cache[runtimePath];
  runtime = require(runtimePath).createDshRuntime();
  const requests = () => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const startsList = () => existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { runtime, work, dshHome, requests, startsList };
}

const waitFor = async (list, pred, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = list.find(pred);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for event; got ' + JSON.stringify(list.map((p) => p.event?.type ?? p.type)));
};

const runWith = async (runtime, request, { answer = true } = {}) => {
  const events = [];
  const runId = await runtime.run(request, (payload) => events.push(payload));
  if (answer) {
    const q = await waitFor(events, (p) => p.event.type === 'question');
    assert.equal(q.event.kind, 'confirm');
    assert.equal(runtime.answer(runId, q.event.id, { confirmed: true, scope: 'session' }), true);
  }
  await waitFor(events, (p) => p.event.type === 'run_end');
  return { runId, events };
};

test('models(): provider/model/effort catalog, default, and no leftover session', { timeout: 20000 }, async (t) => {
  const { runtime, startsList, requests, dshHome } = fixture(t);
  assert.match(await runtime.available(), /\/dsh$/);
  assert.equal(startsList().length, 0, 'asking where dsh is does not start it');
  const first = await runtime.models();
  assert.equal(first.installed, true);
  assert.equal(first.default, 'dsh/deepseek-official/deepseek-v4-flash');
  const byId = new Map(first.models.map((m) => [m.provider + '/' + m.id, m]));
  assert.deepEqual([...byId.keys()].sort(), ['deepseek-official/deepseek-v4-flash', 'deepseek-official/deepseek-v4-pro', 'lm/qwen3']);
  assert.equal(byId.get('deepseek-official/deepseek-v4-flash').name, 'deepseek-v4-flash');
  assert.deepEqual(byId.get('deepseek-official/deepseek-v4-flash').efforts, ['off', 'low', 'high', 'max']);
  assert.equal(byId.get('deepseek-official/deepseek-v4-flash').defaultEffort, 'high');
  assert.deepEqual(byId.get('lm/qwen3').efforts, []);
  const second = await runtime.models();
  assert.equal(second.default, first.default);
  const requests2 = requests();
  assert.equal(requests2.filter((r) => r.method === 'session/new').length, 2, 'each catalog ask opens its own session');
  assert.equal(requests2.filter((r) => r.method === 'session/close').length, 2, 'catalog sessions are closed');
  assert.equal(requests2.filter((r) => r.method === 'session/resume').length, 0, 'the catalog does not touch a user session');
  const workspace = join(dshHome, 'sessions', 'workspace');
  assert.deepEqual(existsSync(workspace) ? readdirSync(workspace) : [], [], 'the empty catalog session is removed');
  assert.equal(startsList().length, 2, 'each catalog ask owns one process');
});

test('models(): retries while the provider listing is still loading', { timeout: 20000 }, async (t) => {
  const { runtime, startsList, requests, dshHome } = fixture(t, { slowListing: true });
  const cat = await runtime.models();
  assert.equal(cat.models.length, 3, 'the refreshed listing replaces the first one-model answer');
  assert.ok(cat.models.some((m) => m.id === 'deepseek-v4-pro'));
  assert.equal(requests().filter((r) => r.method === 'session/new').length, 2, 'one retry');
  assert.equal(startsList().length, 1, 'the retries share the catalog process');
  const workspace = join(dshHome, 'sessions', 'workspace');
  assert.deepEqual(existsSync(workspace) ? readdirSync(workspace) : [], [], 'both empty catalog sessions are removed');
});

test('run(): maps ACP updates, asks about a tool, and adopts the session file', { timeout: 20000 }, async (t) => {
  const { runtime, work, startsList, requests } = fixture(t);
  const { events } = await runWith(runtime, { cwd: work, prompt: 'hello', model: { provider: 'lm', id: 'qwen3' }, effort: 'low' });
  const session = await waitFor(events, (p) => p.event.type === 'session');
  assert.equal(session.event.sessionId.startsWith('session-'), true);
  assert.equal(session.event.cwd, work);
  assert.deepEqual(session.event.model, { provider: 'lm', id: 'qwen3', name: 'qwen3' });
  assert.equal(session.event.effort, 'low');
  assert.ok(existsSync(session.event.sessionFile), 'session file points at the DSH zstd log');
  assert.ok(events.some((p) => p.event.type === 'message_update' && p.event.assistantMessageEvent.type === 'thinking_delta' && p.event.assistantMessageEvent.delta === 'thinking'));
  const start = events.find((p) => p.event.type === 'tool_execution_start');
  assert.equal(start.event.toolName, 'bash');
  assert.deepEqual(start.event.args, { command: 'echo hi' });
  const end = events.find((p) => p.event.type === 'tool_execution_end');
  assert.equal(end.event.isError, false);
  assert.match(JSON.stringify(end.event.result), /ok/);
  const processUpdate = events.find((p) => p.event.type === 'message_update' && p.event.phase === 'commentary');
  assert.equal(processUpdate?.event.assistantMessageEvent.delta, 'checking', 'the pre-tool message is process narration');
  assert.ok(events.indexOf(processUpdate) < events.indexOf(start), 'narration arrives before the tool it explains');
  const answerUpdate = events.find((p) => p.event.type === 'message_update' && p.event.assistantMessageEvent.type === 'text_delta' && p.event.assistantMessageEvent.delta === 'answer: hello');
  assert.ok(answerUpdate, 'the last message without tool calls is the answer');
  assert.equal(answerUpdate.event.phase, undefined, 'the answer does not carry the process phase');
  const question = events.find((p) => p.event.type === 'question');
  assert.ok(question.event.rule.startsWith('dsh:bash:'));
  const done = events.find((p) => p.event.type === 'run_end');
  assert.equal(done.event.how, 'end');
  assert.equal(done.event.text, 'answer: hello');
  const reqs = requests();
  assert.ok(reqs.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'model' && r.params.value === '["lm","qwen3"]'));
  assert.ok(reqs.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'reasoning_effort' && r.params.value === 'low'));
  assert.ok(reqs.some((r) => r.method === 'session/close'));
  assert.ok(reqs.some((r) => r.permission?.outcome?.optionId === 'allow-once'), 'the person\'s allow reaches the agent');
  assert.equal(startsList().length, 1);
});

test('run(): live assistant narration arrives before the tool and is not repeated at commit', { timeout: 20000 }, async (t) => {
  const { runtime, work } = fixture(t);
  const { events } = await runWith(runtime, { cwd: work, prompt: 'LIVE hello' });
  const commentary = events.filter((p) =>
    p.event.type === 'message_update' && p.event.phase === 'commentary');
  const narration = commentary.filter((p) =>
    p.event.assistantMessageEvent.delta.includes('live narration'));
  assert.equal(narration.length, 1, 'the committed ACP copy is skipped once the live copy was shown');
  const live = events.filter((p) => p.event.type === 'live_text');
  assert.ok(live.some((p) => p.event.text === 'live '), 'provisional text streams before the step is known');
  assert.ok(live.some((p) => p.event.text === 'answer: LIVE hello'), 'a final answer also streams provisionally while it is produced');
  assert.equal(live.at(-1)?.event.text, '', 'the provisional copy clears before the committed answer');
  const start = events.find((p) => p.event.type === 'tool_execution_start');
  assert.ok(events.indexOf(narration[0]) < events.indexOf(start), 'process narration arrives before the tool');
  const final = events.filter((p) => p.event.type === 'message_update' && p.event.assistantMessageEvent.delta === 'answer: LIVE hello');
  assert.equal(final.length, 1, 'the final answer is emitted once from the committed ACP message');
});

test('a session rule auto-allows the same step and a follow-up resumes the same session', { timeout: 20000 }, async (t) => {
  const { runtime, work, requests } = fixture(t);
  const first = await runWith(runtime, { cwd: work, prompt: 'first' });
  const firstQ = first.events.find((p) => p.event.type === 'question');
  const firstSession = first.events.find((p) => p.event.type === 'session');
  const rule = firstQ.event.rule;
  assert.ok(rule);
  const second = await runWith(runtime, {
    cwd: work, prompt: 'second', sessionId: firstSession.event.sessionId, allowRules: [rule],
  }, { answer: false });
  assert.equal(second.events.some((p) => p.event.type === 'question'), false, 'a standing rule asks nobody');
  const auto = second.events.find((p) => p.event.type === 'question_answered');
  assert.equal(auto.event.auto, true);
  assert.equal(auto.event.rule, rule);
  const sid = firstSession.event.sessionId;
  const reqs = requests();
  assert.ok(reqs.some((r) => r.method === 'session/resume' && r.params.sessionId === sid && r.params.cwd === work));
  assert.equal(reqs.filter((r) => r.method === 'session/new').length, 1, 'the follow-up does not open a new DSH session');
  assert.ok(reqs.filter((r) => r.permission?.outcome?.optionId === 'allow-once').length === 2);
});

test('guard allow starts full access and auto-allows approvals', { timeout: 20000 }, async (t) => {
  const { runtime, work, startsList, requests } = fixture(t);
  mkdirSync(join(work, '.thoughtdag'), { recursive: true });
  writeFileSync(join(work, '.thoughtdag', 'guard.json'), JSON.stringify({ mode: 'allow', allow: [] }));
  const { events } = await runWith(runtime, { cwd: work, prompt: 'hello' }, { answer: false });
  assert.equal(events.some((p) => p.event.type === 'question'), false, 'allow mode asks nobody');
  assert.ok(events.some((p) => p.event.type === 'question_answered' && p.event.auto === true));
  assert.equal(startsList()[0].guard, 'danger-full-access');
  assert.ok(requests().some((r) => r.permission?.outcome?.optionId === 'allow-once'));
});

test('abort cancels the in-flight prompt', { timeout: 20000 }, async (t) => {
  const { runtime, work, requests } = fixture(t);
  const events = [];
  const runId = await runtime.run({ cwd: work, prompt: 'WAIT for the person' }, (payload) => events.push(payload));
  await waitFor(events, (p) => p.event.type === 'session');
  assert.equal(runtime.abort(runId), true);
  const done = await waitFor(events, (p) => p.event.type === 'run_end');
  assert.equal(done.event.how, 'aborted');
  assert.ok(requests().some((r) => r.method === 'session/cancel'));
});

test('a DSH user question becomes a canvas form and its answer reaches the agent', { timeout: 20000 }, async (t) => {
  const { runtime, work, requests } = fixture(t);
  const events = [];
  const runId = await runtime.run({ cwd: work, prompt: 'ASK me' }, (payload) => events.push(payload));
  const asked = await waitFor(events, (p) => p.event.type === 'question');
  assert.equal(asked.event.kind, 'form');
  assert.equal(asked.event.questions[0].id, 'q1');
  assert.equal(asked.event.questions[0].options[1].label, 'No');
  assert.equal(asked.event.questions[0].custom, true);
  assert.equal(runtime.answer(runId, asked.event.id, { answers: [{ id: 'q1', selected: ['Yes'] }] }), true);
  const done = await waitFor(events, (p) => p.event.type === 'run_end');
  assert.equal(done.event.how, 'end');
  assert.match(done.event.text, /asked:/);
  const recorded = requests().find((r) => r.questionAnswer);
  assert.deepEqual(recorded.questionAnswer, { answers: [{ id: 'q1', selected: ['Yes'] }] });
  const answered = events.find((p) => p.event.type === 'question_answered');
  assert.equal(answered.event.outcome, 'answered');
  assert.match(answered.event.value, /Yes/);
});

test('guard auto mounts Auto review and asks the plugin for the auto preset', { timeout: 20000 }, async (t) => {
  const { runtime, work, startsList } = fixture(t);
  mkdirSync(join(work, '.thoughtdag'), { recursive: true });
  writeFileSync(join(work, '.thoughtdag', 'guard.json'), JSON.stringify({ mode: 'auto', allow: [] }));
  await runWith(runtime, { cwd: work, prompt: 'hello' });
  const started = startsList()[0];
  assert.equal(started.preset, 'auto');
  assert.equal(started.guard, 'workspace-write');
  assert.equal(started.argv.filter((x) => x === '--patch').length, 2, 'runtime + auto-review patches');
  assert.match(started.argv[5], /dsh-auto-review\.patch\.yml$/);
});

test('a fork runs through the bridge in the child session', { timeout: 20000 }, async (t) => {
  const { runtime, work, startsList, requests } = fixture(t);
  const { events } = await runWith(runtime, { cwd: work, prompt: 'hello', sessionId: 'session-parent-1', forkEntryId: 'entry-1' });
  const session = events.find((p) => p.event.type === 'session');
  assert.equal(session.event.sessionId, 'session-forked-fake');
  assert.equal(startsList()[0].fork, true);
  assert.ok(requests().some((r) => r.method === 'session/resume' && r.params.sessionId === 'session-forked-fake'));
  assert.equal(requests().some((r) => r.method === 'session/resume' && r.params.sessionId === 'session-parent-1'), false);
});

test('a DSH session title is read from the log and renamed through a resumed session', { timeout: 20000 }, async (t) => {
  const { runtime, work } = fixture(t);
  const first = await runWith(runtime, { cwd: work, prompt: 'hello' });
  const sessionId = first.events.find((p) => p.event.type === 'session').event.sessionId;
  const meta = await runtime.threadMeta(sessionId);
  assert.equal(meta.sessionId, sessionId);
  assert.equal(meta.name, 'Test session');
  const renamed = await runtime.setThreadName(sessionId, 'Renamed by the canvas');
  assert.equal(renamed.name, 'Renamed by the canvas!');
});

test('a failed prompt becomes run_error and still closes the turn', { timeout: 20000 }, async (t) => {
  const { runtime, work } = fixture(t);
  const events = [];
  await runtime.run({ cwd: work, prompt: 'FAIL this' }, (payload) => events.push(payload));
  const err = await waitFor(events, (p) => p.event.type === 'run_error');
  assert.match(err.event.message, /the model call failed/);
  const done = await waitFor(events, (p) => p.event.type === 'run_end');
  assert.equal(done.event.how, 'error');
});

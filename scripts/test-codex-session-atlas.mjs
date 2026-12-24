import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const runtimePath = require.resolve('../runtime/agents/codex.cjs');
const thread = { id: 'test-thread', sessionId: 'test-session', name: 'Named thread', forkedFromId: 'parent-thread' };

function fixture(t, { rejectFirstInitialize = false, serveRuns = false } = {}) {
  const root = realpathSync(tmpdir());
  const prefix = realpathSync(mkdtempSync(join(root, 'thoughtdag codex atlas ')));
  const starts = join(prefix, 'starts');
  const forksLog = join(prefix, 'forks.json');
  const namesLog = join(prefix, 'names.json');
  const work = join(prefix, 'work');
  mkdirSync(work, { recursive: true });
  const oldPath = process.env.PATH;
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.PATH = `${prefix}${delimiter}${oldPath ?? ''}`;
  process.env.CODEX_HOME = prefix;
  let runtime;
  t.after(() => {
    runtime?.shutdown();
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldCodexHome;
    assert.equal(dirname(prefix), root);
    rmSync(prefix, { recursive: true, force: true });
  });

  let cli = join(prefix, 'codex');
  if (process.platform === 'win32') {
    const pkg = join(prefix, 'node_modules', '@openai', 'codex');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'cli.cjs' } }));
    writeFileSync(join(prefix, 'codex.cmd'), 'node "%~dp0node_modules\\@openai\\codex\\cli.cjs" %*\r\n');
    cli = join(pkg, 'cli.cjs');
  }
  writeFileSync(cli, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const starts = ${JSON.stringify(starts)};
const forksLog = ${JSON.stringify(forksLog)};
const namesLog = ${JSON.stringify(namesLog)};
const thread = ${JSON.stringify(thread)};
const serveRuns = ${serveRuns};
const rejectInitialize = ${rejectFirstInitialize} && !fs.existsSync(starts);
fs.appendFileSync(starts, process.pid + '\\n');
assert.deepEqual(process.argv.slice(2), ['app-server']);
let initialized = false;
const runThread = { id: 'run-thread-1', path: null };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (payload) => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
  const notify = (method, params) => console.log(JSON.stringify({ jsonrpc: '2.0', method, params }));
  if (method === 'initialize') {
    if (rejectInitialize) reply({ error: { code: -32603, message: 'initialize failed' } });
    else reply({ result: {} });
    return;
  }
  if (method === 'initialized') { initialized = true; return; }
  assert.equal(initialized, true);
  if (method === 'thread/list') {
    assert.deepEqual(params, { limit: 200 });
    reply({ result: { data: [thread] } });
  } else if (method === 'thread/read') {
    assert.deepEqual(params, { threadId: thread.id, includeTurns: true });
    reply({ result: { thread: { ...thread, turns: [] } } });
  } else if (method === 'thread/name/set') {
    fs.writeFileSync(namesLog, JSON.stringify(params));
    reply({ result: {} });
  } else if (method === 'model/list') {
    reply({ result: { data: [{ model: 'test-model', isDefault: true }] } });
  } else if (serveRuns && method === 'thread/start') {
    runThread.id = 'run-thread-' + (fs.readFileSync(starts, 'utf8').trim().split('\\n').length);
    runThread.path = starts + '.' + runThread.id + '.jsonl';
    reply({ result: { thread: { id: runThread.id, path: runThread.path } } });
  } else if (serveRuns && method === 'thread/fork') {
    fs.writeFileSync(forksLog, JSON.stringify(params));
    runThread.id = 'forked-thread';
    runThread.path = starts + '.forked.jsonl';
    reply({ result: { thread: { id: runThread.id, path: runThread.path } } });
  } else if (serveRuns && method === 'thread/resume') {
    reply({ result: { thread: { id: params.threadId, path: starts + '.' + params.threadId + '.jsonl' } } });
  } else if (serveRuns && method === 'turn/start') {
    reply({ result: { turn: { id: 'turn-1' } } });
    setImmediate(() => {
      notify('item/completed', { threadId: params.threadId, item: { type: 'agentMessage', text: 'done' } });
      notify('turn/completed', { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } });
    });
  } else if (serveRuns && method === 'thread/unsubscribe') {
    if (process.env.STANDIN_UNSUB_FAIL === params.threadId) reply({ error: { code: -32603, message: 'unsubscribe refused' } });
    else reply({ result: {} });
  } else {
    assert.fail('unexpected request: ' + method);
  }
});
`, { mode: 0o755 });
  delete require.cache[runtimePath];
  runtime = require(runtimePath).createCodexRuntime();
  return { runtime, work, started: () => readFileSync(starts, 'utf8').trim().split('\n').length, forks: () => (existsSync(forksLog) ? JSON.parse(readFileSync(forksLog, 'utf8')) : null), names: () => (existsSync(namesLog) ? JSON.parse(readFileSync(namesLog, 'utf8')) : null) };
}

test('concurrent Atlas and model requests share one initialized Codex server', { timeout: 15000 }, async (t) => {
  const { runtime, started } = fixture(t);
  const [threads, detail, catalog] = await Promise.all([runtime.listThreads(), runtime.readThread(thread.id), runtime.models()]);
  assert.deepEqual(threads, [thread]);
  assert.deepEqual(detail, { ...thread, turns: [] });
  assert.equal(catalog.default, 'codex/test-model');
  assert.equal(started(), 1);
});

test('the next Atlas request starts a fresh server after initialization fails', { timeout: 15000 }, async (t) => {
  const { runtime, started } = fixture(t, { rejectFirstInitialize: true });
  await assert.rejects(runtime.listThreads(), /initialize failed/);
  assert.deepEqual(await runtime.listThreads(), [thread]);
  assert.equal(started(), 2);
});

// A node's title editor writes through the app-server's thread store, not
// into the rollout, so `codex resume` and every later atlas read see it.
test('a thread name is written through the app-server and an empty name is refused', { timeout: 15000 }, async (t) => {
  const { runtime, names } = fixture(t);
  const r = await runtime.setThreadName(thread.id, '  Renamed thread  ');
  assert.deepEqual(r, { threadId: thread.id, name: 'Renamed thread' });
  assert.deepEqual(names(), { threadId: thread.id, name: 'Renamed thread' });
  await assert.rejects(runtime.setThreadName(thread.id, '   '), /cannot be empty/);
  await assert.rejects(runtime.setThreadName('bad', 'x'), /invalid thread id/);
});

// ── a page turn releases the thread and the server ──
// The server keeps a write lock per subscribed thread; a held lock makes
// `codex resume` fail with a thread-store conflict. After a successful
// turn: run_end goes out, the run unregisters, thread/unsubscribe is sent,
// and with no runs or requests left the private server stops. The next
// turn starts a fresh one. An unsubscribe refusal must not rewrite the
// successful turn as run_error.
const eventsOf = (runtime, req, env = {}) => new Promise((resolve, reject) => {
  Object.assign(process.env, env);
  const events = [];
  runtime.run(req, ({ event }) => {
    events.push(event);
    if (event.type === 'run_end') {
      for (const k of Object.keys(env)) delete process.env[k];
      resolve(events);
    }
  }).catch(reject);
});

test('a finished page turn unsubscribes the thread and stops the idle server', { timeout: 20000 }, async (t) => {
  const { runtime, work, started } = fixture(t, { serveRuns: true });
  const events = await eventsOf(runtime, { cwd: work, prompt: 'q' });
  // the turn itself succeeded
  assert.ok(events.some((e) => e.type === 'session' && e.sessionId === 'run-thread-1'));
  assert.ok(events.some((e) => e.type === 'run_end' && e.how === 'end'));
  assert.ok(!events.some((e) => e.type === 'run_error'));
  // the server stopped on its own after the release
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(started(), 1);
  // the next turn starts a fresh server and runs on it
  const again = await eventsOf(runtime, { cwd: work, prompt: 'q2' });
  assert.ok(again.some((e) => e.type === 'run_end' && e.how === 'end'));
  assert.ok(!again.some((e) => e.type === 'run_error'));
  assert.equal(started(), 2);
});

test('a refused unsubscribe does not turn the successful turn into run_error', { timeout: 20000 }, async (t) => {
  const { runtime, work, started } = fixture(t, { serveRuns: true });
  const events = await eventsOf(runtime, { cwd: work, prompt: 'q' }, { STANDIN_UNSUB_FAIL: 'run-thread-1' });
  assert.ok(events.some((e) => e.type === 'run_end' && e.how === 'end'));
  assert.ok(!events.some((e) => e.type === 'run_error'));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(started(), 1);
  const again = await eventsOf(runtime, { cwd: work, prompt: 'q2' });
  assert.ok(again.some((e) => e.type === 'run_end' && e.how === 'end'));
  assert.equal(started(), 2);
});

// A fork names its boundary: thread/fork must carry the lastTurnId the
// canvas picked (the parent node's last item id), so the fork keeps that
// turn and everything before it and none of the later ones.
test('a forked page turn passes the named lastTurnId to thread/fork', { timeout: 20000 }, async (t) => {
  const { runtime, work, forks } = fixture(t, { serveRuns: true });
  const sessionPath = join(work, 'sessions', '2026', '12', '24', 'rollout-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl');
  const events = await eventsOf(runtime, { cwd: work, prompt: 'q', sessionPath, forkEntryId: 'item_7' });
  assert.ok(events.some((e) => e.type === 'session' && e.sessionId === 'forked-thread'));
  assert.ok(events.some((e) => e.type === 'run_end' && e.how === 'end'));
  assert.ok(!events.some((e) => e.type === 'run_error'));
  const fork = forks();
  assert.ok(fork, 'thread/fork was called');
  assert.equal(fork.threadId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.equal(fork.lastTurnId, 'item_7');
});

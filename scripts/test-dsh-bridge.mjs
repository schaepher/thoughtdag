import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, forkBoundary } from '../runtime/agents/dsh-bridge-plugin.mjs';

const ENV = ['THOUGHTDAG_DSH_PERMISSION', 'THOUGHTDAG_DSH_BRIDGE_URL', 'THOUGHTDAG_DSH_BRIDGE_TOKEN', 'THOUGHTDAG_DSH_RENAME', 'THOUGHTDAG_DSH_FORK'];

function fixture(t, env = {}, services = {}) {
  const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  for (const name of ENV) delete process.env[name];
  Object.assign(process.env, env);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tdag-dsh-bridge-')));
  t.after(() => {
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const handlers = new Map();
  const ctx = {
    handlers,
    on(event, fn) { const list = handlers.get(event) ?? []; list.push(fn); handlers.set(event, list); return () => {}; },
    get(name) { return services[name]; },
    inject(deps, cb) { if (deps.every((name) => services[name] !== undefined)) cb(ctx); return () => {}; },
    ...services,
  };
  apply(ctx);
  const emit = async (event, payload) => {
    let result;
    for (const fn of handlers.get(event) ?? []) result = await fn(payload);
    return result;
  };
  return { dir, ctx, emit };
}

const waitFile = async (path, ms = 3000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (existsSync(path)) {
      try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* still writing */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('file not written: ' + path);
};

test('forkBoundary names the turn a fork inherits through', () => {
  const events = [
    { seq: 0, type: 'session' },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { id: 'u1', source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { id: 'a1', content: [] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1 } },
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { id: 'u2', source: { kind: 'user' } } },
    { seq: 7, type: 'turn/end', data: { turn: 2 } },
  ];
  assert.equal(forkBoundary(events, { entryId: 'a1' }), 4);
  assert.equal(forkBoundary(events, { entryId: 'u2' }), 7);
  assert.equal(forkBoundary(events, {}), 7, 'no item means the latest completed turn');
  assert.equal(forkBoundary(events, { entryId: 'missing' }), undefined, 'an unknown item has no boundary');
  assert.equal(forkBoundary(events, { atSeq: 3 }), 3);
});

test('an explicit permission preset applies to root agents, not subagents', { timeout: 10000 }, async (t) => {
  const calls = [];
  const { emit } = fixture(t, { THOUGHTDAG_DSH_PERMISSION: 'auto' }, {
    permissionPresets: { set(session, preset) { calls.push([session.id, preset]); } },
  });
  await emit('agent/created', { agent: { session: { id: 'root', header: {} } } });
  await emit('agent/created', { agent: { session: { id: 'child', header: { origin: 'subagent' } } } });
  assert.deepEqual(calls, [['root', 'auto']]);
});

test('user questions reach the canvas bridge and come back as DSH labels', { timeout: 10000 }, async (t) => {
  let status = 'answer';
  let seen = null;
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 'answer'
        ? { answers: [{ id: 'q1', selected: ['Yes'], custom: 'because' }] }
        : { cancelled: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { emit } = fixture(t, {
    THOUGHTDAG_DSH_BRIDGE_URL: `http://127.0.0.1:${server.address().port}`,
    THOUGHTDAG_DSH_BRIDGE_TOKEN: 'secret',
  });
  const questions = [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const first = await emit('user-questions/request', { questions, agent: { session: { id: 's1' } } });
  assert.deepEqual(first, { answers: [{ id: 'q1', selected: ['Yes'], custom: 'because' }] });
  assert.equal(seen.url, '/question');
  assert.equal(seen.auth, 'Bearer secret');
  assert.equal(seen.body.sessionId, 's1');
  assert.equal(seen.body.questions[0].question, 'Proceed?');
  status = 'cancel';
  const second = await emit('user-questions/request', { questions, agent: { session: { id: 's1' } } });
  assert.deepEqual(second, { answers: [{ id: 'q1', selected: [] }] }, 'a dismissed question is a skip, not a fabricated answer');
});

test('rename uses the session title service and reports the accepted title', { timeout: 10000 }, async (t) => {
  const { dir, emit } = fixture(t, {}, {
    sessionTitle: { rename(session, title) { return { title: `${title}!`, eventSeq: 9 }; } },
  });
  const out = join(dir, 'rename.json');
  Object.assign(process.env, { THOUGHTDAG_DSH_RENAME: JSON.stringify({ sessionId: 's1', title: 'New name', out }) });
  // apply() already ran; use a second module apply for the env it reads at startup
  const handlers = new Map();
  const ctx = { on(event, fn) { const list = handlers.get(event) ?? []; list.push(fn); handlers.set(event, list); return () => {}; }, get(name) { return { sessionTitle: { rename(session, title) { return { title: `${title}!`, eventSeq: 9 }; } } }[name]; } };
  apply(ctx);
  for (const fn of handlers.get('agent/created') ?? []) await fn({ agent: { session: { id: 's1', header: {} } } });
  const result = await waitFile(out);
  assert.deepEqual(result, { ok: true, title: 'New name!' });
  assert.equal(dir.length > 0, true);
});

test('fork writes a child session through session data at the turn boundary', { timeout: 10000 }, async (t) => {
  const { dir } = fixture(t, {}, {
    sessionQuery: {
      async observeSession(id) {
        assert.equal(id, 'source');
        return {
          cursor: 4,
          persistedEventCount: 5,
          data: {
            async readEvents() {
              return [
                { seq: 0, type: 'session' },
                { seq: 1, type: 'turn/start', data: { turn: 1 } },
                { seq: 2, type: 'user/message', data: { id: 'u1' } },
                { seq: 3, type: 'assistant/message', data: { turn: 1, message: { id: 'a1' } } },
                { seq: 4, type: 'turn/end', data: { turn: 1 } },
              ];
            },
            async fork(childId, options) {
              this.called = { childId, options };
              return { close: async () => {} };
            },
          },
          [Symbol.dispose]() {},
        };
      },
    },
  });
  const out = join(dir, 'fork.json');
  process.env.THOUGHTDAG_DSH_FORK = JSON.stringify({ sourceId: 'source', entryId: 'a1', out });
  const handlers = new Map();
  let forked = null;
  const ctx = {
    on() { return () => {}; },
    get(name) {
      if (name !== 'sessionQuery') return undefined;
      return {
        async observeSession() {
          return {
            cursor: 4, persistedEventCount: 5,
            data: {
              async readEvents() { return [{ seq: 0, type: 'session' }, { seq: 1, type: 'turn/start', data: { turn: 1 } }, { seq: 2, type: 'user/message', data: { id: 'u1' } }, { seq: 3, type: 'assistant/message', data: { turn: 1, message: { id: 'a1' } } }, { seq: 4, type: 'turn/end', data: { turn: 1 } }]; },
              async fork(childId, options) { forked = { childId, options }; return { close: async () => {} }; },
            },
            [Symbol.dispose]() {},
          };
        },
      };
    },
    inject(deps, cb) { cb(ctx); return () => {}; },
  };
  apply(ctx);
  const result = await waitFile(out);
  assert.equal(result.ok, true);
  assert.match(result.sessionId, /^session-/);
  assert.equal(forked.childId, result.sessionId);
  assert.equal(forked.options.at, 4, 'the child keeps the whole completed turn');
});

test('assistant text is provisional live narration and becomes process at the tool call', { timeout: 10000 }, async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { emit } = fixture(t, {
    THOUGHTDAG_DSH_BRIDGE_URL: `http://127.0.0.1:${server.address().port}`,
    THOUGHTDAG_DSH_BRIDGE_TOKEN: 'secret',
  });
  const agent = { session: { id: 's1' } };
  const stream = (frame) => emit('agent/assistant-stream', { agent, frame });
  const waitFor = async (count) => {
    const startedAt = Date.now();
    while (seen.length < count && Date.now() - startedAt < 3000) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(seen.length >= count, true, 'the bridge received the live frame');
  };
  await stream({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 });
  await stream({ type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: 'working on it' } });
  await waitFor(1);
  assert.equal(seen[0].body.type, 'live');
  assert.equal(seen[0].body.text, 'working on it');
  await stream({ type: 'chunk', attemptId: 'a1', revision: 3, index: 1, time: 2, chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } });
  await waitFor(2);
  assert.equal(seen[1].body.type, 'live-process');
  assert.equal(seen[1].body.text, 'working on it');
  await stream({ type: 'chunk', attemptId: 'a1', revision: 4, index: 2, time: 3, chunk: { type: 'text-delta', index: 1, text: ' later' } });
  await waitFor(3);
  assert.equal(seen[2].body.type, 'process-delta');
  assert.equal(seen[2].body.text, ' later');
  await stream({ type: 'end', attemptId: 'a1', revision: 5, index: 3, outcome: { kind: 'abandoned' } });
  await waitFor(4);
  assert.equal(seen[3].body.type, 'live-clear');
  for (const request of seen) {
    assert.equal(request.url, '/stream');
    assert.equal(request.auth, 'Bearer secret');
  }
  assert.equal(seen[0].body.sessionId, 's1');
});

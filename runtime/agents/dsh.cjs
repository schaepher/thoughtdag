// DeepSeek Harness as an agent runtime: one `dsh --profile acp` child per
// process ask (a catalog read, or one turn), spoken to over ACP's
// newline-delimited JSON-RPC. ACP is the harness's automation surface; it
// exposes the model/effort catalog, session new/resume/close, permission
// requests and cancellation, which is what the canvas needs to continue a
// DSH session. DSH keeps its own session logs, keys and model catalog.
//
// DSH's ACP surface has no native fork, no user-question channel and no
// session-title write. A branch therefore starts a fresh session carrying the
// canvas's compiled context, and a title stays whatever the session log says.
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { snapshotDir, diffSnapshots } = require('./fs-diff.cjs');
const { locate, childEnv: envWith, spawnAgent } = require('./where.cjs');
const dshSessions = require('../dsh-sessions.cjs');

const fsp = fs.promises;
const RESPONSE_MS = 30 * 1000;
const START_MS = 60 * 1000;
const EXTRA_HOMES = [path.join(os.homedir(), '.dsh', 'bin')];
const RUNTIME_PATCH = path.join(__dirname, 'dsh-runtime.patch.yml');
const AUTO_REVIEW_PATCH = path.join(__dirname, 'dsh-auto-review.patch.yml');
const acpArgs = (mode) => ['--profile', 'acp', '--patch', RUNTIME_PATCH, ...(mode === 'auto' ? ['--patch', AUTO_REVIEW_PATCH] : [])];
const PRESET_OF = { ask: 'workspace-write', auto: 'auto', allow: 'danger-full-access' };
const dshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

/** The dsh binary and the directories walked to find it (see where.cjs). */
let located = null;
const findDsh = () => (located ??= locate('dsh', EXTRA_HOMES));
const childEnv = () => envWith(EXTRA_HOMES);

/** The session id a DSH log path belongs to: its own directory, or the
 *  synthetic `<id>/session.jsonl.zstd` the local harness bridge serves. */
function sessionIdFromPath(sessionPath) {
  const s = String(sessionPath ?? '');
  const m = s.match(/[\\/]([^\\/]+)[\\/]session(?:\.[^\\/]+)?\.jsonl\.zst[d]?$/i);
  if (m) return m[1];
  const dir = path.basename(path.dirname(s));
  return dir && dir !== '.' ? dir : null;
}

/** The canvas guard file. DSH's bridge plugin sets the preset on every root
 *  session it creates or resumes, so the mode covers both fresh and continued
 *  sessions; the launch environment still seeds DSH's own defaults. */
async function guardOf(cwd) {
  try {
    const mode = JSON.parse(await fsp.readFile(path.join(cwd, '.thoughtdag', 'guard.json'), 'utf8'))?.mode;
    return mode === 'allow' || mode === 'auto' ? mode : 'ask';
  } catch { return 'ask'; }
}
const permissionEnv = (mode) => ({
  DSH_PERMISSION_MODE: mode === 'allow' ? 'danger-full-access' : 'workspace-write',
  THOUGHTDAG_DSH_PERMISSION: PRESET_OF[mode] ?? 'workspace-write',
});

const cancelQuestion = (q) => {
  if (q.kind === 'form') q.resolve({ cancelled: true });
  else q.resolve({ outcome: { outcome: 'cancelled' } });
};

/** Stable key for a tool step's arguments, prose aside (the same idea as the
 *  harness plugin's standing allowance). */
const PROSE_ARGS = new Set(['description', 'justification', 'reason', 'rationale', 'explanation', 'summary', 'title']);
function stepKey(args) {
  let v = args;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return v; } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return JSON.stringify(v ?? null);
  return JSON.stringify(Object.fromEntries(Object.keys(v).filter((k) => !PROSE_ARGS.has(k)).sort().map((k) => [k, v[k]])));
}

/** One ACP connection over a child's stdio. */
class AcpProcess {
  constructor(bin, { cwd, env, log, args = acpArgs('ask') }) {
    this.log = log || (() => {});
    this.pending = new Map();     // our request id → { resolve, reject, timer }
    this.nextId = 1;
    this.buf = '';
    this.dead = false;
    this.closed = false;
    this.onNotification = null;
    this.onRequest = null;
    this.proc = spawnAgent(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.exit = new Promise((resolve) => {
      const done = (reason) => { if (this.resolveExit) return; this.resolveExit = resolve; this.fail(reason); };
      this.proc.on('error', (e) => done('dsh spawn error: ' + e.message));
      this.proc.on('exit', (code, signal) => done(`dsh exited (${signal || code})`));
    });
    this.proc.stdout.on('data', (d) => this.feed(d.toString()));
    this.proc.stderr.on('data', (d) => this.log('[dsh stderr] ' + d.toString().trim().slice(0, 400)));
    this.proc.stdin.on('error', (e) => this.fail('dsh stdin closed: ' + e.message));
  }

  write(obj) {
    if (this.dead || this.closed) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  }

  request(method, params, timeoutMs = RESPONSE_MS) {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new Error('dsh acp is not running'));
      const id = this.nextId++;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`dsh did not answer ${method} in ${timeoutMs / 1000}s`));
      }, timeoutMs) : null;
      this.pending.set(id, {
        resolve: (msg) => { if (timer) clearTimeout(timer); if (msg.error) reject(new Error(msg.error.message || `dsh refused ${method}`)); else resolve(msg.result); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
      });
      if (!this.write({ jsonrpc: '2.0', id, method, params })) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('dsh stdin closed'));
      }
    });
  }

  notify(method, params) { this.write({ jsonrpc: '2.0', method, params }); }

  /** A server request: never let an exception escape the read loop. */
  answerServerRequest(msg) {
    Promise.resolve()
      .then(() => this.onRequest ? this.onRequest(msg) : Promise.reject(new Error(`unsupported request ${msg.method}`)))
      .then((result) => this.write({ jsonrpc: '2.0', id: msg.id, result: result ?? {} }))
      .catch((e) => this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }));
  }

  feed(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); p.resolve(msg); }
        continue;
      }
      if (msg.id !== undefined && msg.method !== undefined) { this.answerServerRequest(msg); continue; }
      if (msg.method && this.onNotification) this.onNotification(msg);
    }
  }

  fail(reason) {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
  }

  kill(reason = 'dsh process stopped') {
    this.fail(reason);
    try { this.proc.kill(); } catch { /* gone */ }
  }

  /** Close stdin (the launcher's clean shutdown), then escalate. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    const wait = (ms) => Promise.race([this.exit.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);
    try { this.proc.stdin.end(); } catch { /* gone */ }
    if (await wait(800)) return;
    try { this.proc.kill('SIGTERM'); } catch { /* gone */ }
    if (await wait(1500)) return;
    try { this.proc.kill('SIGKILL'); } catch { /* gone */ }
  }
}

const initialize = (proc) => proc.request('initialize', {
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { name: 'thoughtdag', version: '0.5.0' },
}, START_MS);

/** One model option entry → its provider and model id, the option's ACP value. */
function selectionOfValue(value) {
  if (typeof value !== 'string') return null;
  try { const v = JSON.parse(value); return Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' ? { provider: v[0], id: v[1] } : null; } catch { return null; }
}

const optionOf = (options, id, category) => (Array.isArray(options) ? options : [])
  .find((o) => o && o.type === 'select' && (o.id === id || (category && o.category === category)));

function effortOf(options) {
  const o = optionOf(options, 'reasoning_effort', 'thought_level');
  if (!o) return { values: [], current: null };
  const values = (Array.isArray(o.options) ? o.options : [])
    .filter((x) => x && typeof x.value === 'string' && x.value !== '').map((x) => x.value);
  return { values, current: typeof o.currentValue === 'string' && o.currentValue !== '' ? o.currentValue : null };
}

/** The ACP config options as ThoughtDAG's model entries and default id. */
function catalogFrom(options) {
  const modelOption = optionOf(options, 'model', 'model');
  if (!modelOption) return { models: [], default: null };
  const efforts = effortOf(options);
  const flat = [];
  for (const item of Array.isArray(modelOption.options) ? modelOption.options : []) {
    if (item && Array.isArray(item.options)) {
      for (const opt of item.options) flat.push({ value: opt, provider: item.group ?? null });
    } else if (item) flat.push({ value: item, provider: null });
  }
  const seen = new Set();
  const models = [];
  for (const { value: opt, provider: groupProvider } of flat) {
    const choice = selectionOfValue(opt?.value);
    if (!choice) continue;
    const provider = choice.provider || groupProvider;
    if (!provider) continue;
    const key = provider + '/' + choice.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const selected = opt.value === modelOption.currentValue;
    models.push({
      provider,
      id: choice.id,
      name: typeof opt.name === 'string' && opt.name ? opt.name : choice.id,
      reasoning: efforts.values.length > 0,
      vision: false,
      efforts: selected ? efforts.values : [],
      defaultEffort: selected ? efforts.current : null,
    });
  }
  const current = selectionOfValue(modelOption.currentValue);
  const def = current && models.some((m) => m.provider === current.provider && m.id === current.id)
    ? `dsh/${current.provider}/${current.id}`
    : (models[0] ? `dsh/${models[0].provider}/${models[0].id}` : null);
  return { models, default: def };
}

function selectionOf(options) {
  const modelOption = optionOf(options, 'model', 'model');
  const choice = modelOption ? selectionOfValue(modelOption.currentValue) : null;
  const efforts = effortOf(options);
  return {
    model: choice ? { provider: choice.provider, id: choice.id, name: (catalogFrom(options).models.find((m) => m.provider === choice.provider && m.id === choice.id)?.name) ?? choice.id } : null,
    effort: efforts.current,
  };
}

function createDshRuntime({ log } = {}) {
  const say = log || (() => {});
  let stopped = false;
  let binPromise = null;
  const runs = new Map();
  const processes = new Set();
  const bin = () => {
    if (!binPromise) binPromise = findDsh().then((r) => { if (!r.path) { located = null; binPromise = null; } return r.path; });
    return binPromise;
  };
  const searched = async () => (await findDsh()).searched;

  function startProcess(b, cwd, env, args) {
    const p = new AcpProcess(b, { cwd, env, log: say, args });
    p.exit.then(() => processes.delete(p));
    processes.add(p);
    return p;
  }

  /** The parent-owned HTTP bridge the DSH plugin asks while a turn waits on a
   *  person's answer. Loopback only, one random token per run. */
  async function startQuestionBridge(state) {
    const token = randomUUID();
    const server = http.createServer((req, res) => {
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
      if (req.method !== 'POST' || (req.url !== '/question' && req.url !== '/stream')) return reply(404, { error: 'not found' });
      if (req.headers.authorization !== `Bearer ${token}`) return reply(403, { error: 'forbidden' });
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; if (raw.length > 1024 * 1024) req.destroy(); });
      req.on('end', () => {
        void (async () => {
          try {
            const payload = JSON.parse(raw || '{}');
            if (req.url === '/stream') {
              applyLiveProcess(state, payload);
              reply(200, { ok: true });
              return;
            }
            reply(200, await askForm(state, payload));
          } catch (e) {
            reply(500, { error: e instanceof Error ? e.message : String(e) });
          }
        })();
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      token,
      close: () => new Promise((resolve) => {
        try { server.close(() => resolve()); server.closeAllConnections?.(); } catch { resolve(); }
      }),
    };
  }

  /** Live process narration from the DSH bridge plugin. ACP sends assistant
   *  messages only after a whole step commits; the plugin forwards the text of
   *  a step once it starts a tool-call block, following DSH's own rule that a
   *  message with tool calls is process narration. The committed ACP copy is
   *  dropped in flushProcess, so the canvas sees the text once, earlier. */
  function applyLiveProcess(state, payload) {
    if (!payload || typeof payload !== 'object' || state.ended) return;
    if (payload.sessionId && state.sessionId && payload.sessionId !== state.sessionId) return;
    const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId : '';
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (payload.type === 'live') {
      if (!text) return;
      if (attemptId && state.liveAttempt && state.liveAttempt !== attemptId) {
        // A newer attempt replaced an abandoned one before its clear arrived.
        state.liveText = '';
      }
      if (attemptId) state.liveAttempt = attemptId;
      state.liveText += text;
      state.emit({ type: 'live_text', text: state.liveText });
      return;
    }
    if (payload.type === 'live-process') {
      // The full text travels with the marker: no gap if a batched frame was
      // dropped. The committed ACP copy will be skipped by flushProcess.
      const full = text || state.liveText;
      if (!attemptId || !state.liveAttempt || state.liveAttempt === attemptId) {
        if (state.liveText) state.emit({ type: 'live_text', text: '' });
        state.liveText = '';
        state.liveAttempt = null;
      }
      if (!full) return;
      // Keep this exact text so the committed ACP copy can be skipped once.
      state.liveProcessSegments.push(full);
      const delta = (state.processText ? '\n\n' : '') + full;
      state.processText += delta;
      state.emit({ type: 'message_update', phase: 'commentary', assistantMessageEvent: { type: 'text_delta', delta } });
      return;
    }
    if (payload.type === 'process') {
      if (!text) return;
      state.liveProcessSegments.push(text);
      const delta = (state.processText ? '\n\n' : '') + text;
      state.processText += delta;
      state.emit({ type: 'message_update', phase: 'commentary', assistantMessageEvent: { type: 'text_delta', delta } });
      return;
    }
    if (payload.type === 'process-delta') {
      if (!text) return;
      const last = state.liveProcessSegments.length - 1;
      if (last >= 0) state.liveProcessSegments[last] += text;
      else state.liveProcessSegments.push(text);
      state.processText += text;
      state.emit({ type: 'message_update', phase: 'commentary', assistantMessageEvent: { type: 'text_delta', delta: text } });
      return;
    }
    if (payload.type === 'live-clear') {
      if (attemptId && state.liveAttempt && state.liveAttempt !== attemptId) return;
      if (!state.liveText) return;
      state.liveText = '';
      state.liveAttempt = null;
      state.emit({ type: 'live_text', text: '' });
    }
  }

  /** Read a JSON result the DSH bridge plugin writes when it finishes an
   *  operation (fork, rename). */
  async function waitForBridgeFile(file, timeoutMs, proc) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      try {
        const text = await fsp.readFile(file, 'utf8');
        if (text.trim()) { try { return JSON.parse(text); } catch { /* still being written */ } }
      } catch { /* not there yet */ }
      if (proc?.dead) throw new Error('dsh exited before the bridge operation finished');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('dsh bridge operation timed out');
  }

  async function sessionMetaOf(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const hit = await dshSessions.findSessionFile(dshHome(), sessionId).catch(() => null);
    if (!hit?.log) return null;
    const head = await dshSessions.sessionTitleFromHead(hit.log).catch(() => null);
    if (!head) return null;
    const latest = await dshSessions.readLastTitle(hit.log).catch(() => null);
    return { sessionId: head.id ?? sessionId, name: latest ?? head.title ?? null, cwd: head.cwd ?? null };
  }

  async function sessionFileOf(sessionId) {
    for (let i = 0; i < 20; i++) {
      const hit = await dshSessions.findSessionFile(dshHome(), sessionId).catch(() => null);
      if (hit?.log) return hit.log;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  /// A catalog read owns one fresh empty session; it is closed and its own
  /// directory removed so the picker leaves no session behind. (Resuming an
  /// existing session here could repair it, a write nobody asked for.)
  async function removeCatalogSession(sessionId) {
    if (!sessionId) return;
    try {
      const hit = await dshSessions.findSessionFile(dshHome(), sessionId);
      if (!hit?.log || path.basename(path.dirname(hit.log)) !== sessionId) return;
      const root = path.join(dshHome(), 'sessions') + path.sep;
      if (!path.dirname(hit.log).startsWith(root)) return;
      await fsp.rm(path.dirname(hit.log), { recursive: true, force: true });
    } catch { /* its absence is fine */ }
  }

  const applyConfig = async (proc, sessionId, options, req) => {
    let current = Array.isArray(options) ? options : [];
    const modelOption = optionOf(current, 'model', 'model');
    if (req.model && typeof req.model === 'object' && req.model.id) {
      const wantProvider = typeof req.model.provider === 'string' ? req.model.provider : null;
      const wantId = String(req.model.id);
      if (!modelOption) throw new Error('this dsh session has no model option');
      const entries = [];
      for (const item of Array.isArray(modelOption.options) ? modelOption.options : []) {
        if (item && Array.isArray(item.options)) for (const o of item.options) entries.push({ o, provider: item.group });
        else if (item) entries.push({ o: item, provider: null });
      }
      const hit = entries.find(({ o, provider }) => {
        const c = selectionOfValue(o?.value);
        return c && c.id === wantId && (!wantProvider || c.provider === wantProvider || provider === wantProvider);
      });
      if (!hit) throw new Error(`dsh has no model ${wantProvider ? wantProvider + '/' : ''}${wantId}`);
      const set = await proc.request('session/set_config_option', { sessionId, configId: modelOption.id, value: hit.o.value }, RESPONSE_MS);
      current = Array.isArray(set?.configOptions) ? set.configOptions : current;
    }
    if (req.effort && typeof req.effort === 'string') {
      const effortOption = optionOf(current, 'reasoning_effort', 'thought_level');
      const offered = effortOption && Array.isArray(effortOption.options)
        && effortOption.options.some((o) => o && o.value === req.effort);
      if (effortOption && offered) {
        const set = await proc.request('session/set_config_option', { sessionId, configId: effortOption.id, value: req.effort }, RESPONSE_MS);
        current = Array.isArray(set?.configOptions) ? set.configOptions : current;
      }
    }
    return current;
  };

  return {
    available: () => bin(),

    async models() {
      const b = await bin();
      if (!b) return { installed: false, models: [], default: null, searched: await searched() };
      if (stopped) throw new Error('dsh runtime is shut down');
      const proc = startProcess(b, os.tmpdir(), { ...childEnv(), ...permissionEnv('ask') }, acpArgs('ask'));
      const sessionIds = [];
      try {
        await initialize(proc);
        // A provider's remote model listing starts loading when the adapter
        // comes up; a session opened at the same instant can see only the
        // configured default. Read once, and while the catalog is still just
        // that default, give the listing a moment and read again.
        const read = async () => {
          const created = await proc.request('session/new', { cwd: os.tmpdir(), mcpServers: [] }, START_MS);
          const sid = typeof created?.sessionId === 'string' ? created.sessionId : null;
          if (sid) sessionIds.push(sid);
          const cat = catalogFrom(created?.configOptions ?? []);
          if (sid) await proc.request('session/close', { sessionId: sid }, RESPONSE_MS).catch(() => {});
          return cat;
        };
        let best = await read();
        for (let i = 0; i < 2 && best.models.length <= 1; i++) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          const next = await read();
          if (next.models.length > best.models.length) best = next;
        }
        await proc.close();
        for (const sid of sessionIds) await removeCatalogSession(sid);
        return { installed: true, models: best.models, default: best.default };
      } catch (e) {
        await proc.close().catch(() => {});
        for (const sid of sessionIds) await removeCatalogSession(sid);
        throw e;
      }
    },

    async run(req, onEvent) {
      const b = await bin();
      if (stopped) throw new Error('dsh runtime is shut down');
      if (!b) throw new Error('dsh is not installed (no `dsh` on PATH or in the usual places)');
      const cwd = String(req?.cwd || '');
      if (!cwd || !path.isAbsolute(cwd)) throw new Error('run needs an absolute cwd');
      await fsp.mkdir(cwd, { recursive: true });
      const runId = randomUUID();
      const emit = (event) => { try { onEvent({ runId, event }); } catch { /* renderer gone */ } };
      const state = {
        runId, proc: null, sessionId: null, aborted: false, ended: false, waiting: false,
        text: '', processText: '', currentMessage: null, liveText: '', liveAttempt: null, liveProcessSegments: [], tools: new Map(), questions: new Map(),
        allowRules: new Set(Array.isArray(req.allowRules) ? req.allowRules.filter((s) => typeof s === 'string' && s.startsWith('dsh:')) : []),
        guard: 'ask', emit,
      };
      runs.set(runId, state);

      void (async () => {
        let proc = null;
        let sessionId = null;
        let sessionFile = null;
        let before = null;
        let questionBridge = null;
        let forkDir = null;
        // A committed assistant message is held until the next event says
        // whether it was narration (a tool call or another step followed) or
        // the final answer. ACP sends committed messages, not token deltas,
        // and DSH's own rule is the last assistant message without tool calls.
        const flushProcess = () => {
          const message = state.currentMessage;
          state.currentMessage = null;
          if (!message || !message.text) return;
          // A step that began a tool call was already streamed from the live
          // assistant frames; its committed ACP copy is the same narration.
          const already = message.text.trim();
          const live = state.liveProcessSegments.findIndex((segment) => segment.trim() === already);
          if (live >= 0) {
            state.liveProcessSegments.splice(live, 1);
            return;
          }
          const delta = (state.processText ? '\n\n' : '') + message.text;
          state.processText += delta;
          emit({ type: 'message_update', phase: 'commentary', assistantMessageEvent: { type: 'text_delta', delta } });
        };
        const beginMessage = (id) => {
          const current = state.currentMessage;
          if (!current) { state.currentMessage = { id: id || '', text: '' }; return; }
          if (id && current.id && current.id !== id) {
            flushProcess();
            state.currentMessage = { id, text: '' };
            return;
          }
          if (!current.id && id) current.id = id;
        };
        const finishMessages = () => {
          if (state.liveText) {
            state.liveText = '';
            state.liveAttempt = null;
            emit({ type: 'live_text', text: '' });
          }
          const message = state.currentMessage;
          state.currentMessage = null;
          const text = message?.text ?? '';
          if (!text) return;
          state.text = state.text ? `${state.text}\n\n${text}` : text;
          emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
        };
        try {
          state.guard = await guardOf(cwd);
          const resumeId = typeof req.sessionId === 'string' && req.sessionId
            ? req.sessionId
            : (req.sessionPath ? sessionIdFromPath(req.sessionPath) : null);
          if (req.forkEntryId && !resumeId) throw new Error('a dsh fork needs the parent session id');
          let forkSpec = null;
          if (req.forkEntryId) {
            forkDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'td-dsh-fork-'));
            forkSpec = { sourceId: resumeId, entryId: String(req.forkEntryId), out: path.join(forkDir, 'out.json') };
          }
          questionBridge = await startQuestionBridge(state);
          const env = {
            ...childEnv(), ...permissionEnv(state.guard),
            THOUGHTDAG_DSH_BRIDGE_URL: questionBridge.url,
            THOUGHTDAG_DSH_BRIDGE_TOKEN: questionBridge.token,
            ...(forkSpec ? { THOUGHTDAG_DSH_FORK: JSON.stringify(forkSpec) } : {}),
          };
          proc = new AcpProcess(b, { cwd, env, log: say, args: acpArgs(state.guard) });
          const p = proc;
          p.onNotification = (msg) => {
            if (msg.method !== 'session/update' || !msg.params || msg.params.sessionId !== sessionId) return;
            const u = msg.params.update;
            if (!u) return;
            if (u.sessionUpdate === 'agent_message_chunk') {
              const text = u.content?.type === 'text' ? String(u.content.text ?? '') : '';
              if (!text) return;
              beginMessage(typeof u.messageId === 'string' ? u.messageId : '');
              state.currentMessage.text += text;
            } else if (u.sessionUpdate === 'agent_thought_chunk') {
              beginMessage(typeof u.messageId === 'string' ? u.messageId : '');
              const text = u.content?.type === 'text' ? String(u.content.text ?? '') : '';
              if (text) emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: text } });
            } else if (u.sessionUpdate === 'tool_call') {
              flushProcess();
              const t = { name: String(u.title || u.name || 'tool'), args: u.rawInput ?? null };
              state.tools.set(String(u.toolCallId ?? ''), t);
              emit({ type: 'tool_execution_start', toolCallId: u.toolCallId, toolName: t.name, args: t.args });
              if (u.status === 'completed' || u.status === 'failed') {
                emit({ type: 'tool_execution_end', toolCallId: u.toolCallId, toolName: t.name, result: toolText(u.content), isError: u.status === 'failed' });
              }
            } else if (u.sessionUpdate === 'tool_call_update') {
              if (u.status === 'completed' || u.status === 'failed') {
                const t = state.tools.get(String(u.toolCallId ?? ''));
                emit({ type: 'tool_execution_end', toolCallId: u.toolCallId, toolName: t?.name ?? 'tool', result: toolText(u.content), isError: u.status === 'failed' });
              }
            }
          };
          p.onRequest = async (msg) => {
            if (msg.method !== 'session/request_permission') throw new Error(`unsupported request ${msg.method}`);
            return askPermission(state, msg, p);
          };
          state.proc = proc;
          processes.add(proc);
          proc.exit.then(() => processes.delete(proc));
          await initialize(proc);

          let created = null;
          if (forkSpec) {
            const forked = await waitForBridgeFile(forkSpec.out, START_MS, proc);
            if (!forked?.ok || typeof forked.sessionId !== 'string') throw new Error(forked?.error || 'dsh could not fork the session');
            created = await proc.request('session/resume', { sessionId: forked.sessionId, cwd, mcpServers: [] }, START_MS);
            sessionId = forked.sessionId;
          } else if (resumeId) {
            created = await proc.request('session/resume', { sessionId: resumeId, cwd, mcpServers: [] }, START_MS);
            sessionId = resumeId;
          } else {
            created = await proc.request('session/new', { cwd, mcpServers: [] }, START_MS);
            sessionId = typeof created?.sessionId === 'string' ? created.sessionId : null;
          }
          if (!sessionId) throw new Error('dsh did not name its session');
          state.sessionId = sessionId;
          const options = await applyConfig(proc, sessionId, created?.configOptions ?? [], req);
          let selection = selectionOf(options);
          sessionFile = await sessionFileOf(sessionId);
          const emitSession = () => emit({
            type: 'session', sessionId, sessionFile, cwd,
            model: selection.model,
            ...(selection.effort ? { effort: selection.effort } : {}),
          });
          emitSession();
          before = await snapshotDir(cwd).catch(() => null);

          const prompt = [{ type: 'text', text: String(req.prompt ?? '') }];
          for (const img of Array.isArray(req.images) ? req.images : []) {
            if (img && typeof img.data === 'string') prompt.push({ type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' });
          }
          let response;
          try {
            response = await proc.request('session/prompt', { sessionId, prompt }, 0);
          } catch (e) {
            if (!state.aborted) throw e;
            response = { stopReason: 'cancelled' };
          }
          finishMessages();
          const how = state.aborted || response?.stopReason === 'cancelled' ? 'aborted' : 'end';
          await proc.request('session/close', { sessionId }, RESPONSE_MS).catch(() => {});
          if (before) {
            const after = await snapshotDir(cwd).catch(() => null);
            if (after) { const d = diffSnapshots(before, after); if (d.changed.length || d.added.length || d.removed.length || d.truncated) emit({ type: 'fs_changes', ...d }); }
          }
          if (!sessionFile) {
            sessionFile = await sessionFileOf(sessionId);
            if (sessionFile) emitSession();
          }
          if (!state.ended) {
            state.ended = true;
            emit({ type: 'run_end', text: state.text, how });
          }
        } catch (e) {
          finishMessages();
          if (proc) { const sid = sessionId ?? req.sessionId ?? (req.sessionPath ? sessionIdFromPath(req.sessionPath) : null); if (sid) await proc.request('session/close', { sessionId: sid }, 5000).catch(() => {}); }
          if (!state.ended) {
            state.ended = true;
            if (state.aborted) {
              emit({ type: 'run_end', text: state.text, how: 'aborted' });
            } else {
              emit({ type: 'run_error', message: e instanceof Error ? e.message : String(e) });
              emit({ type: 'run_end', text: state.text, how: 'error' });
            }
          }
        } finally {
          for (const q of state.questions.values()) {
            if (q.kind === 'form') q.resolve({ cancelled: true });
            else q.resolve({ outcome: { outcome: 'cancelled' } });
          }
          state.questions.clear();
          const child = proc ?? state.proc;
          if (child) await child.close().catch(() => {});
          processes.delete(child);
          if (questionBridge) await questionBridge.close().catch(() => {});
          if (forkDir) await fsp.rm(forkDir, { recursive: true, force: true }).catch(() => {});
          runs.delete(runId);
        }
      })();
      return runId;
    },

    threadMeta(sessionId) {
      return sessionMetaOf(sessionId);
    },

    async setThreadName(sessionId, name, cwd) {
      const title = String(name ?? '').trim();
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('a session id is required');
      if (!title) throw new Error('a session title is required');
      const b = await bin();
      if (!b) throw new Error('dsh is not installed (no `dsh` on PATH or in the usual places)');
      if (stopped) throw new Error('dsh runtime is shut down');
      const meta = await sessionMetaOf(sessionId).catch(() => null);
      const dir = typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : meta?.cwd;
      if (!dir) throw new Error('cannot rename a dsh session without its working directory');
      const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'td-dsh-rename-'));
      const out = path.join(work, 'out.json');
      let proc = null;
      try {
        const env = { ...childEnv(), THOUGHTDAG_DSH_RENAME: JSON.stringify({ sessionId, title, out }) };
        proc = startProcess(b, dir, env, acpArgs('ask'));
        proc.onRequest = async (msg) => { throw new Error(`unsupported request ${msg.method}`); };
        await initialize(proc);
        await proc.request('session/resume', { sessionId, cwd: dir, mcpServers: [] }, START_MS);
        const result = await waitForBridgeFile(out, START_MS, proc);
        if (!result?.ok) throw new Error(result?.error || 'dsh refused the session title');
        await proc.request('session/close', { sessionId }, RESPONSE_MS).catch(() => {});
        await proc.close();
        return { sessionId, name: result.title ?? title };
      } finally {
        if (proc) await proc.close().catch(() => {});
        await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      }
    },

    abort(runId) {
      const r = runs.get(runId);
      if (!r) return false;
      r.aborted = true;
      if (r.proc) r.proc.notify('session/cancel', { sessionId: r.sessionId });
      for (const [id, q] of r.questions) {
        r.questions.delete(id);
        cancelQuestion(q);
        r.emit({ type: 'question_answered', id, outcome: 'cancelled', value: null });
      }
      r.waiting = false;
      const timer = setTimeout(() => { if (!r.ended && r.proc) r.proc.kill('dsh cancelled'); }, 15000);
      timer.unref?.();
      return true;
    },

    answer(runId, requestId, response) {
      const r = runs.get(runId);
      const q = r?.questions.get(String(requestId));
      if (!q) return false;
      r.questions.delete(String(requestId));
      r.waiting = false;
      const a = response && typeof response === 'object' ? response : { confirmed: !!response };
      if (q.kind === 'form') {
        if (a.cancelled) {
          q.resolve({ cancelled: true });
          r.emit({ type: 'question_answered', id: String(requestId), outcome: 'cancelled', value: null });
          return true;
        }
        const given = Array.isArray(a.answers) ? a.answers : [];
        const answers = q.questions.map((item) => {
          const got = given.find((entry) => entry && entry.id === item.id);
          const selected = Array.isArray(got?.selected)
            ? got.selected.filter((label) => typeof label === 'string' && (item.options.length === 0 || item.options.some((o) => o.label === label)))
            : [];
          const custom = typeof got?.custom === 'string' && got.custom.trim() ? got.custom.trim() : undefined;
          return { id: item.id, selected, ...(custom === undefined ? {} : { custom }) };
        });
        q.resolve({ answers });
        const shown = q.questions.map((item) => {
          const got = answers.find((entry) => entry.id === item.id);
          const text = [...(got?.selected ?? []), ...(got?.custom ? [got.custom] : [])].join(', ');
          return text ? `${item.question} → ${text}` : '';
        }).filter(Boolean).join(' | ');
        r.emit({ type: 'question_answered', id: String(requestId), outcome: 'answered', value: shown || null });
        return true;
      }
      if (a.cancelled) {
        q.resolve({ outcome: { outcome: 'cancelled' } });
        r.emit({ type: 'question_answered', id: String(requestId), outcome: 'cancelled', value: null });
        return true;
      }
      const yes = !!a.confirmed;
      const forSession = yes && a.scope === 'session' && !!q.rule;
      if (forSession) r.allowRules.add(q.rule);
      const allow = yes
        ? (forSession ? (q.allowAlways ?? q.allowOnce) : q.allowOnce)
        : q.reject;
      q.resolve({ outcome: allow ? { outcome: 'selected', optionId: allow } : { outcome: 'cancelled' } });
      r.emit({
        type: 'question_answered', id: String(requestId),
        outcome: yes ? (forSession ? 'allowed-session' : 'allowed-once') : 'rejected',
        value: null, ...(forSession ? { rule: q.rule } : {}),
      });
      return true;
    },

    shutdown() {
      stopped = true;
      for (const r of runs.values()) { r.aborted = true; r.proc?.kill('dsh runtime is shut down'); for (const q of r.questions.values()) cancelQuestion(q); }
      for (const p of processes) p.kill('dsh runtime is shut down');
    },
  };
}

/** Text from an ACP tool-call content list. */
function toolText(content) {
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'content' && c.content) {
      const b = c.content;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'resource_link' && typeof b.uri === 'string') parts.push(b.uri);
      else if (b.type === 'image') parts.push('[image omitted]');
    } else if (c.type === 'diff') {
      parts.push([c.path, c.newText].filter((x) => typeof x === 'string').join('\n'));
    }
  }
  return parts.length ? parts.join('\n') : null;
}

/** Forward one DSH `ask_user_question` (through the bridge plugin) as the
 *  canvas form card; resolves with DSH's answer batch or a cancellation. */
function askForm(state, payload) {
  const questions = (Array.isArray(payload?.questions) ? payload.questions : [])
    .filter((q) => q && typeof q.id === 'string')
    .map((q) => ({
      id: q.id,
      question: String(q.question ?? ''),
      ...(typeof q.header === 'string' && q.header ? { header: q.header } : {}),
      ...(typeof q.detail === 'string' && q.detail ? { detail: q.detail } : {}),
      ...(q.multiSelect ? { multiSelect: true } : {}),
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o) => o && typeof o.label === 'string')
        .map((o) => ({ label: o.label, ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}) })),
      custom: true,
      secret: false,
    }));
  if (!questions.length) return Promise.resolve({ cancelled: true });
  const id = `q-${randomUUID()}`;
  return new Promise((resolve) => {
    state.waiting = true;
    state.questions.set(id, { kind: 'form', resolve, questions });
    state.emit({
      type: 'question', id, kind: 'form', title: 'ask_user_question',
      message: questions.map((q) => q.question).join('\n'),
      questions, options: [], placeholder: null, prefill: null, paths: [], suggest: null,
    });
  });
}

/** Turn one ACP `session/request_permission` into the canvas confirm card,
 *  answering it from the canvas's standing rules or guard mode when it can. */
function askPermission(state, msg, proc) {
  const params = msg.params ?? {};
  const callId = String(params.toolCall?.toolCallId ?? '');
  const known = state.tools.get(callId) ?? {};
  const name = String(known.name || params.toolCall?.title || params.toolCall?.name || 'tool');
  const args = known.args ?? params.toolCall?.rawInput ?? null;
  const rule = args !== null ? `dsh:${name}:${stepKey(args)}` : null;
  const options = Array.isArray(params.options) ? params.options : [];
  const allowOnce = options.find((o) => o && o.kind === 'allow_once')?.optionId ?? options.find((o) => o && o.kind === 'allow_always')?.optionId ?? null;
  const allowAlways = options.find((o) => o && o.kind === 'allow_always')?.optionId ?? null;
  const reject = options.find((o) => o && o.kind === 'reject_once')?.optionId ?? options.find((o) => o && o.kind === 'reject_always')?.optionId ?? null;
  const title = 'tool needs approval';
  const message = [name, args !== null ? stepKey(args) : ''].filter(Boolean).join('\n');
  const reply = (optionId) => (optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });

  if (!allowOnce && !allowAlways) return Promise.resolve(reply(reject));
  const allowed = (outcome, extra = {}) => {
    state.emit({ type: 'question_answered', id: `auto-${msg.id}`, outcome, value: null, auto: true, title, message, ...(rule ? { rule } : {}), ...extra });
    return reply(allowOnce ?? allowAlways);
  };
  if (state.guard === 'allow') return Promise.resolve(allowed('allowed-once'));
  if (rule && state.allowRules.has(rule)) return Promise.resolve(allowed('allowed-session'));

  const id = `q-${msg.id}`;
  return new Promise((resolve) => {
    state.waiting = true;
    state.questions.set(id, { resolve, rule, allowOnce, allowAlways, reject });
    state.emit({ type: 'question', id, kind: 'confirm', title, message, rule, options: [], placeholder: null, prefill: null, paths: [], suggest: null });
  });
}

module.exports = { createDshRuntime, findDsh, sessionIdFromPath };

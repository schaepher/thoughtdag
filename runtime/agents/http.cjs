// The agents surface over HTTP, for hosts that are not the desktop shell:
// the harness plugin's host and the local server. Same calls as
// window.desktopAgents, one endpoint each, and one server-sent-events feed
// carrying every run's events (the renderer's shim turns it back into
// onEvent). Runtimes are created on first use, as in the shell.
'use strict';
const path = require('node:path');
const os = require('node:os');
const ops = require('./ops.cjs');
const terminal = require('../terminal.cjs');

const RUNTIME_FACTORIES = {
  pi: (log) => require('./pi.cjs').createPiRuntime({ log }),
  codex: (log) => require('./codex.cjs').createCodexRuntime({ log }),
  'claude-code': (log) => require('./claude.cjs').createClaudeRuntime({ log }),
  dsh: (log) => require('./dsh.cjs').createDshRuntime({ log }),
};

function createAgentsHttp({ workspaceRoot = path.join(os.homedir(), '.thoughtdag', 'workspaces'), log = () => {}, exclude = [] } = {}) {
  const factories = Object.fromEntries(Object.entries(RUNTIME_FACTORIES).filter(([name]) => !exclude.includes(name)));
  const runtimes = new Map();
  const owners = new Map();      // runId → runtime name
  const clients = new Set();     // SSE responses
  const runtime = (name = 'pi') => {
    const key = factories[name] ? name : 'pi';
    if (!runtimes.has(key)) runtimes.set(key, factories[key](log));
    return runtimes.get(key);
  };
  const broadcast = (payload) => {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) { try { res.write(line); } catch { clients.delete(res); } }
  };
  const heartbeat = setInterval(() => { for (const res of clients) { try { res.write(': hb\n\n'); } catch { clients.delete(res); } } }, 20000);
  heartbeat.unref?.();

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  /**
   * Handle one request. `sub` is the path after the mount point, starting
   * with `/agents`; `body` is the parsed JSON body (or null). Returns false
   * when the path is not ours.
   */
  async function handle(req, res, sub, body) {
    const url = new URL(req.url ?? '/', 'http://local');
    const p = sub.replace(/\/+$/, '');
    const method = req.method ?? 'GET';
    try {
      if (p === '/agents/available' && method === 'GET') {
        const out = {};
        for (const name of Object.keys(factories)) out[name] = await runtime(name).available().catch(() => null);
        return json(res, 200, out), true;
      }
      if (p === '/agents/models' && method === 'GET') {
        const name = url.searchParams.get('runtime') ?? 'pi';
        if (!factories[name]) return json(res, 200, { installed: false, models: [], default: null }), true;
        try { return json(res, 200, await runtime(name).models()), true; }
        catch (e) { return json(res, 200, { installed: false, models: [], default: null, error: e instanceof Error ? e.message : String(e) }), true; }
      }
      if (p === '/agents/events' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return true;
      }
      if (p === '/agents/run' && method === 'POST') {
        const r = body && typeof body === 'object' ? body : {};
        const name = factories[r.runtime] ? r.runtime : (r.runtime ? null : 'pi');
        if (!name) return json(res, 400, { error: `unknown agent runtime: ${String(r.runtime)}` }), true;
        const runId = await runtime(name).run(r, broadcast);
        owners.set(runId, name);
        return json(res, 200, { runId }), true;
      }
      if (p === '/agents/abort' && method === 'POST') {
        const id = String(body?.runId ?? '');
        return json(res, 200, { ok: runtime(owners.get(id)).abort(id) }), true;
      }
      if (p === '/agents/answer' && method === 'POST') {
        const id = String(body?.runId ?? '');
        return json(res, 200, { ok: runtime(owners.get(id)).answer(id, String(body?.requestId ?? ''), body?.response) }), true;
      }
      if (p === '/agents/workspace' && method === 'POST') return json(res, 200, { dir: await ops.workspaceFor(workspaceRoot, String(body?.canvasId ?? 'default')) }), true;
      if (p === '/agents/guard' && method === 'POST') return json(res, 200, { ok: await ops.writeGuard(String(body?.cwd ?? ''), body?.config) }), true;
      if (p === '/agents/materials' && method === 'POST') return json(res, 200, await ops.writeMaterials(String(body?.cwd ?? ''), body?.files)), true;
      if (p === '/agents/handoff' && method === 'POST') return json(res, 200, await ops.writeHandoff(String(body?.name ?? ''), body?.content)), true;
      if (p === '/agents/open-in-cli' && method === 'POST') return json(res, 200, await terminal.openInTerminal(String(body?.runner ?? ''), body?.cwd ?? null, String(body?.sessionId ?? ''))), true;
      // Codex thread metadata (the atlas names and the node title editor):
      // the same app-server read/write the desktop shell exposes.
      if (p === '/agents/codex/threads' && method === 'GET') {
        const threads = await runtime('codex').listThreads().catch(() => null);
        return json(res, 200, { threads }), true;
      }
      if (p === '/agents/codex/thread-meta' && method === 'GET') {
        const threadId = url.searchParams.get('threadId') ?? '';
        const thread = await runtime('codex').threadMeta(threadId).catch(() => null);
        return json(res, 200, { thread }), true;
      }
      if (p === '/agents/codex/thread-name' && method === 'POST') {
        const threadId = String(body?.threadId ?? '');
        const name = String(body?.name ?? '');
        try {
          const result = await runtime('codex').setThreadName(threadId, name);
          return json(res, 200, { ok: true, threadId: result.threadId, name: result.name }), true;
        } catch (e) {
          return json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) }), true;
        }
      }
      // DSH's title lives in its session log; the runtime reads it and
      // writes it through a DSH bridge plugin on the resumed session.
      if (p === '/agents/dsh/session-meta' && method === 'GET') {
        if (!factories.dsh) return json(res, 404, { error: 'dsh runtime is not mounted' }), true;
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const session = await runtime('dsh').threadMeta(sessionId).catch(() => null);
        return json(res, 200, { session }), true;
      }
      if (p === '/agents/dsh/session-name' && method === 'POST') {
        if (!factories.dsh) return json(res, 404, { error: 'dsh runtime is not mounted' }), true;
        const sessionId = String(body?.sessionId ?? '');
        const name = String(body?.name ?? '');
        const cwd = typeof body?.cwd === 'string' && body.cwd ? body.cwd : undefined;
        try {
          const result = await runtime('dsh').setThreadName(sessionId, name, cwd);
          return json(res, 200, { ok: true, sessionId: result.sessionId, name: result.name }), true;
        } catch (e) {
          return json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) }), true;
        }
      }
      return false;
    } catch (e) {
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
      return true;
    }
  }

  const shutdown = () => { clearInterval(heartbeat); for (const r of runtimes.values()) r.shutdown(); for (const res of clients) { try { res.end(); } catch { /* gone */ } } };
  return { handle, shutdown };
}

module.exports = { createAgentsHttp };

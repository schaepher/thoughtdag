// One-shot session snapshot for the atlas: every enabled file root walked
// in one request, every session file read at most once per (root, rel,
// size, mtime). The desktop bridge exposes the same data one file at a time;
// the local server and the harness host use this module so a store with a
// thousand sessions costs one request and mostly zero head reads.
//
// Rules:
//   - the runner is detected from CONTENT, never from the root it came from;
//   - 16 KB first, 256 KB only when that head cannot identify the file;
//   - a changed file invalidates only its own cache row;
//   - all work is bounded by one concurrency limit.
'use strict';
const os = require('node:os');
const path = require('node:path');
const { join, resolve } = require('node:path');
const { readdir, stat, open } = require('node:fs/promises');
const { watch } = require('node:fs');
const dshSessions = require('./dsh-sessions.cjs');

const FILE_ROOTS = {
  'claude-projects': join(os.homedir(), '.claude', 'projects'),
  'codex-sessions': join(os.homedir(), '.codex', 'sessions'),
  'pi-sessions': join(os.homedir(), '.pi', 'agent', 'sessions'),
};
const HEAD_BYTES = 16384;
const RETRY_BYTES = 262144;
const CONCURRENCY = 8;
const DEBOUNCE_MS = 2000;
const DSH_ROOT_KEY = 'dsh-sessions';
const DSH_REL_SUFFIX = '/session.jsonl.zstd';

const firstUserLine = (head) => {
  for (const raw of head.split('\n')) {
    if (!raw.includes('"user"')) continue;
    let line;
    try { line = JSON.parse(raw); } catch { continue; }
    let text = null;
    if (line.type === 'user' && typeof line.message?.content === 'string') text = line.message.content;
    else if (line.type === 'response_item' && line.payload?.type === 'message' && line.payload.role === 'user') {
      text = (line.payload.content ?? []).find((p) => p.type === 'input_text' && p.text)?.text ?? null;
    }
    if (text && text.trim() && !text.startsWith('<') && !text.startsWith('# AGENTS.md instructions for ')) {
      return text.trim().split('\n')[0].slice(0, 80);
    }
  }
  return null;
};

const dshFirstUserText = (lines) => {
  for (const l of lines) {
    if (l.type !== 'user/message') continue;
    const d = l.data;
    if (!d || (d.source?.kind && d.source.kind !== 'user')) continue;
    const text = (d.content ?? []).filter((p) => p.type === 'text' && p.text).map((p) => p.text).join('\n').trim();
    if (text && !text.startsWith('<')) return text.split('\n')[0].slice(0, 80);
  }
  return null;
};

/** Parse one session head into a card, or null when no runner signature
 *  claims it. Mirrors src/lib/atlas/discover.ts's cardFromHead. */
function cardFromHead(rootKey, rel, head, mtime, size) {
  const lines = [];
  for (const raw of head.split('\n')) {
    try { lines.push(JSON.parse(raw)); } catch { /* truncated tail */ }
  }
  const piOpen = lines.find((l) => l.type === 'session' && typeof l.timestamp === 'string');
  if (typeof piOpen?.id === 'string') {
    const first = lines.find((l) => l.type === 'message' && l.message?.role === 'user');
    const c = first?.message?.content;
    const text = typeof c === 'string' ? c : (c ?? []).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n').trim();
    const title = text ? text.split('\n')[0].slice(0, 80) : `session ${piOpen.id.slice(0, 8)}`;
    return { runner: 'pi', rootKey, rel, sessionId: piOpen.id, cwd: piOpen.cwd ?? null, title, mtime, size };
  }
  const dshOpen = lines.find((l) => l.type === 'session' && typeof l.timestamp !== 'string');
  if (typeof dshOpen?.id === 'string') {
    const id = dshOpen.id;
    const titleLine = lines.filter((l) => l.type === 'session/title').at(-1);
    const firstUser = dshFirstUserText(lines);
    if (!titleLine && !firstUser && size <= 4096) return null;
    const title = titleLine?.data?.title ?? firstUser ?? `session ${id.replace(/^session-/, '').slice(0, 8)}`;
    const child = dshOpen.origin === 'subagent';
    return {
      runner: 'dsh', rootKey, rel, sessionId: id, cwd: dshOpen.cwd ?? null, title, mtime, size,
      ...(child ? { subagent: true } : {}),
      ...(child && dshOpen.parentSession ? { parentSessionId: dshOpen.parentSession } : {}),
    };
  }
  const meta = lines.find((l) => l.type === 'session_meta');
  if (meta?.payload?.id) {
    const id = meta.payload.id;
    return {
      runner: 'codex', rootKey, rel, sessionId: id, cwd: meta.payload.cwd ?? null,
      title: firstUserLine(head) ?? `session ${id.slice(0, 8)}`, mtime, size,
      subagent: !!meta.payload.parent_thread_id,
      ...(meta.payload.parent_thread_id ? { parentSessionId: meta.payload.parent_thread_id } : {}),
    };
  }
  const marker = lines.find((l) => typeof l.sessionId === 'string' && (l.type === 'user' || l.type === 'assistant' || typeof l.cwd === 'string'));
  const first = lines.find((l) => l.type === 'user' || l.type === 'assistant');
  if (first?.isSidechain && typeof first.agentId === 'string') {
    return {
      runner: 'claude-code', rootKey, rel, sessionId: first.agentId, cwd: marker?.cwd ?? null,
      title: firstUserLine(head) ?? `agent ${first.agentId.slice(0, 8)}`, mtime, size,
      subagent: true, ...(first.sessionId ? { parentSessionId: first.sessionId } : {}),
    };
  }
  const id = marker?.sessionId;
  if (!id) return null;
  const summary = lines.find((l) => l.type === 'summary' && typeof l.summary === 'string')?.summary;
  const title = summary ?? firstUserLine(head) ?? `session ${id.slice(0, 8)}`;
  return { runner: 'claude-code', rootKey, rel, sessionId: id, cwd: marker?.cwd ?? null, title, mtime, size };
}

const digest = (cards) => {
  let h = 5381;
  const parts = cards.map((c) => `${c.rootKey}\u0000${c.rel}\u0000${c.size}\u0000${c.mtime}\u0000${c.sessionId}`).sort();
  for (const p of parts) for (let i = 0; i < p.length; i++) h = ((h << 5) + h + p.charCodeAt(i)) | 0;
  return `${(h >>> 0).toString(36)}-${cards.length}`;
};

/** Walk a root like the desktop shell does: .jsonl files, depth 0..5. */
async function listJsonl(root) {
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 5) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) await walk(p, depth + 1);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try { const st = await stat(p); out.push({ rel: p.slice(root.length + 1), size: st.size, mtime: st.mtimeMs }); } catch { /* raced */ }
      }
    }
  };
  await walk(root, 0);
  return out;
}

async function readHeadAt(root, rel, bytes) {
  const abs = resolve(root, rel);
  const n = Math.max(1024, Math.min(bytes | 0, 524288));
  let fh;
  try {
    fh = await open(abs, 'r');
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; } finally { if (fh) await fh.close().catch(() => {}); }
}

function createSessionsAtlas(options = {}) {
  const roots = options.roots ?? FILE_ROOTS;
  const includeDsh = options.includeDsh ?? !options.roots;
  const dshHome = options.dshHome ?? (process.env.DSH_HOME || join(os.homedir(), '.dsh'));
  const dshList = options.dshList ?? ((home) => dshSessions.listDiskSessions(home));
  const concurrency = Math.max(1, options.concurrency ?? CONCURRENCY);
  const headBytes = options.headBytes ?? HEAD_BYTES;
  const retryBytes = options.retryBytes ?? RETRY_BYTES;
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const listRoot = options.listRoot ?? ((key) => listJsonl(roots[key]));
  const readHead = options.readHead ?? ((key, rel, bytes) => readHeadAt(roots[key], rel, bytes));
  const cache = new Map();
  const keyOf = (rootKey, rel, size, mtime) => `${rootKey}\u0000${rel}\u0000${size}\u0000${mtime}`;
  const subscribers = new Set();
  const pendingEvents = new Map();
  let eventTimer = null;
  let watchHandles = [];
  let pollTimer = null;
  let stats = { headReads: 0, cacheHits: 0, snapshots: 0 };
  let watching = false;

  const emit = (rootKey, rel) => {
    for (const cb of subscribers) {
      try { cb({ rootKey, rel }); } catch { /* one subscriber must not stop the rest */ }
    }
  };
  const schedule = (rootKey, rel) => {
    pendingEvents.set(`${rootKey}\u0000${rel}`, { rootKey, rel });
    if (eventTimer !== null) return;
    eventTimer = setTimeout(() => {
      eventTimer = null;
      const events = [...pendingEvents.values()];
      pendingEvents.clear();
      for (const ev of events) emit(ev.rootKey, ev.rel);
    }, debounceMs);
    if (eventTimer.unref) eventTimer.unref();
  };
  const invalidate = (rootKey, rel) => {
    const prefix = `${rootKey}\u0000${rel}\u0000`;
    for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
  };

  const readCard = async (rootKey, f) => {
    const key = keyOf(rootKey, f.rel, f.size, f.mtime);
    if (cache.has(key)) { stats.cacheHits += 1; return cache.get(key); }
    stats.headReads += 1;
    const head = await readHead(rootKey, f.rel, headBytes);
    let card = head ? cardFromHead(rootKey, f.rel, head, f.mtime, f.size) : null;
    if (!card && head && f.size > headBytes) {
      stats.headReads += 1;
      const big = await readHead(rootKey, f.rel, retryBytes);
      if (big.length > head.length) card = cardFromHead(rootKey, f.rel, big, f.mtime, f.size);
    }
    cache.set(key, card);
    return card;
  };

  const snapshot = async () => {
    stats.snapshots += 1;
    const files = [];
    for (const rootKey of Object.keys(roots)) {
      let listed;
      try { listed = await listRoot(rootKey); } catch { listed = []; }
      for (const f of listed ?? []) files.push({ rootKey, ...f });
    }
    const live = new Set(files.map((f) => keyOf(f.rootKey, f.rel, f.size, f.mtime)));
    const cards = [];
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= files.length) return;
        const f = files[i];
        let card = null;
        try { card = await readCard(f.rootKey, f); } catch { card = null; }
        if (card) cards.push(card);
      }
    });
    await Promise.all(workers);
    if (includeDsh) {
      let disks = [];
      try { disks = await dshList(dshHome); } catch { disks = []; }
      for (const s of disks) {
        const id = String(s.id ?? '');
        if (!id) continue;
        // A blank DSH file (header only, no title and no real user message)
        // is not a card, same rule as the bridge's cardFromHead.
        if (!s.title && !s.firstUser && Number(s.size ?? 0) <= 4096) continue;
        const rel = `${id}${DSH_REL_SUFFIX}`;
        const key = keyOf(DSH_ROOT_KEY, rel, Number(s.size ?? 0), Number(s.mtime ?? 0));
        live.add(key);
        let card = cache.get(key);
        if (card === undefined) {
          const child = s.origin === 'subagent';
          card = {
            runner: 'dsh', rootKey: DSH_ROOT_KEY, rel, sessionId: id,
            cwd: s.cwd ?? null,
            title: s.title || s.firstUser || `session ${id.replace(/^session-/, '').slice(0, 8)}`,
            mtime: Number(s.mtime ?? 0), size: Number(s.size ?? 0),
            ...(child ? { subagent: true } : {}),
            ...(child && s.parentSession ? { parentSessionId: s.parentSession } : {}),
          };
          cache.set(key, card);
        }
        if (card) cards.push(card);
      }
    }
    for (const key of [...cache.keys()]) if (!live.has(key)) cache.delete(key);
    cards.sort((a, b) => b.mtime - a.mtime);
    return { snapshotId: digest(cards), cards };
  };

  const readStamp = async (rootKey) => {
    const out = new Map();
    let listed;
    try { listed = await listRoot(rootKey); } catch { listed = []; }
    for (const f of listed ?? []) out.set(f.rel, `${f.size}|${f.mtime}`);
    return out;
  };

  const startWatch = () => {
    if (watching) return;
    watching = true;
    // fs.watch is the low-latency signal; a slower reconcile catches new
    // files on platforms whose recursive watch is incomplete.
    for (const [rootKey, root] of Object.entries(roots)) {
      try {
        const h = watch(root, { recursive: true }, (_event, filename) => {
          const rel = String(filename ?? '').split(path.sep).join('/');
          if (!rel || !rel.endsWith('.jsonl')) return;
          invalidate(rootKey, rel);
          schedule(rootKey, rel);
        });
        h.on('error', () => {});
        watchHandles.push(h);
      } catch { /* root missing or recursive watch unsupported */ }
    }
    if (includeDsh) {
      const dshDir = join(dshHome, 'sessions');
      try {
        const h = watch(dshDir, { recursive: true }, (_event, filename) => {
          const rel = String(filename ?? '').split(path.sep).join('/');
          if (!rel || !/\.jsonl(\.zstd)?$/.test(rel)) return;
          const parts = rel.split('/');
          if (parts.length < 2) return;
          const sessionDir = parts[parts.length - 2];
          const cardRel = `${sessionDir}${DSH_REL_SUFFIX}`;
          invalidate(DSH_ROOT_KEY, cardRel);
          schedule(DSH_ROOT_KEY, cardRel);
        });
        h.on('error', () => {});
        watchHandles.push(h);
      } catch { /* no durable DSH store yet */ }
    }
    const stamps = new Map();
    pollTimer = setInterval(async () => {
      for (const rootKey of Object.keys(roots)) {
        const next = await readStamp(rootKey);
        const prev = stamps.get(rootKey);
        if (prev) {
          for (const [rel, stamp] of next) {
            if (prev.get(rel) !== stamp) { invalidate(rootKey, rel); schedule(rootKey, rel); }
          }
          for (const rel of prev.keys()) {
            if (!next.has(rel)) { invalidate(rootKey, rel); schedule(rootKey, rel); }
          }
        }
        stamps.set(rootKey, next);
      }
      if (includeDsh) {
        let next = new Map();
        try {
          const files = await dshSessions.findSessionFiles(dshHome);
          for (const f of files) next.set(`${f.sessionDir}${DSH_REL_SUFFIX}`, `${f.size}|${f.mtime}`);
        } catch { next = new Map(); }
        const prev = stamps.get(DSH_ROOT_KEY);
        if (prev) {
          for (const [rel, stamp] of next) {
            if (prev.get(rel) !== stamp) { invalidate(DSH_ROOT_KEY, rel); schedule(DSH_ROOT_KEY, rel); }
          }
          for (const rel of prev.keys()) {
            if (!next.has(rel)) { invalidate(DSH_ROOT_KEY, rel); schedule(DSH_ROOT_KEY, rel); }
          }
        }
        stamps.set(DSH_ROOT_KEY, next);
      }
    }, Math.max(debounceMs, 5000));
    if (pollTimer.unref) pollTimer.unref();
  };
  const stopWatch = () => {
    watching = false;
    for (const h of watchHandles) { try { h.close(); } catch { /* ignore */ } }
    watchHandles = [];
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (eventTimer) clearTimeout(eventTimer);
    eventTimer = null;
  };

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
    return true;
  };

  /** Handle `/sessions/atlas` and `/sessions/atlas/events`. Returns false
   *  when the path is not ours. */
  const handle = async (req, res, sub) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const p = (sub ?? '').replace(/\/+$/, '');
    if (req.method !== 'GET' || (p !== '/sessions/atlas' && p !== '/sessions/atlas/events')) return false;
    startWatch();
    if (p === '/sessions/atlas/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      const cb = (ev) => {
        try { res.write(`event: change\ndata: ${JSON.stringify(ev)}\n\n`); } catch { /* client gone */ }
      };
      subscribers.add(cb);
      const keep = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch { /* ignore */ } }, 25000);
      if (keep.unref) keep.unref();
      const done = () => { clearInterval(keep); subscribers.delete(cb); };
      req.on('close', done);
      res.on('close', done);
      return true;
    }
    try {
      return json(res, 200, await snapshot());
    } catch (e) {
      return json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  };

  return {
    snapshot, invalidate, subscribe: (cb) => { subscribers.add(cb); return () => subscribers.delete(cb); },
    notifyChanged: (rootKey, rel) => { invalidate(rootKey, rel); schedule(rootKey, rel); },
    startWatch, stopWatch, handle,
    stats: () => ({ ...stats }),
    _cardFromHead: cardFromHead,
  };
}

module.exports = { createSessionsAtlas, cardFromHead, digest, FILE_ROOTS, HEAD_BYTES, RETRY_BYTES, CONCURRENCY, DEBOUNCE_MS };

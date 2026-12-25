// DeepSeek Harness durable sessions on disk, as the atlas reads them.
//
// DSH persists each session under
// $DSH_HOME/sessions/<encoded-cwd>/<session-id>/ as a zstd-framed JSONL log.
// The file name carries the format version: session.jsonl.zstd (early),
// session.v3.jsonl.zstd (0.1.5), session.v4.jsonl.zstd (0.2). The directory
// is listed and the highest version wins, so the next format version is
// found without this module learning its name.
//
// The zstd log is a CONCATENATION of independently-encoded frames (one per
// durable batch append); Node's one-shot zstdDecompressSync only decodes the
// first frame. runtime/zstd-frames.cjs walks the container and decodes each
// frame. The same helpers answer the harness plugin and the local server so
// the two hosts cannot drift apart.
'use strict';
const os = require('node:os');
const { join } = require('node:path');
const { readdir, readFile, open, stat } = require('node:fs/promises');
const { zstdDecompressSync } = require('node:zlib');
const zstdFrames = require('./zstd-frames.cjs');

const SESSION_LOG_RE = /^session(?:\.v(\d+))?\.jsonl\.zstd?$/;
// A short memo on the walk: the atlas asks for one head per session, and a
// walk reads every workspace/session directory. Two seconds is short enough
// that a session created in between still shows up on the next poll.
const SESSION_WALK_MS = 2000;
let sessionWalk = null;

/** Walk $DSH_HOME/sessions for the newest session log (2 levels deep). */
async function findSessionFiles(dshHome) {
  const now = Date.now();
  if (sessionWalk !== null && sessionWalk.home === dshHome && now - sessionWalk.at < SESSION_WALK_MS) return sessionWalk.files;
  const files = await walkSessionDirs(dshHome);
  sessionWalk = { home: dshHome, at: Date.now(), files };
  return files;
}

async function walkSessionDirs(dshHome) {
  const root = join(dshHome, 'sessions');
  const out = [];
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const ws of entries) {
    if (!ws.isDirectory()) continue;
    let sessions;
    try { sessions = await readdir(join(root, ws.name), { withFileTypes: true }); } catch { continue; }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      let names;
      try { names = await readdir(join(root, ws.name, s.name)); } catch { continue; }
      const best = names
        .map((n) => ({ n, m: SESSION_LOG_RE.exec(n) }))
        .filter((x) => x.m !== null)
        .sort((a, b) => Number(b.m[1] ?? 0) - Number(a.m[1] ?? 0))[0];
      if (best === undefined) continue;
      const log = join(root, ws.name, s.name, best.n);
      let st;
      try { st = await stat(log); } catch { continue; }
      out.push({ dir: ws.name, sessionDir: s.name, log, size: st.size, mtime: st.mtimeMs });
    }
  }
  return out;
}

const decompressZstdToText = (raw) => zstdFrames.decompressZstdToText(raw, zstdDecompressSync);
const readZstdHead = (logPath, bytes, stopWhen, maxBytes) => zstdFrames.readZstdHead(logPath, bytes, {
  open,
  inflate: zstdDecompressSync,
  ...(stopWhen ? { stopWhen, maxBytes } : {}),
});

/** Cheap title from a bounded PREFIX of the log: the session header names the
 *  id+cwd; session/title arrives right after in live logs. Falls back to the
 *  session id when the prefix cuts early. */
const HEAD_READ_BYTES = 64 * 1024;
const TITLE_EVENT = '"type":"session/title"';
const HEAD_READ_BYTES_MAX = 4 * 1024 * 1024;
const headCache = new Map();

async function cachedHead(f) {
  const key = `${f.log}|${f.size}|${f.mtime}`;
  const hit = headCache.get(key);
  if (hit) return hit;
  const head = await sessionTitleFromHead(f.log);
  if (headCache.size > 4000) headCache.clear();
  headCache.set(key, head);
  return head;
}

async function sessionTitleFromHead(logPath) {
  try {
    // The window widens until session/title appears, so a title that rides
    // past the old fixed 256 KB (a giant pasted first message) is still found.
    const stopWhen = (t) => t.includes(TITLE_EVENT);
    stopWhen.overlapBytes = TITLE_EVENT.length + 16;
    const text = await readZstdHead(logPath, HEAD_READ_BYTES, stopWhen, HEAD_READ_BYTES_MAX);
    let title = null;
    let id = null;
    let cwd = null;
    let origin = null;
    let parentSession = null;
    let firstUser = null;
    for (const raw of text.split('\n')) {
      try {
        const o = JSON.parse(raw);
        if (o.type === 'session') {
          if (typeof o.id === 'string') id = o.id;
          if (typeof o.cwd === 'string') cwd = o.cwd;
          if (typeof o.origin === 'string') origin = o.origin;
          if (typeof o.parentSession === 'string') parentSession = o.parentSession;
        }
        if (!firstUser && o.type === 'user/message') {
          const d = o.data;
          const kind = d?.source?.kind;
          if (!kind || kind === 'user') {
            const body = (Array.isArray(d?.content) ? d.content : [])
              .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
              .map((p) => p.text).join('\n').trim();
            if (body && !body.startsWith('<')) firstUser = body.split('\n')[0].slice(0, 80);
          }
        }
        if (o.type === 'session/title' && typeof o.data?.title === 'string') { title = o.data.title; break; }
      } catch { /* partial tail */ }
    }
    return { title, id, cwd, origin, parentSession, firstUser };
  } catch { return { title: null, id: null, cwd: null, origin: null, parentSession: null, firstUser: null }; }
}

const dshHome = () => process.env.DSH_HOME || join(os.homedir(), '.dsh');

/** The atlas listing: one entry per durable DSH session, newest first. */
async function listDiskSessions(home = dshHome()) {
  const files = await findSessionFiles(home);
  const sessions = [];
  for (const f of files) {
    const head = await cachedHead(f);
    sessions.push({
      id: head.id ?? f.sessionDir,
      title: head.title ?? head.firstUser ?? null,
      cwd: head.cwd,
      workspaceDir: f.dir,
      size: f.size,
      mtime: f.mtime,
      ...(head.origin ? { origin: head.origin } : {}),
      ...(head.parentSession ? { parentSession: head.parentSession } : {}),
      ...(head.firstUser ? { firstUser: head.firstUser } : {}),
    });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions;
}

const findSession = async (home, name) =>
  (await findSessionFiles(home)).find((f) => f.sessionDir === name || f.sessionDir.startsWith(name));

/** The latest session/title event in a log: a rename appends a new title at
 *  the end, while the first title sits in the head. Decode frames from the
 *  tail and stop as soon as one carries a title; fall back to null so the
 *  caller can use the cheap head reader. */
async function readLastTitle(logPath) {
  try {
    const raw = await readFile(logPath);
    const { frames } = zstdFrames.scanZstdFrames(raw);
    let tail = '';
    for (let i = frames.length - 1; i >= 0; i--) {
      let part;
      try { part = zstdDecompressSync(raw.subarray(frames[i].start, frames[i].end)).toString('utf8'); } catch { break; }
      tail = part + tail;
      if (tail.includes('"type":"session/title"')) {
        for (const line of tail.split('\n').reverse()) {
          try {
            const event = JSON.parse(line);
            if (event.type === 'session/title' && typeof event.data?.title === 'string') return event.data.title;
          } catch { /* partial tail line */ }
        }
      }
      if (tail.length > 2 * 1024 * 1024) break;
    }
    return null;
  } catch { return null; }
}

/** The newest session log for one session id, walking the store fresh: a
 *  session created a moment ago must not hide behind the two-second memo. */
const findSessionFile = async (home, name) => (await walkSessionDirs(home)).find((f) => f.sessionDir === name) ?? null;

/** Handle the local server's `/disksessions` routes (the plugin has its own
 *  mount with live sessions alongside). Returns false when the path is not
 *  ours. */
async function handleDshSessions(req, res, sub) {
  const url = new URL(req.url ?? '/', 'http://local');
  const p = sub.replace(/\/+$/, '');
  const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); return true; };
  const text = (type, body) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); return true; };
  try {
    if (req.method === 'GET' && p === '/disksessions') return json(200, { sessions: await listDiskSessions() });
    const head = /^\/disksessions\/([^/]+?)\/head$/.exec(p);
    if (req.method === 'GET' && head !== null) {
      const name = decodeURIComponent(head[1]);
      const hit = await findSession(dshHome(), name);
      if (!hit) return json(404, { error: 'no such session on disk' });
      const bytes = Math.min(Math.max(Number(url.searchParams.get('bytes')) || 16384, 1024), 524288);
      return text('application/x-ndjson; charset=utf-8', await readZstdHead(hit.log, bytes));
    }
    const one = /^\/disksessions\/([^/]+?)(\/log)?$/.exec(p);
    if (req.method === 'GET' && one !== null) {
      const name = decodeURIComponent(one[1]);
      const hit = await findSession(dshHome(), name);
      if (!hit) return json(404, { error: 'no such session on disk' });
      if (one[2] === '/log') {
        const raw = await readFile(hit.log).catch(() => null);
        if (!raw) return json(500, { error: 'session unreadable' });
        return text('application/x-ndjson; charset=utf-8', decompressZstdToText(raw));
      }
      const head = await sessionTitleFromHead(hit.log);
      return json(200, { session: { id: head.id ?? hit.sessionDir, title: head.title, cwd: head.cwd, size: hit.size, mtime: hit.mtime } });
    }
    return false;
  } catch (e) {
    return json(500, { error: e instanceof Error ? e.message : String(e) });
  }
}

module.exports = {
  SESSION_LOG_RE,
  findSessionFiles,
  cachedHead,
  sessionTitleFromHead,
  readZstdHead,
  decompressZstdToText,
  listDiskSessions,
  findSession,
  findSessionFile,
  readLastTitle,
  handleDshSessions,
};

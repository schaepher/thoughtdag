#!/usr/bin/env node
// The local server exposes DSH's durable sessions at /api/disksessions, the
// route the atlas bridge reads when ThoughtDAG runs outside the harness.
// Two session logs on disk (the real v4 shape, concatenated zstd frames)
// must both be listed with their titles, and their heads and whole logs must
// come back decoded.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tdag-dsh-sessions-')));
const dshHome = join(tmp, '.dsh');
const logOf = (id, cwd, title, question, answer) => {
  const lines = [
    { type: 'session', version: 4, id, createdAt: 1, cwd },
    { type: 'system/message', seq: 1, time: 2, data: { message: { role: 'system', content: [{ type: 'text', text: 'You are an AI agent.' }] } } },
    { type: 'user/message', seq: 2, time: 3, data: { content: [{ type: 'text', text: question }], source: { kind: 'user' }, role: 'user', id: 'u1' } },
    { type: 'session/title', seq: 3, time: 4, data: { title } },
    { type: 'assistant/message', seq: 4, time: 5, data: { message: { role: 'assistant', content: [{ type: 'text', text: answer }] } } },
  ];
  // DSH appends independently encoded frames; the reader must walk them all.
  return Buffer.concat([
    zstdCompressSync(Buffer.from(lines.slice(0, 3).map((l) => JSON.stringify(l)).join('\n') + '\n')),
    zstdCompressSync(Buffer.from(lines.slice(3).map((l) => JSON.stringify(l)).join('\n') + '\n')),
  ]);
};
for (const [dir, id, cwd, title, answer] of [
  ['--work-alpha--', 'session-alpha', '/work/alpha', 'Alpha question', 'Alpha answer'],
  ['--work-beta--', 'session-beta', '/work/beta', 'Beta question', 'Beta answer'],
]) {
  const sessionDir = join(dshHome, 'sessions', dir, id);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), logOf(id, cwd, title, title, answer));
}

const port = await freePort();
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DSH_HOME: dshHome, THOUGHTDAG_HOME: join(tmp, 'thoughtdag') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
server.stderr.on('data', (d) => { stderr += d; });
const base = `http://127.0.0.1:${port}`;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server.mjs start timeout\n${stderr}`)), 10000);
    server.stdout.on('data', (d) => { if (String(d).includes('running on')) { clearTimeout(timer); resolve(); } });
    server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server.mjs exited with ${code}\n${stderr}`)); });
  });

  const listed = await (await fetch(`${base}/api/disksessions`)).json();
  assert.equal(listed.sessions.length, 2, JSON.stringify(listed));
  const byId = new Map(listed.sessions.map((s) => [s.id, s]));
  assert.equal(byId.get('session-alpha')?.title, 'Alpha question');
  assert.equal(byId.get('session-alpha')?.cwd, '/work/alpha');
  assert.equal(byId.get('session-beta')?.title, 'Beta question');
  assert.equal(byId.get('session-beta')?.cwd, '/work/beta');

  const head = await (await fetch(`${base}/api/disksessions/session-alpha/head?bytes=16384`)).text();
  assert.match(head, /"type":"session"/);
  assert.match(head, /Alpha question/);
  const log = await (await fetch(`${base}/api/disksessions/session-alpha/log`)).text();
  assert.match(log, /Alpha answer/);

  const live = await (await fetch(`${base}/api/sessions`)).json();
  assert.deepEqual(live, { sessions: [] });
  console.log('ok  dsh sessions: the local server lists two durable v4 sessions, decodes heads and logs, and answers the live list');
} finally {
  await new Promise((resolve) => { if (server.exitCode !== null) return resolve(); server.once('exit', resolve); server.kill('SIGTERM'); });
  rmSync(tmp, { recursive: true, force: true });
}

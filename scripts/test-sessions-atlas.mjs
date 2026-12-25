#!/usr/bin/env node
// The one-shot atlas snapshot: one call walks every enabled root (including
// DSH's durable store), detects each runner from file content, reads a 16 KB
// head first and retries 256 KB only for a file the first head cannot name,
// caches rows by root+rel+size+mtime, and invalidates just one file when the
// listener reports a change.
//
// Run: node scripts/test-sessions-atlas.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createSessionsAtlas } from '../runtime/sessions-atlas.cjs';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tdag-atlas-snapshot-')));
const roots = {
  'claude-projects': join(tmp, 'claude'),
  'codex-sessions': join(tmp, 'codex'),
  'pi-sessions': join(tmp, 'pi'),
  mixed: join(tmp, 'mixed'),
  missing: join(tmp, 'does-not-exist'),
};
for (const key of ['claude-projects', 'codex-sessions', 'pi-sessions', 'mixed']) mkdirSync(roots[key], { recursive: true });

const writeFile = (rootKey, rel, lines) => {
  const abs = join(roots[rootKey], rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};
writeFile('claude-projects', 'cc-1.jsonl', [
  { type: 'user', sessionId: 'cc-1', cwd: '/work/cc', message: { role: 'user', content: 'Claude asks' } },
  { type: 'assistant', sessionId: 'cc-1', cwd: '/work/cc', message: { role: 'assistant', content: [{ type: 'text', text: 'Claude answers' }] } },
]);
writeFile('codex-sessions', 'rollout-normal.jsonl', [
  { type: 'session_meta', payload: { id: 'cx-1', cwd: '/work/cx' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex asks' }] } },
]);
// the first codex line carries 40 KB of instructions: a 16 KB head cuts it
// mid-JSON, so only the 256 KB retry can name the file
writeFile('codex-sessions', 'rollout-big.jsonl', [
  { type: 'session_meta', payload: { id: 'cx-big', cwd: '/work/cx', base_instructions: 'x'.repeat(40000) } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Big head asks' }] } },
]);
writeFile('pi-sessions', 'pi-1.jsonl', [
  { type: 'session', version: 3, id: 'pi-1', timestamp: '2026-12-01T10:00:00.000Z', cwd: '/work/pi' },
  { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Pi asks' }] } },
]);
// one custom root holds all three formats: detection is by content, not root
writeFile('mixed', 'm-claude.jsonl', [
  { type: 'user', sessionId: 'mix-cc', cwd: '/work/mix', message: { role: 'user', content: 'mixed cc' } },
]);
writeFile('mixed', 'm-codex.jsonl', [
  { type: 'session_meta', payload: { id: 'mix-cx', cwd: '/work/mix' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'mixed cx' }] } },
]);
writeFile('mixed', 'm-pi.jsonl', [
  { type: 'session', version: 3, id: 'mix-pi', timestamp: '2026-12-01T10:00:00.000Z', cwd: '/work/mix' },
  { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'mixed pi' }] } },
]);

// DSH durable sessions: two zstd logs, one of them a subagent child with a
// parent link. They must appear in the same one-shot snapshot.
const dshHome = join(tmp, '.dsh');
const dshLog = (id, extra, title) => Buffer.concat([
  zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, id, createdAt: 1, cwd: '/work/dsh', ...extra }) + '\n')),
  zstdCompressSync(Buffer.from([
    { type: 'user/message', seq: 1, time: 2, data: { id: 'u-' + id, source: { kind: 'user' }, content: [{ type: 'text', text: title }] } },
    { type: 'session/title', seq: 2, time: 3, data: { title } },
    { type: 'assistant/message', seq: 3, time: 4, data: { turn: 1, step: 1, message: { id: 'a-' + id, content: [{ type: 'text', text: 'answer' }] } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')),
]);
for (const [dir, id, extra, title] of [
  ['--work-dsh--', 'session-dsh-root', {}, 'DSH root asks'],
  ['--work-dsh--', 'session-dsh-child', { origin: 'subagent', parentSession: 'session-dsh-root' }, 'DSH child asks'],
]) {
  mkdirSync(join(dshHome, 'sessions', dir, id), { recursive: true });
  writeFileSync(join(dshHome, 'sessions', dir, id, 'session.v4.jsonl.zstd'), dshLog(id, extra, title));
}

let active = 0, maxActive = 0;
const reads = [];
const readHead = async (rootKey, rel, bytes) => {
  active += 1;
  maxActive = Math.max(maxActive, active);
  reads.push({ rootKey, rel, bytes });
  try {
    const abs = join(roots[rootKey], rel);
    const fh = await open(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(bytes, 524288));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally { await fh.close(); }
  } catch { return ''; } finally {
    await new Promise((r) => setTimeout(r, 4));
    active -= 1;
  }
};

const atlas = createSessionsAtlas({
  roots, includeDsh: true, dshHome, concurrency: 3, debounceMs: 15,
  headBytes: 16384, retryBytes: 262144, readHead,
});

const first = await atlas.snapshot();
const byId = new Map(first.cards.map((c) => [c.sessionId, c]));
assert.equal(first.cards.length, 9, `one snapshot returns every session file: ${JSON.stringify([...byId.keys()])}`);
assert.ok(typeof first.snapshotId === 'string' && first.snapshotId.length > 0, 'the response carries a snapshot id');
assert.equal(byId.get('cc-1').runner, 'claude-code');
assert.equal(byId.get('cx-1').runner, 'codex');
assert.equal(byId.get('cx-big').runner, 'codex', 'the big-first-line codex file is named by the 256 KB retry');
assert.equal(byId.get('cx-big').title, 'Big head asks');
assert.equal(byId.get('pi-1').runner, 'pi');
assert.equal(byId.get('mix-cc').runner, 'claude-code', 'content, not the root name, decides the runner');
assert.equal(byId.get('mix-cx').runner, 'codex');
assert.equal(byId.get('mix-pi').runner, 'pi');
assert.equal(byId.get('session-dsh-root').runner, 'dsh', 'DSH durable sessions join the same snapshot');
assert.equal(byId.get('session-dsh-root').title, 'DSH root asks');
assert.equal(byId.get('session-dsh-root').cwd, '/work/dsh');
assert.equal(byId.get('session-dsh-root').rootKey, 'dsh-sessions');
assert.equal(byId.get('session-dsh-root').rel, 'session-dsh-root/session.jsonl.zstd');
assert.ok(!byId.get('session-dsh-root').subagent, 'a root DSH session is a normal card');
assert.equal(byId.get('session-dsh-child').subagent, true, 'a DSH origin=subagent file is a subagent card');
assert.equal(byId.get('session-dsh-child').parentSessionId, 'session-dsh-root');
assert.ok(maxActive <= 3, `the head reads stayed under the concurrency cap (saw ${maxActive})`);
assert.ok(maxActive > 1, 'the snapshot actually reads concurrently');
assert.ok(reads.some((r) => r.rel === 'rollout-big.jsonl' && r.bytes === 262144), 'the unreadable 16 KB head retried at 256 KB');
assert.ok(!reads.some((r) => r.rel === 'cc-1.jsonl' && r.bytes === 262144), 'a recognized 16 KB head does not retry');
console.log('ok  snapshot: all runners + DSH in one call, 16K→256K retry, bounded concurrency');

// ── cache: an unchanged snapshot re-reads nothing ──
const readsBefore = reads.length;
const second = await atlas.snapshot();
assert.equal(reads.length, readsBefore, 'unchanged files reuse the cached cards (zero head reads)');
assert.equal(second.snapshotId, first.snapshotId, 'the snapshot id is stable while nothing changed');
assert.equal(second.cards.length, first.cards.length);
console.log('ok  snapshot: unchanged files are cache hits');

// ── one file changed: only its cache row is invalidated, and the listener
//    reports it after the cool-down window ──
const events = [];
atlas.subscribe((ev) => events.push(ev));
writeFile('pi-sessions', 'pi-1.jsonl', [
  { type: 'session', version: 3, id: 'pi-1', timestamp: '2026-12-01T10:00:00.000Z', cwd: '/work/pi' },
  { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Pi asks again' }] } },
]);
atlas.notifyChanged('pi-sessions', 'pi-1.jsonl');
await new Promise((r) => setTimeout(r, 60));
assert.deepEqual(events, [{ rootKey: 'pi-sessions', rel: 'pi-1.jsonl' }], 'one file change emits one event');
const readsChanged = reads.length;
const third = await atlas.snapshot();
assert.equal(reads.length - readsChanged, 1, 'only the changed file was re-read');
assert.notEqual(third.snapshotId, first.snapshotId, 'the snapshot id moves when a card changes');
assert.equal(third.cards.find((c) => c.sessionId === 'pi-1').title, 'Pi asks again');
assert.equal(third.cards.length, 9, 'the missing root did not drop the other sessions');
console.log('ok  snapshot: a single file change invalidates only that file');

// ── the HTTP route answers the same snapshot payload ──
let status = 0, headers = {}, body = '';
const mockRes = {
  writeHead(s, h) { status = s; headers = h; },
  end(b) { body = b; },
};
const handled = await atlas.handle({ method: 'GET', url: '/sessions/atlas' }, mockRes, '/sessions/atlas');
assert.equal(handled, true);
assert.equal(status, 200);
assert.match(headers['content-type'], /application\/json/);
const overHttp = JSON.parse(body);
assert.equal(overHttp.cards.length, 9);
assert.ok(typeof overHttp.snapshotId === 'string');
console.log('ok  snapshot: the HTTP route returns the snapshot in one response');

// ── the file watcher reports a real write and invalidates only that row ──
events.length = 0;
const readsWatch = reads.length;
writeFile('pi-sessions', 'pi-1.jsonl', [
  { type: 'session', version: 3, id: 'pi-1', timestamp: '2026-12-01T10:00:00.000Z', cwd: '/work/pi' },
  { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Pi watched change' }] } },
]);
const watchDeadline = Date.now() + 8000;
while (events.length === 0 && Date.now() < watchDeadline) await new Promise((r) => setTimeout(r, 50));
assert.deepEqual(events, [{ rootKey: 'pi-sessions', rel: 'pi-1.jsonl' }], 'the watcher emitted the changed file');
const watched = await atlas.snapshot();
assert.equal(reads.length - readsWatch, 1, 'the watcher invalidated only the changed file');
assert.equal(watched.cards.find((c) => c.sessionId === 'pi-1').title, 'Pi watched change');
atlas.stopWatch();
console.log('ok  snapshot: the file watcher invalidates and reports the single changed file');

rmSync(tmp, { recursive: true, force: true });
console.log('ok');

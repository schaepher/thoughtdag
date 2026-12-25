#!/usr/bin/env node
// Discovery prefers the host's one-shot snapshot and falls back to the
// desktop bridge's per-file scan only when the batch call is absent or
// fails. Filtering of disabled roots happens before the cards reach the UI.
//
// Run: node scripts/test-atlas-discover.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

const dir = mkdtempSync(join(tmpdir(), 'td-discover-'));
const entry = join(dir, 'entry.mjs');
writeFileSync(entry, `export { scanSessions, groupByCwd, lastSnapshotId } from '${process.cwd()}/src/lib/atlas/discover.ts';`);
const out = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' } });
const { scanSessions, groupByCwd } = await import(out);

const card = (sessionId, rootKey, mtime) => ({
  runner: rootKey === 'codex-sessions' ? 'codex' : rootKey === 'pi-sessions' ? 'pi' : 'claude-code',
  rootKey, rel: `${sessionId}.jsonl`, sessionId, cwd: '/w', title: sessionId, mtime, size: 10,
});
const store = new Map();
const localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};
globalThis.localStorage = localStorage;

function bridge(overrides = {}) {
  const calls = { roots: 0, list: 0, head: 0, snapshot: 0 };
  const b = {
    roots: async () => { calls.roots++; return [{ key: 'claude-projects', path: '/c', builtin: true, exists: true }, { key: 'codex-sessions', path: '/x', builtin: true, exists: true }]; },
    list: async (key) => { calls.list++; return key === 'claude-projects' ? [{ rel: 'cc-1.jsonl', size: 10, mtime: 5 }] : []; },
    head: async () => { calls.head++; return JSON.stringify({ type: 'user', sessionId: 'cc-1', cwd: '/w', message: { role: 'user', content: 'hi' } }); },
    ...overrides,
  };
  return { b, calls };
}

// A batch snapshot is the only request the scan makes.
{
  const calls = { roots: 0, list: 0, head: 0, snapshot: 0 };
  const cards = [card('a', 'claude-projects', 1), card('b', 'codex-sessions', 3), card('c', 'pi-sessions', 2)];
  globalThis.window = { desktopSessions: {
    roots: async () => { calls.roots++; return []; },
    list: async () => { calls.list++; return []; },
    head: async () => { calls.head++; return ''; },
    snapshot: async () => { calls.snapshot++; return { snapshotId: 'snap-1', cards }; },
  } };
  const outCards = await scanSessions();
  assert.deepEqual(outCards.map((c) => c.sessionId), ['b', 'c', 'a'], 'cards are newest first');
  assert.deepEqual(calls, { roots: 0, list: 0, head: 0, snapshot: 1 }, 'the batch snapshot replaced every per-file call');
  console.log('ok  discovery: one snapshot call, no per-file roots/list/head');
}

// A disabled root is filtered out of the batch result.
{
  store.set('thoughtdag.atlas.disabledRoots', JSON.stringify(['codex-sessions']));
  globalThis.window = { desktopSessions: { snapshot: async () => ({ snapshotId: 's', cards: [card('a', 'claude-projects', 1), card('b', 'codex-sessions', 2)] }) } };
  const outCards = await scanSessions();
  assert.deepEqual(outCards.map((c) => c.sessionId), ['a'], 'a disabled root is dropped before display');
  store.delete('thoughtdag.atlas.disabledRoots');
  console.log('ok  discovery: disabled roots are filtered from the snapshot');
}

// No snapshot primitive (desktop shell): fall back to the per-file scan.
{
  const { b, calls } = bridge();
  globalThis.window = { desktopSessions: b };
  const outCards = await scanSessions();
  assert.equal(outCards.length, 1);
  assert.equal(outCards[0].sessionId, 'cc-1');
  assert.equal(calls.list, 2, 'the bridge scan listed both roots');
  assert.equal(calls.head, 1, 'the bridge scan read one head');
  console.log('ok  discovery: a bridge without snapshot falls back to per-file scan');
}

// The snapshot fails: the fallback still produces the same cards.
{
  const { b, calls } = bridge({ snapshot: async () => { throw new Error('no endpoint'); } });
  globalThis.window = { desktopSessions: b };
  const outCards = await scanSessions();
  assert.equal(outCards.length, 1);
  assert.equal(outCards[0].sessionId, 'cc-1');
  assert.equal(calls.list, 2);
  console.log('ok  discovery: a failing snapshot falls back to per-file scan');
}

// A malformed snapshot is treated as a failure, not as an empty atlas.
{
  const { b, calls } = bridge({ snapshot: async () => ({ snapshotId: 'x' }) });
  globalThis.window = { desktopSessions: b };
  const cards = await scanSessions();
  assert.equal(cards.length, 1, 'malformed snapshot fell back instead of returning empty');
  assert.equal(calls.list, 2, 'the bridge scan ran instead');
  console.log('ok  discovery: a malformed snapshot falls back');
}

// cwd grouping has the unfiled group last.
{
  const grouped = groupByCwd([
    { ...card('a', 'claude-projects', 1), cwd: null },
    { ...card('b', 'claude-projects', 2), cwd: '/w' },
  ]);
  assert.equal(grouped[0].cwd, '/w');
  assert.equal(grouped[1].cwd, null);
}

rmSync(dir, { recursive: true, force: true });
console.log('ok  discovery');

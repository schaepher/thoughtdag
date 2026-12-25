#!/usr/bin/env node
// Snapshot vs per-file discovery: request count and scan time at 100, 500
// and 1000 session files across the three file roots.
//
// Run: node scripts/bench-atlas-snapshot.mjs
import { mkdirSync, mkdtempSync, openSync, readSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createSessionsAtlas } from '../runtime/sessions-atlas.cjs';

const tmp = mkdtempSync(join(tmpdir(), 'tdag-atlas-bench-'));
const rootKeys = ['claude-projects', 'codex-sessions', 'pi-sessions'];
const roots = Object.fromEntries(rootKeys.map((k) => [k, join(tmp, k)]));
for (const k of rootKeys) mkdirSync(roots[k], { recursive: true });

const rawHead = (rootKey, rel, bytes) => {
  const fd = openSync(join(roots[rootKey], rel), 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally { closeSync(fd); }
};

const rows = [];
for (const n of [100, 500, 1000]) {
  rmSync(join(tmp, 'files'), { recursive: true, force: true });
  for (const k of rootKeys) { rmSync(roots[k], { recursive: true, force: true }); mkdirSync(roots[k], { recursive: true }); }
  for (let i = 0; i < n; i++) {
    const runner = i % 3;
    const key = rootKeys[runner];
    const id = `s-${i}`;
    const lines = runner === 0
      ? [
        { type: 'user', sessionId: id, cwd: `/work/p${i % 7}`, message: { role: 'user', content: `question ${i}` } },
        { type: 'assistant', sessionId: id, cwd: `/work/p${i % 7}`, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${i}` }] } },
      ]
      : runner === 1
        ? [
          { type: 'session_meta', payload: { id, cwd: `/work/p${i % 7}` } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `question ${i}` }] } },
        ]
        : [
          { type: 'session', version: 3, id, timestamp: '2026-12-01T10:00:00.000Z', cwd: `/work/p${i % 7}` },
          { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: `question ${i}` }] } },
        ];
    writeFileSync(join(roots[key], `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  let headReads = 0;
  const atlas = createSessionsAtlas({
    roots, includeDsh: false, concurrency: 8, debounceMs: 2000,
    readHead: (rootKey, rel, bytes) => { headReads += 1; return rawHead(rootKey, rel, bytes); },
  });
  const t0 = performance.now();
  const first = await atlas.snapshot();
  const coldMs = performance.now() - t0;
  const coldReads = headReads;
  const t1 = performance.now();
  const second = await atlas.snapshot();
  const warmMs = performance.now() - t1;
  const warmReads = headReads - coldReads;
  // Old discovery: one list per root plus one head request per file (plus a
  // retry for a few). Count only the per-file head requests + lists.
  const oldRequests = rootKeys.length + n;
  rows.push({
    files: n,
    cards: first.cards.length,
    cardsCached: second.cards.length,
    coldMs: Number(coldMs.toFixed(1)),
    warmMs: Number(warmMs.toFixed(2)),
    coldHeadReads: coldReads,
    warmHeadReads: warmReads,
    snapshotRequests: 2, // cold + warm; one request per snapshot
    oldRequests,
  });
  atlas.stopWatch();
  if (first.cards.length !== n || second.cards.length !== n) {
    console.error('card count mismatch', n, first.cards.length, second.cards.length);
    process.exit(1);
  }
  if (warmReads !== 0) {
    console.error('warm snapshot re-read heads', warmReads);
    process.exit(1);
  }
}
rmSync(tmp, { recursive: true, force: true });
console.log('files | cards | cold ms | warm ms | head reads (cold/warm) | snapshot requests vs per-file requests');
for (const r of rows) {
  console.log(`${String(r.files).padStart(5)} | ${String(r.cards).padStart(5)} | ${String(r.coldMs).padStart(7)} | ${String(r.warmMs).padStart(7)} | ${r.coldHeadReads}/${r.warmHeadReads} | ${r.snapshotRequests} vs ${r.oldRequests}`);
}

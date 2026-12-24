#!/usr/bin/env node
// Pure helpers behind handoff/handover: how many completed turns sit after the
// last handover, and the two prompts that carry the handoff skill's rules.
// Run: node scripts/test-handoff.mjs
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0, checks = 0;
const ok = (name, cond, extra = '') => { checks++; if (!cond) failures++; console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`); };
const tmp = mkdtempSync(join(tmpdir(), 'tdag-handoff-test-'));
const bundle = join(tmp, 'handoff.mjs');
await build({
  entryPoints: [join(ROOT, 'src/lib/agents/handoff.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  define: { 'import.meta.env.DEV': 'false' },
});
const { turnsSinceHandover, handoffPrompt, handoverPrompt, handoffFileName, HANDOFF_SKILL_URL } = await import(pathToFileURL(bundle).href);

const node = (id, extra = {}) => ({ id, data: { question: id, response: 'answer ' + id, ...extra } });
const edge = (source, target, data = {}) => ({ id: `${source}-${target}`, source, target, data });
const count = (parentId, nodes, edges) => turnsSinceHandover(parentId, nodes, edges);

let nodes = [node('A'), node('B'), node('C')];
let edges = [edge('A', 'B'), edge('B', 'C')];
ok('counts completed Q&A turns along the chain', count('C', nodes, edges) === 3, String(count('C', nodes, edges)));
ok('a root has no turns to count', count(undefined, nodes, edges) === 0);
ok('unanswered and failed turns do not count', count('C', [node('A'), node('B'), node('C', { response: '' })], edges) === 2 && count('C', [node('A'), node('B'), node('C', { generationFailed: true })], edges) === 2);
ok('an archived turn does not count', count('C', [node('A'), node('B'), node('C', { archived: true })], []) === 0);

nodes = [node('A'), node('B'), node('H', { stepKind: 'handover', response: 'taken over' }), node('C'), node('D')];
edges = [edge('A', 'B'), edge('B', 'H'), edge('H', 'C'), edge('C', 'D')];
ok('a handover starts a fresh count', count('D', nodes, edges) === 2, String(count('D', nodes, edges)));
ok('the handover node itself is not a turn', count('H', nodes, edges) === 0);
ok('a handoff node is not a turn', count('D', [node('A'), node('B', { stepKind: 'handoff', response: 'doc' }), node('C'), node('D')], [edge('A', 'B'), edge('B', 'C'), edge('C', 'D')]) === 3);
ok('material notes are not turns', count('B', [node('A'), node('N', { stepKind: 'note', question: 'material' }), node('B')], [edge('A', 'B'), edge('N', 'B')]) === 2);

const HANDOFF_SKILL = HANDOFF_SKILL_URL;
const hp = handoffPrompt('2026-12-25 10:00 +08:00', 'ship the release', 'selected paragraph');
for (const [needle, name] of [
  ['2026-12-25 10:00 +08:00', 'timestamp'],
  ['true then but may have moved on', 'staleness warning'],
  ['Suggested skills', 'suggested skills section'],
  ['specs, plans, ADRs, issues, commits, diffs', 'artifact de-duplication'],
  ['Redact sensitive information', 'redaction'],
  ['"ship the release"', 'next focus'],
  ['selected paragraph', 'branch passage'],
  ['OS temporary directory', 'temp file save'],
  ['Output only the complete handoff document', 'output restriction'],
  [HANDOFF_SKILL, 'skill reference'],
]) ok(`handoff prompt carries ${name}`, hp.includes(needle), needle);

const hp2 = handoverPrompt('2026-12-25 10:05 +08:00', '# Handoff\n\nClaim may be stale.', '/tmp/thoughtdag-handoffs/h.md');
ok('handover prompt includes the document', hp2.includes('# Handoff') && hp2.includes('Claim may be stale.'));
ok('handover prompt includes the saved path', hp2.includes('/tmp/thoughtdag-handoffs/h.md'));
ok('handover prompt tells the new agent to verify current state', hp2.includes('verify any current state'));
ok('handover prompt waits for the user request', hp2.includes('Do not start the work yet'));
ok('file names stay inside a safe markdown name', /^thoughtdag-handoff-\d+-[A-Za-z0-9_-]+\.md$/.test(handoffFileName('node/../x', 123)) && !handoffFileName('node/../x', 123).includes('/'));

// The host writes the final answer verbatim inside its own temp directory.
const require = createRequire(import.meta.url);
const ops = require('../runtime/agents/ops.cjs');
const saved = await ops.writeHandoff('../../escape', 'the handoff text');
ok('the host writes into the temp handoff directory', typeof saved.path === 'string' && saved.path.startsWith(join(tmpdir(), 'thoughtdag-handoffs') + '/'), saved.path);
ok('the saved bytes are the document', readFileSync(saved.path, 'utf8') === 'the handoff text');
ok('a traversal-shaped name stays inside that directory', dirname(saved.path) === join(tmpdir(), 'thoughtdag-handoffs') && saved.path.endsWith('.md'));
if (saved.path) rmSync(saved.path, { force: true });

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);

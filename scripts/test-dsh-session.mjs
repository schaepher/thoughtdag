#!/usr/bin/env node
// DSH in the agent lane, checked on the canvas side without a real model:
//   1. the picker only asks runtimes the host says it mounts, and names DSH
//      models under the dsh/ prefix
//   2. a question off the tail of a DSH session continues it by session id;
//      off an earlier turn (no native fork in ACP) it starts a fresh session
//      instead of leaking the later DSH turns; a page-generated turn still
//      continues its own session
//   3. adoption reads a DSH session through the local harness bridge's
//      synthetic <id>/session.jsonl.zstd path when the log is not under its root
//
// Run: node scripts/test-dsh-session.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0, checks = 0;
const ok = (name, cond, extra = '') => { checks++; if (!cond) failures++; console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`); };
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tdag-dsh-session-')));

const STUBS = {
  store: 'export const useStore = { getState: () => globalThis.__canvas ?? { nodes: [], edges: [] }, setState: (fn) => { const st = globalThis.__canvas ?? { nodes: [], edges: [] }; globalThis.__canvas = { ...st, ...(typeof fn === "function" ? fn(st) : fn) }; } };',
  projects: 'export const useProjects = { getState: () => globalThis.__projects ?? { activeId: null, projects: [] } };',
  'ui-store': 'export const useUiStore = { getState: () => ({}) };',
  'dsh-bridge': 'export const currentDshSession = () => null;',
  adapters: 'export const anyRunnerSessionConversation = async () => globalThis.__conv ?? null;',
  'attachment-vault': 'export const loadAttachmentContent = async () => "";',
};
const bundle = join(tmp, 'runtime.mjs');
await build({
  entryPoints: [join(ROOT, 'src/lib/agents/agent-runtime.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  define: { 'import.meta.env.DEV': 'false' },
  plugins: [{ name: 'stubs', setup(b) {
    b.onResolve({ filter: /^\.\.?\/.*(store|projects|ui-store|dsh-bridge|adapters|attachment-vault)$/ }, (a) => ({ path: a.path.split('/').pop(), namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
  } }],
});
const { agentCatalog, agentOutbound, adoptAgentTurn } = await import(pathToFileURL(bundle).href);

const CWD = '/work/project';
const S = 'session-11111111-1111-4111-8111-111111111111';

// ── 1. the picker asks only the runtimes the host mounts ──
const asked = [];
globalThis.window = {
  desktopAgents: {
    available: async () => ({ pi: '/bin/pi' }),
    models: async (runtime) => {
      asked.push(runtime);
      if (runtime === 'pi') return { installed: true, models: [{ provider: 'pi', id: 'p1', name: 'Pi one', vision: false }], default: null };
      return { installed: false, models: [], default: null };
    },
  },
};
let catalog = await agentCatalog();
ok('only mounted runtimes are asked', asked.join(',') === 'pi', asked.join(','));
ok('an absent runtime contributes no models', catalog.models.length === 1 && catalog.models[0].id === 'pi/pi/p1', JSON.stringify(catalog));
globalThis.window.desktopAgents = {
  available: async () => ({ pi: null, codex: null, 'claude-code': null, dsh: '/bin/dsh' }),
  models: async (runtime) => ({
    installed: true,
    models: runtime === 'dsh'
      ? [{ provider: 'lm', id: 'qwen3', name: 'qwen3', vision: false, efforts: ['low', 'high'], defaultEffort: 'high' }]
      : [],
    default: null,
  }),
};
asked.length = 0;
catalog = await agentCatalog();
const dshModel = catalog.models.find((m) => m.id === 'dsh/lm/qwen3');
ok('a DSH model is a dsh/ agent entry', !!dshModel && dshModel.provider === '__agent__' && dshModel.name === 'DeepSeek Harness · qwen3', JSON.stringify(catalog.models));
ok('DSH status is reported', catalog.runtimes.dsh?.installed === true, JSON.stringify(catalog.runtimes));

// ── 2. the route ──
const WS = '/td/workspaces/p1';
const turn = (id, items, extra = {}) => ({ id, data: { question: id, response: id, importSource: { runner: 'dsh', sessionId: S, itemIds: items, cwd: CWD }, ...extra } });
const edge = (source, target) => ({ id: `${source}-${target}`, source, target });
function canvas({ extraNodes = [], extraEdges = [], ledger = true, sessionFile } = {}) {
  const nodes = [turn('A', ['a-u', 'a-1']), turn('B', ['b-u', 'b-1']), turn('C', ['c-u', 'c-1']), turn('D', ['d-u', 'd-1']), { id: 'N', data: { question: 'new', response: '' } }, ...extraNodes];
  const edges = [edge('A', 'B'), edge('B', 'C'), edge('C', 'D'), ...extraEdges];
  globalThis.__canvas = { nodes, edges };
  const ss = { sessionId: S, runner: 'dsh', importedCount: 4, tailNodeId: 'D', chapters: [] };
  globalThis.__projects = { activeId: 'p1', projects: [{ id: 'p1', ...(ledger ? { sourceSession: ss } : {}) }] };
  globalThis.window = {
    desktopAgents: { workspace: async () => WS },
    desktopSessions: {
      roots: async () => [{ key: 'dsh-sessions', path: '~/.dsh/sessions' }],
      list: async () => sessionFile ? [{ rel: `${sessionFile}/session.jsonl.zstd` }] : [],
    },
  };
}
const askedAt = async (parents, opts = {}) => {
  canvas({ ...opts, extraEdges: [...(opts.extraEdges ?? []), ...parents.map((p) => edge(p, 'N'))] });
  return agentOutbound('dsh/lm/qwen3', 'N');
};
let r = await askedAt(['D']);
ok('off the tail: continues the DSH session by id', r?.continue === true && r.sessionId === S && !r.sessionPath && !r.forkEntryId && r.cwd === CWD, JSON.stringify(r));
r = await askedAt(['B']);
ok('off an earlier turn: forks the DSH session at that turn', r?.continue === true && r.sessionId === S && r.forkEntryId === 'b-1' && !r.sessionPath && r.cwd === CWD, JSON.stringify(r));
r = await askedAt(['D'], { ledger: false });
ok('without a ledger a tail is not guessed', !!r && !r.sessionId && !r.sessionPath, JSON.stringify(r));
const own = { id: 'P', data: { question: 'p', response: 'p', agentSession: { runtime: 'dsh', sessionId: S, sessionFile: null, cwd: CWD, continued: true }, importSource: { runner: 'dsh', sessionId: S, itemIds: ['u'], cwd: CWD } } };
r = await askedAt(['P'], { ledger: false, extraNodes: [own] });
ok('a page-generated DSH turn continues its own session', r?.continue === true && r.sessionId === S && !r.sessionPath, JSON.stringify(r));
r = await agentOutbound('claude/claude-code/opus', 'N');
ok('another runtime is unaffected', r?.sessionPath === undefined && r?.sessionId === undefined, JSON.stringify(r));

// ── handoff / handover routes ──
globalThis.__canvas = {
  nodes: [
    { id: 'P', data: { question: 'p', response: 'p', agentSession: { runtime: 'dsh', sessionId: S, sessionFile: null, cwd: CWD, continued: true } } },
    { id: 'HO', data: { question: 'handover', response: '', stepKind: 'handover' } },
  ],
  edges: [{ id: 'P-HO', source: 'P', target: 'HO' }],
};
globalThis.__projects = { activeId: 'p1', projects: [{ id: 'p1' }] };
globalThis.window = { desktopAgents: { workspace: async () => WS } };
r = await agentOutbound('dsh/lm/qwen3', 'HO');
ok('a handover starts a fresh DSH session in the parent cwd', !!r && r.cwd === CWD && !r.sessionId && !r.sessionPath && !r.continue, JSON.stringify(r));

const NEW_S = 'session-22222222-2222-4222-8222-222222222222';
r = await askedAt(['H'], {
  ledger: false,
  extraNodes: [{
    id: 'H', data: { question: 'handover', response: 'ready', stepKind: 'handover', agentSession: { runtime: 'dsh', sessionId: NEW_S, sessionFile: null, cwd: CWD, continued: true } },
    importSource: { runner: 'dsh', sessionId: NEW_S, itemIds: ['u'], cwd: CWD },
  }],
});
ok('the request after a handover continues the new DSH session', r?.continue === true && r.sessionId === NEW_S && !r.forkEntryId, JSON.stringify(r));

// ── 3. adoption through the local harness bridge ──
let readRel = null;
globalThis.__canvas = {
  nodes: [{ id: 'N', data: { question: 'q', response: 'old' } }],
  edges: [],
};
globalThis.__projects = { activeId: null, projects: [] };
globalThis.window = {
  desktopSessions: {
    roots: async () => [{ key: 'dsh-sessions', path: '~/.dsh/sessions' }],
    read: async (rootKey, rel) => { readRel = rootKey + '|' + rel; return '{}\n'; },
  },
};
globalThis.__conv = {
  sessionId: S,
  build: () => ({
    nodes: [{
      id: 'T',
      data: {
        question: 'q', response: 'a', processText: 'checking', attachments: [], reasoningTokens: [],
        importSource: { runner: 'dsh', sessionId: S, itemIds: ['u'], cwd: CWD },
        source: { question: 'q', response: 'a' },
      },
    }],
  }),
};
const adopted = await adoptAgentTurn('N', {
  runtime: 'dsh', sessionId: S, sessionFile: `/home/me/.dsh/sessions/--work-project--/${S}/session.v4.jsonl.zstd`, cwd: CWD,
}, 'q');
ok('adoption reads through the bridge by session id', adopted === true && readRel === `dsh-sessions|${S}/session.jsonl.zstd`, String(readRel));
ok('the node carries the DSH provenance', globalThis.__canvas.nodes[0].data.importSource?.runner === 'dsh', JSON.stringify(globalThis.__canvas.nodes[0].data.importSource));
ok('the node keeps the process narration from the adopted turn', globalThis.__canvas.nodes[0].data.processText === 'checking', JSON.stringify(globalThis.__canvas.nodes[0].data.processText));

// A handoff node is labelled in the canvas, but its adopted turn carries the
// full handoff prompt. Adoption must stamp provenance without replacing the
// label (and must not make the live mirror treat it as an unmatched turn).
const HANDOFF_PROMPT = 'Write a handoff document so a fresh agent session can take over this work. ' + 'x'.repeat(300);
globalThis.__canvas = {
  nodes: [{ id: 'H', data: { question: 'Handoff', response: 'the document', stepKind: 'handoff' } }],
  edges: [],
};
globalThis.__projects = { activeId: null, projects: [] };
globalThis.__conv = {
  sessionId: S,
  build: () => ({
    nodes: [{
      id: 'T',
      data: {
        question: HANDOFF_PROMPT, response: 'the document', attachments: [], reasoningTokens: [],
        importSource: { runner: 'dsh', sessionId: S, itemIds: ['h-u'], cwd: CWD },
        source: { question: HANDOFF_PROMPT, response: 'the document' },
      },
    }],
  }),
};
const adoptedHandoff = await adoptAgentTurn('H', {
  runtime: 'dsh', sessionId: S, sessionFile: `/home/me/.dsh/sessions/--work-project--/${S}/session.v4.jsonl.zstd`, cwd: CWD,
}, HANDOFF_PROMPT);
ok('a handoff turn keeps its label and gains provenance',
  adoptedHandoff === true && globalThis.__canvas.nodes[0].data.question === 'Handoff'
  && globalThis.__canvas.nodes[0].data.importSource?.itemIds?.[0] === 'h-u',
  JSON.stringify({ q: globalThis.__canvas.nodes[0].data.question, src: globalThis.__canvas.nodes[0].data.importSource }));

assertCleanup();
function assertCleanup() {
  rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${checks - failures}/${checks} passed`);
  if (failures) process.exit(1);
}

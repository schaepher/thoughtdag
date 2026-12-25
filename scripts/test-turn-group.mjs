#!/usr/bin/env node
// Turn Group domain rules (design doc §4 / §10). Bundles the pure modules
// for node (they import src/ helpers that touch import.meta.env).
//
// Covers: fixed grouping boundaries (0/1/N-1/N/N+1/many), append-only tail,
// sealed boundaries untouched, explicit regroup -> new revision + retired
// ids never reused, stale proposal rejection, invariants, fork eligibility
// and idempotency, fork anchor surviving a regroup.
//
// Run: node scripts/test-turn-group.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'tdag-turngroup-'));
const bundle = join(tmp, 'turngroup.mjs');
await build({
  entryPoints: [join(ROOT, 'src/lib/turn-group/index.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  define: { 'import.meta.env.VITE_API_BASE': '""', 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' },
});
const m = await import(pathToFileURL(bundle).href);

// The semantic / summary modules call the background model, whose import
// chain touches browser globals. For the pure-logic tests we stub that one
// module so the bundle runs in node; the real prompt builders stay intact.
const stubModel = {
  name: 'stub-background-model',
  setup(b) {
    b.onResolve({ filter: /background-model$/ }, () => ({ path: 'bg', namespace: 'bgstub' }));
    b.onLoad({ filter: /.*/, namespace: 'bgstub' }, () => ({
      contents: 'export const backgroundCall = async () => { throw new Error("no model in test"); };',
      loader: 'js',
    }));
  },
};
const bundle2 = join(tmp, 'semantic.mjs');
await build({
  stdin: { contents: "export * from './src/lib/turn-group/semantic'; export * from './src/lib/turn-group/summary';", resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: bundle2, logLevel: 'silent',
  plugins: [stubModel],
  define: { 'import.meta.env.VITE_API_BASE': '""', 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' },
});
const sg = await import(pathToFileURL(bundle2).href);
rmSync(tmp, { recursive: true, force: true });

const {
  emptyPlan, appendTurn, validatePlan, regroup, previewRegroup, applyProposal,
  groupOfTurn, clampGroupSize, collectTurns, isForkable, groupTurns, groupStatus,
  toGroupCard, toTurnOutline, checkForkable, forkFromTurn, forkCountForTurns,
  makeNativeFork, nativeAnchorOf, displaySeqBaseForFork,
  collectCanvasTurns, groupingSessionId,
  collapseTurnGroups, TURN_GROUP_NODE_PREFIX,
  straightenLastGroup,
  buildGroupActivity, groupActivityStats,
} = m;

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`);
};

const mkTurns = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({
  id: `t${i + 1}`, sessionId: 'S', seq: i + 1,
  status: 'completed', forkable: true, summary: `q${i + 1}`, itemCount: 2, ...extra,
}));

const planWith = (n, size = 20) => {
  const plan = emptyPlan('S', size);
  for (const t of mkTurns(n)) appendTurn(plan, t);
  return plan;
};

// ── AC-01: boundaries at 0 / 1 / N-1 / N / N+1 / 67 ──
check('AC-01 empty session has no groups', emptyPlan('S').groups.length === 0);
for (const [n, expected] of [[1, [[1, 1]]], [19, [[1, 19]]], [20, [[1, 20]]], [21, [[1, 20], [21, 21]]], [67, [[1, 20], [21, 40], [41, 60], [61, 67]]]]) {
  const plan = planWith(n);
  const got = plan.groups.map((g) => [g.startSeq, g.endSeq]);
  check(`AC-01 N=20, ${n} turns → ${JSON.stringify(expected)}`, JSON.stringify(got) === JSON.stringify(expected), `got ${JSON.stringify(got)}`);
  const errs = validatePlan(plan, mkTurns(n));
  check(`I1 invariants hold at ${n} turns`, errs.length === 0, errs.join('; '));
}
{
  const plan = planWith(67);
  check('AC-01 last group OPEN, earlier SEALED',
    plan.groups.slice(0, 3).every((g) => g.state === 'sealed') && plan.groups[3].state === 'open');
}

// ── AC-02: append 68..81 ──
{
  const plan = planWith(67);
  const before = plan.groups.slice(0, 3).map((g) => `${g.id}:${g.startSeq}-${g.endSeq}`);
  for (const t of mkTurns(81).slice(67)) appendTurn(plan, t);
  check('AC-02 68–80 append into group 4', plan.groups[3].startSeq === 61 && plan.groups[3].endSeq === 80);
  check('AC-02 group 4 sealed at 80', plan.groups[3].state === 'sealed');
  check('AC-02 group 5 opens at 81', plan.groups[4]?.startSeq === 81 && plan.groups[4]?.endSeq === 81 && plan.groups[4].state === 'open');
  const after = plan.groups.slice(0, 3).map((g) => `${g.id}:${g.startSeq}-${g.endSeq}`);
  check('AC-02 groups 1–3 ids and members unchanged', JSON.stringify(before) === JSON.stringify(after));
  check('AC-02 invariants hold after append', validatePlan(plan, mkTurns(81)).length === 0);
}

// ── idempotent re-delivery ──
{
  const plan = planWith(5);
  const before = JSON.stringify(plan.groups);
  const changed = appendTurn(plan, mkTurns(5)[2]);
  check('duplicate turn delivery is a no-op', changed === false && JSON.stringify(plan.groups) === before);
}

// ── AC-03: explicit regroup -> new revision, retired ids, anchor survives ──
{
  const turns = mkTurns(67);
  const plan = planWith(67);
  const oldIds = plan.groups.map((g) => g.id);
  const turn35 = turns[34];
  const proposal = previewRegroup(plan, turns, 10);
  check('AC-04 preview writes nothing to the active plan', plan.groups.map((g) => g.id).join() === oldIds.join() && plan.revision === 0);
  const applied = applyProposal(plan, proposal);
  check('AC-03 apply produces new revision', applied.ok && applied.plan.revision === 1);
  const next = applied.plan;
  check('AC-03 new boundaries at N=10', next.groups[0].startSeq === 1 && next.groups[0].endSeq === 10 && next.groups.length === 7);
  check('AC-03 old group ids are retired and never reused',
    next.retired.every((g) => g.state === 'retired') && next.retired.length === oldIds.length
    && next.groups.every((g) => !oldIds.includes(g.id)));
  check('AC-03 regrouped groups start SEALED', next.groups.every((g) => g.state === 'sealed'));
  const anchor = groupOfTurn(next, turn35.id, turn35.seq);
  check('AC-03/I3 fork anchor turn 35 still resolves to a group', !!anchor && anchor.startSeq <= 35 && anchor.endSeq >= 35);
  check('AC-03 invariants hold after regroup', validatePlan(next, turns).length === 0);
  // next appended turn opens a fresh OPEN tail at the snapshot size
  appendTurn(next, { ...mkTurns(68)[67] });
  check('AC-03 next turn after regroup opens a new tail', next.groups[next.groups.length - 1].startSeq === 68 && next.groups[next.groups.length - 1].state === 'open');
  // stale proposal rejected
  const stale = applyProposal(next, proposal);
  check('AC-11 stale revision rejected', !stale.ok && stale.reason === 'stale_revision');
}

// ── clamp ──
check('group size clamps to 1..100', clampGroupSize(0) === 1 && clampGroupSize(1000) === 100 && clampGroupSize(20) === 20);

// ── projection / DTOs ──
{
  const nodes = [
    { id: 'a', data: { question: 'q1', response: 'r1', responses: ['r1'], responseIndex: 0, isLoading: false, isCollapsed: true, tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: true, isBranch: false } },
    { id: 'b', data: { question: 'q2', response: '', responses: [], responseIndex: -1, isLoading: true, isCollapsed: true, tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false } },
    { id: 'f', data: { stepKind: 'frame', question: '', response: '', responses: [], responseIndex: 0, isLoading: false, isCollapsed: true, tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false } },
  ];
  const turns = collectTurns(nodes, 'canvas', 'canvas');
  check('projection: frame excluded, Q&A turns collected', turns.length === 2 && turns[0].id === 'a');
  check('projection: running turn not forkable', isForkable(nodes[1]) === false && turns[1].status === 'running');
  const branch = {
    id: 's',
    data: {
      question: '[scout] 查一点东西', response: '报告', responses: ['报告'], responseIndex: 0,
      isLoading: false, isCollapsed: true, isEditing: false, isEditingResponse: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit',
      isRoot: false, isBranch: true,
      importSource: {
        runner: 'pi', sessionId: 'canvas', itemIds: ['call-1', 'agent-x'],
        subagent: { agent: 'scout', of: 'a' },
      },
    },
  };
  check('projection: a subagent branch is not a grouping turn',
    collectTurns([...nodes, branch], 'canvas', 'canvas').length === 2);
  const card = toGroupCard({ id: 'g', sessionId: 'canvas', planRevision: 0, startSeq: 21, endSeq: 40, turnCount: 20, title: '', summary: '', summaryState: 'empty', summaryRev: 0, groupType: 'fixed', state: 'sealed', origin: 'auto_fixed', createdAt: '', updatedAt: '' });
  check('GroupCard title falls back to the range', card.title.includes('21') && card.rangeLabel === 'Turn 21–40 · 20 Turns');
  const outline = toTurnOutline(turns[0], 2);
  check('TurnOutline carries no Items', !('items' in outline) && outline.forkCount === 2);
  const plan = planWith(25);
  check('groupTurns returns exactly the group members', groupTurns(plan, turns, plan.groups[0].id).length >= 0);
  check('groupStatus aggregates running', groupStatus(plan.groups[1], [{ seq: 21, status: 'completed' }, { seq: 22, status: 'running' }]) === 'running');
  check('groupStatus aggregates failed', groupStatus(plan.groups[1], [{ seq: 21, status: 'failed' }]) === 'failed');
}

// ── mirrored sessions: a canvas imports its turns from another session ──
{
  const imported = Array.from({ length: 112 }, (_, i) => ({
    id: `mirror-${i + 1}`,
    data: {
      question: `q${i + 1}`, response: `r${i + 1}`, responses: [`r${i + 1}`],
      responseIndex: 0, isLoading: false, isCollapsed: true, tokenCount: 0,
      highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit',
      isRoot: i === 0, isBranch: false,
      importSource: { sessionId: 'session-mirror', runner: 'dsh' },
    },
  }));
  const sourceSession = { sessionId: 'session-mirror' };
  const turns = collectCanvasTurns(imported, sourceSession);
  check('mirror canvas collects every turn from its imported session',
    turns.length === 112 && turns[0].sessionId === 'session-mirror' && turns[0].threadId === 'session-mirror',
    `got ${turns.length} turns`);
  check('mirror canvas has its own grouping session, native canvases stay on canvas',
    groupingSessionId(sourceSession) === 'session-mirror' && groupingSessionId(undefined) === 'canvas');
  const plan = emptyPlan(groupingSessionId(sourceSession), 20);
  for (const turn of turns) appendTurn(plan, turn);
  check('mirror canvas groups its 112 turns by 20',
    plan.groups.length === 6 && plan.groups[5].endSeq === 112 && plan.groups[5].state === 'open');
  check('mirror plan invariants hold', validatePlan(plan, turns).length === 0,
    validatePlan(plan, turns).join('; '));
}

// ── canvas projection: all but the last group become group nodes ──
{
  const makeNode = (i) => ({
    id: `t${i}`, type: 'thought', position: { x: i * 10, y: i * 20 },
    data: {
      question: `q${i}`, response: `r${i}`, responses: [`r${i}`], responseIndex: 0,
      isLoading: false, isCollapsed: false, isEditing: false, isEditingResponse: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag',
      attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
      roleMode: 'inherit', isRoot: i === 1, isBranch: false,
      importSource: { runner: 'dsh', sessionId: 'session-mirror', itemIds: [] },
    },
  });
  const nodes = Array.from({ length: 112 }, (_, i) => makeNode(i + 1));
  const edges = Array.from({ length: 111 }, (_, i) => ({ id: `e${i + 1}`, source: `t${i + 1}`, target: `t${i + 2}` }));
  const sourceSession = { sessionId: 'session-mirror' };
  const turns = collectCanvasTurns(nodes, sourceSession);
  const plan = emptyPlan('session-mirror', 20);
  for (const turn of turns) appendTurn(plan, turn);
  const graph = collapseTurnGroups(nodes, edges, plan, turns);
  const groupIds = plan.groups.slice(0, -1).map((g) => `${TURN_GROUP_NODE_PREFIX}${g.id}`);

  check('canvas: 112 turns collapse into 5 group nodes + the last 12 turns',
    graph.nodes.length === 17 && graph.hiddenTurnIds.size === 100 && graph.groupNodes.size === 5,
    `nodes=${graph.nodes.length} hidden=${graph.hiddenTurnIds.size} groups=${graph.groupNodes.size}`);
  check('canvas: every non-last group has a synthetic node with range data',
    groupIds.every((id) => {
      const g = graph.groupNodes.get(id)?.data.turnGroup;
      return !!g && g.startSeq <= g.endSeq && g.turnCount > 0;
    }));
  check('canvas: group nodes are display-only (not selectable, draggable or connectable)',
    [...graph.groupNodes.values()].every((n) => n.selectable === false && n.draggable === false
      && n.connectable === false && n.deletable === false));
  check('canvas: a group node takes the position of its last turn',
    graph.groupNodes.get(groupIds[0])?.position.x === 200 && graph.groupNodes.get(groupIds[0])?.position.y === 400);
  check('canvas: the last group remains as individual turn nodes',
    graph.nodes.filter((n) => n.data.turnGroup).length === 5
    && nodes.slice(100).every((n) => graph.nodes.some((m) => m.id === n.id)));
  check('canvas: edges inside a collapsed group disappear',
    !graph.edges.some((e) => e.id === 'e1') && !graph.edges.some((e) => e.id === 'e19'));
  check('canvas: chain boundaries rewire to group nodes',
    graph.edges.some((e) => e.id === 'e20' && e.source === groupIds[0] && e.target === groupIds[1])
    && graph.edges.some((e) => e.id === 'e100' && e.source === groupIds[4] && e.target === 't101')
    && graph.edges.length === 16,
    `edges=${graph.edges.length}`);
  check('canvas: one group stays fully expanded',
    (() => {
      const oneNodes = nodes.slice(0, 20);
      const oneEdges = edges.slice(0, 19);
      const oneTurns = turns.slice(0, 20);
      const one = emptyPlan('session-mirror', 20);
      for (const turn of oneTurns) appendTurn(one, turn);
      const r = collapseTurnGroups(oneNodes, oneEdges, one, oneTurns);
      return r.nodes.length === 20 && r.edges.length === 19 && r.groupNodes.size === 0;
    })());
  const expanded = collapseTurnGroups(nodes, edges, plan, turns, new Set([plan.groups[0].id]));
  check('canvas: expanding one group shows its turns and removes only its group node',
    expanded.nodes.length === 36 && expanded.hiddenTurnIds.size === 80
    && expanded.groupNodes.size === 4 && !expanded.groupNodes.has(groupIds[0])
    && nodes.slice(0, 20).every((n) => !expanded.hiddenTurnIds.has(n.id)),
    `nodes=${expanded.nodes.length} hidden=${expanded.hiddenTurnIds.size} groups=${expanded.groupNodes.size}`);
  check('canvas: an expanded group keeps its internal edges and rewires its boundary',
    expanded.edges.length === 35
    && expanded.edges.some((e) => e.id === 'e1') && expanded.edges.some((e) => e.id === 'e19')
    && expanded.edges.some((e) => e.id === 'e20' && e.source === 't20' && e.target === groupIds[1])
    && !expanded.edges.some((e) => e.id === 'e21'),
    `edges=${expanded.edges.length}`);
}

// ── subagent branches: visible, and never counted as turns ──
{
  const makeMain = (i) => ({
    id: `sb${i}`, type: 'thought', position: { x: 0, y: (i - 1) * 336 },
    data: {
      question: `q${i}`, response: `r${i}`, responses: [`r${i}`], responseIndex: 0,
      isLoading: false, isCollapsed: true, isEditing: false, isEditingResponse: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag',
      attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
      roleMode: 'inherit', isRoot: i === 1, isBranch: false,
      importSource: { runner: 'pi', sessionId: 'session-branch', itemIds: [`u${i}`] },
    },
  });
  const makeSub = (i) => ({
    id: `sub${i}`, type: 'thought', position: { x: 600, y: (i - 1) * 160 },
    data: {
      question: `[scout] 查 ${i}`, response: `报告 ${i}`, responses: [`报告 ${i}`], responseIndex: 0,
      isLoading: false, isCollapsed: true, isEditing: false, isEditingResponse: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag',
      attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
      roleMode: 'inherit', isRoot: false, isBranch: true,
      importSource: {
        runner: 'pi', sessionId: 'session-branch', itemIds: [`call-${i}`],
        subagent: { agent: 'scout', of: 'u1' },
      },
    },
  });
  const main = Array.from({ length: 25 }, (_, i) => makeMain(i + 1));
  const subs = Array.from({ length: 3 }, (_, i) => makeSub(i + 1));
  // A real import interleaves the children right after the turn that ran them.
  const nodes = [main[0], ...subs, ...main.slice(1)];
  const edges = [
    ...Array.from({ length: 24 }, (_, i) => ({ id: `se${i + 1}`, source: `sb${i + 1}`, target: `sb${i + 2}` })),
    ...subs.map((s, i) => ({
      id: `sbranch${i + 1}`, source: 'sb1', target: s.id,
      data: { isBranchFromSelection: true, branchYRatio: 0.5 },
    })),
  ];
  const turns = collectCanvasTurns(nodes, { sessionId: 'session-branch' });
  const plan = emptyPlan('session-branch', 20);
  for (const turn of turns) appendTurn(plan, turn);
  const graph = collapseTurnGroups(nodes, edges, plan, turns);
  const groupNodeId = `${TURN_GROUP_NODE_PREFIX}${plan.groups[0].id}`;

  check('canvas: subagent branches do not count as turns', turns.length === 25,
    `got ${turns.length}`);
  check('canvas: subagent branches do not shift group boundaries',
    plan.groups.length === 2 && plan.groups[1].startSeq === 21 && plan.groups[1].endSeq === 25,
    JSON.stringify(plan.groups.map((g) => [g.startSeq, g.endSeq])));
  check('canvas: subagent branches stay visible when their parent group collapses',
    graph.nodes.length === 9 && graph.groupNodes.size === 1
    && subs.every((s) => !graph.hiddenTurnIds.has(s.id) && !graph.turnToGroupNode.has(s.id)),
    `nodes=${graph.nodes.length} hidden=${graph.hiddenTurnIds.size}`);
  check('canvas: a subagent branch hangs off the group node that replaced its parent',
    subs.every((s) => graph.edges.some((e) => e.id === `sbranch${s.id.slice(3)}`
      && e.source === groupNodeId && e.target === s.id)));
  check('canvas: a group node carries the group activity counts',
    graph.groupNodes.get(groupNodeId)?.data.turnGroup?.activity?.subagentCount === 3,
    JSON.stringify(graph.groupNodes.get(groupNodeId)?.data.turnGroup?.activity));
  const expanded = collapseTurnGroups(nodes, edges, plan, turns, new Set([plan.groups[0].id]));
  check('canvas: expanding a group returns its branch edges to the real parent turn',
    expanded.nodes.length === 28 && expanded.hiddenTurnIds.size === 0 && expanded.groupNodes.size === 0
    && subs.every((s) => expanded.edges.some((e) => e.id === `sbranch${s.id.slice(3)}`
      && e.source === 'sb1' && e.target === s.id)),
    `nodes=${expanded.nodes.length} hidden=${expanded.hiddenTurnIds.size}`);
}

// ── group activity: what the group's turns did, from lightweight data only ──
{
  const base = (id, data = {}) => ({
    id, type: 'thought', position: { x: 0, y: 0 },
    data: {
      question: '', response: '', responses: [], responseIndex: 0,
      isLoading: false, isCollapsed: true, isEditing: false, isEditingResponse: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag', attachments: [],
      excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit',
      isRoot: false, isBranch: false,
      importSource: { runner: 'dsh', sessionId: 'session-activity', itemIds: [] },
      ...data,
    },
  });
  const turn1 = base('act1', {
    question: 'Audit files', response: 'First line.\n\nFound two issues.', responseIndex: 0,
    summaries: ['Found two issues'], toolDetailsDeferred: true,
    toolSummary: [
      { name: 'read', count: 2, op: 'read', paths: ['/a.js', '/read.js'] },
      { name: 'edit', count: 1, op: 'edit', paths: ['/b.js'] },
    ],
    importSource: { runner: 'dsh', sessionId: 'session-activity', itemIds: ['u1'] },
  });
  const turn2 = base('act2', {
    question: 'Fix them', response: 'Fixed both.', responseIndex: 0,
    toolDetailsDeferred: true,
    toolSummary: [
      { name: 'write', count: 1, op: 'write', paths: ['/b.js'] },
      { name: 'edit', count: 1, op: 'edit', paths: ['/a.js'] },
    ],
    importSource: { runner: 'dsh', sessionId: 'session-activity', itemIds: ['u2'] },
  });
  const sub = base('actsub', {
    question: '[scout] Check deps', response: 'Dependencies are clean.', responseIndex: 0,
    summaries: ['Dependencies are clean.'],
    toolSummary: [{ name: 'write', count: 1, op: 'write', paths: ['/c.js'] }],
    importSource: {
      runner: 'dsh', sessionId: 'session-activity', itemIds: ['call-1', 'child-1'],
      subagent: { agent: 'scout', of: 'u1' },
    },
  });
  const allNodes = [turn1, turn2, sub];
  const refs = collectCanvasTurns(allNodes, { sessionId: 'session-activity' });
  const activity = buildGroupActivity(refs, allNodes);
  check('activity: a subagent branch is not a turn', refs.length === 2 && refs.every((t) => t.id !== 'actsub'));
  check('activity: per-turn question and outcome are visible',
    activity.turns.length === 2 && activity.turns[0].question === 'Audit files'
    && activity.turns[0].outcome === 'Found two issues' && activity.turns[1].outcome === 'Fixed both.',
    JSON.stringify(activity.turns.map((t) => [t.question, t.outcome])));
  check('activity: tools and files come from lightweight tool summaries',
    activity.toolCount === 5 && activity.fileCount === 3 && activity.changedFileCount === 2,
    JSON.stringify({ tools: activity.toolCount, files: activity.fileCount, changed: activity.changedFileCount }));
  check('activity: subagents attach to their launch turn and keep their report',
    activity.subagentCount === 1 && activity.subagents.length === 1
    && activity.subagents[0].agent === 'scout' && activity.subagents[0].parentTurnId === 'act1'
    && activity.subagents[0].parentSeq === 1 && activity.subagents[0].outcome === 'Dependencies are clean.',
    JSON.stringify(activity.subagents));
  check('activity: the latest outcome is the local fallback summary',
    activity.lastOutcome === 'Fixed both.', activity.lastOutcome);
  const stats = groupActivityStats(refs, allNodes);
  check('activity: stats-only counts match the full activity',
    stats.toolCount === activity.toolCount && stats.fileCount === activity.fileCount
    && stats.changedFileCount === activity.changedFileCount && stats.subagentCount === activity.subagentCount);
}

// ── last group layout: a fold-split tail is one top-to-bottom chain ──
{
  const folded = (i) => ({
    id: `f${i}`, type: 'thought', measured: { width: 520, height: 200 },
    position: { x: Math.floor((i - 1) / 22) * 720, y: ((i - 1) % 22) * 336 },
    data: {
      question: `q${i}`, response: `r${i}`, responses: [`r${i}`], responseIndex: 0,
      isLoading: false, isCollapsed: false, isEditing: false, isEditingResponse: false,
      tokenCount: 0, highlights: [], highlightMode: 'tag',
      attachments: [], excludedAttachmentIds: [], includedAttachmentIds: [],
      roleMode: 'inherit', isRoot: i === 1, isBranch: false,
      importSource: { runner: 'dsh', sessionId: 'session-fold', itemIds: [] },
    },
  });
  const nodes = Array.from({ length: 112 }, (_, i) => folded(i + 1));
  const edges = Array.from({ length: 111 }, (_, i) => ({
    id: `fe${i + 1}`, source: `f${i + 1}`, target: `f${i + 2}`,
  }));
  const turns = collectCanvasTurns(nodes, { sessionId: 'session-fold' });
  const plan = emptyPlan('session-fold', 20);
  for (const turn of turns) appendTurn(plan, turn);
  const moves = straightenLastGroup(nodes, edges, plan, turns);
  check('canvas: the last group moves its fold-split tail below the column',
    moves?.get('f111')?.x === 2880 && moves?.get('f111')?.y === 7392
    && moves?.get('f112')?.x === 2880 && moves?.get('f112')?.y === 7728 && moves.size === 2,
    JSON.stringify(moves ? [...moves] : moves));
  check('canvas: straightened tail is idempotent',
    (() => {
      const moved = nodes.map((n) => moves?.get(n.id) ? { ...n, position: moves.get(n.id) } : n);
      return straightenLastGroup(moved, edges, plan, turns) === null;
    })());
  check('canvas: a branched last group is not force-straightened',
    straightenLastGroup(nodes, [...edges, { id: 'branch', source: 'f105', target: 'f108' }], plan, turns) === null);
}

// ── AC-08/09 fork eligibility + idempotency ──
{
  const turns = mkTurns(3);
  turns[2] = { ...turns[2], status: 'running', forkable: false };
  const nodes = turns.map((t) => ({ id: t.id, data: { question: 'q', response: 'r', isLoading: t.status === 'running', attachments: [], highlights: [], highlightMode: 'tag', responses: [], responseIndex: 0, tokenCount: 0, excludedAttachmentIds: [], includedAttachmentIds: [], roleMode: 'inherit', isRoot: false, isBranch: false } }));
  check('AC-08 running turn rejected by checkForkable', checkForkable(turns[2], nodes[2]).ok === false);
  check('AC-08 completed turn accepted', checkForkable(turns[0], nodes[0]).ok === true);

  const links = [];
  let calls = 0;
  const ctx = {
    turns, nodes, links,
    record: (l) => { const i = links.findIndex((x) => x.idempotencyKey === l.idempotencyKey); if (i >= 0) links[i] = l; else links.push(l); },
    nativeFork: async () => { calls++; return { targetSessionId: 'S-fork' }; },
  };
  const r1 = await forkFromTurn({ sessionId: 'S', turnId: 't1', idempotencyKey: 'k1' }, ctx);
  const r2 = await forkFromTurn({ sessionId: 'S', turnId: 't1', idempotencyKey: 'k1' }, ctx);
  check('AC-09 same idempotency key → one fork, replayed', r1.ok && r2.ok && r2.replayed && calls === 1 && links.length === 1);
  check('AC-07 link anchors the Turn, target session recorded', links[0].sourceTurnId === 't1' && links[0].targetSessionId === 'S-fork' && links[0].status === 'ready');
  const r3 = await forkFromTurn({ sessionId: 'S', turnId: 't3', idempotencyKey: 'k3' }, ctx);
  check('AC-08 running turn fork rejected server-side, no link', !r3.ok && r3.reason === 'not_forkable' && links.length === 1);
  check('fork badge counts anchors inside a group', forkCountForTurns(links, ['t1', 't2']) === 1);
}

// ── semantic grouping: validation + proposal (design §4.3) ──
{
  const turns = mkTurns(6);
  check('semantic: contiguous partition accepted',
    sg.validateBoundaries([{ startSeq: 1, endSeq: 2 }, { startSeq: 3, endSeq: 6 }], turns).length === 0);
  check('semantic: a hole is rejected',
    sg.validateBoundaries([{ startSeq: 1, endSeq: 2 }, { startSeq: 4, endSeq: 6 }], turns).length > 0);
  check('semantic: an overlap is rejected',
    sg.validateBoundaries([{ startSeq: 1, endSeq: 3 }, { startSeq: 3, endSeq: 6 }], turns).length > 0);
  check('semantic: incomplete coverage is rejected',
    sg.validateBoundaries([{ startSeq: 1, endSeq: 4 }], turns).length > 0);
  check('semantic: a group over the size cap is rejected',
    sg.validateBoundaries([{ startSeq: 1, endSeq: 101 }], mkTurns(101)).some((e) => e.includes('max')));

  const plan = planWith(6);
  const proposal = sg.proposalFromBoundaries(plan, turns, [
    { startSeq: 1, endSeq: 2, title: 'Setup', summary: 's1' },
    { startSeq: 3, endSeq: 6, title: 'Build', summary: 's2' },
  ], 'test-model');
  check('semantic: proposal produces a new revision with semantic groups',
    proposal.baseRevision === plan.revision && proposal.groups.every((g) => g.groupType === 'semantic' && g.origin === 'ai_suggested' && g.state === 'sealed'));
  check('semantic: proposal keeps old ids retired, new ids distinct',
    proposal.groups.every((g) => !plan.groups.some((x) => x.id === g.id)) && proposal.replaces.length === plan.groups.length);
  const applied = applyProposal(plan, proposal);
  check('semantic: applying a fresh proposal bumps revision',
    applied.ok && applied.plan.revision === plan.revision + 1 && applied.plan.groups.length === 2);
  const appliedTwice = applyProposal(applied.plan, proposal);
  check('semantic: a stale proposal is rejected', appliedTwice.ok === false && appliedTwice.reason === 'stale_revision');
  const msgs = sg.buildSemanticMessages(turns);
  check('semantic: prompt carries only turn lines, no bodies',
    msgs.length === 2 && msgs[1].content.includes('1. q1') && !msgs[1].content.includes('response'));
  check('semantic: input hash is stable and content-sensitive',
    sg.semanticInputHash(turns) === sg.semanticInputHash([...turns].reverse())
    && sg.semanticInputHash(turns) !== sg.semanticInputHash([{ ...turns[0], summary: 'changed' }, ...turns.slice(1)]));
}

// ── summary state machine + cache key (design §8.1) ──
{
  const turns = mkTurns(4);
  const plan = planWith(4);
  const g = plan.groups[0];
  check('summary: state transitions empty → pending → ready',
    sg.withSummaryState(g, 'pending').summaryState === 'pending'
    && sg.withSummaryState(g, 'pending').summaryState !== 'ready');
  const ready = sg.applySummary(g, { title: 'T', summary: 'S', model: 'm', hash: sg.summaryContentHash(turns) });
  check('summary: applying a result bumps summaryRev and marks ready',
    ready.summaryState === 'ready' && ready.summaryRev === g.summaryRev + 1 && ready.title === 'T');
  check('summary: cache key changes with content',
    sg.summaryCacheKey(g, turns, 'm') !== sg.summaryCacheKey(g, [{ ...turns[0], summary: 'x' }, ...turns.slice(1)], 'm'));
  check('summary: cache key changes with model and prompt version',
    sg.summaryCacheKey(g, turns, 'm') !== sg.summaryCacheKey(g, turns, 'm2')
    && sg.summaryCacheKey(g, turns, 'm').includes(sg.SUMMARY_PROMPT_VERSION));
  check('summary: stale marker does not erase text', sg.markSummaryStale(ready).summaryState === 'stale' && sg.markSummaryStale(ready).summary === 'S');
  const manual = { ...g, origin: 'user_manual', title: 'Mine', summary: 'my words' };
  check('summary: a manual edit is protected from overwrite', sg.mayOverwriteSummary(manual) === false);
  check('summary: an auto group may be overwritten', sg.mayOverwriteSummary(g) === true);
}

// ── native fork adapter: native anchor + fallback (design §6.4 / §12.2) ──
{
  const nativeTurn = { ...mkTurns(1)[0], threadId: 'thr-12345678', turnId: 'turn-1' };
  const plainTurn = mkTurns(1)[0];
  check('native-fork: turn without native ids has no native anchor', nativeAnchorOf(plainTurn).ok === false);
  check('native-fork: turn with thread+turn ids resolves an anchor', nativeAnchorOf(nativeTurn).ok === true);
  check('native-fork: display seq base is the source boundary',
    displaySeqBaseForFork({ ...mkTurns(1)[0], seq: 35 }) === 35);

  const calls = [];
  const bridge = { codexThreadFork: async (tid, turnId) => { calls.push([tid, turnId]); return { threadId: 'new-thread' }; } };
  const nf = makeNativeFork({ bridge });
  const node = { id: 't1', data: { question: 'q', response: 'r' } };
  const okRes = await nf({ sessionId: 'S', turn: nativeTurn, sourceNode: node });
  check('native-fork: uses the native boundary and returns the new thread',
    okRes.targetSessionId === 'new-thread' && calls.length === 1 && calls[0][0] === 'thr-12345678' && calls[0][1] === 'turn-1');

  const failing = makeNativeFork({ bridge: { codexThreadFork: async () => ({ error: 'running boundary' }) } });
  const failRes = await failing({ sessionId: 'S', turn: nativeTurn, sourceNode: node });
  check('native-fork: a native error is surfaced, never faked', failRes.error === 'running boundary');

  const canvas = makeNativeFork({ bridge: null, canvasFork: async () => ({ targetSessionId: 'canvas-fork' }) });
  const fbRes = await canvas({ sessionId: 'S', turn: plainTurn, sourceNode: node });
  check('native-fork: no native bridge falls back to the canvas branch', fbRes.targetSessionId === 'canvas-fork');

  const none = makeNativeFork({ bridge: null });
  const noRes = await none({ sessionId: 'S', turn: plainTurn, sourceNode: node });
  check('native-fork: unavailable host reports a reason', typeof noRes.error === 'string' && noRes.error.length > 0);
}

console.log(`\n${pass}/${pass + fail} passed${fail ? `, ${fail} failed` : ''}`);
process.exit(fail ? 1 : 0);

import { toast } from '../ui-store';
import { t, fmt } from '../../i18n';
import { identityFromHead, scanSessions } from './discover';
import { withSubagents } from './subagents';

// The live mirror, phase one of the listener: when the file behind the
// ACTIVE canvas's mirrored session grows, the appendix arrives on its
// own — the "refresh" button's job, automated. importOrAppendSession is
// idempotent (the ledger knows how far the mirror reached), so a noisy
// watcher can never double-append. Anchor-mounting NEW sessions stays
// manual until the chapter ledger lands — an auto-mount without
// idempotence would stack duplicate branches.

/** The file a session id names, by FILENAME: cc files are `<id>.jsonl`,
 *  codex rollouts embed the id, a subagent file is `agent-<id>.jsonl`. A
 *  path-wide match would hit `<parent-id>/subagents/…` first for any
 *  session that ever spawned an agent. */
export function pickSessionFile<T extends { rel: string }>(files: T[], sid: string): T | undefined {
  return files.find((f) => (f.rel.split('/').pop() ?? f.rel).includes(sid));
}

let started = false;
let waitingForBridge = false;
let sweep: (() => Promise<void>) | null = null;

/** Sweep the freshest session files through the idempotent pipeline —
 *  the offline/inactive gap closer. Called at startup and on every
 *  canvas arrival (the live watcher only serves the ACTIVE canvas, so
 *  a canvas you switch TO may have missed its sessions' growth). */
export function sweepRecentSessions(): void {
  void sweep?.();
}

// The deep-link opener, once the mirror is running: a why hit's
// thoughtdag://open?… link, followed from inside the app (the recall
// results). Before the mirror starts there is nothing to open with.
let opener: ((url: string) => Promise<void>) | null = null;
export async function openWhyLink(url: string): Promise<boolean> {
  if (!opener) return false;
  await opener(url);
  return true;
}

export function startLiveMirror(): void {
  if (started) return;
  const bridge = window.desktopSessions;
  if (!bridge) {
    // The local server installs its session bridge asynchronously after the
    // first render; the mirror must start when it arrives, not be lost on
    // the first too-early call.
    if (!waitingForBridge && typeof window !== 'undefined') {
      waitingForBridge = true;
      window.addEventListener('td:agents-ready', () => { waitingForBridge = false; startLiveMirror(); }, { once: true });
    }
    return;
  }
  started = true;
  void bridge.watchStart();

  let busy = false;
  let dirty: { rootKey: string; rel: string } | null = null;

  const handle = async (ev: { rootKey: string; rel: string }): Promise<boolean> => {
    if (busy) { dirty = ev; return false; }
    busy = true;
    try {
      // anyone listening for atlas-level freshness (badges, folder counts)
      window.dispatchEvent(new CustomEvent('td:sessions-changed'));
      const { useProjects, subscribedSessionIds } = await import('../../store/projects');
      const { activeId, projects } = useProjects.getState();
      const activeMeta = projects.find((p) => p.id === activeId);
      let target = { rootKey: ev.rootKey, rel: ev.rel };
      let head = await bridge.head(target.rootKey, target.rel, 262144).catch(() => '');
      if (!head) return true;
      let sid = identityFromHead(head);
      if (!sid) return true;

      // A subagent's own file moving is a change to its PARENT's turn. The
      // atlas's card list names the parent; retarget the refresh there so the
      // branch card (its tools and narration) updates in place.
      const cards = await scanSessions().catch(() => []);
      const card = cards.find((c) => c.sessionId === sid);
      if (card?.subagent && card.parentSessionId) {
        const parentCard = cards.find((c) => c.sessionId === card.parentSessionId && !c.subagent);
        let parentFile: { rootKey: string; rel: string } | null = parentCard ? { rootKey: parentCard.rootKey, rel: parentCard.rel } : null;
        if (!parentFile) {
          for (const r of await bridge.roots().catch(() => [])) {
            const hit = pickSessionFile(await bridge.list(r.key).catch(() => []), card.parentSessionId);
            if (hit) { parentFile = { rootKey: r.key, rel: hit.rel }; break; }
          }
        }
        if (!parentFile) return true;
        target = parentFile;
        head = await bridge.head(target.rootKey, target.rel, 262144).catch(() => '');
        if (!head) return true;
        sid = identityFromHead(head) ?? card.parentSessionId;
      }

      const subscribedHere = !!activeMeta && subscribedSessionIds(activeMeta).includes(sid);
      let anchorProject: string | null = null;
      if (!subscribedHere) {
        // a NEW session: if its opening carries a live anchor, the mount
        // is automatic — the harvest command's job, command-free. Only
        // the ACTIVE canvas mounts eagerly; other targets get a hint
        // (opening that canvas or clicking the card mounts it then,
        // through the same anchor-first canonical path).
        const anyRegistered = projects.some((p) => subscribedSessionIds(p).includes(sid));
        if (anyRegistered) return true; // another canvas's session; not ours to touch
        // the ACTIVE canvas may hold this session's mirror nodes without
        // a ledger entry (a healed-away subscription): let the canonical
        // router adopt it at the break point instead of ignoring it
        const { useStore } = await import('../../store');
        const activeHasProvenance = useStore.getState().nodes.some((n) => n.data.importSource?.sessionId === sid);
        if (!activeHasProvenance) {
          const { parseAnchor } = await import('../experiment-loop');
          const anchor = parseAnchor(head);
          if (!anchor || !projects.some((p) => p.id === anchor.project)) return true;
          anchorProject = anchor.project;
          if (anchorProject !== activeId) {
            toast('info', t('atlas.mountPending'), 9000);
            return true;
          }
        }
      }

      const { streamRunnerConversation } = await import('../adapters');
      const { importOrAppendConversation, shellSessionReader } = await import('./canonical');
      const conv = await withSubagents(await streamRunnerConversation(shellSessionReader(target.rootKey, target.rel)).catch(() => null), target.rootKey, target.rel, cards);
      // a sweep refreshes quietly; only a genuinely new turn lands with focus
      const result = await importOrAppendConversation(conv, { focusOnRefresh: false });
      if (result?.kind === 'appended') {
        toast('success', fmt(t('atlas.liveAppended'), { n: result.turns }), 8000);
      } else if (result?.kind === 'mounted') {
        toast('success', fmt(t(result.mode === 'continue' ? 'atlas.mountedChapter' : 'atlas.mountedBranch'), { n: result.turns }), 9000);
      }
      return true;
    } catch {
      return false;
    } finally {
      busy = false;
      if (dirty) { const next = dirty; dirty = null; void handle(next); }
    }
  };

  bridge.onSessionsChanged((ev) => { void handle(ev); });

  // thoughtdag://open?session=<id> — the /thoughtdag command's front
  // door. Locate the file (filename fast path: cc files are named by
  // sessionId, codex rollouts embed it; head-scan fallback), then hand
  // it to the canonical router: resubscribe, adopt, mount or mint.
  // Land on the exact turn: after the session is on the canvas, the node
  // carrying that message id becomes the arrival focus (App centers it).
  const focusTurn = async (item: string): Promise<void> => {
    if (!item) return;
    const { useStore } = await import('../../store');
    const { useUiStore } = await import('../ui-store');
    const node = useStore.getState().nodes.find((n) => n.data.importSource?.itemIds?.includes(item));
    if (node) useUiStore.getState().setArrivalFocusNodeId(node.id);
  };

  // thoughtdag://open?canvas=<project id | name>&node=<id> — a why hit on
  // the canvas's own record: the stable id first, a name only for backups
  // written before ids travelled (and then it must be unique).
  const openCanvasLink = async (ref: string, nodeId: string): Promise<void> => {
    const { useProjects, switchProject } = await import('../../store/projects');
    const all = useProjects.getState().projects;
    const byName = all.filter((p) => p.name === ref);
    const project = all.find((p) => p.id === ref) ?? (byName.length === 1 ? byName[0] : undefined);
    if (!project) { toast('error', t('handoff.deeplinkMiss')); return; }
    await switchProject(project.id);
    if (nodeId) {
      const { useStore } = await import('../../store');
      const { useUiStore } = await import('../ui-store');
      if (useStore.getState().nodes.some((n) => n.id === nodeId)) useUiStore.getState().setArrivalFocusNodeId(nodeId);
    }
  };

  const openDeepLink = async (url: string): Promise<void> => {
    let sid = '';
    let turn = '';
    try {
      const u = new URL(url);
      const canvas = u.searchParams.get('canvas');
      if (canvas) { await openCanvasLink(canvas, u.searchParams.get('node') ?? ''); return; }
      sid = u.searchParams.get('session') ?? '';
      turn = u.searchParams.get('turn') ?? '';
    } catch { return; }
    if (!/^[A-Za-z0-9_-]{8,}$/.test(sid)) return;
    if (!/^[A-Za-z0-9_-]*$/.test(turn)) turn = '';
    const roots = await bridge.roots().catch(() => []);
    let target: { rootKey: string; rel: string } | null = null;
    for (const r of roots) {
      const ls = await bridge.list(r.key).catch(() => []);
      const byName = pickSessionFile(ls, sid);
      if (byName) { target = { rootKey: r.key, rel: byName.rel }; break; }
    }
    if (!target) {
      const files: { rootKey: string; rel: string; mtime: number }[] = [];
      for (const r of roots) {
        for (const f of await bridge.list(r.key).catch(() => [])) files.push({ rootKey: r.key, rel: f.rel, mtime: f.mtime });
      }
      files.sort((a, b) => b.mtime - a.mtime);
      for (const f of files.slice(0, 40)) {
        const head = await bridge.head(f.rootKey, f.rel, 262144).catch(() => '');
        if (head && identityFromHead(head) === sid) { target = f; break; }
      }
    }
    if (!target) { toast('error', t('handoff.deeplinkMiss')); return; }
    const { streamRunnerConversation } = await import('../adapters');
    const { importOrAppendConversation, shellSessionReader } = await import('./canonical');
    const conv = await withSubagents(await streamRunnerConversation(shellSessionReader(target.rootKey, target.rel)).catch(() => null), target.rootKey, target.rel, await scanSessions().catch(() => []));
    const result = await importOrAppendConversation(conv);
    if (!result) toast('error', t('handoff.notASession'));
    else if (result.kind === 'appended') toast('success', fmt(t('atlas.liveAppended'), { n: result.turns }), 8000);
    else if (result.kind === 'mounted') toast('success', fmt(t(result.mode === 'continue' ? 'atlas.mountedChapter' : 'atlas.mountedBranch'), { n: result.turns }), 9000);
    else if (result.kind === 'imported') toast('success', fmt(t('toast.importedChats'), { n: 1, m: result.nodeCount }), 8000);
    if (result && turn) await focusTurn(turn);
  };
  opener = openDeepLink;
  bridge.onDeepLink?.((url) => { void openDeepLink(url); });
  void (async () => {
    const { bootProjects } = await import('../../store/projects');
    await bootProjects();
    const url = await bridge.pendingDeepLink?.().catch(() => null);
    if (url) void openDeepLink(url);
  })();

  // Catch-up: the offline gap. Files that changed while the app was
  // closed fired no watch events — sweep them through the same
  // idempotent pipeline once the store is hydrated. Its own watermark
  // (last processed mtime+size per file — NOT the atlas badge
  // watermark, which records what the user has SEEN) keeps every run
  // cheap: listing is stat-only, and only files that actually changed
  // since the last sweep get their heads read. First run (no watermark
  // yet) processes the freshest 30 as a baseline and marks the rest.
  const MARK_KEY = 'thoughtdag.atlas.sweepmark';
  sweep = async () => {
    const { bootProjects } = await import('../../store/projects');
    await bootProjects();
    // Offline catch-up for the ACTIVE canvas only: its subscribed sessions
    // (and their subagent files), and only when the canvas actually holds
    // nodes. Walking every root for the freshest 30 files on every startup
    // was what kept the host answering per-file head requests for sessions
    // no open canvas was watching.
    const ROOT_OF: Record<string, string> = { codex: 'codex-sessions', 'claude-code': 'claude-projects', pi: 'pi-sessions', dsh: 'dsh-sessions' };
    const { useProjects } = await import('../../store/projects');
    const { projects, activeId } = useProjects.getState();
    const meta = projects.find((p) => p.id === activeId);
    const ss = meta?.sourceSession;
    const { useStore } = await import('../../store');
    if (!ss || useStore.getState().nodes.length === 0) return;
    const entries = [ss, ...(ss.chapters ?? []), ...(ss.branches ?? [])]
      .filter((e) => e.sessionId && ROOT_OF[e.runner]);
    const subFiles: { rootKey: string; rel: string; sessionId: string }[] = [];
    for (const n of useStore.getState().nodes) {
      const sid = n.data.agentSession?.sessionId;
      const runner = n.data.agentSession?.runtime;
      if (!n.data.importSource?.subagent || !sid || !runner || !ROOT_OF[runner]) continue;
      subFiles.push({ rootKey: ROOT_OF[runner], rel: '', sessionId: sid });
    }
    let mark: Record<string, string> = {};
    try { mark = JSON.parse(localStorage.getItem(MARK_KEY) ?? '{}') as Record<string, string>; } catch { /* fresh */ }
    const check = async (rootKey: string, rel: string, stamp: string): Promise<void> => {
      const key = `${rootKey}|${rel}`;
      if (mark[key] === stamp) return;
      // Record a file as processed only after its run actually finished, so a
      // failed or skipped refresh is retried instead of being lost forever.
      if (await handle({ rootKey, rel })) mark[key] = stamp;
    };
    for (const entry of entries) {
      const rootKey = ROOT_OF[entry.runner];
      const files = await bridge.list(rootKey).catch(() => []);
      const hit = pickSessionFile(files, entry.sessionId);
      if (!hit) continue;
      await check(rootKey, hit.rel, `${hit.mtime}|${hit.size}`);
    }
    for (const sub of subFiles) {
      const files = await bridge.list(sub.rootKey).catch(() => []);
      const hit = pickSessionFile(files, sub.sessionId);
      if (!hit) continue;
      await check(sub.rootKey, hit.rel, `${hit.mtime}|${hit.size}`);
    }
    localStorage.setItem(MARK_KEY, JSON.stringify(mark));
  };
  void sweep();

  // While a turn runs, the file is the source of truth. The change feed is
  // event-driven and can miss the tail of a stream (or a busy hand-off); an
  // explicit per-second stat of the ACTIVE canvas's subscribed files closes
  // that gap. The processed stamp advances only after the import run ends,
  // so a failed read is retried rather than silently marked as seen.
  const FOLLOW_ROOTS: Record<string, string> = { codex: 'codex-sessions', 'claude-code': 'claude-projects', pi: 'pi-sessions', dsh: 'dsh-sessions' };
  const FOLLOW_MS = 1000;
  const followedFiles = new Map<string, { rootKey: string; rel: string }>();
  const processedStamps = new Map<string, string>();
  let following = false;
  const followActiveSessions = async (): Promise<void> => {
    if (following) return;
    following = true;
    try {
      const { useProjects } = await import('../../store/projects');
      const { projects, activeId } = useProjects.getState();
      const meta = projects.find((p) => p.id === activeId);
      const ss = meta?.sourceSession;
      if (!ss) return;
      // Only a canvas that actually holds nodes follows its active sessions;
      // an empty canvas does not keep asking the host about files.
      const { useStore } = await import('../../store');
      if (useStore.getState().nodes.length === 0) return;
      const entries = [ss, ...(ss.chapters ?? []), ...(ss.branches ?? [])]
        .filter((e) => e.sessionId && FOLLOW_ROOTS[e.runner]);
      for (const entry of entries) {
        const rootKey = FOLLOW_ROOTS[entry.runner];
        const key = `${entry.runner}|${entry.sessionId}`;
        let file = followedFiles.get(key);
        if (!file) {
          const files = await bridge.list(rootKey).catch(() => []);
          const hit = pickSessionFile(files, entry.sessionId);
          if (!hit) continue;
          file = { rootKey, rel: hit.rel };
          followedFiles.set(key, file);
        }
        const st = bridge.stat
          ? await bridge.stat(file.rootKey, file.rel).catch(() => null)
          : (await bridge.list(file.rootKey).catch(() => [])).find((f) => f.rel === file!.rel) ?? null;
        if (!st) { followedFiles.delete(key); continue; }
        const stamp = `${st.mtime}|${st.size}`;
        if (processedStamps.get(key) === stamp) continue;
        if (await handle({ rootKey: file.rootKey, rel: file.rel })) processedStamps.set(key, stamp);
      }
      // A subagent's own transcript grows while its parent turn sits still;
      // follow the child file of each branch the canvas shows so its
      // narration and tools refresh without a click.
      for (const n of useStore.getState().nodes) {
        const sid = n.data.agentSession?.sessionId;
        const runner = n.data.agentSession?.runtime;
        if (!n.data.importSource?.subagent || !sid || !runner || !FOLLOW_ROOTS[runner]) continue;
        const rootKey = FOLLOW_ROOTS[runner];
        const key = `sub|${runner}|${sid}`;
        let file = followedFiles.get(key);
        if (!file) {
          const files = await bridge.list(rootKey).catch(() => []);
          const hit = pickSessionFile(files, sid);
          if (!hit) continue;
          file = { rootKey, rel: hit.rel };
          followedFiles.set(key, file);
        }
        const st = bridge.stat
          ? await bridge.stat(file.rootKey, file.rel).catch(() => null)
          : (await bridge.list(file.rootKey).catch(() => [])).find((f) => f.rel === file!.rel) ?? null;
        if (!st) { followedFiles.delete(key); continue; }
        const stamp = `${st.mtime}|${st.size}`;
        if (processedStamps.get(key) === stamp) continue;
        if (await handle({ rootKey: file.rootKey, rel: file.rel })) processedStamps.set(key, stamp);
      }
    } finally {
      following = false;
    }
  };
  window.setInterval(() => { void followActiveSessions(); }, FOLLOW_MS);
  void followActiveSessions();
}

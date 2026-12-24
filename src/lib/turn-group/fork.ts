import type { ForkLink, TurnRef } from './types';
import type { ThoughtNode } from '../../types';

// Fork orchestration (design doc §6.4). A fork is only ever started from a
// concrete Turn — never a Group. The request carries (sessionId, turnId,
// idempotencyKey) and nothing else; the adapter resolves the native boundary.
//
// Preconditions are re-checked here even if the UI disabled the button: a
// running turn must never fork, and any non-terminal state needs the adapter
// to confirm it is forkable. A failed check creates no target session.

export interface ForkRequest {
  sessionId: string;
  turnId: string;
  idempotencyKey: string;
}

export type ForkOutcome =
  | { ok: true; link: ForkLink; replayed: boolean }
  | { ok: false; reason: 'not_forkable' | 'turn_not_found' | 'duplicate_pending' | 'native_failed'; message: string };

/** Native adapter: turn a (session, turn) anchor into a new native thread.
 *  The default implementation (canvas branch) is supplied by the caller —
 *  this module never assumes an unverified native API shape. */
export type NativeFork = (req: {
  sessionId: string;
  turn: TurnRef;
  sourceNode: ThoughtNode;
}) => Promise<{ targetSessionId: string } | { error: string }>;

/** Validate that a turn is in a forkable terminal state. */
export function checkForkable(turn: TurnRef | undefined, node: ThoughtNode | undefined): { ok: true } | { ok: false; reason: 'not_forkable' | 'turn_not_found'; message: string } {
  if (!turn || !node) return { ok: false, reason: 'turn_not_found', message: 'Turn not found' };
  if (turn.status === 'running' || node.data.isLoading || node.data.restreaming) {
    return { ok: false, reason: 'not_forkable', message: 'A running turn cannot be forked' };
  }
  if (!turn.forkable) return { ok: false, reason: 'not_forkable', message: 'This turn is not forkable' };
  return { ok: true };
}

/** Idempotent fork: same key replays the same link, never a second session. */
export async function forkFromTurn(
  req: ForkRequest,
  ctx: {
    turns: TurnRef[];
    nodes: ThoughtNode[];
    links: ForkLink[];
    record: (link: ForkLink) => void;
    nativeFork: NativeFork;
  },
): Promise<ForkOutcome> {
  const existing = ctx.links.find((l) => l.idempotencyKey === req.idempotencyKey);
  if (existing) {
    if (existing.status === 'pending') {
      return { ok: false, reason: 'duplicate_pending', message: 'A fork with this key is already in flight' };
    }
    return { ok: true, link: existing, replayed: true };
  }

  const turn = ctx.turns.find((t) => t.id === req.turnId && t.sessionId === req.sessionId);
  const node = ctx.nodes.find((n) => n.id === req.turnId);
  const check = checkForkable(turn, node);
  if (!check.ok) return { ok: false, reason: check.reason, message: check.message };

  const link: ForkLink = {
    id: `fork-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    sourceSessionId: req.sessionId,
    sourceTurnId: req.turnId,
    targetSessionId: '',
    status: 'pending',
    idempotencyKey: req.idempotencyKey,
    createdAt: new Date().toISOString(),
  };
  ctx.record(link);

  try {
    const res = await ctx.nativeFork({ sessionId: req.sessionId, turn: turn!, sourceNode: node! });
    if ('error' in res) {
      const failed: ForkLink = { ...link, status: 'failed', error: res.error };
      ctx.record(failed);
      return { ok: false, reason: 'native_failed', message: res.error };
    }
    const ready: ForkLink = { ...link, status: 'ready', targetSessionId: res.targetSessionId };
    ctx.record(ready);
    return { ok: true, link: ready, replayed: false };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    ctx.record({ ...link, status: 'failed', error: message });
    return { ok: false, reason: 'native_failed', message };
  }
}

/** Fork badge count for a group: number of live fork links anchored on
 *  turns inside it. Resolved dynamically by turn id — regrouping never
 *  breaks the link (I3). */
export function forkCountForTurns(links: ForkLink[], turnIds: string[]): number {
  const set = new Set(turnIds);
  return links.filter((l) => set.has(l.sourceTurnId) && l.status !== 'failed').length;
}

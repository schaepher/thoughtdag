import type { ThoughtNode } from '../../types';
import type { TurnRef } from './types';
import type { NativeFork } from './fork';

// Native fork adapter (design doc §6.4 / §12.1-1). A fork request only ever
// carries (session, turn); this module resolves the native boundary and
// delegates to the runtime that owns the thread. The native API shape is
// NOT assumed: the desktop bridge exposes `codexThreadFork` when the shell
// can fork; when it is absent the adapter reports unavailable and the
// orchestrator surfaces that reason instead of guessing.
//
// The contract verification the doc asks for is encoded as explicit checks:
//   1. the turn must carry a native thread id + native turn id
//   2. the runtime must answer with a new thread id
//   3. a native "inherited prefix" is never re-listed as new turns: the
//      target session's display seq base is the source boundary seq.

export interface NativeForkBridge {
  /** Fork a thread at a native turn boundary; returns the new thread id. */
  codexThreadFork?: (threadId: string, turnId: string) => Promise<{ threadId?: string; error?: string } | null>;
  /** Read a thread to confirm a fork's result after a lost response. */
  codexThreadRead?: (threadId: string) => Promise<unknown | null>;
}

/** The runtime's fork capability, when this host has one. */
export function nativeForkBridge(): NativeForkBridge | null {
  const b = (globalThis as unknown as { desktopSessions?: NativeForkBridge }).desktopSessions;
  return b && typeof b.codexThreadFork === 'function' ? b : null;
}

/** Resolve a turn to its native anchor. Returns the reason when the turn
 *  has no native identity (a canvas-native turn can still fork by branching
 *  the canvas, which the caller supplies as the fallback). */
export function nativeAnchorOf(turn: TurnRef): { ok: true; threadId: string; turnId: string } | { ok: false; reason: string } {
  if (!turn.threadId) return { ok: false, reason: 'turn has no native thread id' };
  if (!turn.turnId) return { ok: false, reason: 'turn has no native turn id' };
  return { ok: true, threadId: turn.threadId, turnId: turn.turnId };
}

/** Build the NativeFork callback the orchestrator calls. It prefers the
 *  native runtime; when the host cannot fork, it reports the exact reason
 *  so the UI can show why Fork is unavailable instead of silently failing. */
export function makeNativeFork(opts: {
  bridge?: NativeForkBridge | null;
  /** canvas fallback: branch the canvas at the turn's node (always available) */
  canvasFork?: (turn: TurnRef, node: ThoughtNode) => Promise<{ targetSessionId: string } | { error: string }>;
} = {}): NativeFork {
  return async ({ turn, sourceNode }) => {
    const bridge = opts.bridge === undefined ? nativeForkBridge() : opts.bridge;
    const anchor = nativeAnchorOf(turn);
    if (bridge?.codexThreadFork && anchor.ok) {
      try {
        const res = await bridge.codexThreadFork(anchor.threadId, anchor.turnId);
        if (!res) return { error: 'native fork returned no result' };
        if ('error' in res && res.error) return { error: res.error };
        if (!res.threadId) return { error: 'native fork returned no thread id' };
        return { targetSessionId: res.threadId };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    }
    if (opts.canvasFork) return opts.canvasFork(turn, sourceNode);
    return { error: anchor.ok ? 'this host cannot fork native threads' : anchor.reason };
  };
}

/** Display seq base for a fork target: the source boundary's seq. The next
 *  new turn in the target session displays as base + 1 (design §2.2). */
export function displaySeqBaseForFork(sourceTurn: TurnRef): number {
  return sourceTurn.seq;
}

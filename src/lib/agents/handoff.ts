// Handoff / handover for long agent conversations.
//
// The prompt below follows the public "handoff" skill by Matt Pocock
// (https://github.com/mattpocock/skills/blob/main/skills/productivity/handoff/SKILL.md):
// the document starts with a timestamp and a staleness warning, names the
// skills the next agent should use, links to existing artifacts instead of
// duplicating them, redacts secrets, and is tailored to the next session's
// focus. The app itself saves the final answer to the OS temporary directory,
// as that skill asks an agent to do; this keeps the file in one place while
// letting any runtime (Codex, DSH) produce the document with its own tools.

import type { ThoughtEdge, ThoughtNode } from '../../types';
import { partitionContext } from '../graph';

export const HANDOFF_SKILL_URL = 'https://github.com/mattpocock/skills/blob/main/skills/productivity/handoff/SKILL.md';

/** Completed conversation turns on the current chain after the latest
 *  handover. Handoff/handover nodes and other non-Q&A steps do not count, and
 *  a handover starts a fresh count. */
export function turnsSinceHandover(
  parentId: string | undefined,
  nodes: ThoughtNode[],
  edges: ThoughtEdge[],
): number {
  if (!parentId) return 0;
  const { mainline } = partitionContext(parentId, nodes, edges);
  let turns = 0;
  for (let i = mainline.length - 1; i >= 0; i--) {
    const node = mainline[i];
    if (node.data.stepKind === 'handover') break;
    if (node.data.archived) continue;
    if (!node.data.stepKind && !!node.data.response?.trim() && !node.data.generationFailed) turns++;
  }
  return turns;
}

/** Prompt for the handoff node: the old session writes the document that the
 *  next session will receive as its only starting context. */
export function handoffPrompt(now: string, focus: string, passage?: string): string {
  return [
    'Write a handoff document so a fresh agent session can take over this work. Follow these rules from the handoff skill:',
    '',
    `1. Start the document with the date and time it is written: ${now}. Immediately tell the next agent that every claim was true then but may have moved on, so it must check current state (branches, PRs, issues) before acting on it.`,
    '2. Include a "Suggested skills" section naming which skills the next agent should call, if any. Say so explicitly when none apply.',
    '3. Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.',
    '4. Redact sensitive information: API keys, passwords, and personally identifiable information.',
    '5. Tailor the document to what the next session will focus on:',
    `   ${JSON.stringify(focus)}`,
    ...(passage ? [`   The request starts from this selected passage: ${JSON.stringify(passage)}`] : []),
    '6. Use the language the conversation has been using; when mixed, use the user\'s most recent language.',
    '7. The next session will not see this conversation: the document is its only starting point.',
    '8. Output only the complete handoff document as your final answer, with no preamble and no code fence. ThoughtDAG will save it verbatim in the OS temporary directory, so do not write or name a file yourself.',
    '9. Do not change the workspace; this is a summarization and state-inspection task.',
    '',
    'Skill reference: ' + HANDOFF_SKILL_URL,
  ].join('\n');
}

/** Prompt for the handover node: a brand-new session reads the handoff and
 *  confirms the takeover before the user's request arrives in that session. */
export function handoverPrompt(now: string, handoff: string, file?: string | null): string {
  return [
    'A previous agent session has handed this work to you. Read the handoff document below and take over.',
    `The document was written at ${now}. Every claim was true then but may have moved on; verify any current state (branches, PRs, issues) before acting on it.`,
    ...(file ? [`The document is also saved at ${file}.`] : []),
    'Reply with a short confirmation: the goal as you understand it, and the next steps you will take. Do not start the work yet; the user\'s next request follows in this session.',
    '',
    '--- HANDOFF DOCUMENT ---',
    handoff,
    '--- END HANDOFF DOCUMENT ---',
  ].join('\n');
}

/** A collision-free markdown file name; the host confines the write to its
 *  own temporary handoff directory. */
export function handoffFileName(nodeId: string, stamp = Date.now()): string {
  const safe = nodeId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'handoff';
  return `thoughtdag-handoff-${stamp}-${safe}.md`;
}

// A tiny DSH plugin the DSH runtime mounts for its own turns. It ships no
// user-facing UI: it gives the ACP client the few host services ACP omits —
// ask_user_question forwarding, a native session fork, session rename and
// the canvas's permission preset (including Auto review) on creation/resume.
// It also forwards live assistant text while a step streams, so the canvas
// can show it before ACP commits the message; the canvas turns it into
// process narration once the step starts a tool call.
//
// The parent process passes everything through environment variables:
//   THOUGHTDAG_DSH_BRIDGE_URL / _TOKEN  forward user questions to the canvas
//   THOUGHTDAG_DSH_PERMISSION           preset for every root session created
//   THOUGHTDAG_DSH_RENAME               { sessionId, title, out } rename one session
//   THOUGHTDAG_DSH_FORK                 { sourceId, entryId, out } fork one session
//
// File results are written atomically to `out` so the parent can await them.

import { randomUUID } from 'node:crypto'
import { rename, writeFile } from 'node:fs/promises'

export const name = 'thoughtdag-dsh-bridge'

function specOf(name) {
  const raw = process.env[name]
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

async function writeOut(file, value) {
  if (!file) return
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
  await rename(tmp, file)
}

const errorText = (error) => error instanceof Error ? error.message : String(error)

/** The inclusive event seq a fork inherits through. A turn boundary ends at
 *  its turn/end; an item id names the turn that owns that user or assistant
 *  message. Without an item id the last completed turn is used. */
export function forkBoundary(events, { entryId, atSeq } = {}) {
  if (Number.isInteger(atSeq) && events[atSeq]?.seq === atSeq) return atSeq
  if (typeof entryId === 'string' && entryId) {
    let openTurn = null
    let wantedTurn = null
    for (const event of events) {
      if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') { openTurn = event.data.turn; continue }
      if (event?.type === 'turn/end' && typeof event.data?.turn === 'number') { if (openTurn === event.data.turn) openTurn = null; continue }
      if (event?.type === 'user/message' && event.data?.id === entryId) wantedTurn = openTurn ?? wantedTurn
      if (event?.type === 'assistant/message' && event.data?.message?.id === entryId) wantedTurn = event.data?.turn ?? openTurn ?? wantedTurn
    }
    if (wantedTurn === null) return undefined
    const end = events.find((event) => event?.type === 'turn/end' && event.data?.turn === wantedTurn)
    return end?.seq
  }
  let last
  for (const event of events) if (event?.type === 'turn/end' && typeof event.data?.turn === 'number') last = event
  return last?.seq
}

async function forkSession(ctx, spec) {
  let observation
  try {
    const query = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
    if (!query) throw new Error('sessionQuery service is unavailable')
    observation = await query.observeSession(spec.sourceId)
    const stored = await observation.data.readEvents(0, observation.persistedEventCount ?? observation.cursor + 1)
    const at = forkBoundary(stored, spec)
    if (at === undefined) throw new Error(`no completed turn to fork from in session "${spec.sourceId}"`)
    const childId = `session-${randomUUID()}`
    const child = await observation.data.fork(childId, {
      at,
      ...(typeof spec.cwd === 'string' && spec.cwd ? { meta: { cwd: spec.cwd } } : {}),
    })
    await child.close()
    await writeOut(spec.out, { ok: true, sessionId: childId })
  } catch (error) {
    await writeOut(spec.out, { ok: false, error: errorText(error) }).catch(() => {})
  } finally {
    try { observation?.[Symbol.dispose]?.() } catch { /* observation already gone */ }
  }
}

export function apply(ctx) {
  const mode = process.env.THOUGHTDAG_DSH_PERMISSION
  if (mode) {
    ctx.on('agent/created', ({ agent }) => {
      if (!agent?.session || agent.session.header?.origin === 'subagent') return
      const presets = ctx.get?.('permissionPresets') ?? ctx.permissionPresets
      if (!presets || typeof presets.set !== 'function') return
      try { presets.set(agent.session, mode) } catch (error) {
        ctx.logger?.warn?.(`thoughtdag: could not apply permission preset "${mode}": ${errorText(error)}`)
      }
    })
  }

  const renameSpec = specOf('THOUGHTDAG_DSH_RENAME')
  if (renameSpec) {
    ctx.on('agent/created', async ({ agent }) => {
      if (!agent?.session || agent.session.header?.origin === 'subagent') return
      if (agent.session.id !== renameSpec.sessionId) return
      try {
        const titles = ctx.get?.('sessionTitle') ?? ctx.sessionTitle
        if (!titles || typeof titles.rename !== 'function') throw new Error('sessionTitle service is unavailable')
        const accepted = titles.rename(agent.session, renameSpec.title)
        await writeOut(renameSpec.out, { ok: true, title: accepted?.title ?? renameSpec.title })
      } catch (error) {
        await writeOut(renameSpec.out, { ok: false, error: errorText(error) }).catch(() => {})
      }
    })
  }

  const bridge = process.env.THOUGHTDAG_DSH_BRIDGE_URL
  if (bridge) {
    const token = process.env.THOUGHTDAG_DSH_BRIDGE_TOKEN ?? ''
    // ACP sends assistant messages only after the model finishes the whole
    // step. DSH's agent loop also publishes process-local `agent/assistant-
    // stream` frames: start, transient chunks, end. Forward the text while
    // the model produces it as provisional narration; once the step starts a
    // tool-call block, tell the canvas that this text is process narration
    // under DSH's own rule (a message with tool calls is narration, the last
    // tool-free message is the answer). The tool-free case stays provisional
    // until the committed ACP answer replaces it.
    const attempts = new Map()
    const queue = []
    let pumping = false
    const livePending = new Map()
    let liveTimer = null
    let lastLiveFlush = 0
    const forward = (frame) => {
      queue.push(frame)
      if (pumping) return
      pumping = true
      void (async () => {
        while (queue.length > 0) {
          const next = queue.shift()
          try {
            await fetch(`${bridge}/stream`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
              body: JSON.stringify(next),
            })
          } catch { /* an older host or a closed runtime has no stream endpoint */ }
        }
        pumping = false
      })()
    }
    const flushLive = () => {
      if (liveTimer !== null) { clearTimeout(liveTimer); liveTimer = null }
      lastLiveFlush = Date.now()
      for (const pending of livePending.values()) {
        if (!pending.text) continue
        forward({
          type: 'live',
          sessionId: pending.attempt.sessionId,
          attemptId: pending.attempt.attemptId,
          turn: pending.attempt.turn,
          step: pending.attempt.step,
          text: pending.text,
        })
      }
      livePending.clear()
    }
    const queueLive = (attempt, text) => {
      const key = `${attempt.sessionId}\0${attempt.attemptId}`
      const pending = livePending.get(key) ?? { attempt, text: '' }
      pending.text += text
      livePending.set(key, pending)
      if (liveTimer !== null) return
      // Leading edge, then at most ~16 updates a second: a fast model emits
      // hundreds of deltas, and each one would otherwise be its own fetch.
      const wait = Math.max(0, 60 - (Date.now() - lastLiveFlush))
      liveTimer = setTimeout(flushLive, wait)
    }
    const sendText = (attempt, text, delta) => {
      if (!text) return
      forward({
        type: delta ? 'process-delta' : 'process',
        sessionId: attempt.sessionId,
        attemptId: attempt.attemptId,
        turn: attempt.turn,
        step: attempt.step,
        text,
      })
    }
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!frame || !agent?.session?.id) return
      if (frame.type === 'start') {
        attempts.set(frame.attemptId, {
          sessionId: agent.session.id, attemptId: frame.attemptId,
          turn: frame.turn, step: frame.step, text: '', process: false,
        })
        return
      }
      const attempt = attempts.get(frame.attemptId)
      if (!attempt) return
      if (frame.type === 'end') {
        flushLive()
        forward({ type: 'live-clear', sessionId: attempt.sessionId, attemptId: attempt.attemptId })
        attempts.delete(frame.attemptId)
        return
      }
      if (frame.type !== 'chunk') return
      const chunk = frame.chunk
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
        if (attempt.process) sendText(attempt, chunk.text, true)
        else {
          attempt.text += chunk.text
          queueLive(attempt, chunk.text)
        }
        return
      }
      const toolCall = (chunk?.type === 'block-start' && chunk.blockType === 'tool-call')
        || chunk?.type === 'tool-call-delta'
      if (!toolCall || attempt.process) return
      attempt.process = true
      // Flush the provisional text first, then commit it as process. The
      // full text travels with the marker so a dropped live frame cannot
      // leave a gap between what was shown and what the ACP copy contains.
      flushLive()
      forward({
        type: 'live-process',
        sessionId: attempt.sessionId,
        attemptId: attempt.attemptId,
        turn: attempt.turn,
        step: attempt.step,
        text: attempt.text,
      })
    })

    ctx.on('user-questions/request', async (request) => {
      const questions = Array.isArray(request?.questions) ? request.questions : []
      const response = await fetch(`${bridge}/question`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId: request?.agent?.session?.id ?? null, questions }),
        ...(request?.signal ? { signal: request.signal } : {}),
      })
      if (!response.ok) throw new Error(`thoughtdag bridge answered HTTP ${response.status}`)
      const answer = await response.json()
      if (answer?.cancelled) return { answers: questions.map((question) => ({ id: question.id, selected: [] })) }
      const given = Array.isArray(answer?.answers) ? answer.answers : []
      return {
        answers: questions.map((question) => {
          const item = given.find((entry) => entry && entry.id === question.id)
          const selected = Array.isArray(item?.selected) ? item.selected.filter((label) => typeof label === 'string') : []
          const custom = typeof item?.custom === 'string' && item.custom ? item.custom : undefined
          return { id: question.id, selected, ...(custom === undefined ? {} : { custom }) }
        }),
      }
    }, true)
  }

  const forkSpec = specOf('THOUGHTDAG_DSH_FORK')
  if (forkSpec) {
    const run = (scope) => { void forkSession(scope, forkSpec) }
    if (typeof ctx.inject === 'function') ctx.inject(['sessionQuery'], (scope) => run(scope))
    else run(ctx)
  }
}

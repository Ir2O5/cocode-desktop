// Stand-in for @deepseek-ai/dsh-session/fork: the event prefix an agent inherits
// when a conversation is forked. tencent-connect/dsh-qqbot calls buildForkSeed
// while opening a session; without this module the import fails and the fork
// seed is silently dropped. The algorithm is DSH's own (prefix, an inherited
// cut, then synthetic closers for an open tail), kept here so the plugin gets
// the same events a real Harness would hand it.

const SessionSeq = (value) => value

const CLOSER_TEXT = {
  started: 'The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
  notStarted: 'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'
}

/** Synthetic events that balance an open tail turn (DSH's repair.ts). */
function openTurnClosers(events, cause) {
  let openTurn = null
  let openStep = null
  const pending = new Map()
  let last
  for (const event of events) {
    last = { seq: event.seq, time: event.time }
    switch (event.type) {
      case 'turn/start':
        openTurn = event.data.turn
        openStep = null
        pending.clear()
        break
      case 'turn/end':
        openTurn = null
        openStep = null
        pending.clear()
        break
      case 'step/start':
        openStep = event.data.step
        break
      case 'step/end':
        openStep = null
        pending.clear()
        break
      case 'assistant/message':
        for (const block of (event.data.message && event.data.message.content) || []) {
          if (block && block.type === 'tool-call') pending.set(block.id, { turn: event.data.turn, step: event.data.step })
        }
        break
      case 'tool/call': {
        const entry = pending.get(event.data.callId)
        if (entry) entry.callSeq = event.seq
        break
      }
      case 'tool/result': {
        const callId = event.data && event.data.message && event.data.message.source && event.data.message.source.callId
        const entry = pending.get(callId)
        if (event.surfaceOp === 'append' && entry && entry.turn === event.data.turn && entry.step === event.data.step) pending.delete(callId)
        break
      }
      default:
        break
    }
  }
  if (openTurn === null || !last) return []
  let seq = last.seq + 1
  const time = last.time
  const closers = []
  for (const [callId, { turn, step, callSeq }] of pending) {
    const started = callSeq !== undefined
    closers.push({
      type: 'tool/result',
      seq: SessionSeq(seq++),
      time,
      data: {
        turn,
        step,
        message: {
          id: `forked-tool-result-${callId}-${seq}`,
          role: 'tool',
          toolCallId: callId,
          isError: true,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: started ? CLOSER_TEXT.started : CLOSER_TEXT.notStarted }]
        },
        error: started
          ? { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' }
          : { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' }
      },
      surfaceOp: 'append',
      ...(started ? { sourceEventSeqs: [callSeq] } : {})
    })
  }
  if (openStep !== null) closers.push({ type: 'step/end', seq: SessionSeq(seq++), time, data: { turn: openTurn, step: openStep } })
  closers.push({ type: 'turn/end', seq: SessionSeq(seq++), time, data: { turn: openTurn, reason: { kind: cause.kind } } })
  return closers
}

export function buildForkSeed(events, boundary) {
  if (!Array.isArray(events) || boundary < 0 || boundary >= events.length) throw new TypeError('buildForkSeed needs an existing event boundary')
  const prefix = events.slice(0, boundary + 1)
  prefix.push({ type: 'session/end-seed', seq: SessionSeq(boundary + 1), time: events[boundary].time, data: { inherited: true } })
  return prefix.concat(openTurnClosers(prefix, { kind: 'forked' }))
}

export default { buildForkSeed }

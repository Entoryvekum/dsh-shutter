import { Session } from '@deepseek-ai/dsh-session-store'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import assert from 'node:assert/strict'
import {
  KNOWN_SESSION_EVENT_TYPES,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as format from '@deepseek-ai/dsh-session-format-v3-to-v4'

/** Actual original JSONL/format contract shared by source and packed-host tests. No
 * replacement is issued in idle/proposed positions; child context has its own real step. */
export async function verifyJsonlSystemReplacementColdRead(ctx) {
  const cases = []
  let parent
  for (const mode of ['active-tail', 'active-complete', 'inherited-active']) {
    const id = SessionId(`format-cold-${mode}`),
      inherited = mode === 'inherited-active' ? parent.events : []
    const seed =
      inherited.length === 0
        ? undefined
        : [
            ...inherited,
            {
              type: 'session/end-seed',
              seq: inherited.length,
              time: 1700000000000,
              data: { inherited: true },
            },
          ]
    const log = checkSessionLog(
      id,
      {
        id,
        version: 4,
        createdAt: 1700000000000,
        isSeeded: inherited.length !== 0,
        delegationDepth: 0,
        ...(inherited.length === 0 ? {} : { parentSession: parent.id }),
      },
      seed,
      SessionLogOffset(inherited.length),
      'snapshot',
    )
    const session = Session.fromData(new ArraySessionData(log, ctx.sessionData), {
      mode: 'create',
      projections: ctx.sessions.messageProjections,
    })
    const events = seed === undefined ? [] : [...seed],
      turn = mode === 'inherited-active' ? 2 : 1
    events.push(session.append('turn/start', { turn }))
    events.push(session.append('step/start', { turn, step: 1 }))
    if (inherited.length === 0) {
      events.push(
        session.append(
          'system/message',
          { turn, step: 1, message: createSystemMessage('protected head') },
          { surfaceOp: 'append' },
        ),
      )
      for (const text of ['source A', 'source B'])
        events.push(
          session.append(
            'user/message',
            createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }),
            { surfaceOp: 'append' },
          ),
        )
    }
    const head = events.find(
      (event) => event.type === 'system/message' && event.surfaceOp === 'append',
    )
    const sources = session.surface.nodes.filter((seq) => seq !== head.seq)
    const carrier = session.append(
      'system/message',
      { turn, step: 1, message: createSystemMessage('') },
      {
        surfaceOp: { op: 'replace', startSeq: sources[0], endSeq: sources.at(-1) },
        sourceEventSeqs: sources,
      },
    )
    events.push(carrier)
    if (mode !== 'active-tail') {
      events.push(session.append('step/end', { turn, step: 1 }))
      events.push(session.append('turn/end', { turn, reason: { kind: 'completed' } }))
    }
    const writer = await ctx.sessionPersistence.create(session.header, {
      inheritedEventCount: SessionLogOffset(inherited.length),
    })
    try {
      await writer.append(events)
      await writer.flush()
    } finally {
      await writer.close()
    }
    for (let repetition = 0; repetition < 2; repetition++) {
      const reader = await ctx.sessionPersistence.open(id, 'read')
      try {
        const cold = await reader.read(0)
        assert.deepEqual(cold.events, events)
        assert.equal(reader.inheritedEventCount, inherited.length)
        format.assertReleasedV4Relationships(
          {
            header: reader.header,
            events: cold.events,
            inheritedEventCount: reader.inheritedEventCount,
          },
          KNOWN_SESSION_EVENT_TYPES,
        )
        const restored = Session.fromData(
          new ArraySessionData(
            checkSessionLog(id, reader.header, cold.events, reader.inheritedEventCount, 'snapshot'),
            ctx.sessionData,
          ),
          { mode: 'create', projections: ctx.sessions.messageProjections },
        )
        assert.equal(restored.firstLiveSeq, events.length)
        assert.deepEqual([...restored.surface.nodes], [...session.surface.nodes])
        assert.deepEqual(restored.deriveMessages(), session.deriveMessages())
        assert.deepEqual(cold.events[carrier.seq].data, carrier.data)
      } finally {
        await reader.close()
      }
    }
    cases.push({
      mode,
      eventCount: events.length,
      carrierSeq: carrier.seq,
      inheritedEventCount: inherited.length,
      stepStartCount: events.filter((event) => event.type === 'step/start').length,
    })
    if (mode === 'active-complete') parent = { id, events }
  }
  return cases
}

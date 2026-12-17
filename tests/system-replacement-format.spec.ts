import { testSession } from './test-session.js'
import { describe, expect, it } from 'vitest'
import { type Session, KNOWN_SESSION_EVENT_TYPES, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { createSystemMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { RetryId } from '@deepseek-ai/dsh-llm-retry'
import type { LlmRetryEventData } from '@deepseek-ai/dsh-llm-retry'
import type {
  SessionFormatArtifact,
  SessionFormatEvent,
  SessionFormatMigrationContext,
} from '@deepseek-ai/dsh-session-format'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'

import * as format from '@deepseek-ai/dsh-session-format-v3-to-v4'

const user = (text: string) =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
let serial = 0

function fixture() {
  const id = SessionId(`format-context-${++serial}`)
  const session = testSession(id, [], {
    id,
    version: 4,
    createdAt: Date.now(),
    isSeeded: false,
    delegationDepth: 0,
  })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const head = session.append(
    'system/message',
    { turn: 1, step: 1, message: createSystemMessage('protected actual global head') },
    { surfaceOp: 'append' },
  )
  session.append('user/message', user('first target part'), { surfaceOp: 'append' })
  session.append('user/message', user('second target part'), { surfaceOp: 'append' })
  return {
    session,
    head,
    close() {
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
    replace(position: { turn: number; step: number }, text = '') {
      const sources = session.surface.nodes.filter((seq) => seq !== head.seq)
      return session.append(
        'system/message',
        { ...position, message: createSystemMessage(text) },
        {
          surfaceOp: { op: 'replace', startSeq: sources[0]!, endSeq: sources.at(-1)! },
          sourceEventSeqs: sources,
        },
      )
    },
  }
}

function artifact(session: Session): SessionFormatArtifact {
  const codec = format.releasedV4SessionFormatCodec
  const physicalHeader = codec.encodeHeader(
    JSON.parse(JSON.stringify(session.header)),
    session.inheritedEventCount,
  )
  return {
    header: codec.decodeHeader(physicalHeader),
    inheritedEventCount: session.inheritedEventCount,
    events: JSON.parse(JSON.stringify(session.snapshotEvents())) as SessionFormatEvent[],
  }
}
function validate(session: Session): SessionFormatArtifact {
  const source = artifact(session),
    before = JSON.stringify(source)
  expect(format.restoreReleasedV4Artifact(source, KNOWN_SESSION_EVENT_TYPES)).toBe(source)
  expect(JSON.stringify(source)).toBe(before) // Validation never rewrites lifecycle or coordinates.
  return source
}
function roundTrip(source: SessionFormatArtifact): SessionFormatArtifact {
  const codec = format.releasedV4SessionFormatCodec,
    header = codec.encodeHeader(source.header, source.inheritedEventCount)
  const decoder = codec.createDecoder(header, 'strict'),
    events: SessionFormatEvent[] = []
  const context: SessionFormatMigrationContext = {
    emitEvent(event) {
      events.push(event)
    },
    emitRun(run) {
      for (const event of run.expand()) events.push(event)
    },
  }
  for (const event of source.events) decoder.decodeRow(codec.encodeEvent(event), context)
  const inheritedEventCount = decoder.finish(context)
  return format.restoreReleasedV4Artifact(
    { header: decoder.header, events, inheritedEventCount },
    KNOWN_SESSION_EVENT_TYPES,
  )
}

/** Actual public retry payloads and a real request header; no retry execution or timer runs. */
function retryFixture(position: 'before' | 'active-replacement' = 'before') {
  const f = fixture(),
    retryId = RetryId('one-real-policy-chain')
  f.session.append('request/header', {
    reason: 'change',
    header: { config: { provider: 'retry-provider', model: 'fixed' } },
  })
  if (position === 'active-replacement') f.replace({ turn: 1, step: 1 })
  const data = (
    retry: number,
    patch: Partial<
      Pick<LlmRetryEventData, 'retryId' | 'turn' | 'step' | 'provider' | 'policyKey'>
    > = {},
  ): LlmRetryEventData => ({
    retryId,
    turn: 1,
    step: 1,
    provider: 'retry-provider',
    policyKey: 'fixed-policy',
    mode: 'normal',
    maxRetries: 5,
    delayMs: 1,
    failure: { code: 'TRANSPORT', message: 'actual retryable failure' },
    retry,
    ...patch,
  })
  return {
    ...f,
    data,
    schedule(retry: number, patch?: Parameters<typeof data>[1]) {
      return f.session.append('llm/retry', data(retry, patch))
    },
    start(
      retry: number,
      patch: Partial<Pick<LlmRetryEventData, 'retryId' | 'turn' | 'step'>> = {},
    ) {
      return f.session.append('llm/retry-started', { retryId, turn: 1, step: 1, retry, ...patch })
    },
  }
}

describe('controlled V4 system surface replacement relationship', () => {
  it('preserves the existing V3 conversion and its explicit historical-child prerequisite', () => {
    const f = fixture()
    f.close()
    const source = artifact(f.session),
      sourceHeader = { ...source.header, version: 3 }
    const targetHeader = format.sessionFormatV3ToV4.migrateHeader(sourceHeader)
    const input = {
      sourceHeader,
      targetHeader,
      sourceInheritedEventCount: 0,
      sourceKind: 'decoded' as const,
    }
    expect(() => format.sessionFormatV3ToV4.createStage(input)).toThrow(
      'explicit historical child facts',
    )
    const stage = format.createSessionFormatV3ToV4([]).createStage(input),
      events: SessionFormatEvent[] = []
    const context: SessionFormatMigrationContext = {
      emitEvent(event) {
        events.push(event)
      },
      emitRun(run) {
        for (const event of run.expand()) events.push(event)
      },
    }
    for (const event of source.events) stage.transformEvent(event, context)
    const inheritedEventCount = stage.finish(context)
    expect(
      format.restoreReleasedV4Artifact(
        { header: targetHeader, inheritedEventCount, events },
        KNOWN_SESSION_EVENT_TYPES,
      ),
    ).toEqual(source)
  })

  it('round-trips a system replacement only after a real active step starts', () => {
    const f = fixture(),
      event = f.replace({ turn: 1, step: 1 })
    const source = validate(f.session)
    expect(roundTrip(source)).toEqual(source)
    expect(source.events[event.seq]!.data).toEqual(event.data)
  })

  it.each(['idle', 'proposed', 'proposed-tail'] as const)(
    'rejects %s replacement without inventing a step or retroactively repairing it',
    (position) => {
      const f = fixture()
      f.close()
      if (position !== 'idle') f.session.append('turn/start', { turn: 2 })
      f.replace({ turn: position === 'idle' ? 1 : 2, step: 1 })
      expect(() => validate(f.session)).toThrow('open turn and step')
      if (position === 'proposed') {
        f.session.append('step/start', { turn: 2, step: 1 })
        expect(() => validate(f.session)).toThrow('open turn and step')
      }
    },
  )

  it('requires the real non-first step, and stale coordinates cannot become a context allowance', () => {
    const wrong = fixture()
    wrong.session.append('step/end', { turn: 1, step: 1 })
    wrong.replace({ turn: 1, step: 2 })
    expect(() => validate(wrong.session)).toThrow('open turn and step')
    const f = fixture()
    f.session.append('step/end', { turn: 1, step: 1 })
    f.session.append('step/start', { turn: 1, step: 2 })
    f.replace({ turn: 1, step: 2 })
    expect(roundTrip(validate(f.session))).toEqual(artifact(f.session))
    expect(f.session.snapshotEvents().filter((event) => event.type === 'step/start')).toHaveLength(
      2,
    )
  })

  it('uses a real active child step after a fixed inherited parent without modifying that parent', () => {
    const parent = fixture()
    parent.replace({ turn: 1, step: 1 })
    parent.close()
    const seed = parent.session.snapshotEvents(),
      before = JSON.stringify(seed),
      id = SessionId('format-child')
    const child = testSession(
      id,
      seed,
      { ...parent.session.header, id, isSeeded: true, parentSession: parent.session.id },
      SessionLogOffset(seed.length),
    )
    child.append('turn/start', { turn: 2 })
    child.append('step/start', { turn: 2, step: 1 })
    const sources = child.surface.nodes.filter((seq) => seq !== parent.head.seq)
    child.append(
      'system/message',
      { turn: 2, step: 1, message: createSystemMessage('real active child context') },
      {
        surfaceOp: { op: 'replace', startSeq: sources[0]!, endSeq: sources.at(-1)! },
        sourceEventSeqs: sources,
      },
    )
    const source = validate(child)
    expect(roundTrip(source)).toEqual(source)
    expect(JSON.stringify(seed)).toBe(before)
    expect(child.inheritedEventCount).toBe(seed.length)
    expect(child.snapshotEvents().filter((event) => event.type === 'step/start')).toHaveLength(2)
  })

  it.each([
    { turn: 0, step: 1 },
    { turn: 1, step: 0 },
    { turn: 2, step: 1 },
    { turn: 1, step: 2 },
  ])('rejects unproved idle coordinates $turn/$step', (coordinates) => {
    const f = fixture()
    f.close()
    f.replace(coordinates)
    expect(() => validate(f.session)).toThrow(
      coordinates.turn === 0 || coordinates.step === 0 ? 'must be positive' : 'open turn and step',
    )
  })

  it('does not mix a new turn with an old completed step number or tolerate stale positions during an active step', () => {
    const f = fixture()
    f.session.append('step/end', { turn: 1, step: 1 })
    f.session.append('step/start', { turn: 1, step: 2 })
    f.session.append('step/end', { turn: 1, step: 2 })
    f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    f.session.append('turn/start', { turn: 2 })
    f.replace({ turn: 2, step: 2 })
    expect(() => validate(f.session)).toThrow('open turn and step')
    const active = fixture()
    active.session.append('step/end', { turn: 1, step: 1 })
    active.session.append('step/start', { turn: 1, step: 2 })
    active.replace({ turn: 1, step: 1 })
    expect(() => validate(active.session)).toThrow('does not match an open turn and step')
  })

  it.each(['system-append', 'developer-append', 'tool-call', 'assistant-attempt'] as const)(
    'keeps the original closed-step rule for %s',
    (type) => {
      const f = fixture()
      f.close()
      const source = artifact(f.session),
        position = { turn: 1, step: 1 },
        seq = source.events.length
      let event: SessionFormatEvent
      if (type === 'system-append')
        event = {
          type: 'system/message',
          seq,
          time: seq,
          data: JSON.parse(
            JSON.stringify({ ...position, message: createSystemMessage('new append') }),
          ),
          surfaceOp: 'append',
        }
      else if (type === 'developer-append')
        event = {
          type: 'developer/message',
          seq,
          time: seq,
          data: {
            ...position,
            message: {
              id: 'developer-1',
              role: 'developer',
              source: { kind: 'runtime-context' },
              content: [{ type: 'text', text: 'plain injected content' }],
            },
          },
          surfaceOp: 'append',
        }
      else if (type === 'tool-call')
        event = {
          type: 'tool/call',
          seq,
          time: seq,
          data: {
            ...position,
            callId: ToolCallId('not-an-open-step'),
            name: 'read',
            arguments: '{}',
          },
        }
      else event = { type: 'assistant/attempt', seq, time: seq, data: { ...position, stream: [] } }
      expect(() =>
        format.restoreReleasedV4Artifact(
          { ...source, events: [...source.events, event] },
          KNOWN_SESSION_EVENT_TYPES,
        ),
      ).toThrow('open turn and step')
    },
  )

  it('retains exact nonmonotonic source order, protected head checks and the full hidden marker through the actual codec', () => {
    const f = fixture(),
      original = f.session.surface.nodes[1]!
    f.session.append('user/message', user('rewritten current source'), {
      surfaceOp: { op: 'replace', startSeq: original, endSeq: original },
      sourceEventSeqs: [original],
    })
    const sources = f.session.surface.nodes.filter((seq) => seq !== f.head.seq)
    expect(sources.some((seq, index) => index > 0 && seq < sources[index - 1]!)).toBe(true)
    const message = buildReplacementCarrier({
      decisionKey: '["original-owner",19]',
      ownerSessionId: f.session.id,
      choice: {
        blockNumber: 1,
        hash: Buffer.alloc(32, 1).toString('base64url'),
        targetRepresentation: 'hidden',
      },
      text: null,
    })
    if (message.role !== 'system') throw new Error('Hidden codec did not build a system carrier')
    const event = f.session.append(
      'system/message',
      { turn: 1, step: 1, message },
      {
        surfaceOp: { op: 'replace', startSeq: sources[0]!, endSeq: sources.at(-1)! },
        sourceEventSeqs: sources,
      },
    )
    const source = validate(f.session),
      result = roundTrip(source)
    expect(result.events[event.seq]).toEqual(source.events[event.seq])
    expect(result.events[event.seq]!.sourceEventSeqs).toEqual(sources)
    const damaged = structuredClone(source),
      last = damaged.events[event.seq]!
    Object.assign(last, { sourceEventSeqs: sources.slice(1) })
    expect(() => format.restoreReleasedV4Artifact(damaged, KNOWN_SESSION_EVENT_TYPES)).toThrow(
      'omit a shadowed surface node',
    )
    const head = fixture()
    const all = head.session.surface.nodes
    const headEvent = head.session.append(
      'system/message',
      { turn: 1, step: 1, message: createSystemMessage('legal single head update') },
      {
        surfaceOp: { op: 'replace', startSeq: all[0]!, endSeq: all[0]! },
        sourceEventSeqs: [all[0]!],
      },
    )
    validate(head.session)
    const badHead = artifact(head.session)
    Object.assign(badHead.events[headEvent.seq]!, {
      surfaceOp: { op: 'replace', startSeq: all[0]!, endSeq: all.at(-1)! },
      sourceEventSeqs: all,
    })
    expect(() => format.restoreReleasedV4Artifact(badHead, KNOWN_SESSION_EVENT_TYPES)).toThrow(
      'protected system head',
    )
  })

  it('retains the same real retry chain across active system replacements without inventing additional steps', () => {
    const f = retryFixture()
    f.schedule(1)
    f.start(1)
    f.replace({ turn: 1, step: 1 })
    f.schedule(2)
    f.start(2)
    f.replace({ turn: 1, step: 1 })
    f.schedule(3)
    f.start(3)
    const source = validate(f.session)
    expect(roundTrip(source)).toEqual(source)
    expect(
      source.events.filter((event) => event.type === 'step/start').map((event) => event.data),
    ).toEqual([{ turn: 1, step: 1 }])
    f.session.append('step/end', { turn: 1, step: 1 })
    f.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    validate(f.session)
    f.schedule(4)
    expect(() => validate(f.session)).toThrow('llm/retry does not match the current turn and step')
  })

  it.each(['before', 'active-replacement'] as const)(
    'does not let a %s context slot advance retry step ownership',
    (position) => {
      const f = retryFixture(position)
      f.schedule(1, { step: 2 })
      expect(() => validate(f.session)).toThrow(
        'llm/retry does not match the current turn and step',
      )
    },
  )

  it.each(['before', 'active-replacement'] as const)(
    'preserves provider, ordinal and chain-identity refusal %s',
    (position) => {
      const cases = [
        {
          prior: false,
          retry: 1,
          patch: { provider: 'different-provider' },
          error: 'provider does not match',
        },
        { prior: false, retry: 2, patch: {}, error: 'skips its policy attempt sequence' },
        { prior: true, retry: 1, patch: {}, error: 'skips its policy attempt sequence' },
        {
          prior: true,
          retry: 2,
          patch: { retryId: RetryId('another-id') },
          error: 'must keep one retryId per policy chain',
        },
        {
          prior: true,
          retry: 1,
          patch: { policyKey: 'another-policy' },
          error: 'must keep one retryId per policy chain',
        },
        {
          prior: false,
          retry: 1,
          patch: { turn: 2 },
          error: 'does not match the current turn and step',
        },
      ] as const
      for (const scenario of cases) {
        const f = retryFixture(position)
        if (scenario.prior) f.schedule(1)
        f.schedule(scenario.retry, scenario.patch)
        expect(() => validate(f.session)).toThrow(scenario.error)
      }
    },
  )

  it.each(['before', 'active-replacement'] as const)(
    'keeps retry-started tied to one exact prior schedule %s',
    (position) => {
      const missing = retryFixture(position)
      missing.start(1)
      expect(() => validate(missing.session)).toThrow('pairs no prior scheduled attempt')
      const changed = retryFixture(position)
      changed.schedule(1)
      changed.start(1, { step: 2 })
      expect(() => validate(changed.session)).toThrow('changes scheduled coordinates')
      const duplicate = retryFixture(position)
      duplicate.schedule(1)
      duplicate.start(1)
      duplicate.start(1)
      expect(() => validate(duplicate.session)).toThrow('repeats one scheduled attempt')
    },
  )
})

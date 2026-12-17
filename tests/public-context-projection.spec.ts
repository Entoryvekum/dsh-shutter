import { testSession } from './test-session.js'
import { createSystemMessage, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, deriveEventMessage } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  ShutterProjectionMetadata,
  publicShutterMessages,
} from '../src/source/shutter-context-projection.js'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { readModelSurface } from '../src/source/model-context.js'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import {
  measureCapturedModelContext,
  measureFixedBlockReadings,
} from '../src/measurement/fixed-context-readings.js'
import { nativeResult } from '../src/runtime/native-result.js'
import { fixedContextFixture } from './fixed-context-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

function fixture(projection?: SessionMessageProjection) {
  const session = testSession(
    SessionId('public-boundary-source'),
    undefined,
    undefined,
    undefined,
    projection === undefined ? [] : [projection],
  )
  const events: SessionEvent[] = []
  const start = session.append(
    'user/message',
    createBlockStart(1, Buffer.alloc(32, 1).toString('base64url')),
    { surfaceOp: 'append' },
  )
  events.push(start)
  const body = session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'actual original body' }],
    }),
    { surfaceOp: 'append' },
  )
  events.push(body)
  const metadata = new ShutterProjectionMetadata(structuredClone(events))
  return {
    session,
    events,
    metadata,
    start,
    body,
    observe(event: SessionEvent) {
      events.push(event)
      metadata.observe(event)
    },
    project() {
      this.observe(
        session.append('request/header', {
          reason: 'initial',
          header: {
            config: { provider: 'controlled', model: 'fixed' },
          },
        }),
      )
    },
  }
}

describe('public hot model input with narrow actual boundary sources', () => {
  it.each(['raw', 'reduced', 'minimal'] as const)(
    'matches cold Native counting for %s, hidden boundaries and ordinary nulls',
    async (representation) => {
      const f = fixedContextFixture({ representation, leadingHidden: true, extraMembers: true })
      const metadata = new ShutterProjectionMetadata(structuredClone(f.input.rawPrefix))
      const capture = metadata.capturePublic(f.session),
        meter = new ContextMeter(nativeArtifacts.meter)
      try {
        const messages = publicShutterMessages(capture, f.input.capture.firstManagedRawBoundary)
        expect(messages).toEqual(f.session.deriveMessages())
        expect(capture.sourceSeqs).toContain(
          f.input.surface.nodes.find((node) => node.message === null)!.seq,
        )
        const hot = await nativeResult(
          measureCapturedModelContext(
            f.input.capture,
            capture,
            f.input.controls,
            f.input.controlOverrides,
            meter,
          ),
        )
        const cold = await nativeResult(
          measureFixedBlockReadings({ ...f.input, targets: [] }, meter),
        )
        expect(hot).toEqual(cold.context)
        metadata.clear()
        expect(publicShutterMessages(capture, f.input.capture.firstManagedRawBoundary)).toEqual(
          messages,
        )
      } finally {
        metadata.clear()
        await meter.dispose()
      }
    },
  )

  it('keeps a plain null and ordinary prefix before start1 in place', () => {
    const session = testSession(SessionId('ordinary-null-before-start'))
    const events = [
      session.append(
        'system/message',
        { turn: 1, step: 1, message: createSystemMessage('') },
        { surfaceOp: 'append' },
      ),
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'ordinary prefix before first tag' }],
        }),
        { surfaceOp: 'append' },
      ),
      session.append(
        'user/message',
        createBlockStart(1, Buffer.alloc(32, 1).toString('base64url')),
        { surfaceOp: 'append' },
      ),
    ]
    const metadata = new ShutterProjectionMetadata(events),
      capture = metadata.capturePublic(session)
    expect(publicShutterMessages(capture, 0)).toEqual(
      readModelSurface(events, foldSurface(events)).nodes.flatMap((node) =>
        node.message === null ? [] : [node.message],
      ),
    )
    expect(capture.sources.map((source) => source.kind)).toEqual(['ordinary', 'ordinary', 'start'])
  })

  it('rejects changing an actual visible carrier body through a public projection', () => {
    const projection: SessionMessageProjection = {
      type: 'request/header',
      project(_event, context) {
        const seq = context.nodes[0]!,
          original = deriveEventMessage(context.events[seq]!)!
        return new Map([
          [
            seq,
            freezeMessage({
              ...original,
              content: original.content.map((part) =>
                part.type === 'text' ? { ...part, text: part.text + ' altered' } : part,
              ),
            }),
          ],
        ])
      },
    }
    const f = fixture(projection),
      tag = readBlockTag(deriveEventMessage(f.start)!)!
    const end = f.session.append('user/message', createBlockEnd(tag), { surfaceOp: 'append' })
    f.observe(end)
    const carrier = buildReplacementCarrier({
      decisionKey: '["real",1]',
      ownerSessionId: f.session.id,
      choice: { blockNumber: 1, hash: tag.hash, targetRepresentation: 'minimal' },
      text: 'actual accepted summary',
    })
    if (carrier.role !== 'user') throw new Error('Expected actual visible carrier')
    f.observe(
      f.session.append('user/message', carrier, {
        surfaceOp: { op: 'replace', startSeq: f.start.seq, endSeq: end.seq },
        sourceEventSeqs: f.events.map((event) => event.seq),
      }),
    )
    expect(publicShutterMessages(f.metadata.capturePublic(f.session), 0)).toEqual(
      f.session.deriveMessages(),
    )
    f.project()
    expect(() => publicShutterMessages(f.metadata.capturePublic(f.session), 0)).toThrow()
  })

  it('keeps duplicate ordinary IDs and null sources without assigning guessed seqs to messages', () => {
    const f = fixture()
    f.observe(
      f.session.append(
        'system/message',
        { turn: 1, step: 1, message: createSystemMessage('') },
        { surfaceOp: 'append' },
      ),
    )
    if (f.body.type !== 'user/message') throw new Error('Fixture lost actual user identity')
    f.observe(f.session.append('user/message', f.body.data, { surfaceOp: 'append' }))
    const capture = f.metadata.capturePublic(f.session)
    expect(publicShutterMessages(capture, 0)).toEqual(f.session.deriveMessages())
    expect(
      capture.messages.map((message) => message.id).filter((id) => id === f.body.data.id),
    ).toHaveLength(2)
    expect(capture.boundaries).toHaveLength(1)
    expect(capture.sources).toHaveLength(4)
  })

  it('retains an already fixed projection after later source events and index cleanup', () => {
    const f = fixture(),
      capture = f.metadata.capturePublic(f.session)
    const tag = readBlockTag(deriveEventMessage(f.start)!)!
    f.observe(f.session.append('user/message', createBlockEnd(tag), { surfaceOp: 'append' }))
    f.observe(
      f.session.append(
        'user/message',
        createBlockStart(2, Buffer.alloc(32, 2).toString('base64url')),
        { surfaceOp: 'append' },
      ),
    )
    expect(publicShutterMessages(f.metadata.capturePublic(f.session), 0)).toHaveLength(4)
    f.metadata.clear()
    expect(publicShutterMessages(capture, 0)).toHaveLength(2)
    expect(capture.rawEnd).toBe(2)
  })

  it.each(['copy', 'swap'] as const)(
    'rejects a %s of real marker content through a foreign projected source',
    (mode) => {
      const projection: SessionMessageProjection = {
        type: 'request/header',
        project(_event, context) {
          const start = context.events[0]!,
            body = context.events[1]!
          const tagMessage = deriveEventMessage(start)!,
            bodyMessage = deriveEventMessage(body)!
          return new Map([
            [body.seq, freezeMessage({ ...tagMessage, id: bodyMessage.id })],
            ...(mode === 'swap'
              ? [[start.seq, freezeMessage({ ...bodyMessage, id: tagMessage.id })] as const]
              : []),
          ])
        },
      }
      const f = fixture(projection)
      f.project()
      const capture = f.metadata.capturePublic(f.session)
      expect(() => publicShutterMessages(capture, 0)).toThrow(
        mode === 'copy' ? 'actual boundary source' : 'Actual block tag is missing',
      )
    },
  )

  it('rejects model marker reordering, missing boundaries and source membership substitutions', () => {
    const f = fixture(),
      capture = f.metadata.capturePublic(f.session)
    expect(() =>
      publicShutterMessages({ ...capture, messages: capture.messages.slice(1) }, 0),
    ).toThrow('missing')
    expect(() =>
      publicShutterMessages({ ...capture, sourceSeqs: [...capture.sourceSeqs].reverse() }, 0),
    ).toThrow('exact fixed surface source')
    expect(() => publicShutterMessages({ ...capture, boundaries: [] }, 0)).toThrow(
      'Actual boundary',
    )
  })
})

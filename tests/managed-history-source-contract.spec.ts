import { testSession } from './test-session.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { AssistantStreamAccumulator, createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { assertManagedRequestBoundaries } from '../src/source/managed-history-validation.js'
import { SESSION_SCHEMA_SQL } from '../src/storage/core/schema.js'
import { acceptRaw } from '../src/storage/core/raw.js'
import { sealBlock } from '../src/storage/maintenance/seal.js'
import { captureContext, readBlock } from '../src/storage/reads/reads.js'
import { adoptRoutePrice } from '../src/storage/accounting/prices.js'
import { transaction } from '../src/storage/core/sql-domain.js'
import { blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import { waitForExecution } from '../src/runtime/execution.js'

const route = { provider: 'p', model: 'm' }

/** Same typed prior enrollment and real raw/seal commands as raw-seal.spec. This isolates
 * the helper's input contract. Session metadata witnesses are explicitly supplied component
 * input: this does NOT assert standard SDK re-enters a request while its tools are pending.
 * Token counts below use the actual pinned Native renderer, never a supplied token verdict. */
function source() {
  const db = new DatabaseSync(':memory:', { readBigInts: true, enableForeignKeyConstraints: true })
  db.exec(SESSION_SCHEMA_SQL)
  db.exec("INSERT INTO session_metadata VALUES ('raw','meter',NULL);INSERT INTO activities(kind) VALUES ('enrollment');INSERT INTO enrollments VALUES (1);INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0);INSERT INTO preparation_volume VALUES (0,0)")
  transaction(db, true, () => adoptRoutePrice(db, route, { fixedCost: 1, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] }))
  const session = testSession(SessionId('raw')), events: SessionEvent[] = []
  const ordinary = <T extends SessionEvent>(event: T): T => { acceptRaw(db, { kind: 'ordinary', event }); events.push(event); return event }
  const header = () => ordinary(session.append('request/header', { reason: 'initial', header: { config: route } }))
  const assistant = (content: readonly ContentBlock[]) => {
    const request = header(), stream = new AssistantStreamAccumulator()
    stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } })
    const event = session.append('assistant/message', { turn: 1, step: 1,
      message: createAssistantMessage({ source: route, content }), stream: [...stream.snapshot()] }, { surfaceOp: 'append' })
    acceptRaw(db, { kind: 'unassociated-settlement', event, requestHeader: request }); events.push(event)
    return event
  }
  const meter = new ContextMeter(nativeArtifacts.meter)
  return { db, session, events, ordinary, header, assistant, meter,
    async close() { db.close(); await meter.dispose() } }
}

describe('managed request proof tool source contract', () => {
  it.each([false, true])('supplements only the actual earlier reasoning call for a cross-block result (oversized=%s)', async oversized => {
    const f = source(), id = ToolCallId('cross-block-source')
    try {
      const start = createBlockStart(1, 'A'.repeat(43))
      f.ordinary(f.session.append('user/message', start, { surfaceOp: 'append' }))
      const call = f.assistant([{ type: 'reasoning', text: 'actual first-block source '.repeat(2000) },
        { type: 'tool-call', id, name: 'component-tool', arguments: '{}' }])
      const history = f.meter.countRange([call.data.message]), tokens = await history; await history.actual
      expect(tokens).toBeGreaterThan(4_000)
      const end = f.ordinary(f.session.append('user/message', createBlockEnd(readBlockTag(start)!), { surfaceOp: 'append' }))
      sealBlock(f.db, { blockNumber: blockNumber(1), endEvent: end,
        history: { tokens, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(end.seq + 1), anchorOffset: 0 } })
      f.ordinary(f.session.append('user/message', createBlockStart(2, 'B'.repeat(42) + 'A'), { surfaceOp: 'append' }))
      const result = f.ordinary(f.session.append('tool/result', { turn: 1, step: 1,
        message: createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text: oversized ? 'real result body '.repeat(2500) : 'small' }] }) }, { surfaceOp: 'append' }))
      f.ordinary(f.session.append('step/start', { turn: 2, step: 1 })); f.header()
      const source = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
      const completed = readBlock(f.db, { number: blockNumber(1) })
      if (completed === undefined) throw new Error('Source lost its actual completed seal')
      const original = f.meter.countRange.bind(f.meter), counted: unknown[] = []
      vi.spyOn(f.meter, 'countRange').mockImplementation((messages, signal) => { counted.push(messages); return original(messages, signal) })
      const validation = assertManagedRequestBoundaries(f.events, source, completed, f.meter, new AbortController().signal)
      if (oversized) await expect(validation).rejects.toThrow('crossed a request without its required block end')
      else await validation
      // Earlier call supplies tool geometry only. Its reasoning must not be billed again
      // as the next block's original content; the sole Native input is the actual result.
      expect(counted).toEqual([[result.data.message]])
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { await f.close() }
  })

  it('does not prove a missing boundary while an ordinary tool is still open', async () => {
    const f = source()
    try {
      f.ordinary(f.session.append('user/message', createBlockStart(1, 'A'.repeat(43)), { surfaceOp: 'append' }))
      f.assistant([{ type: 'text', text: 'large original with an ordinary open tool '.repeat(2000) },
        { type: 'tool-call', id: ToolCallId('ordinary-open'), name: 'component-tool', arguments: '{}' }])
      f.ordinary(f.session.append('step/start', { turn: 2, step: 1 })); f.header()
      const capture = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] }), counted = vi.spyOn(f.meter, 'countRange')
      await assertManagedRequestBoundaries(f.events, capture, null, f.meter, new AbortController().signal)
      expect(counted).not.toHaveBeenCalled()
      expect(f.db.prepare('SELECT resultEventActivityId FROM tool_calls').get()!.resultEventActivityId).toBeNull()
    } finally { await f.close() }
  })

  it('joins an already issued Native actual and preserves waiter A with independent pipe failure B', async () => {
    const f = source(), cancellation = new AbortController(), a = new Error('Historical validation waiter A'), b = new Error('Actual Native pipe failure B')
    const issued = Promise.withResolvers<{ readonly operation: MeterOperation<number> }>()
    const child: ChildProcessWithoutNullStreams = Reflect.get(f.meter, 'child')
    let validation: Promise<void> | undefined
    try {
      f.ordinary(f.session.append('user/message', createBlockStart(1, 'A'.repeat(43)), { surfaceOp: 'append' }))
      f.assistant([{ type: 'text', text: 'large fixed original '.repeat(2000) }])
      f.ordinary(f.session.append('step/start', { turn: 2, step: 1 })); f.header()
      const capture = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] }), original = f.meter.countRange.bind(f.meter)
      child.stdout.pause()
      vi.spyOn(f.meter, 'countRange').mockImplementation((messages, signal) => {
        const operation = original(messages, signal); issued.resolve({ operation }); return operation
      })
      validation = assertManagedRequestBoundaries(f.events, capture, null, f.meter, cancellation.signal)
      // Observe the actual returned error immediately; abort only ends this operation's
      // result. Pipe error injection is a real ContextMeter failure boundary, not a fake
      // count or completion, and the resulting actual waits for the real Native close.
      const outcome = validation.then(() => undefined, cause => cause as unknown)
      const { operation } = await waitForExecution(issued.promise, AbortSignal.timeout(10_000))
      let done = false
      void validation.then(() => { done = true }, () => { done = true })
      cancellation.abort(a)
      await expect(operation).rejects.toBe(a)
      expect(done).toBe(false)
      child.stdin.emit('error', b); child.stdout.resume()
      await expect(operation.actual).rejects.toBe(b)
      const failure = await outcome
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).cause).toBe(a)
      expect((failure as AggregateError).errors).toEqual([a, b])
    } finally {
      child.stdout.resume(); const closed = f.close()
      if (validation !== undefined) await Promise.allSettled([validation])
      await closed
    }
  })
})

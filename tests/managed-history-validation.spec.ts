import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-hmr'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { readBlockTag } from '../src/source/block-tag.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import type { Binding } from '../src/storage/core/owner.js'
import type { SessionStore as Store } from '../src/storage/session-store.js'
import { sessionPaths } from '../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../src/storage/core/fault-retention.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { defineContentToolFixture } from './tool-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
const options = nativeArtifacts.meter

/** Only the real Loader owns module replacement; no synthetic admission/publication. */
async function toggle(f: Fixture, enabled: boolean): Promise<void> {
  await f.ctx.hmr.runExclusive(async () => {
    const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'shutter')
    if (entry === undefined) throw new Error('Missing actual Shutter entry')
    await entry.update({ disabled: !enabled }); await f.ctx.loader.await()
  })
}
function status(f: Fixture, agent: Agent) {
  const lookup: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
  return Reflect.apply(lookup, f.ctx.shutter, [agent.session])
}
/** An independent oracle for the actual first original block, without model projection,
 * manager tags or attempt fragments. No SQL reading/fact is written by this oracle. */
function originals(events: readonly SessionEvent[]): readonly Message[] {
  const start = events.find(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start')
  if (start === undefined) throw new Error('Oracle has no real first start')
  return events.filter(event => event.seq > start.seq && isAppendSurfaceEvent(event)).flatMap(event => {
    const message = deriveEventMessage(event)
    return message === null || readBlockTag(message) !== undefined ? [] : [message]
  })
}
async function count(meter: ContextMeter, messages: readonly Message[]): Promise<number> {
  const operation = meter.countRange(messages)
  const [result, actual] = await Promise.allSettled([operation, operation.actual])
  if (result.status === 'rejected') throw result.reason
  if (actual.status === 'rejected') throw actual.reason
  return result.value
}
/** Calibrate only a future genuine user input. The assertion after SDK publication checks
 * the actual original events; character length is never the token boundary oracle. */
async function exactInput(meter: ContextMeter, before: readonly Message[], tokens: number) {
  let repetitions = tokens
  let message = input('x '.repeat(repetitions))
  for (let attempt = 0; attempt < 3; attempt++) {
    const measured = await count(meter, [...before, message])
    if (measured === tokens) return message
    repetitions += tokens - measured
    message = input('x '.repeat(repetitions))
  }
  throw new Error('Actual Native encoder did not reach the requested boundary')
}

describe('managed reattachment request history from actual SDK events', () => {
  it.each([6_000, 6_001].flatMap(tokens => ['message', 'same-step attempts'].map(settlement => ({ tokens, settlement }))))(
    'proves only the strict $tokens boundary with real $settlement', async ({ tokens, settlement }) => {
      const f = await lifecycleFixture('missed-request-native', true, { hmr: true })
      const meter = new ContextMeter(options)
      let response: ReturnType<typeof vi.spyOn> | undefined, stopRetry: (() => void) | undefined
      try {
        const { agent } = await f.ctx.agents.create({ sessionId: SessionId('actual-missed-request'), agentOptions: route })
        agent.followup(input('tiny original')); await agent.whenIdle()
        await toggle(f, false)
        // The first request after unloading records DSH's system section removal.
        // Include that real update in the fixed prefix before calibrating the next input.
        agent.followup(input('observe the host update')); await agent.whenIdle()
        const base = await lifecyclePrefix(f, agent), big = await exactInput(meter, originals(base), tokens)
        let attempts = 0
        response = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request: GenerateOptions): AsyncIterable<StreamChunk> {
          request.signal?.throwIfAborted()
          f.adapter.requests.push(request)
          if (settlement === 'same-step attempts' && ++attempts < 3) {
            yield { type: 'usage', usage: { inputTokens: attempts, outputTokens: 0 } }
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'network', message: 'Real controlled failed attempt' } } }
          } else yield { type: 'finish', reason: { kind: 'stop' } }
        })
        if (settlement === 'same-step attempts') stopRetry = f.ctx.on('agent/request-finish', async ({ agent: current, reason }, next) => reason.kind === 'error' && current === agent ? { kind: 'retry' } : next())
        agent.followup(big); await agent.whenIdle()
        const gap = await lifecyclePrefix(f, agent)
        expect(await count(meter, originals(gap))).toBe(tokens)
        if (settlement === 'message') { agent.followup(input('next real request')); await agent.whenIdle() }
        else {
          const failed = gap.filter(event => event.type === 'assistant/attempt')
          expect(failed).toHaveLength(2)
          expect(failed.map(event => event.data.step)).toEqual([failed[0]!.data.step, failed[0]!.data.step])
        }
        const before = await lifecyclePrefix(f, agent)
        await toggle(f, true)
        const failure = status(f, agent)?.failure?.cause
        if (tokens === 6_001) {
          expect(failure).toMatchObject({ message: 'Managed Session crossed a request without its required block end tag' })
          expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
          await toggle(f, false); await toggle(f, true)
          expect(status(f, agent)?.failure?.cause).toMatchObject({ message: 'Managed Session crossed a request without its required block end tag' })
        } else {
          expect(status(f, agent)?.failure).toBeNull()
          expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
        }
        expect(await lifecyclePrefix(f, agent)).toEqual(before)
        await writeFile(join(f.directory, 'actual-request-proof.json'), JSON.stringify({ tokens, settlement, gap, before, failure: failure instanceof Error ? failure.message : failure }, null, 2))
      } finally { response?.mockRestore(); stopRetry?.(); await meter.dispose(); await f.dispose() }
    }, 30_000)

  it('does not turn a real step/start cancellation into a request or count its future inbox', async () => {
    const f = await lifecycleFixture('missed-request-cancel', true, { hmr: true }), meter = new ContextMeter(options)
    let response: ReturnType<typeof vi.spyOn> | undefined, stop: (() => void) | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('actual-before-request-cancel'), agentOptions: route })
      agent.followup(input('tiny original')); await agent.whenIdle()
      const base = await lifecyclePrefix(f, agent), big = await exactInput(meter, originals(base), 6_001)
      await toggle(f, false)
      response = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request: GenerateOptions): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request); yield { type: 'finish', reason: { kind: 'stop' } }
      })
      agent.followup(big); await agent.whenIdle()
      const cut = agent.session.seq, requests = f.adapter.requests.length
      stop = f.ctx.on('session/event', (session, event) => {
        if (session === agent.session && event.type === 'step/start') agent.cancel({ kind: 'user' })
      })
      agent.followup(input('unprocessed future inbox '.repeat(500))); await agent.whenIdle(); stop(); stop = undefined
      const before = await lifecyclePrefix(f, agent), tail = before.filter(event => event.seq >= cut)
      expect(tail.some(event => event.type === 'step/start')).toBe(true)
      expect(tail.some(event => event.type === 'request/header' || event.type === 'assistant/message' || event.type === 'assistant/attempt')).toBe(false)
      expect(f.adapter.requests).toHaveLength(requests)
      await toggle(f, true)
      expect(status(f, agent)?.failure).toBeNull()
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).toContain(agent.id)
      expect(await lifecyclePrefix(f, agent)).toEqual(before)
    } finally { stop?.(); response?.mockRestore(); await meter.dispose(); await f.dispose() }
  }, 30_000)

  it('waits for the real ordinary tool result before the next SDK request proves a missed boundary', async () => {
    const f = await lifecycleFixture('missed-request-tool', true, { hmr: true })
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let response: ReturnType<typeof vi.spyOn> | undefined, running: Promise<void> | undefined
    try {
      const id = ToolCallId('actual-history-tool'), executions: string[] = []
      f.ctx.tools.register(defineContentToolFixture({ name: 'history_tool', description: 'Real tool result admission boundary', parameters: {},
        async execute(_args, execution) { executions.push(execution.callId); entered.resolve(); await permit.promise; return [{ type: 'text', text: 'Actual completed result' }] } }))
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('actual-history-tool-source'), agentOptions: route })
      agent.followup(input('initial small source')); await agent.whenIdle()
      await toggle(f, false)
      let calls = 0
      response = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request: GenerateOptions): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request)
        if (++calls === 1) {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'oversized original before the actual tool result '.repeat(2000) } }
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id, name: 'history_tool', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else yield { type: 'finish', reason: { kind: 'stop' } }
      })
      agent.followup(input('execute the actual tool')); running = agent.whenIdle()
      await waitForExecution(entered.promise, AbortSignal.timeout(10_000))
      expect(executions).toEqual([id]); expect(calls).toBe(1)
      expect(f.events.some(event => event.type === 'tool/result')).toBe(false)
      permit.resolve(); await running; running = undefined
      const before = await lifecyclePrefix(f, agent)
      expect(calls).toBe(2)
      expect(before.filter(event => event.type === 'tool/result' && event.data.message.toolCallId === id)).toHaveLength(1)
      await toggle(f, true)
      expect(status(f, agent)?.failure?.cause).toMatchObject({ message: 'Managed Session crossed a request without its required block end tag' })
      expect(await lifecyclePrefix(f, agent)).toEqual(before)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
    } finally { permit.resolve(); if (running !== undefined) await Promise.allSettled([running]); response?.mockRestore(); await f.dispose() }
  }, 30_000)

  it.each([30, 6_001])('rejects a real end→body of %s tokens before repairing or publishing', async tokens => {
    const f = await lifecycleFixture('missed-request-gap', true, { hmr: true }), meter = new ContextMeter(options)
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), withdrawn = Promise.withResolvers<void>()
    let seal: ReturnType<typeof vi.spyOn> | undefined, response: ReturnType<typeof vi.spyOn> | undefined
    let running: Promise<void> | undefined, unloading: Promise<void> | undefined, stop: (() => void) | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('actual-ended-gap'), agentOptions: route })
      agent.followup(input('original content before its genuine end '.repeat(1400))); await agent.whenIdle()
      const owner = findStorageOwnerForAgent(agent)
      if (owner === undefined) throw new Error('Real gap source lost its Owner')
      const paths = sessionPaths(owner.canonicalRoot, agent.id), binding: Binding<Store> = Reflect.get(owner, 'binding')
      const originalSeal = binding.store.sealBlock.bind(binding.store)
      seal = vi.spyOn(binding.store, 'sealBlock').mockImplementation(async (...args) => {
        const result = await originalSeal(...args)
        entered.resolve(); await permit.promise // Actual COMMIT has happened; successor is not yet obtained/appended.
        return result
      })
      stop = f.ctx.on('shutter/runtime-read-change', notice => {
        if (notice.sessionId === agent.id && notice.kind === 'withdrawn') withdrawn.resolve()
      })
      agent.followup(input('genuine next request needs its old end')); running = agent.whenIdle()
      await waitForExecution(entered.promise, AbortSignal.timeout(10_000))
      unloading = toggle(f, false)
      await waitForExecution(withdrawn.promise, AbortSignal.timeout(10_000)); permit.resolve()
      await Promise.all([running, unloading]); running = unloading = undefined; seal.mockRestore(); seal = undefined
      const ended = await lifecyclePrefix(f, agent)
      expect(ended.filter(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start')).toHaveLength(1)
      expect(ended.filter(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-end')).toHaveLength(1)
      const db = new DatabaseSync(paths.databasePath, { readOnly: true })
      try { expect(db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId).not.toBeNull() } finally { db.close() }
      const gap = await exactInput(meter, [], tokens)
      response = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request: GenerateOptions): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request); yield { type: 'finish', reason: { kind: 'stop' } }
      })
      agent.followup(gap); await agent.whenIdle()
      agent.followup(input('later actual request')); await agent.whenIdle()
      const before = await lifecyclePrefix(f, agent)
      expect(before.filter(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start')).toHaveLength(1)
      await toggle(f, true)
      expect(status(f, agent)?.failure?.cause).toMatchObject({ message: 'Managed original message follows an end before its successor start' })
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
      expect(await lifecyclePrefix(f, agent)).toEqual(before)
      await writeFile(join(f.directory, 'actual-ended-gap.json'), JSON.stringify({ tokens, ended, before, status: status(f, agent) }, null, 2))
    } finally {
      permit.resolve(); await Promise.allSettled([...(running === undefined ? [] : [running]), ...(unloading === undefined ? [] : [unloading])])
      seal?.mockRestore(); response?.mockRestore(); stop?.(); await meter.dispose(); await f.dispose()
    }
  }, 30_000)

  it('retains the real initialization Native actual/SQL/guard after DSH closing cancels only its waiter', async () => {
    const f = await lifecycleFixture('missed-request-native-exit', true, { hmr: true })
    const entered = Promise.withResolvers<{ child: ChildProcessWithoutNullStreams; operation: MeterOperation<number> }>()
    let countSpy: ReturnType<typeof vi.spyOn> | undefined, reading: ReturnType<typeof vi.spyOn> | undefined, held: Awaited<typeof entered.promise> | undefined
    let mounting: Promise<void> | undefined, closing: Promise<void> | undefined
    let measurementSignal: AbortSignal | undefined
    const readEntered = Promise.withResolvers<void>(), readPermit = Promise.withResolvers<void>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-native-initialization-exit'), agentOptions: route }), agent = handle.agent
      agent.followup(input('initial real original')); await agent.whenIdle()
      await toggle(f, false)
      agent.followup(input('actual legal short gap')); await agent.whenIdle()
      const owner = findStorageOwnerForAgent(agent)
      if (owner === undefined) throw new Error('Initialization Native lost its actual Owner')
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      reading = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const resource = await open(...args), read = resource.read.bind(resource)
        resource.read = async (...range) => {
          const result = await read(...range); readEntered.resolve(); await readPermit.promise; return result
        }
        return resource
      })
      mounting = toggle(f, true)
      await waitForExecution(readEntered.promise, AbortSignal.timeout(10_000))
      const meter: ContextMeter = Reflect.get(f.ctx.shutter, 'meter'), original = meter.countRange.bind(meter)
      let armed = true
      countSpy = vi.spyOn(meter, 'countRange').mockImplementation((...args) => {
        if (!armed) return original(...args)
        armed = false
        measurementSignal = args[1]
        const child: ChildProcessWithoutNullStreams = Reflect.get(meter, 'child')
        child.stdout.pause() // Hold the actual Native reply pipe, never fabricate a result/actual.
        const operation = original(...args)
        entered.resolve({ child, operation }); return operation
      })
      readPermit.resolve()
      held = await waitForExecution(entered.promise, AbortSignal.timeout(10_000))
      const binding: Binding<Store> = Reflect.get(owner, 'binding'), sqlClose = vi.spyOn(binding.store, 'close')
      const paths = sessionPaths(owner.canonicalRoot, agent.id)
      let actualDone = false, ownerDone = false, ownerClosed = false
      void owner.closed.then(() => { ownerClosed = true })
      void held.operation.actual.then(() => { actualDone = true }, () => { actualDone = true })
      const result = held.operation.then(() => undefined, cause => cause as unknown)
      closing = handle.dispose(); void closing.then(() => { ownerDone = true }, () => { ownerDone = true })
      const cancellation = await result
      expect(measurementSignal?.aborted).toBe(true)
      expect(cancellation).toBe(measurementSignal!.reason)
      expect(cancellation).toEqual({ kind: 'disposed' })
      await setImmediate() // Drain already queued callbacks; no time-based completion assumption.
      expect(actualDone).toBe(false); expect(ownerDone).toBe(false)
      expect(ownerClosed).toBe(false); expect(sqlClose).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      held.child.stdout.resume()
      await held.operation.actual; await Promise.all([mounting, closing]); mounting = closing = undefined
      expect(sqlClose).toHaveBeenCalledOnce()
      expect((await owner.closed).release).toBe('released')
      expect(getStorageFaultRetention().read({ canonicalRoot: owner.canonicalRoot, sessionId: agent.id })).toEqual([])
      const successor = await tryAcquireTargetGuard(paths, true)
      expect(successor).toBeDefined(); await successor!.release()
      await writeFile(join(f.directory, 'actual-native-cancel.json'), JSON.stringify({ cancelled: cancellation instanceof Error ? cancellation.message : cancellation,
        actualDone, ownerDone, closure: await owner.closed, published: f.ctx.shutterUI.snapshot().publishedSessionIds }, null, 2))
    } finally {
      readPermit.resolve(); held?.child.stdout.resume()
      await Promise.allSettled([...(mounting === undefined ? [] : [mounting]), ...(closing === undefined ? [] : [closing])])
      countSpy?.mockRestore(); reading?.mockRestore(); await f.dispose()
    }
  }, 30_000)
})

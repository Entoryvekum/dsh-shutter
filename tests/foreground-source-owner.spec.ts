import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { join } from 'node:path'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { BlockAssembler, ToolCallId, errorChain, createAssistantMessage, createUserMessage, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { ForegroundSourceOwner, ForegroundSourceSink } from '../src/source/foreground-source-owner.js'
import { readActualForegroundResponse } from '../src/call/foreground-response.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import type { ForegroundSourceCommands } from '../src/source/foreground-source-owner.js'
import { activityBasis, activityId, rawSeq, routeId } from '../src/storage/primitives.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import type { FinishForegroundCall } from '../src/storage/accounting/call-types.js'
import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { createFoundationFixture } from './storage/fixture.js'
import { createStartupTestContext } from './startup-context.js'

// Real worker/guard/Owner entries. Most source commands below are controlled runtime-boundary
// probes; the separate call-ends integration file owns the actual SQL end/entry chain.
const { SessionStore } = await import(new URL('../dist/storage/session-store.js', import.meta.url).href) as typeof import('../src/storage/session-store.js')
const { installStorageOwner, claimStorageBinding } = await import(new URL('../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')

function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
const message = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'source boundary' }] })

/** These cases require a real SDK terminal, separately from a detached execution's IO exit. */
async function completed(source: ForegroundSourceOwner) {
  const end = await source.actual
  if (end === undefined) throw new Error('Expected a genuine SDK business terminal')
  return end
}

async function fixture(scopedConsumer = false, notificationFailure?: Error, initializedTarget = false) {
  const f = await createStartupTestContext(false)
  const handle = await f.ctx.agents.create({ sessionId: SessionId('foreground-source'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
  const root = await materializeStorageRoot(join(f.storageRoot, 'source-owner')), paths = sessionPaths(root, handle.agent.id)
  const guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicit source target vanished')
  let priorBasis = activityBasis(0)
  const price = { fixedCost: 1, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] }
  if (notificationFailure === undefined && !initializedTarget) createFoundationFixture(paths)
  else {
    handle.agent.model.select({ provider: 'startup-test', model: 'fixed' })
    expect(f.events.length).toBe(handle.agent.session.seq)
    const initial = SessionStore.initialize({ guard, meterSignature: 'fixture-meter' }, {
      routes: [{ provider: 'startup-test', model: 'fixed', price }], rawEvents: [...f.events],
    })
    try { await initial.ready } finally { await initial.close() }
    if (notificationFailure !== undefined) {
      // Typed prior-measurement graph isolates the real start transaction/notification window, as in
      // the writer's formal source tests. It does not claim the not-yet-wired first precheck pipeline.
      const database = new DatabaseSync(paths.databasePath, { enableForeignKeyConstraints: true })
      try {
        const raw = Number(database.prepare('SELECT activityId FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.activityId)
        const history = Number(database.prepare("INSERT INTO activities(kind) VALUES ('foreground-history-measurement')").run().lastInsertRowid)
        database.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,0,0,1,0)').run(history, raw)
        const context = Number(database.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run().lastInsertRowid)
        database.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,11,?,?)")
          .run(context, raw, history, history, context)
        priorBasis = activityBasis(context)
      } finally { database.close() }
    }
  }
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: root,
    persistenceIdentity: f.ctx.sessionPersistence.identity, guard })
  const binding = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter',
    ...(notificationFailure === undefined ? {} : { onCommitted: change => {
      if (change.kind === 'foreground-request-start') throw notificationFailure
    } }),
  }))
  await binding.prepareResources()
  const sinkFailures: unknown[] = [], sink = new ForegroundSourceSink(handle.agent, binding, cause => { sinkFailures.push(cause) })
  // This component counterpart exercises the same synchronous claim/raw-tail contract as SSI.
  // SQL association and independent bills are covered by call-ends-integration and Runtime.
  let rawTail: Promise<unknown> = Promise.resolve()
  const ordinary = vi.fn(async (_event: SessionEvent): Promise<void> => {})
  const disconnect = sink.connectSource({
    observe(event, claim) {
      rawTail = claim?.kind === 'linked' ? claim.accept(rawTail) : rawTail.then(() => ordinary(event))
      void rawTail.catch(cause => sinkFailures.push(cause))
    },
    async close() { await rawTail; disconnect() },
  })
  let position = { turn: 0, step: 0 }
  let lastHeader: SessionEvent | undefined
  const rawHandoffs: { event: SessionEvent; header: SessionEvent; cause: unknown }[] = []
  const recoveryHandoffs: typeof rawHandoffs = []
  const sources: ForegroundSourceOwner[] = [], ends: FinishForegroundCall[] = []
  let calls = 0
  const commands: ForegroundSourceCommands = {
    hasToolCall: () => false,
    start: vi.fn(async () => {
      if (notificationFailure !== undefined) return { call: await binding.ordered.captureCurrent(() => binding.store.beginForegroundCall({
        route: { provider: 'startup-test', model: 'fixed' }, price, inputBasisActivityId: priorBasis,
        generationOptions: {}, inputOverride: null, actualInputTokens: 11,
        cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' },
        normalHot: { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null },
      })), inputTokens: 11 }
      return { call: { startActivityId: activityId(2 + calls++ * 2), routeId: routeId(1), originalPriceActivityId: activityId(1) }, inputTokens: 11 }
    }),
    finish: vi.fn(async input => {
      ends.push(input)
      const endActivityId = activityId(input.startActivityId + 1)
      if (input.end.kind === 'abandoned') return { endActivityId, raw: null }
      const event = input.end.event as { seq: number; type: string }
      return { endActivityId, raw: { activityId: endActivityId, seq: rawSeq(event.seq),
        eventType: event.type, eventHash: canonicalJsonHash(event).hash } }
    }),
    async settle() {}, // This component isolates Source/end ownership, without a bill producer.
    captureStartFailure: vi.fn(event => {
      const header = lastHeader
      if (header === undefined) throw new Error('Actual source has no real request header')
      return async (cause: unknown) => {
        if (notificationFailure !== undefined) {
          recoveryHandoffs.push({ event, header, cause })
          throw cause // RPC was issued: rejection is not a no-start certificate. No drain/recovery wait.
        }
        rawHandoffs.push({ event, header, cause })
      }
    }),
  }
  f.ctx.on('session/event', (session, event) => {
    if (session !== handle.agent.session) return
    if (event.type === 'step/start') position = { turn: event.data.turn, step: event.data.step }
    if (event.type === 'request/header') lastHeader = event
  })
  let factory: ((next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>) | undefined
  let unhook: (() => unknown) | undefined
  const install = (ctx: Context) => {
    const sourceHook = ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== handle.agent.id || request.purpose !== undefined) return next()
      const source = new ForegroundSourceOwner({ agent: handle.agent, binding, sink, request, position,
        commands, next })
      sources.push(source)
      return source.stream
    })
    // Intercept the genuine Runtime waterfall after Source instead of forging a next callback.
    const lowerHook = ctx.on('llm/stream', (request, next) => request.sessionId === handle.agent.id
      && request.purpose === undefined && factory !== undefined ? factory(next) : next())
    unhook = () => { lowerHook(); sourceHook() }
  }
  const consumer = scopedConsumer ? f.ctx.plugin(ctx => {
    install(ctx)
    ctx.effect(() => async () => {
      const closure = await binding.drain()
      if (closure.release !== 'released' || closure.errors.length !== 0) throw new AggregateError(closure.errors, 'Source consumer drain failed')
    })
  }) : undefined
  if (consumer === undefined) install(f.ctx)
  else await consumer.await()
  return { ...f, handle, owner, binding, sink, sinkFailures, paths, sources, ends, commands, rawHandoffs, recoveryHandoffs, consumer, ordinary,
    receivedRaw: () => rawTail,
    factory(value: typeof factory) { factory = value },
    async generate() { handle.agent.followup(message()); await handle.agent.whenIdle() },
    async close() {
      unhook?.()
      await consumer?.dispose()
      await binding.drain()
      await handle.dispose()
      // A real unproven cleanup remains held by the process fault anchor. The
      // ordinary temporary-directory cleanup must not unlink that guard path.
      if ((await owner.closed).release === 'released') await f.dispose()
      else await f.ctx.fiber.dispose()
    },
  }
}

/** The real ContextMeter FIFO/pipe implementation with a permit-controlled executable. The
 * formal child is an IO substitute, so these assertions prove exits rather than encoder values. */
async function sourceMeter() {
  const directory = await mkdtemp(join(fixtureDirectory, 'source-meter-'))
  const executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit')
  await writeMeterScript(executablePath)

  await Promise.all([writeFile(log, ''), writeFile(permit, '0')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', log, permit, pid: join(directory, 'pid'), node: process.version }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return { meter, allow: (count: number) => writeFile(permit, String(count)), async inputs(): Promise<unknown[]> {
    const value = (await readFile(log, 'utf8')).trim()
    return value === '' ? [] : value.split('\n').map(line => JSON.parse(line) as unknown)
  } }
}

/** No call start is issued by these cancellation cases. Real raw/header intake proves that a
 * rejected pre-start calculation may hand the actual SDK attempt to the unassociated SQL source. */
function prepareCancelledMeterSource(f: Awaited<ReturnType<typeof fixture>>, meter: ContextMeter) {
  const issued = Promise.withResolvers<void>(), accepted: SessionEvent[] = [], intakeErrors: unknown[] = []
  let operation!: MeterOperation<unknown>, header: SessionEvent | undefined
  const stopHeader = f.ctx.on('session/event', (session, event) => {
    if (session === f.handle.agent.session && event.type === 'request/header') header = event
  })
  f.binding.addCleanup(() => { stopHeader() })
  f.ordinary.mockImplementation(async event => {
    try {
      await f.binding.ordered.captureCurrent(() => f.binding.store.acceptRaw({ kind: 'ordinary', event }))
    } catch (cause) { intakeErrors.push(cause); throw cause }
  })
  f.commands.start = async (request, signal) => {
    operation = meter.inspect({ inputs: [{ id: 'actual', context: { messages: request.messages, tools: request.tools ?? [],
      ...(request.toolHistory === undefined ? {} : { toolHistory: request.toolHistory }) }, blocks: [] }], comparisons: [] }, signal)
    issued.resolve()
    try {
      await operation
      throw new Error('This cancellation case must not submit a call start')
    } finally { await operation.actual }
  }
  f.commands.captureStartFailure = event => {
    const fixedHeader = header
    if (fixedHeader === undefined) throw new Error('Cancelled source lost its real last header')
    return async () => {
      await f.binding.store.acceptRaw({ kind: 'unassociated-settlement', event, requestHeader: fixedHeader })
      accepted.push(event)
    }
  }
  return { issued: issued.promise, operation: () => operation, accepted, intakeErrors }
}

describe('real DSH foreground source ownership and resource drain', () => {
  it('accepts the exact source start before invoking a downstream middleware that prefetches transport', async () => {
    const f = await fixture(), startEntered = Promise.withResolvers<void>(), startGate = Promise.withResolvers<void>()
    let factories = 0, prefetched: Promise<IteratorResult<StreamChunk>> | undefined
    const start = f.commands.start.bind(f.commands)
    f.commands.start = async (...args) => { startEntered.resolve(); await startGate.promise; return start(...args) }
    f.ctx.on('llm/stream', (_request, next) => {
      factories++
      const iterator = next()[Symbol.asyncIterator]()
      prefetched = iterator.next()
      void prefetched.then(() => undefined, () => undefined)
      let first = true
      return { [Symbol.asyncIterator]() { return {
        next: () => { if (!first) return iterator.next(); first = false; return prefetched! },
        return: () => iterator.return!(),
      } } }
    })
    const generation = f.generate()
    try {
      await startEntered.promise
      // A real worker roundtrip also lets all already-issued prepare/adapter microtasks advance.
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      expect({ factories, adapterRequests: f.adapter.requests.length }).toEqual({ factories: 0, adapterRequests: 0 })
      startGate.resolve(); await generation
      await f.sources[0]!.actual
      expect(factories).toBe(1); expect(f.adapter.requests).toHaveLength(1)
      expect(f.ends).toHaveLength(1)
    } finally { startGate.resolve(); await generation; await f.close() }
  })

  it('releases a rejected receiver so the same SDK attempt can still be claimed', async () => {
    const f = await fixture()
    const failure = new Error('receiver refused the observed start')
    const observed: unknown[] = [], frames: string[] = []
    const stop = f.ctx.on('llm/stream', () => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'outer answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(), { prepend: true })
    let registration: ReturnType<typeof f.sink.register> | undefined
    const observe = f.ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type !== 'start') return
      const receiver: Parameters<typeof f.sink.register>[0] = {
        position: { turn: frame.turn, step: frame.step }, actual: Promise.resolve(undefined),
        start() { throw failure }, frame(value) { frames.push(value.type) },
        async raw(event, preceding) { await preceding; frames.push(event.type) },
        unstarted: vi.fn(), fail(cause) { observed.push(cause) },
      }
      try { f.sink.register(receiver) } catch (cause) { observed.push(cause) }
      try { registration = f.sink.register({ ...receiver, start() { frames.push('start') } }) }
      catch (cause) { observed.push(cause) }
    })
    try {
      await f.generate()
      await f.receivedRaw()
      expect(observed).toEqual([failure])
      expect(frames[0]).toBe('start')
      expect(frames.filter(frame => frame === 'assistant/message')).toHaveLength(1)
      expect(frames).toContain('end')
      expect(f.sinkFailures).toEqual([])
    } finally { registration?.release(); observe(); stop(); await f.close() }
  })

  it('retires an anticipated source when an outer next-then-throw prevents every SDK stream frame', async () => {
    const f = await fixture(), cause = new Error('outer middleware threw after constructing next')
    const errors: unknown[] = [], frames: unknown[] = []
    let unused: AsyncIterable<StreamChunk> | undefined, actual: ReturnType<typeof pending> | undefined
    try {
      f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      f.ctx.on('agent/assistant-stream', ({ frame }) => { frames.push(frame) })
      f.ctx.on('llm/stream', (_request, next) => { unused = next(); throw cause }, { prepend: true })
      await f.generate()
      expect(f.sources).toHaveLength(1); expect(frames).toEqual([]); expect(errors).toContain(cause)
      expect(f.events.map(event => event.type)).toContain('step/end')
      expect(f.events.map(event => event.type)).toContain('turn/end')
      expect(f.adapter.requests).toHaveLength(0)
      actual = pending(f.sources[0]!.actual)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(actual.settled).toBe(true)
      await f.sources[0]!.actual
      expect(f.ends).toHaveLength(1); expect(f.ends[0]!.pullObserved).toBe(false)
      expect(f.ends[0]!.end).toMatchObject({ kind: 'abandoned', terminal: { error: expect.stringContaining(cause.message) } })
      expect(f.sources[0]!.readReference()!.participation).toBe('exited-unpulled')
    } finally {
      if (actual !== undefined && !actual.settled) {
        // Failure-only cleanup follows the real public iterator/scope exit. It is not evidence
        // that the missing end could have been inferred from caller cancellation or a timeout.
        await unused?.[Symbol.asyncIterator]().return?.()
        await Promise.allSettled([f.handle.dispose(), ...f.sources.map(source => source.actual)])
      }
      await f.close()
    }
  })

  it('joins an outer prefetch still in flight after the cached SDK end and keeps late actual usage', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    const exited = Promise.withResolvers<void>()
    let prefetched: Promise<IteratorResult<StreamChunk>> | undefined
    try {
      f.adapter.stream = async function* (request): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request); entered.resolve()
        try { await permit.promise; yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 7 } } }
        finally { exited.resolve() }
      }
      f.ctx.on('llm/stream', (_request, next) => {
        prefetched = next()[Symbol.asyncIterator]().next()
        void prefetched.then(() => undefined, () => undefined)
        return (async function* (): AsyncIterable<StreamChunk> {
          await entered.promise
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'outer cached response' } }
          yield { type: 'usage', usage: { inputTokens: 99, outputTokens: 12 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }, { prepend: true })
      await f.generate(); await entered.promise
      expect(f.sources).toHaveLength(1)
      const actual = pending(f.sources[0]!.actual), network = pending(exited.promise), close = vi.spyOn(f.binding.store, 'close')
      const drain = f.binding.drain(), drained = pending(drain)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(actual.settled).toBe(false); expect(network.settled).toBe(false); expect(drained.settled).toBe(false)
      expect(close).not.toHaveBeenCalled(); expect(f.ends).toEqual([])
      permit.resolve(); await prefetched!.catch(() => undefined); await exited.promise
      await f.sources[0]!.actual
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(f.ends).toHaveLength(1); expect(f.ends[0]!.pullObserved).toBe(true)
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('The genuine cached SDK raw did not commit')
      expect(readActualForegroundResponse(end.event as SessionEvent, end.endPayload))
        .toMatchObject({ usage: { inputTokens: 99, outputTokens: 12 }, hasBillingEvidence: true })
      expect(readActualForegroundResponse(end.event as SessionEvent, end.endPayload).chunks).toEqual([{ type: 'usage', usage: { inputTokens: 200, outputTokens: 7 } }])
      expect(f.adapter.requests).toHaveLength(1)
    } finally { permit.resolve(); await prefetched?.catch(() => undefined); await f.close() }
  })

  it('settles an unused source when an outer middleware short-circuits with its own response', async () => {
    const f = await fixture()
    let iteratorReads: ReturnType<typeof vi.spyOn> | undefined
    let actual: ReturnType<typeof pending> | undefined
    try {
      const ends: unknown[] = []
      f.ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'end') ends.push(frame.outcome) })
      f.ctx.on('llm/stream', (_request, next) => {
        next()
        // Observe the actual Source boundary; the SDK's owned facade itself is readonly.
        iteratorReads = vi.spyOn(f.sources[0]!.stream, Symbol.asyncIterator)
        return (async function* (): AsyncIterable<StreamChunk> {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'outer cache response' } }
          yield { type: 'usage', usage: { inputTokens: 99, outputTokens: 12 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }, { prepend: true })
      await f.generate()
      expect(f.sources).toHaveLength(1)
      expect(ends).toEqual([{ kind: 'committed', seq: expect.any(Number), eventType: 'assistant/message' }])
      actual = pending(f.sources[0]!.actual)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(f.adapter.requests).toHaveLength(0); expect(iteratorReads).not.toHaveBeenCalled()
      expect(actual.settled).toBe(true)
      await f.sources[0]!.actual
      const end = f.ends[0]!
      expect(end.pullObserved).toBe(true)
      expect(f.sources[0]!.readReference()!.participation).toBe('exited-unpulled')
      if (end.end.kind !== 'committed') throw new Error('Cached visible response did not commit')
      expect(readActualForegroundResponse(end.end.event as SessionEvent, end.end.endPayload).chunks).toEqual([])
      expect(end.end.endPayload).toMatchObject({ responseDifference: { removedRawChunkIndices: [0, 1, 2], insertions: [] } })
      expect(() => f.sources[0]!.stream[Symbol.asyncIterator]()).toThrow('actual lifetime')
    } finally {
      // Before the fix this is an explicit public cleanup of the unused iterator, after the
      // observed failure. It never pulls the adapter and is not part of the no-pull proof.
      if (actual !== undefined && !actual.settled) {
        await f.sources[0]!.stream[Symbol.asyncIterator]().return?.()
        await Promise.allSettled(f.sources.map(source => source.actual))
      }
      await f.close()
    }
  })

  it('closes a prefetch awaiting start without a later model pull after the real cached terminal', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let prefetched: Promise<IteratorResult<StreamChunk>> | undefined
    try {
      const start = f.commands.start.bind(f.commands)
      f.commands.start = async (...args) => { entered.resolve(); await permit.promise; return start(...args) }
      f.ctx.on('llm/stream', (_request, next) => {
        const iterator = next()[Symbol.asyncIterator]()
        prefetched = iterator.next(); void prefetched.then(() => undefined, () => undefined)
        return (async function* (): AsyncIterable<StreamChunk> { yield { type: 'finish', reason: { kind: 'stop' } } })()
      }, { prepend: true })
      await f.generate(); await entered.promise
      const actual = pending(f.sources[0]!.actual)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(actual.settled).toBe(false); expect(f.adapter.requests).toHaveLength(0)
      permit.resolve(); expect(await prefetched).toMatchObject({ done: true })
      await f.sources[0]!.actual
      expect(f.adapter.requests).toHaveLength(0); expect(f.ends).toHaveLength(1)
      expect(f.ends[0]!.pullObserved).toBe(false)
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('The real cached terminal did not commit its raw')
      expect(readActualForegroundResponse(end.event as SessionEvent, end.endPayload))
        .toEqual({ chunks: [], usage: undefined, hasBillingEvidence: false })
    } finally { permit.resolve(); await prefetched?.catch(() => undefined); await f.close() }
  })

  it('does not construct a downstream resource merely because an outer cache constructed the Source iterator', async () => {
    const f = await fixture()
    let unusedIterator: AsyncIterator<StreamChunk> | undefined
    const next = vi.fn(async (): Promise<IteratorResult<StreamChunk>> => ({ done: true, value: undefined }))
    const returned = vi.fn(async (): Promise<IteratorResult<StreamChunk>> => ({ done: true, value: undefined }))
    const factory = vi.fn(() => ({ [Symbol.asyncIterator]: () => ({ next, return: returned }) }))
    try {
      f.factory(factory)
      f.ctx.on('llm/stream', (_request, downstream) => {
        const unused = downstream()
        unusedIterator = unused[Symbol.asyncIterator]()
        return (async function* (): AsyncIterable<StreamChunk> {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'outer cached response' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }, { prepend: true })
      await f.generate()
      await f.sources[0]!.actual
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(factory).not.toHaveBeenCalled(); expect(returned).not.toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled(); expect(f.adapter.requests).toHaveLength(0)
      expect((await f.binding.drain()).release).toBe('released')
      expect(f.ends[0]!.pullObserved).toBe(false)
      expect(f.sources[0]!.readReference()!.participation).toBe('exited-unpulled')
    } finally { await unusedIterator?.return?.(); await f.close() }
  })

  it('reserves the actual assistant raw before a prepend end-frame observer appends later raw', async () => {
    const f = await fixture(), order: string[] = [], later: SessionEvent[] = []
    try {
      const finish = f.commands.finish.bind(f.commands)
      f.commands.finish = async input => { order.push('assistant raw'); return finish(input) }
      f.ordinary.mockImplementation(async event => {
        if (event.type === 'user/message'
          && event.data.content.some(part => part.type === 'text' && part.text === 'later frame observer raw')) {
          later.push(event); order.push('later raw')
        }
      })
      f.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (agent === f.handle.agent && frame.type === 'end' && frame.outcome.kind === 'committed') {
          f.handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
            content: [{ type: 'text', text: 'later frame observer raw' }] }), { surfaceOp: 'append' })
        }
      }, { prepend: true })
      await f.generate(); await f.sources[0]!.actual; await f.receivedRaw()
      expect(later).toHaveLength(1)
      expect(order).toEqual(['assistant raw', 'later raw'])
    } finally { await f.close() }
  })

  it('fixes the failed-start handoff header at raw notification before an end observer appends a future header', async () => {
    const f = await fixture(), failure = new Error('pre-start preparation did not submit begin')
    let future: SessionEvent | undefined
    try {
      vi.mocked(f.commands.start).mockRejectedValueOnce(failure)
      f.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (agent === f.handle.agent && frame.type === 'end' && frame.outcome.kind === 'committed') {
          future = f.handle.agent.session.append('request/header', { reason: 'change',
            header: { config: { provider: 'startup-test', model: 'future-route' } } })
        }
      }, { prepend: true })
      await f.generate(); await expect(f.sources[0]!.actual).rejects.toBe(failure)
      expect(f.rawHandoffs).toHaveLength(1)
      const handoff = f.rawHandoffs[0]!
      expect(handoff.header).toMatchObject({ type: 'request/header', data: { header: { config: { model: 'fixed' } } } })
      expect(handoff.header.seq).toBeLessThan(handoff.event.seq)
      expect(future!.seq).toBeGreaterThan(handoff.event.seq)
      expect(handoff.header).not.toBe(future)
    } finally { await f.close() }
  })

  it('joins a cancelled sent meter actual before accepting the exact attempt and closing SQL', async () => {
    const f = await fixture(false, undefined, true), native = await sourceMeter()
    try {
      const source = prepareCancelledMeterSource(f, native.meter), generation = f.generate()
      await source.issued
      const operation = source.operation(), actual = pending(operation.actual)
      await expect.poll(native.inputs).toHaveLength(1)
      const close = vi.spyOn(f.binding.store, 'close'), cause = new Error('source native caller detached')
      const drain = f.binding.drain(cause), drained = pending(drain)
      await expect(operation).rejects.toBe(cause)
      expect(actual.settled).toBe(false)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false); expect(close).not.toHaveBeenCalled()
      expect(source.accepted).toHaveLength(0); expect(f.commands.finish).not.toHaveBeenCalled()
      expect(f.adapter.requests).toHaveLength(0)
      await native.allow(1)
      await operation.actual
      await generation
      await expect(f.sources[0]!.actual).rejects.toBe(cause)
      expect((await drain).release).toBe('released')
      expect(close).toHaveBeenCalledOnce(); expect(source.intakeErrors).toEqual([])
      expect(source.accepted).toHaveLength(1); expect(source.accepted[0]!.type).toBe('assistant/attempt')
      const reader = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        expect(reader.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0)
        expect(reader.prepare('SELECT priceActivityId,tierOrdinal FROM foreground_settlements').get())
          .toEqual({ priceActivityId: null, tierOrdinal: null })
        expect(reader.prepare('SELECT unassociatedSettlements,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get())
          .toEqual({ unassociatedSettlements: 1, localIncompleteCalls: 1, providerIncompleteCalls: 1 })
      } finally { reader.close() }
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
      const successor = await tryAcquireTargetGuard(f.paths, true)
      expect(successor).toBeDefined(); await successor!.release()
      native.meter.assertUsable()
    } finally { await native.allow(100); await native.meter.dispose(); await f.close() }
  })

  it('lets a queued never-sent source cancel without waiting for another owner or closing the shared meter', async () => {
    const f = await fixture(false, undefined, true), native = await sourceMeter()
    const otherHandle = await f.ctx.agents.create({ sessionId: SessionId('foreground-source-other') })
    const paths = sessionPaths(f.paths.canonicalRoot, otherHandle.agent.id), guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Explicit other source target vanished')
    createFoundationFixture(paths)
    const owner = installStorageOwner({ agent: otherHandle.agent, canonicalRoot: paths.canonicalRoot,
      persistenceIdentity: f.ctx.sessionPersistence.identity, guard })
    const binding = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter' }))
    await binding.prepareResources()
    try {
      let active!: MeterOperation<number>
      const first = binding.run(signal => {
        active = native.meter.countPrefix({ messages: [], tools: [] }, signal)
        void active.then(() => undefined, () => undefined) // Retain the result's own error while failure cleanup observes actual separately.
        return active.actual
      }), firstExited = pending(first), firstClose = vi.spyOn(binding.store, 'close')
      await expect.poll(native.inputs).toHaveLength(1)
      const source = prepareCancelledMeterSource(f, native.meter), generation = f.generate()
      await source.issued
      const operation = source.operation(), cause = new Error('queued source detached'), drain = f.binding.drain(cause)
      await expect(operation).rejects.toBe(cause)
      await operation.actual
      await generation
      await expect(f.sources[0]!.actual).rejects.toBe(cause)
      expect((await drain).release).toBe('released')
      expect(source.accepted).toHaveLength(1); expect(source.intakeErrors).toEqual([])
      expect(await native.inputs()).toHaveLength(1)
      expect((await binding.store.readIdentity()).sessionId).toBe(otherHandle.agent.id)
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(firstExited.settled).toBe(false); expect(firstClose).not.toHaveBeenCalled()
      native.meter.assertUsable()
      await native.allow(1)
      expect(await active).toBe(3)
      await first
      const next = native.meter.hash(['meter remains shared'])
      await expect.poll(native.inputs).toHaveLength(2)
      await native.allow(2)
      expect(await next).toMatch(/^[A-Za-z0-9_-]{43}$/)
      await next.actual
    } finally {
      await native.allow(100); await native.meter.dispose()
      await binding.drain(); await otherHandle.dispose(); await owner.closed; await f.close()
    }
  })

  it('returns network iteration before the SDK emits and accepts its exact committed terminal', async () => {
    const f = await fixture(), order: string[] = []
    try {
      const real = f.adapter.stream.bind(f.adapter)
      f.adapter.stream = async function* (request) {
        try { yield* real(request) } finally { order.push('network-exit') }
      }
      f.ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'end') order.push('sdk-end') })
      const finish = f.commands.finish.bind(f.commands)
      f.commands.finish = async input => { order.push('accept-end'); return finish(input) }
      const legacyOne = vi.spyOn(f.handle.agent.session, 'eventAt').mockImplementation(() => { throw new Error('Deprecated raw read') })
      const legacyMany = vi.spyOn(f.handle.agent.session, 'snapshotEvents').mockImplementation(() => { throw new Error('Deprecated history scan') })
      await f.generate()
      expect(f.sources).toHaveLength(1)
      await f.sources[0]!.actual
      expect(order).toEqual(['network-exit', 'sdk-end', 'accept-end'])
      expect(f.ends[0]).toMatchObject({ startActivityId: 2, source: 'live', inputTokens: 11, pullObserved: true,
        end: { kind: 'committed', endPayload: null, event: { type: 'assistant/message' } } })
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('Missing committed source')
      expect(f.events.find(event => event.seq === (end.event as { seq: number }).seq)).toBe(end.event)
      expect(legacyOne).not.toHaveBeenCalled(); expect(legacyMany).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('does not enter the real adapter before the start command gate has committed', async () => {
    const f = await fixture(), committing = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>()
    try {
      const start = f.commands.start.bind(f.commands)
      f.commands.start = async (...args) => { committing.resolve(); await commit.promise; return start(...args) }
      const generation = f.generate()
      await committing.promise
      expect(f.sources[0]!.readReference()).toBeUndefined()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(f.adapter.requests).toHaveLength(0)
      commit.resolve()
      await generation; await f.sources[0]!.actual
      expect(f.adapter.requests).toHaveLength(1)
    } finally { commit.resolve(); await f.close() }
  })

  it('binds two real same-step retries to distinct starts/ends and retains the failed attempt usage', async () => {
    const f = await fixture(), frames: string[] = []
    try {
      let attempt = 0
      f.adapter.stream = async function* (): AsyncIterable<StreamChunk> {
        if (++attempt === 1) {
          yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RETRY_SOURCE', message: 'first real failure' } } }
        } else {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'second real result' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      f.ctx.on('agent/request-finish', async ({ reason }, next) => reason.kind === 'error' ? { kind: 'retry' as const } : next())
      f.ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'start') frames.push(frame.attemptId) })
      await f.generate()
      const accepted = await Promise.all(f.sources.map(completed))
      expect(f.sources).toHaveLength(2)
      expect(new Set(frames).size).toBe(2)
      expect(f.ends.map(end => end.startActivityId)).toEqual([2, 4])
      expect(f.ends.every(end => end.pullObserved === true)).toBe(true)
      const first = f.ends[0]!.end, second = f.ends[1]!.end
      if (first.kind !== 'committed' || second.kind !== 'committed') throw new Error('Real retry settlements were not committed')
      expect(first.event).toMatchObject({ type: 'assistant/attempt', data: { turn: 1, step: 1,
        stream: expect.arrayContaining([{ type: 'chunk', time: expect.any(Number),
          chunk: { type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } } }]) } })
      expect(second.event).toMatchObject({ type: 'assistant/message', data: { turn: 1, step: 1 } })
      expect(first.endPayload).toBeNull() // The actual raw stream already owns this finish and usage.
      expect(accepted.map(end => end.endActivityId)).toEqual([3, 5])
      for (const [index, result] of accepted.entries()) {
        const end = f.ends[index]!.end
        if (end.kind !== 'committed') throw new Error('Missing exact retry raw')
        expect(result.raw!.eventHash).toBe(canonicalJsonHash(end.event).hash)
        expect(result.raw!.seq).toBe((end.event as { seq: number }).seq)
      }
      expect(accepted[0]!.raw!.seq).not.toBe(accepted[1]!.raw!.seq)
    } finally { await f.close() }
  })

  it('lets a registered source accept its late end before final queue seal and SQL close', async () => {
    const f = await fixture(true), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const accepting = Promise.withResolvers<void>(), accept = Promise.withResolvers<void>()
    try {
      f.adapter.stream = async function* () {
        entered.resolve()
        await deliver.promise
        yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      const finish = f.commands.finish.bind(f.commands)
      f.commands.finish = async input => { accepting.resolve(); await accept.promise; return finish(input) }
      const generation = f.generate()
      await entered.promise
      const live = f.sources[0]!.readReference()!
      expect(live).toMatchObject({ startActivityId: 2, originalPriceActivityId: 1, participation: 'observed-pull', inputTokens: 11 })
      expect(Object.isFrozen(live)).toBe(true)
      expect(Object.isFrozen(live.input.messages[0]!.content)).toBe(true)
      expect(f.sources[0]!.readReference()!.input).toBe(live.input)
      expect(f.ends).toHaveLength(0) // Participation is proven without waiting for a SQL end.
      const close = vi.spyOn(f.binding.store, 'close'), cause = new Error('plugin detached')
      const cleaned = Promise.withResolvers<void>()
      f.binding.addCleanup(() => { cleaned.resolve() })
      const unloading = f.consumer!.dispose(), unloaded = pending(unloading)
      await cleaned.promise
      const drain = f.binding.draining!, drained = pending(drain)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false); expect(unloaded.settled).toBe(false); expect(close).not.toHaveBeenCalled()
      expect(() => f.binding.run(async () => undefined)).toThrow('draining')
      deliver.resolve()
      await accepting.promise
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false); expect(unloaded.settled).toBe(false); expect(close).not.toHaveBeenCalled()
      accept.resolve()
      await generation; await unloading
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(close).toHaveBeenCalledOnce()
      expect(f.ends[0]).toMatchObject({ pullObserved: true, end: { kind: 'committed', event: { type: 'assistant/attempt' } } })
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    } finally { deliver.resolve(); accept.resolve(); await f.close() }
  })

  it('retains the genuine started attempt when the gated factory synchronously cancels before the first transport pull', async () => {
    const f = await fixture(), frames: string[] = []
    try {
      f.ctx.on('agent/assistant-stream', ({ frame }) => { frames.push(frame.type) })
      f.factory(next => { const stream = next(); f.handle.agent.cancel({ kind: 'user' }); return stream })
      await f.generate()
      expect(f.sources).toHaveLength(1)
      await f.sources[0]!.actual
      expect(frames).toEqual(['start', 'end'])
      expect(f.adapter.requests).toHaveLength(0)
      expect(f.ends[0]).toMatchObject({ pullObserved: null, end: { kind: 'committed', event: { type: 'assistant/attempt' } } })
      expect(f.sources[0]!.readReference()).toBeUndefined()
    } finally { await f.close() }
  })

  it('retains the accepted start and unknown participation when the gated factory throws before returning an iterator', async () => {
    const f = await fixture(), failure = new Error('factory failed'), frames: string[] = [], errors: unknown[] = []
    try {
      f.ctx.on('agent/assistant-stream', ({ frame }) => { frames.push(frame.type) })
      f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      f.factory(() => { throw failure })
      await f.generate()
      expect(f.sources).toHaveLength(1)
      expect((await completed(f.sources[0]!)).raw?.eventType).toBe('assistant/attempt')
      expect(errors).toContain(failure)
      expect(await f.binding.drain()).toEqual({ release: 'released', errors: [] })
      expect(frames).toEqual(['start', 'end']); expect(f.adapter.requests).toHaveLength(0)
      expect(f.ends[0]).toMatchObject({ pullObserved: null,
        end: { kind: 'committed', event: { type: 'assistant/attempt' }, endPayload: { error: 'factory failed' } } })
      expect(f.sources[0]!.readReference()).toBeUndefined()
    } finally { await f.close() }
  })

  it('retains unknown participation when a real factory prefetches transport and throws before returning its iterator', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const failure = new Error('factory threw after actual prefetch')
    const errors: unknown[] = []
    let prefetched: Promise<IteratorResult<StreamChunk>> | undefined
    try {
      f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      f.adapter.stream = async function* (request) {
        f.adapter.requests.push(request); entered.resolve(); await deliver.promise
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } }
      }
      f.factory(next => {
        prefetched = next()[Symbol.asyncIterator]().next()
        void prefetched.then(() => undefined, () => undefined)
        throw failure
      })
      const generation = f.generate()
      await entered.promise
      expect(f.sources[0]!.readReference()).toBeUndefined()
      const actual = pending(f.sources[0]!.actual), drain = f.binding.drain(), drained = pending(drain)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      await f.sources[0]!.actual
      expect(await drain).toEqual({release:'released',errors:[]})
      expect(actual.settled).toBe(true);expect(drained.settled).toBe(true)
      expect(pending(prefetched!).settled).toBe(false)
      deliver.resolve(); await generation; await prefetched
      expect((await completed(f.sources[0]!)).raw?.eventType).toBe('assistant/attempt')
      expect(errors).toContain(failure)
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.ends[0]!.pullObserved).toBeNull()
      expect(f.sources[0]!.readReference()).toBeUndefined()
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('The real started attempt lost its raw end')
      expect(readActualForegroundResponse(end.event as SessionEvent, end.endPayload)).toMatchObject({
        usage:undefined,hasBillingEvidence:false,
      })
      expect((await drain).release).toBe('released')
    } finally { deliver.resolve(); await prefetched?.catch(() => undefined); await f.close() }
  })

  it.each(['changed', 'filtered', 'equal', 'zero', 'absent'] as const)('uses DSH raw provider usage after real middleware (%s)', async mode => {
    const f = await fixture()
    try {
      const actual = mode === 'absent' ? null : { inputTokens: mode === 'zero' ? 0 : 7, outputTokens: mode === 'zero' ? 0 : 2 }
      const transformed = mode === 'equal' || mode === 'zero' ? actual! : { inputTokens: 999, outputTokens: 999 }
      f.adapter.stream = async function* (request) {
        f.adapter.requests.push(request)
        if (actual !== null) yield { type: 'usage', usage: actual }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACTUAL_STOP', message: 'fixture provider stopped' } } }
      }
      f.factory(next => (async function* () {
        if (mode === 'absent') yield { type: 'usage', usage: transformed }
        for await (const chunk of next()) {
          if (chunk.type === 'usage') {
            if (mode !== 'filtered') yield { ...chunk, usage: transformed }
          } else {
            yield chunk
          }
        }
      })())
      await f.generate(); await f.sources[0]!.actual
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('The actual provider end lost its real raw')
      const payload = end.endPayload, decoded = readActualForegroundResponse(end.event as SessionEvent, payload)
      expect(decoded.usage).toEqual(mode==='filtered' ? undefined : transformed)
      expect(decoded.hasBillingEvidence).toBe(mode !== 'zero' && mode !== 'filtered')
      const chunks = decoded.chunks
      expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual(mode === 'filtered' ? [] : [{ type: 'usage', usage: transformed }])
      expect(payload).toBeNull()
      const cold = readActualForegroundResponse(JSON.parse(JSON.stringify(end.event)) as SessionEvent,
        payload === null ? null : JSON.parse(JSON.stringify(payload)) as typeof payload)
      expect(cold).toEqual(decoded)
      expect(f.sources[0]!.readReference()!.participation).toBe('observed-pull')
    } finally { await f.close() }
  })

  it.each([true, false])('keeps copied public response and local exit independent of missing raw usage (usage=%s)', async withUsage => {
    const f = await fixture(), providerUsage = withUsage ? { inputTokens: 7, outputTokens: 2 } : null
    const entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    try {
      f.adapter.stream = async function* (request) {
        f.adapter.requests.push(request)
        yield { type: 'text-delta', index: 0, text: 'actual provider response' }
        entered.resolve(); await deliver.promise
        if (providerUsage !== null) yield { type: 'usage', usage: providerUsage }
        else yield { type: 'text-delta', index: 0, text: ' actual late body' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      f.factory(next => (async function* () {
        for await (const chunk of next()) yield JSON.parse(JSON.stringify(chunk)) as StreamChunk
      })())
      const generation = f.generate()
      await entered.promise
      f.handle.agent.cancel({ kind: 'user' })
      const drain = f.binding.drain(), drained = pending(drain), sqlClose = vi.spyOn(f.binding.store, 'close')
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false); expect(sqlClose).not.toHaveBeenCalled()
      deliver.resolve(); await generation
      await f.sources[0]!.actual
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('Unknown response alignment lost its genuine raw settlement')
      expect(end.endPayload).toHaveProperty('responseDifference')
      expect(end.endPayload).not.toHaveProperty('responseEvidence')
      expect(end.endPayload).not.toHaveProperty('providerUsageDifference')
      const decoded = readActualForegroundResponse(end.event as SessionEvent, end.endPayload)
      expect(decoded.usage).toBeUndefined();expect(decoded.hasBillingEvidence).toBe(true)
      expect(decoded.chunks.some(chunk=>chunk.type===(withUsage ? 'usage' : 'text-delta'))).toBe(true)
      expect(readActualForegroundResponse(JSON.parse(JSON.stringify(end.event)) as SessionEvent,
        JSON.parse(JSON.stringify(end.endPayload)) as typeof end.endPayload)).toEqual(decoded)
      expect((await drain).release).toBe('released')
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
      const successor = await tryAcquireTargetGuard(f.paths, true)
      expect(successor).toBeDefined(); await successor!.release()
    } finally { deliver.resolve(); await f.close() }
  })

  it('distinguishes an SDK-started attempt cancelled before the first downstream next', async () => {
    const f = await fixture(), frames: string[] = []
    try {
      f.ctx.on('agent/assistant-stream', ({ frame }) => {
        frames.push(frame.type)
        if (frame.type === 'start') f.handle.agent.cancel({ kind: 'user' })
      })
      await f.generate()
      await f.sources[0]!.actual
      expect(frames).toEqual(['start', 'end'])
      expect(f.adapter.requests).toHaveLength(0)
      expect(f.ends[0]).toMatchObject({ pullObserved: false, end: { kind: 'committed', event: { type: 'assistant/attempt' } } })
    } finally { await f.close() }
  })

  it('propagates synchronous terminal reservation failure instead of orphaning actual/drain', async () => {
    const f = await fixture(), failure = new Error('end reservation invariant')
    try {
      let draining: ReturnType<typeof f.binding.drain> | undefined
      // Capture drain while the exact execution still owns the impending terminal. Completed old
      // errors belong to their caller; Binding deliberately has no history-length error cache.
      f.ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'end') draining = f.binding.drain() })
      vi.spyOn(f.binding.ordered, 'reserve').mockImplementationOnce(() => { throw failure })
      await f.generate()
      await expect(f.sources[0]!.actual).rejects.toBe(failure)
      expect(draining).toBeDefined()
      expect(await draining).toEqual({ release: 'released', errors: [failure] })
      expect(f.commands.finish).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('hands a real committed attempt to source intake with its fixed real header when start failed before submission', async () => {
    const f = await fixture(), failure = new Error('native preparation rejected before begin')
    try {
      vi.mocked(f.commands.start).mockRejectedValueOnce(failure)
      await f.generate()
      await expect(f.sources[0]!.actual).rejects.toBe(failure)
      expect(f.commands.finish).not.toHaveBeenCalled(); expect(f.ends).toHaveLength(0)
      expect(f.adapter.requests).toHaveLength(0)
      expect(f.rawHandoffs).toHaveLength(1)
      const handoff = f.rawHandoffs[0]!
      expect(handoff.cause).toBe(failure)
      expect(handoff.event.type).toBe('assistant/attempt')
      expect(handoff.header).toMatchObject({ type: 'request/header', data: { header: { config: { provider: 'startup-test', model: 'fixed' } } } })
      expect(handoff.header.seq).toBeLessThan(handoff.event.seq)
      expect(f.events.find(event => event.seq === handoff.header.seq)).toBe(handoff.header)
      expect(f.events.find(event => event.seq === handoff.event.seq)).toBe(handoff.event)
    } finally { await f.close() }
  })

  it('does not reinterpret a real SQL start as absent when post-commit notification rejects its Promise', async () => {
    const failure = new Error('source start publication failed after commit'), f = await fixture(false, failure)
    try {
      await f.generate()
      await expect(f.sources[0]!.actual).rejects.toBe(failure)
      await f.binding.store.closed
      expect(f.commands.start).toHaveBeenCalledOnce(); expect(f.commands.finish).not.toHaveBeenCalled()
      expect(f.rawHandoffs).toHaveLength(0); expect(f.recoveryHandoffs).toHaveLength(1)
      expect(f.recoveryHandoffs[0]!.cause).toBe(failure)
      expect(f.recoveryHandoffs[0]!.event.type).toBe('assistant/attempt')
      expect(f.adapter.requests).toHaveLength(0)
      const reader = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        expect(reader.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1)
        expect(reader.prepare('SELECT endActivityId,endPullObserved FROM foreground_requests').get()).toEqual({ endActivityId: null, endPullObserved: null })
        expect(reader.prepare('SELECT calls,openCalls,unassociatedSettlements FROM call_accounting_counts').get())
          .toEqual({ calls: 1, openCalls: 1, unassociatedSettlements: 0 })
      } finally { reader.close() }
    } finally { await f.close() }
  })

  it('cleans partial sink installation when admission succeeded but a later registration fails', async () => {
    const f = await fixture(), failure = new Error('terminal listener registration failed')
    try {
      const on = f.handle.agent.ctx.on.bind(f.handle.agent.ctx), removed = vi.fn()
      vi.spyOn(f.handle.agent.ctx, 'on').mockImplementationOnce((...args) => {
        const release = on(...args)
        return () => { removed(); return release() }
      }).mockImplementationOnce(() => { throw failure })
      expect(() => new ForegroundSourceSink(f.handle.agent, f.binding, cause => { throw cause })).toThrow(failure)
      const closure = await f.binding.drain()
      expect(removed).toHaveBeenCalledOnce()
      expect(closure).toEqual({ release: 'released', errors: [] }) // The synchronous installer owns this original error.
      expect(f.commands.start).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('keeps iterator cleanup failure distinct from the original stream failure and the genuine raw end', async () => {
    const f = await fixture(), failure = new Error('transport next failed'), cleanup = new Error('transport return failed')
    try {
      let draining: ReturnType<typeof f.binding.drain> | undefined
      f.ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'end') draining = f.binding.drain() })
      const close = vi.fn(async (): Promise<IteratorResult<StreamChunk>> => { throw cleanup })
      f.factory(() => ({ [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<StreamChunk>> => { throw failure }, return: close,
      }) }))
      await f.generate()
      const rejected=await f.sources[0]!.actual.then(()=>{throw new Error('Expected actual public return rejection')},cause=>cause as unknown)
      expect(errorChain(rejected)).toContain('transport next failed')
      expect(errorChain(rejected)).toContain('transport return failed')
      expect(close).toHaveBeenCalledOnce()
      expect(f.ends[0]).toMatchObject({ pullObserved: true, end: { kind: 'committed',
        event: { type: 'assistant/attempt' }, endPayload: { error: expect.stringContaining('transport next failed') } } })
      expect(draining).toBeDefined()
      const closure = await draining!
      expect(closure.release).toBe('released')
      expect(closure.errors).toEqual([rejected])
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(f.events.findLast(event => event.type === 'turn/end')).toMatchObject({ data: {
        reason: { kind: 'error', error: { message: expect.stringContaining('transport next failed') } },
      } })
      expect(JSON.stringify(f.events.findLast(event => event.type === 'turn/end'))).toContain('transport return failed')
    } finally { await f.close() }
  })

  it.each(['usage', 'usage-change', 'finish', 'text', 'reasoning', 'tool'] as const)('keeps the end sink through real teardown and stores late %s absent from interrupted raw', async late => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let sourceSignal:AbortSignal|undefined
    const accepting = Promise.withResolvers<void>(), accept = Promise.withResolvers<void>()
    try {
      f.adapter.stream = async function* (request) {
        sourceSignal=request.signal
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'actual visible body' } }
        if (late === 'usage-change') yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1 } }
        entered.resolve()
        await deliver.promise
        if (late === 'usage' || late === 'usage-change') yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } }
        else if (late === 'finish') yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { providerCursor: 'actual-late-replay' } } }
        else if (late === 'text' || late === 'reasoning') yield { type: late === 'text' ? 'text-delta' : 'reasoning-delta',
          index: 1, text: 'actual late evidence '.repeat(16) }
        else yield { type: 'tool-call-delta', index: 1, id: ToolCallId('late-call'), name: 'not-executed', argumentsDelta: '{"actual":true}' }
      }
      const finish = f.commands.finish.bind(f.commands)
      f.commands.finish = async input => { accepting.resolve(); await accept.promise; return finish(input) }
      const generation = f.generate()
      await entered.promise
      const closed = f.handle.dispose(), state = pending(closed), sqlClose = vi.spyOn(f.binding.store, 'close')
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(sourceSignal!.aborted).toBe(true)
      expect(state.settled).toBe(false); expect(sqlClose).not.toHaveBeenCalled()
      deliver.resolve()
      await accepting.promise
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false); expect(sqlClose).not.toHaveBeenCalled()
      accept.resolve()
      await generation; await closed; await f.sources[0]!.actual
      expect(f.ends[0]).toMatchObject({ pullObserved: true, end: { kind: 'committed', event: { type: 'assistant/message',
        data: { interrupted: true, message: { content: [{ type: 'text', text: 'actual visible body' }] } } } } })
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('Interrupted source was not committed')
      const raw = end.event as SessionEvent
      if (late === 'usage-change') expect((raw as { data: { usage?: unknown } }).data.usage).toEqual({ inputTokens: 10, outputTokens: 1 })
      else expect((raw as { data: { usage?: unknown } }).data.usage).toBeUndefined()
      const restored = readActualForegroundResponse(JSON.parse(JSON.stringify(raw)) as SessionEvent,
        JSON.parse(JSON.stringify(end.endPayload)) as typeof end.endPayload).chunks
      expect(restored).toHaveLength(late === 'usage-change' ? 3 : 2)
      if (late === 'usage' || late === 'usage-change') expect(restored.at(-1)).toEqual({ type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } })
      else if (late === 'finish') expect(restored.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' },
        replayState: { response: { providerCursor: 'actual-late-replay' } } })
      else if (late === 'tool') expect(restored.at(-1)).toMatchObject({ type: 'tool-call-delta', name: 'not-executed', argumentsDelta: '{"actual":true}' })
      else {
        expect(restored.at(-1)).toMatchObject({ type: late === 'text' ? 'text-delta' : 'reasoning-delta', text: 'actual late evidence '.repeat(16) })
        expect(JSON.stringify(raw)).not.toContain('actual late evidence')
        const assembled = new BlockAssembler()
        for (const value of restored) assembled.push(value)
        const message = createAssistantMessage({ source: { provider: 'startup-test', model: 'fixed', replayState: {} }, content: assembled.interruptedBlocks() })
        const meter = new ContextMeter(nativeArtifacts.meter)
        try {
          const original = createAssistantMessage({ source: { provider: 'startup-test', model: 'fixed', replayState: {} },
            content: [{ type: 'text', text: 'actual visible body' }] })
          expect(await meter.countRange([message])).toBeGreaterThan(await meter.countRange([original]))
        } finally { await meter.dispose() }
      }
      expect(end.endPayload).toHaveProperty('responseDifference')
      expect(end.endPayload).not.toHaveProperty('usage'); expect(end.endPayload).not.toHaveProperty('streamOutcome')
      expect((await f.owner.closed).release).toBe('released')
      const successor = await tryAcquireTargetGuard(f.paths, true)
      expect(successor).toBeDefined(); await successor!.release()
    } finally { deliver.resolve(); accept.resolve(); await f.close() }
  })

  it('rebuilds actual observed output when the real Session append fails and the SDK abandons without raw', async () => {
    const f = await fixture(), failure = new Error('real settlement append rejected')
    try {
      const append = f.handle.agent.session.append.bind(f.handle.agent.session)
      vi.spyOn(f.handle.agent.session, 'append').mockImplementation((type, ...args) => {
        if (type === 'assistant/message' || type === 'assistant/attempt') throw failure
        return Reflect.apply(append, f.handle.agent.session, [type, ...args])
      })
      await f.generate(); await f.sources[0]!.actual
      const end = f.ends[0]!.end
      if (end.kind !== 'abandoned') throw new Error('Rejected append unexpectedly became raw')
      expect(f.events.some(event => event.type === 'assistant/message' || event.type === 'assistant/attempt')).toBe(false)
      const restored = readActualForegroundResponse(null, JSON.parse(JSON.stringify(end.terminal)) as typeof end.terminal).chunks
      expect(restored).toEqual([
        { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'ok' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }, { type: 'finish', reason: { kind: 'stop' } },
      ])
      expect(f.ends[0]!.pullObserved).toBe(true)
      expect((await completed(f.sources[0]!)).raw).toBeNull()
    } finally { await f.close() }
  })

  it('stores only differences when an outer middleware filters and transforms raw chunks', async () => {
    const f = await fixture()
    try {
      f.ctx.on('llm/stream', (request, next) => {
        if (request.sessionId !== f.handle.agent.id) return next()
        return (async function* () {
          for await (const value of next()) {
            if (value.type === 'text-delta') continue
            yield value.type === 'block-end' ? { ...value, block: { type: 'text' as const, text: 'middleware visible replacement' } } : value
          }
        })()
      }, { prepend: true })
      await f.generate(); await f.sources[0]!.actual
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('Transformed stream did not settle')
      const restored = readActualForegroundResponse(end.event as SessionEvent, end.endPayload).chunks
      expect(restored).toEqual([
        { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'ok' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }, { type: 'finish', reason: { kind: 'stop' } },
      ])
      const raw = end.event as Extract<SessionEvent, { type: 'assistant/message' }>
      expect(raw.data.message.content).toEqual([{ type: 'text', text: 'middleware visible replacement' }])
      expect(expandAssistantStream(raw.data.stream!).some(value => value.chunk.type === 'text-delta')).toBe(false)
      expect(end.endPayload).toMatchObject({ responseDifference: { removedRawChunkIndices: [1],
        insertions: [{ beforeRawChunkIndex: 2, chunks: [
          { type: 'text-delta', index: 0, text: 'ok' }, { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } },
        ] }] } })
    } finally { await f.close() }
  })

  it('retains a long actual missing delta run without imposing a chunk argument limit', async () => {
    const f = await fixture(), length = 131_072
    try {
      f.adapter.stream = async function* (): AsyncIterable<StreamChunk> {
        for (let position = 0; position < length; position++) yield { type: 'text-delta', index: 0, text: `${position},` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      f.ctx.on('llm/stream', (_request, next) => (async function* (): AsyncIterable<StreamChunk> {
        for await (const value of next()) if (value.type === 'finish') yield value
      })(), { prepend: true })
      await f.generate(); await f.sources[0]!.actual
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('Long filtered response did not settle')
      const raw = end.event as Extract<SessionEvent, { type: 'assistant/message' }>
      expect(expandAssistantStream(raw.data.stream!).map(value => value.chunk)).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
      const restored = readActualForegroundResponse(raw, end.endPayload).chunks
      expect(restored).toHaveLength(length + 1)
      expect(restored.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(restored.slice(0, -1).map(value => {
        if (value.type !== 'text-delta') throw new Error('Actual missing delta was lost')
        return value.text
      }).join('')).toBe(Array.from({ length }, (_, position) => `${position},`).join(''))
    } finally { await f.close() }
  })

  it.each(['abort', 'throw'] as const)('binds the already captured SDK start when outer async next delays a factory %s', async mode => {
    const f = await fixture(), frames: string[] = []
    try {
      f.ctx.on('llm/stream', (_request, next) => (async function* () { yield* next() })(), { prepend: true })
      f.ctx.on('agent/assistant-stream', ({ frame }) => { frames.push(frame.type) })
      f.factory(next => {
        if (mode === 'throw') throw new Error('late entered factory failed')
        const stream = next(); f.handle.agent.cancel({ kind: 'user' }); return stream
      })
      await f.generate()
      await f.binding.drain()
      expect(frames).toEqual(['start', 'end'])
      expect(f.adapter.requests).toHaveLength(0)
      expect(f.ends[0]).toMatchObject({ pullObserved: null, end: { kind: 'committed', event: { type: 'assistant/attempt' } } })
      expect(f.sinkFailures).toEqual([])
    } finally { await f.close() }
  })

  it('excludes outer synthetic prefix chunks captured before the source factory is entered', async () => {
    const f = await fixture()
    try {
      f.ctx.on('llm/stream', (_request, next) => (async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 99, text: 'outer-only visible prefix' }
        yield* next()
      })(), { prepend: true })
      await f.generate(); await f.sources[0]!.actual
      const end = f.ends[0]!.end
      if (end.kind !== 'committed') throw new Error('Prefix stream was not committed')
      expect(readActualForegroundResponse(end.event as SessionEvent, end.endPayload).chunks).toEqual([
        { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'ok' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }, { type: 'finish', reason: { kind: 'stop' } },
      ])
      expect(end.endPayload).toMatchObject({ responseDifference: { removedRawChunkIndices: [0], insertions: [] } })
      expect(f.sinkFailures).toEqual([])
    } finally { await f.close() }
  })

  it('rejects a second claim of the same current SDK start without another model/start command', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    try {
      f.adapter.stream = async function* (): AsyncIterable<StreamChunk> {
        entered.resolve(); await deliver.promise; yield { type: 'finish', reason: { kind: 'stop' } }
      }
      const generation = f.generate()
      await entered.promise
      const request = vi.mocked(f.commands.start).mock.calls[0]![0], next = vi.fn()
      expect(() => new ForegroundSourceOwner({ agent: f.handle.agent, binding: f.binding, sink: f.sink,
        request, position: { turn: 1, step: 1 }, commands: f.commands, next })).toThrow('already claimed')
      expect(next).not.toHaveBeenCalled()
      expect(f.commands.start).toHaveBeenCalledOnce()
      deliver.resolve(); await generation; await f.sources[0]!.actual
      expect(f.ends).toHaveLength(1)
      expect(f.sinkFailures).toEqual([])
    } finally { deliver.resolve(); await f.close() }
  })

  it('keeps an old retired sink from claiming or closing a replacement Binding', async () => {
    const f = await fixture()
    try {
      await f.binding.drain()
      const replacement = claimStorageBinding(f.owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter' }))
      await replacement.prepareResources()
      const next = vi.fn(), close = vi.spyOn(replacement.store, 'close')
      expect(() => new ForegroundSourceOwner({ agent: f.handle.agent, binding: replacement, sink: f.sink,
        request: { provider: 'startup-test', model: 'fixed', sessionId: f.handle.agent.id, signal: new AbortController().signal,
          messages: [message()] }, position: { turn: 1, step: 1 }, next, commands: f.commands })).toThrow('identity or admission mismatch')
      expect(next).not.toHaveBeenCalled(); expect(f.commands.start).not.toHaveBeenCalled()
      await f.sink.close()
      expect(close).not.toHaveBeenCalled()
      expect((await replacement.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      await replacement.drain()
      expect(close).toHaveBeenCalledOnce()
    } finally { await f.close() }
  })

  it('rejects a detached Binding before installing listeners or issuing start/factory work', async () => {
    const f = await fixture()
    try {
      await f.binding.drain()
      const on = vi.spyOn(f.handle.agent.ctx, 'on'), effect = vi.spyOn(f.handle.agent.ctx, 'effect'), next = vi.fn()
      expect(() => new ForegroundSourceOwner({ agent: f.handle.agent, binding: f.binding, sink: f.sink,
        request: { provider: 'startup-test', model: 'fixed', messages: [message()], sessionId: f.handle.agent.id,
          signal: new AbortController().signal }, position: { turn: 1, step: 1 }, commands: f.commands, next })).toThrow()
      expect(on).not.toHaveBeenCalled(); expect(effect).not.toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled(); expect(f.commands.start).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('preserves the source terminal when the real host root unloads during an in-flight next', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    try {
      f.adapter.stream = async function* (request): AsyncIterable<StreamChunk> {
        request.signal!.addEventListener('abort',()=>cancelled.resolve(),{once:true})
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'root shutdown body' } }
        entered.resolve(); await deliver.promise
        yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } }
      }
      const generation = f.generate()
      await entered.promise
      const actual = f.sources[0]!.actual.then(value => ({ value }), cause => ({ cause: cause as unknown }))
      const closing = f.ctx.fiber.dispose(), state = pending(closing)
      await cancelled.promise
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false)
      deliver.resolve()
      await generation; await closing
      const result = await actual
      expect(result).toHaveProperty('value')
      expect(f.ends).toHaveLength(1)
      expect(f.ends[0]).toMatchObject({ pullObserved: true, end: { kind: 'committed', event: { type: 'assistant/message' } } })
    } finally { deliver.resolve(); await f.dispose() }
  })
})

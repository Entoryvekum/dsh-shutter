import { testSession } from './test-session.js'
import { fixtureDirectory } from './fixture-directory.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { SessionId, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, buildForkSeed, deriveEventMessage, isAppendSurfaceEvent, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionHeader, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { LlmError, ToolCallId, createSystemMessage, createAssistantMessage, createUserMessage, freezeMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { ForegroundSourceOwner, ForegroundSourceSink } from '../src/source/foreground-source-owner.js'
import type { ForegroundSourceCommands } from '../src/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../src/source/session-source-intake.js'
import { ContextMeter, toMeterInput } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { measureFixedBlockReadings } from '../src/measurement/fixed-context-readings.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { captureRequestControls, createRequestControlOverrides, historicalRequestControls, nativeRequestControls } from '../src/call/request-controls.js'
import { readShutterProjectionSource, projectShutterContext } from '../src/source/shutter-context-projection.js'
import { createBlockStart, originalContent } from '../src/source/block-tag.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import type { FixedSessionSource } from '../src/source/session-source-material.js'
import type { FixedSourceRequestControls } from '../src/call/request-controls.js'
import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { CallEnd, CallStart } from '../src/storage/accounting/call-types.js'
import type { JsonValue } from '../src/storage/primitives.js'
import { readActualForegroundResponse } from '../src/call/foreground-response.js'
import { waitForExecution } from '../src/runtime/execution.js'
import type { CallInputMaterial } from '../src/call/call-input-reconstruction.js'
import { createStartupTestContext } from './startup-context.js'
import { defineContentToolFixture } from './tool-fixture.js'

const { SessionStore } = await import(new URL('../dist/storage/session-store.js', import.meta.url).href) as typeof import('../src/storage/session-store.js')
const { installStorageOwner, claimStorageBinding } = await import(new URL('../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const controls: FixedSourceRequestControls = { provider: 'startup-test', model: 'fixed' }
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

/** A real initialized resource/source chain, deliberately without a published Shutter pipeline.
 * Unclaimed SDK requests have no Shutter begin; no probe finish is used to fill a linked raw gap. */
async function fixture(inherited?: { readonly seed: readonly SessionEvent[]; readonly inheritedEventCount: SessionLogOffset }) {
  const host = await createStartupTestContext(false)
  const handle = await host.ctx.agents.createFromData(await host.ctx.sessionData.create(SessionId('source-intake'),
    inherited === undefined ? {} : { isSeeded: true }, inherited), { agentOptions: { provider: 'startup-test', model: 'fixed' } })
  handle.agent.model.select({ provider: 'startup-test', model: 'fixed' })
  expect(await host.ctx.sessions.flush(handle.agent.session)).toBe(true)
  const reader = await host.ctx.sessionPersistence.open(handle.agent.id, 'read')
  let read
  try { read = await reader.read(0, handle.agent.session.seq) } finally { await reader.close() }
  const root = await materializeStorageRoot(join(host.storageRoot, 'source-intake')), paths = sessionPaths(root, handle.agent.id)
  const guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicit source target vanished')
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: root,
    persistenceIdentity: host.ctx.sessionPersistence.identity, guard })
  const binding = claimStorageBinding(owner, held => SessionStore.initialize({ guard: held, meterSignature: 'source-intake-meter' }, {
    routes: [{ provider: 'startup-test', model: 'fixed', price: { fixedCost: 1,
      tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }], rawEvents: read.events,
  }))
  await binding.prepareResources()
  const failures: { cause: unknown; event: SessionEvent | undefined }[] = []
  const sink = new ForegroundSourceSink(handle.agent, binding, cause => { failures.push({ cause, event: undefined }) })
  const replacement = vi.fn(async (_event: SessionEvent): Promise<unknown> => { throw new Error('No real replacement owner was installed') })
  const intake = new SessionSourceIntake({ agent: handle.agent, binding, sink, persistence: host.ctx.sessionPersistence,
    entry: { rawEnd: rawCut(handle.agent.session.seq), read, tail: [] },
    loadSummary: async () => { throw new Error('No accepted summary is present in this source fixture') },
    replacement, onFailure: (cause, event) => { failures.push({ cause, event }) },
  })
  const steps: Promise<void>[] = []
  const consumer = host.ctx.plugin(ctx => {
    ctx.on('agent/pre-step', ({ agent, turn, step }, next) => {
      if (agent === handle.agent) { binding.assertCurrent(); steps.push(intake.admitStep(turn, step)) }
      return next()
    })
    ctx.effect(() => async () => { await binding.drain() })
  })
  await consumer.await()
  return { ...host, handle, owner, binding, sink, intake, failures, paths, steps, replacement, consumer,
    append(text: string) { return handle.agent.session.append('user/message', user(text), { surfaceOp: 'append' }) },
    async generate() { handle.agent.followup(user('source intake actual request')); await handle.agent.whenIdle() },
    async close() { await consumer.dispose(); await binding.drain(); await handle.dispose(); await owner.closed; await host.dispose() },
  }
}

/** The real first-call source/Native/SQL composition used below. Fresh initialization, not a
 * cached hasBaseline flag, proves first adoption; no probe start/end or entry is installed. */
function installActualFirstCall(f: Awaited<ReturnType<typeof fixture>>, meter: ContextMeter) {
  const sources: ForegroundSourceOwner[] = [], acceptedEnds: CallEnd[] = [], starts: CallStart[] = []
  const firstManagedRawBoundary = f.handle.agent.session.seq
  const firstStepSurfaces: number[] = [], eventsBeforeStream: number[] = []
  const driverErrors: unknown[] = []
  const ownedEvents: SessionEvent[] = []
  let position = { turn: 0, step: 0 }
  expect(modelSurfaceFixture(f.handle.agent.session).nodes).toEqual([])
  f.handle.agent.ctx.on('agent/error', ({ error }) => { driverErrors.push(error) })
  // This independent public observer shares the actual agent scope, unlike the host's root
  // diagnostic listener which is correctly removed while root unload is still draining.
  f.handle.agent.ctx.on('session/event', (session, event) => {
    if (session === f.handle.agent.session) ownedEvents.push(event)
  }, { global: true })
  f.ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    if (agent !== f.handle.agent) return next()
    position = { turn, step }; firstStepSurfaces.push(modelSurfaceFixture(agent.session).nodes.length)
    const decision = await next()
    if (decision.kind === 'reject') return decision
    // This explicit opaque tag tests its real hook/source ordering, not hash construction.
    return { ...decision, messages: [createBlockStart(1, Buffer.alloc(32, 3).toString('base64url')), ...decision.messages] }
  })
  const unhook = f.ctx.on('llm/stream', (request, next) => {
    if (!isAgentLoopRequest(request) || request.sessionId !== f.handle.agent.id) return next()
    const { messages: _messages, signal: _signal, sessionId: _sessionId, ...controls } = request
    const fixed: { pending: Promise<FixedSessionSource> | undefined } = { pending: f.intake.capture(controls, []) }
    eventsBeforeStream.push(f.handle.agent.session.seq)
    let submitted: Promise<CallStart> | undefined
    const commands: ForegroundSourceCommands = {
      hasToolCall: () => false,
      async start(actual, signal) {
        const pending = fixed.pending; fixed.pending = undefined
        if (pending === undefined) throw new Error('The first real call requested its fixed source twice')
        const material = await pending
        const ordinary = measureFixedBlockReadings({ capture: material.capture, surface: material.surface, rawPrefix: material.rawPrefix,
          controls: nativeRequestControls(historicalRequestControls(material.controls)), controlOverrides: null, targets: [] }, meter, signal)
        const history = measureFixedOriginalHistory({ capture: material.capture,
          events: material.rawPrefix.slice(material.capture.historyWindow[0]!.seq) }, meter, signal)
        const input = meter.countRequest({ messages: actual.messages, ...nativeRequestControls(captureRequestControls(controls)) }, signal)
        const operations: readonly MeterOperation<unknown>[] = [ordinary, history, input]
        try {
          const [reading, clock, inputTokens] = await Promise.all([ordinary, history, input])
          expect(material.surface.nodes.length).toBeGreaterThan(0)
          expect(material.capture.dependsOnActivityId).not.toBeNull()
          expect(createRequestControlOverrides(material.controls)).toBeNull()
          expect(inputTokens).toBe(reading.context.inputTokens)
          expect(JSON.stringify(toMeterInput({ messages: actual.messages, ...nativeRequestControls(captureRequestControls(controls)) })))
            .toBe(JSON.stringify(toMeterInput({ messages: projectShutterContext(material.surface, material.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(material.rawPrefix[seq]!)).nodes.map(node => node.message),
              ...nativeRequestControls(historicalRequestControls(material.controls)) })))
          // Fresh initialization and this sole first call prove there is no adopted baseline.
          // The accepted ordinary context is distinct from the subsequently created call start.
          await f.binding.store.acceptPrecheck({ context: reading.context,
            history: { dependsOnActivityId: material.capture.dependsOnActivityId!, reading: clock }, blocks: reading.blocks })
          submitted = f.binding.store.beginForegroundCall({ route: { provider: actual.provider, model: actual.model },
            price: { fixedCost: 1, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] },
            inputBasisActivityId: material.capture.basisActivityId, generationOptions: {}, inputOverride: null, actualInputTokens: inputTokens,
            cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' },
            normalHot: { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null } })
          const call = await submitted; starts.push(call); return { call, inputTokens }
        } finally {
          const exited = await Promise.allSettled(operations.map(operation => operation.actual))
          const failures = exited.filter(value => value.status === 'rejected').map(value => value.reason as unknown)
          if (failures.length === 1) throw failures[0]
          if (failures.length !== 0) throw new AggregateError(failures, 'Actual first-call native operations failed')
        }
      },
      async finish(input) { const result = await f.binding.store.finishForegroundCall(input); acceptedEnds.push(result); return result },
      async settle() {}, // This first-call component protects baseline/start/end; bills have their own producers.
      captureStartFailure(event) { return f.intake.captureStartFailure(event, () => submitted) },
    }
    const source = new ForegroundSourceOwner({ agent: f.handle.agent, binding: f.binding, sink: f.sink, request, position, commands, next })
    f.intake.retainSource(f.binding, source.actual) // Same real producer registration as Runtime; a future step is no IO substitute.
    sources.push(source); return source.stream
  })
  return { sources, acceptedEnds, starts, firstManagedRawBoundary, firstStepSurfaces, eventsBeforeStream, driverErrors, ownedEvents, unhook }
}

describe('one actual session source feed', () => {
  it.each(['read', 'consumer'] as const)('keeps the SQL lane available during a fixed source %s and preserves its exact cut', async stage => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const meter = new ContextMeter(nativeArtifacts.meter)
    let actual: Promise<FixedSessionSource> | undefined
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    const readSpy = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args), read = handle.read.bind(handle)
      handle.read = async (...parameters) => {
        const result = await read(...parameters)
        if (stage === 'read') { entered.resolve(); await deliver.promise }
        return result
      }
      return handle
    })
    try {
      const first = f.append('fixed before public source IO'), cut = rawCut(first.seq + 1)
      await f.ctx.sessions.flush(f.handle.agent.session)
      actual = f.intake.capture(controls, [], async source => {
        // The real Native operation remains part of this consumer's actual execution.
        const reading = meter.countRequest({ messages: source.surface.nodes.flatMap(node =>
          node.message === null ? [] : [node.message]), tools: [] })
        await reading; await reading.actual
        if (stage === 'consumer') { entered.resolve(); await deliver.promise }
      })
      await Promise.race([entered.promise, actual.then(() => { throw new Error('Source missed its actual controlled boundary') })])
      const finished = pending(actual), late = f.append('later raw must not wait for this source consumer')
      await f.intake.receivedRaw
      const refs = await f.binding.ordered.captureCurrent(() => f.binding.store.readRawRefs({
        fromSeq: rawSeq(late.seq), toSeq: rawCut(late.seq + 1),
      }))
      expect(refs).toHaveLength(1)
      expect(finished.settled).toBe(false)
      deliver.resolve()
      const result = await actual
      expect(result.capture.rawEnd).toBe(cut)
      expect(result.surface.rawEnd).toBe(cut)
      expect(result.rawPrefix).toHaveLength(cut)
      expect(result.rawPrefix[first.seq]).toEqual(first)
      expect(result.rawPrefix[late.seq]).toBeUndefined()
      expect(result.surface.nodes.map(node => node.seq)).not.toContain(late.seq)
      expect(f.failures).toEqual([])
    } finally {
      deliver.resolve()
      try { await actual } finally {
        readSpy.mockRestore()
        try { await meter.dispose() } finally { await f.close() }
      }
    }
  })

  it.each(['capture', 'application'] as const)('joins the %s public close through cancellation and drain before returning its exact Pin', async entry => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let actual: Promise<CallInputMaterial | FixedSessionSource> | undefined, draining: Promise<unknown> | undefined
    try {
      f.append('actual source remains owned through its lexical public close')
      await f.ctx.sessions.flush(f.handle.agent.session)
      const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), borrowed = vi.spyOn(f.binding, 'borrowInitializationSource')
      let closeCalls = 0
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await original(...args), close = handle.close.bind(handle)
        handle.close = async () => { closeCalls++; entered.resolve(); await deliver.promise; await close() }
        return handle
      })
      actual = entry === 'capture' ? f.intake.capture(controls, []) : f.intake.readCallInputMaterial(rawCut(0))
      await Promise.race([entered.promise, actual.then(() => { throw new Error('Source exited before actual close gate') })])
      const pin = borrowed.mock.results[0]!.value, returned = pending(pin.released), finished = pending(actual)
      const caller = new AbortController(), cause = new Error('source waiter left during close'), waiter = waitForExecution(actual, caller.signal)
      caller.abort(cause); await expect(waiter).rejects.toBe(cause)
      const sqlClose = vi.spyOn(f.binding.store, 'close')
      draining = f.binding.drain(); const drained = pending(draining)
      expect(returned.settled).toBe(false); expect(finished.settled).toBe(false); expect(drained.settled).toBe(false)
      expect(sqlClose).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      deliver.resolve(); expect((await actual).rawPrefix).toHaveLength(f.handle.agent.session.seq)
      expect(await draining).toEqual({ release: 'released', errors: [] })
      expect(returned.settled).toBe(true); expect(closeCalls).toBe(1); expect(f.failures).toEqual([])
    } finally { deliver.resolve(); await Promise.allSettled([actual, draining]); await f.close() }
  })

  it('keeps one application read plus its complete local tail while another read advances the shared frontier', async () => {
    const f = await fixture(), reading = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const consuming = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    let execution: Promise<void> | undefined, escaped: ((cut: ReturnType<typeof rawCut>) => CallInputMaterial) | undefined
    try {
      const first = f.append('fixed before source'), cut = rawCut(f.handle.agent.session.seq)
      await f.ctx.sessions.flush(f.handle.agent.session)
      const openOriginal = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), reads: number[] = []
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const handle = await openOriginal(...args), read = handle.read.bind(handle)
        handle.read = async (...parameters) => {
          const value = await read(...parameters); reads.push(value.events.length)
          if (reads.length === 1) { reading.resolve(); await deliver.promise }
          return value
        }
        return handle
      })
      const pin = vi.spyOn(f.binding, 'borrowInitializationSource')
      const one = vi.spyOn(f.handle.agent.session, 'eventAt').mockImplementation(() => { throw new Error('Deprecated raw read') })
      const many = vi.spyOn(f.handle.agent.session, 'snapshotEvents').mockImplementation(() => { throw new Error('Deprecated history read') })
      let fixed: CallInputMaterial | undefined
      execution = f.intake.withApplicationSource(() => f.intake.capture(controls, []), async (initial, at, signal) => {
        expect(signal).toBe(f.binding.signal); escaped = at
        expect(initial.rawPrefix).toHaveLength(cut); expect(initial.rawPrefix[first.seq]).toEqual(first)
        fixed = at(cut); consuming.resolve(); await finish.promise
      })
      await Promise.race([reading.promise, execution.then(() => { throw new Error('Application load ended before its controlled read') })])
      const middle = f.append('legitimate event while before read is paused')
      await f.ctx.sessions.flush(f.handle.agent.session)
      const other = f.intake.capture(controls, [])
      deliver.resolve(); await Promise.race([consuming.promise, execution.then(() => { throw new Error('Application ended before its consumer gate') })])
      const advanced = await other
      // This independent operation read the middle event from persistence and trimmed the global
      // tail. Its read is not charged to the application's single load read.
      expect(reads).toEqual([cut, middle.seq + 1]); expect(advanced.rawPrefix[middle.seq]).toEqual(middle)
      const last = f.append('all source traffic, not only driver-created events')
      const current = escaped!(rawCut(last.seq + 1))
      expect(current.rawPrefix).toHaveLength(last.seq + 1)
      expect(current.rawPrefix[middle.seq]).toBe(middle); expect(current.rawPrefix[last.seq]).toBe(last)
      expect(current.rawPrefix.map(event => event.seq)).toEqual(Array.from({ length: last.seq + 1 }, (_, index) => index))
      expect(fixed!.rawPrefix).toHaveLength(cut); expect(fixed!.rawPrefix[middle.seq]).toBeUndefined()
      expect(current.sessionHeader).toBe(fixed!.sessionHeader)
      expect(current.projectionDefinitions).toBe(fixed!.projectionDefinitions)
      expect(() => escaped!(rawCut(last.seq + 2))).toThrow('unobserved')
      expect(pin).toHaveBeenCalledTimes(2) // Exactly the two actual public reads, no batch-wide pin.
      expect(reads).toHaveLength(2); expect(one).not.toHaveBeenCalled(); expect(many).not.toHaveBeenCalled()
      finish.resolve(); await execution
      expect(() => escaped!(cut)).toThrow('execution has ended'); expect(f.failures).toEqual([])
      open.mockRestore(); one.mockRestore(); many.mockRestore()
    } finally { deliver.resolve(); finish.resolve(); try { await execution } finally { await f.close() } }
  })

  it('registers notification and actual ownership before a loader synchronously closes the intake', async () => {
    const f = await fixture(), deliver = Promise.withResolvers<void>()
    let execution: Promise<CallInputMaterial> | undefined, closing: Promise<void> | undefined
    try {
      f.append('already fixed source may be reused at the registration cut')
      const initial = await f.intake.capture(controls, []), open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      let late: SessionEvent | undefined
      execution = f.intake.withApplicationSource(() => {
        closing = f.intake.close()
        late = f.append('synchronous load reentry must remain observable')
        return deliver.promise.then(() => initial)
      }, async (loaded, at) => {
        expect(loaded).toBe(initial)
        return at(rawCut(late!.seq + 1))
      })
      const done = pending(closing!), actual = pending(execution)
      expect(done.settled).toBe(false); expect(actual.settled).toBe(false)
      await f.intake.receivedRaw
      expect(await f.binding.ordered.captureCurrent(() => f.binding.store.readRawRefs({ fromSeq: rawSeq(late!.seq), toSeq: rawCut(late!.seq + 1) })))
        .toHaveLength(1)
      deliver.resolve()
      const current = await execution; await closing
      expect(current.rawPrefix[late!.seq]).toBe(late)
      expect(open).not.toHaveBeenCalled() // Reusing the existing fixed source adds no public IO.
      expect(f.failures).toEqual([])
    } finally { deliver.resolve(); try { await execution; await closing } finally { await f.close() } }
  })

  it('cancels only the caller wait while close joins the original application execution and its late source', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    let execution: Promise<CallInputMaterial> | undefined, drained: Promise<unknown> | undefined
    try {
      f.append('one real load')
      let at: ((cut: ReturnType<typeof rawCut>) => CallInputMaterial) | undefined
      execution = f.intake.withApplicationSource(() => f.intake.capture(controls, []), async (_initial, fixed) => {
        at = fixed; entered.resolve(); await finish.promise
        return fixed(rawCut(f.handle.agent.session.seq))
      })
      const abort = new AbortController(), cause = new Error('application caller left'), waiter = waitForExecution(execution, abort.signal)
      await entered.promise; abort.abort(cause); await expect(waiter).rejects.toBe(cause)
      const close = vi.spyOn(f.binding.store, 'close'), actual = pending(execution)
      drained = f.binding.drain(); const closing = pending(drained)
      const late = f.append('owned application tail during closing')
      expect(actual.settled).toBe(false); expect(closing.settled).toBe(false); expect(close).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      finish.resolve()
      expect((await execution).rawPrefix[late.seq]).toBe(late)
      expect(await drained).toEqual({ release: 'released', errors: [] })
      expect(close).toHaveBeenCalledOnce(); expect(() => at!(rawCut(late.seq + 1))).toThrow('execution has ended')
      expect(f.failures).toEqual([])
    } finally { finish.resolve(); try { await execution; await drained } finally { await f.close() } }
  })

  it.each(['load', 'consume'] as const)('preserves an original %s failure without turning a caller operation into source corruption', async stage => {
    const f = await fixture(), cause = new Error(`original ${stage} rejection`)
    try {
      f.append('source stays healthy after an operation error')
      const initial = await f.intake.capture(controls, [])
      const actual = f.intake.withApplicationSource(() => {
        if (stage === 'load') throw cause
        return Promise.resolve(initial)
      }, async () => { throw cause })
      await expect(actual).rejects.toBe(cause)
      const late = f.append('independent healthy operation')
      expect((await f.intake.capture(controls, [])).rawPrefix[late.seq]).toEqual(late)
      expect(f.failures).toEqual([])
    } finally { await f.close() }
  })

  it('rejects reusing a source older than notification registration instead of inventing the missing interval', async () => {
    const f = await fixture()
    try {
      f.append('earlier material'); const old = await f.intake.capture(controls, [])
      const between = f.append('not covered by an operation registered later'), consume = vi.fn(async () => undefined)
      await expect(f.intake.withApplicationSource(() => Promise.resolve(old), consume)).rejects.toThrow('registration cut')
      expect(consume).not.toHaveBeenCalled()
      expect((await f.intake.capture(controls, [])).rawPrefix[between.seq]).toEqual(between)
      expect(f.failures).toEqual([])
    } finally { await f.close() }
  })

  it.each(['append', 'rebuild'] as const)('tracks the real LOOP system-prompt %s without reclassifying earlier messages or the original clock', async mode => {
    const f = await fixture(), meter = new ContextMeter(nativeArtifacts.meter)
    let prompt = 'Original complete system instruction.', first = true
    const releasePrompt = f.handle.agent.ctx.systemPrompt.section({ name: 'source-rewrite-test', order: 0,
      complete: true, interpolate: false, text: () => prompt })
    const releaseStart = f.ctx.on('agent/pre-step', async ({ agent }, next) => {
      const decision = await next()
      if (agent !== f.handle.agent || !first || decision.kind === 'reject') return decision
      first = false
      return { ...decision, messages: [createBlockStart(1, Buffer.alloc(32, 27).toString('base64url')), ...decision.messages] }
    })
    try {
      await f.generate()
      const before = await f.intake.capture(controls, []), immutableBefore = JSON.stringify(before.rawPrefix)
      const firstRequest = f.adapter.requests[0]!, firstMessages = JSON.stringify(firstRequest.messages)
      // 0.3 appends a changed complete instruction. A whole prompt without sections
      // (as produced by older hosts) requires the loop to rebuild the system head.
      const head = before.surface.nodes[0]!.seq
      const unregister = f.ctx.on('agent/request', ({ turn, step }, next) => {
        if (mode === 'rebuild') f.handle.agent.session.append('system/message', {
          turn, step, message: createSystemMessage('Imported prompt without section metadata'),
        }, {surfaceOp:{op:'replace', startSeq:head, endSeq:head}, sourceEventSeqs:[head]})
        return next()
      })
      prompt = 'Updated system instruction for the second turn.'.repeat(4)
      try { await f.generate() } finally { unregister() }
      const after = await f.intake.capture(controls, [blockNumber(1)]), block = after.capture.blocks[0]!
      const updates = after.rawPrefix.slice(before.rawPrefix.length).filter(event => event.type === 'system/message')
      const appended = mode === 'append'
      expect(updates).toHaveLength(appended ? 1 : 2)
      const update = updates.at(-1)!
      expect(isAppendSurfaceEvent(update)).toBe(appended)
      expect(isReplacementSurfaceEvent(update)).toBe(!appended)
      expect(readShutterReplacement(update)).toBeUndefined()
      expect(block.sources.receipt).toBeNull()
      expect(block.sources.raw.some(ref => Number(ref.seq) === Number(update.seq))).toBe(appended)
      expect(f.replacement).not.toHaveBeenCalled(); expect(f.failures).toEqual([])
      expect(JSON.stringify(before.rawPrefix)).toBe(immutableBefore)
      expect(JSON.stringify(firstRequest.messages)).toBe(firstMessages)
      const current = projectShutterContext(after.surface, after.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(after.rawPrefix[seq]!))
      expect(current.nodes.find(node => node.seq === update.seq)?.message.content).toContainEqual({ type: 'text', text: prompt })
      expect(current.nodes[0]!.seq).toBe(appended ? head : update.seq)
      expect(JSON.stringify(f.adapter.requests[1]!.messages)).toContain(prompt)

      const db = new DatabaseSync(f.paths.databasePath, { readOnly: true, readBigInts: true })
      try {
        const row = db.prepare('SELECT raw.activityId,raw.eventType,actual.kind,actual.resultOfActivityId FROM raw_events AS raw JOIN activities AS actual USING(activityId) WHERE raw.seq=?').get(update.seq)!
        expect(row).toMatchObject({ eventType: 'system/message', kind: 'raw-event', resultOfActivityId: null })
        expect(db.prepare('SELECT COUNT(*) AS n FROM block_sources WHERE seq=?').get(update.seq)!.n).toBe(appended ? 1n : 0n)
        expect(db.prepare('SELECT COUNT(*) AS n FROM replacement_receipts WHERE activityId=?').get(row.activityId as bigint)!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) AS n FROM foreground_settlements WHERE eventActivityId=?').get(row.activityId as bigint)!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) AS n FROM user_inputs WHERE eventActivityId=?').get(row.activityId as bigint)!.n).toBe(0n)
      } finally { db.close() }

      const history = measureFixedOriginalHistory({ capture: after.capture,
        events: after.rawPrefix.slice(after.capture.historyWindow[0]!.seq) }, meter)
      const reading = await history; await history.actual
      const originals = after.rawPrefix.flatMap(event => {
        if (!isAppendSurfaceEvent(event)) return []
        const message = deriveEventMessage(event), original = message === null ? undefined : originalContent(message)
        return original === undefined ? [] : [original]
      })
      expect(originals.some(message => message.content.some(part => part.type === 'text' && part.text === prompt))).toBe(appended)
      const oracle = meter.countRange(originals)
      expect(reading.tokens).toBe(await oracle); await oracle.actual
    } finally { releaseStart(); releasePrompt(); try { await meter.dispose() } finally { await f.close() } }
  })

  it('fixes projection dispatch/callable before IO while preserving the original method receiver', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const receivers: unknown[] = []
    const definition: SessionMessageProjection = {
      type: 'request/header',
      project(event, context) {
        receivers.push(this)
        if (event.type !== 'request/header') throw new Error('Wrong fixed projection dispatch')
        const seq = context.nodes.at(-1)
        if (seq === undefined) return new Map()
        const original = deriveEventMessage(context.events[seq - context.baseSeq]!, context.messages)!
        return new Map([[seq, freezeMessage({ ...original, content: [{ type: 'text', text: 'fixed projected text' }] })]])
      },
    }
    const project = definition.project, unregister = f.ctx.sessions.registerMessageProjection(definition)
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    const readSpy = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (args[0] === f.handle.agent.id && args[1] === 'read') {
        const read = handle.read.bind(handle)
        handle.read = async (...parameters) => { const value = await read(...parameters); entered.resolve(); await deliver.promise; return value }
      }
      return handle
    })
    try {
      f.handle.agent.session.append('turn/start', { turn: 1 })
      const first = f.append('original before projection')
      f.handle.agent.session.append('request/header', { reason: 'initial', header: { config: controls } })
      f.handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const capture = f.intake.capture(controls, [])
      await Promise.race([entered.promise, capture.then(() => { throw new Error('Capture did not reach the controlled read') })])
      definition.type = 'request/context'
      definition.project = () => { throw new Error('A later callable must not enter the fixed source') }
      expect(Object.isFrozen(definition)).toBe(false)
      deliver.resolve()
      const material = await capture
      expect(material.projectionDefinitions).toHaveLength(1)
      expect(material.projectionDefinitions[0]!.type).toBe('request/header')
      expect(Object.isFrozen(material.projectionDefinitions)).toBe(true)
      expect(Object.isFrozen(material.projectionDefinitions[0])).toBe(true)
      expect(receivers.length).toBeGreaterThanOrEqual(2)
      expect(receivers.every(receiver => receiver === definition)).toBe(true)
      const cold = foldSurface(material.rawPrefix, material.projectionDefinitions)
      expect(cold.projectedMessages.get(first.seq)?.content).toEqual([{ type: 'text', text: 'fixed projected text' }])
      expect(material.surface.nodes[0]!.message?.content).toEqual([{ type: 'text', text: 'fixed projected text' }])
      expect(f.failures).toEqual([])
    } finally {
      definition.type = 'request/header'; definition.project = project
      deliver.resolve(); readSpy.mockRestore()
      try { await f.close() } finally { unregister() }
    }
  })
  it('retains actual read-handle metadata for control replay of nested inherited markers without mutating borrowed events', async () => {
    const id = SessionId('source-empty-inherited'), first = testSession(id, [],
      { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: true }, SessionLogOffset(0))
    const header = { config: { ...controls, temperature: 0.2 } }
    first.append('turn/start', { turn: 1 })
    first.append('step/start', { turn: 1, step: 1 })
    first.append('request/header', { reason: 'initial', header })
    const inheritedEventCount = SessionLogOffset(first.seq)
    const seed = buildForkSeed(first.snapshotEvents(), SessionSeq(first.seq - 1)), f = await fixture({ seed, inheritedEventCount })
    const opened: { header: SessionHeader; inheritedEventCount: SessionLogOffset }[] = []
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    const metadata = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (args[1] === 'read') opened.push({ header: handle.header, inheritedEventCount: handle.inheritedEventCount })
      return handle
    })
    try {
      f.append('child source after both inherited markers')
      const material = await f.intake.capture(controls, []), before = JSON.stringify(material.rawPrefix)
      expect(material.rawPrefix.filter(event => event.type === 'session/end-seed' && event.data.inherited === true)).toHaveLength(2)
      expect(opened).toHaveLength(1)
      expect(material.sessionHeader).toEqual(opened[0]!.header)
      expect(material.sessionHeader.id).toBe(f.handle.agent.id)
      expect(material.inheritedEventCount).toBe(inheritedEventCount)
      expect(Object.isFrozen(material.sessionHeader)).toBe(true)
      expect(() => testSession(material.sessionHeader.id, material.rawPrefix)).toThrow('final inherited marker')
      const restored = testSession(material.sessionHeader.id, material.rawPrefix, material.sessionHeader,
        SessionLogOffset(Math.min(material.inheritedEventCount, material.rawPrefix.length)), material.projectionDefinitions)
      expect(restored.requestHeader()).toEqual(material.controls.loggedHeader)
      expect(restored.toolHistory()).toEqual(material.controls.loggedToolHistory)
      const earlier = testSession(material.sessionHeader.id, material.rawPrefix.slice(0, inheritedEventCount), material.sessionHeader,
        SessionLogOffset(Math.min(material.inheritedEventCount, inheritedEventCount)), material.projectionDefinitions)
      expect(earlier.requestHeader()).toEqual(header)
      expect(JSON.stringify(material.rawPrefix)).toBe(before)
      expect(f.failures).toEqual([])
    } finally { metadata.mockRestore(); await f.close() }
  })
  it('does not turn an inherited open metadata step into a current child admission', async () => {
    const parent = testSession(SessionId('source-open-parent'))
    const seed = [parent.append('turn/start', { turn: 1 }), parent.append('step/start', { turn: 1, step: 1 }),
      parent.append('request/header', { reason: 'initial', header: { config: controls } })]
    const f = await fixture({ seed, inheritedEventCount: SessionLogOffset(seed.length) })
    try {
      const material = await f.intake.readCallInputMaterial(rawCut(0))
      expect(material.rawPrefix.slice(0, seed.length)).toEqual(seed)
      expect(material.rawPrefix.slice(0, seed.length).filter(event => event.type === 'step/end')).toEqual([])
      const inheritedCut = f.handle.agent.session.inheritedEventCount
      await f.generate(); await Promise.all(f.steps)
      expect(f.failures).toEqual([]); expect(f.adapter.requests).toHaveLength(1)
      const current = f.events.filter(event => event.seq >= inheritedCut)
      const start = current.find(event => event.type === 'step/start'), end = current.find(event => event.type === 'step/end')
      expect(start).toBeDefined(); expect(end?.data).toEqual(start!.data)
      expect(start!.seq).toBeGreaterThan(seed[1]!.seq)
    } finally { await f.close() }
  })
  it.each(['step/start', 'step/end'] as const)('still rejects a new live %s without any admitted or captured source', async type => {
    const f = await fixture()
    try {
      // Public Session append is durable independently of intake. These event-local negative
      // inputs do not claim that AgentLoop emits an unmatched lifecycle pair.
      const event = f.handle.agent.session.append(type, { turn: 1, step: 1 })
      expect(f.failures).toHaveLength(1)
      const failure = f.failures[0]!.cause
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toBe(type === 'step/start' ? 'Actual step has no exact admitted source' : 'Actual step end has no matching source start')
      expect((await f.binding.drain()).errors).toContain(failure)
      const db = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try { expect(db.prepare('SELECT COUNT(*) n FROM raw_events WHERE seq=?').get(event.seq)!.n).toBe(0) }
      finally { db.close() }
    } finally { await f.close() }
  })
  it.each(['wrong-step', 'wrong-turn', 'overlapping-start', 'unclosed-turn-start', 'unclosed-turn-end'] as const)('rejects an initialization notification tail with %s instead of forgetting its captured start', async mode => {
    const f = await fixture(), tail: SessionEvent[] = []
    let adopted: SessionSourceIntake | undefined
    const stop = f.ctx.on('session/event', (session, event) => { if (session === f.handle.agent.session) tail.push(event) })
    try {
      const material = await f.intake.readCallInputMaterial(rawCut(0))
      await f.intake.close()
      // Real Session notifications supply the envelopes/identity; these malformed pairs
      // are constructor-ingress negatives, not claimed as legal AgentLoop output.
      const session = f.handle.agent.session
      session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
      if (mode === 'wrong-step') session.append('step/end', { turn: 1, step: 2 })
      if (mode === 'wrong-turn') session.append('step/end', { turn: 2, step: 1 })
      if (mode === 'overlapping-start') session.append('step/start', { turn: 1, step: 2 })
      if (mode === 'unclosed-turn-start') session.append('turn/start', { turn: 2 })
      if (mode === 'unclosed-turn-end') session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const log = join(fixtureDirectory, 'SSI-entry-tail-negatives')
      await mkdir(log, { recursive: true }); const directory = await mkdtemp(join(log, `${mode}-`))
      await writeFile(join(directory, 'input.json'), JSON.stringify({ node: process.version, execPath: process.execPath,
        sessionId: session.id, read: material.rawPrefix, tail, rawEnd: session.seq }, null, 2))
      const expected = mode.startsWith('wrong-') ? 'Captured metadata step end has no matching start'
        : mode === 'overlapping-start' ? 'Captured metadata steps overlap' : 'Captured metadata step crossed a turn boundary'
      expect(() => {
        adopted = new SessionSourceIntake({ agent: f.handle.agent, binding: f.binding, sink: f.sink, persistence: f.ctx.sessionPersistence,
          entry: { rawEnd: rawCut(session.seq), read: { eventState: 'shared-frozen', events: material.rawPrefix }, tail: Object.freeze(tail) },
          loadSummary: async () => { throw new Error('No summaries are requested by this metadata constructor') },
          replacement: f.replacement, onFailure: (cause, event) => { f.failures.push({ cause, event }) } })
      }).toThrow(expected)
      expect(f.failures).toEqual([]) // Bad entry failed before connecting a live feed or issuing SQL.
    } finally { await adopted?.close(); await stop(); await f.close() }
  })
  it.each(['unused', 'outer-throw', 'prefetch'] as const)('preserves actual SQL end and accounting for an outer %s source', async mode => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>(), exited = Promise.withResolvers<void>()
    const meter = new ContextMeter(nativeArtifacts.meter)
    const runtime = installActualFirstCall(f, meter), cause = new Error('outer failed after constructing the actual inner source')
    let unused: AsyncIterable<StreamChunk> | undefined, prefetched: Promise<IteratorResult<StreamChunk>> | undefined
    let actual: ReturnType<typeof pending> | undefined
    try {
      f.adapter.stream = async function* (request): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request)
        try {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'actual output excluded by outer cache' } }
          entered.resolve(); await deliver.promise
          yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 7 } }
        } finally { exited.resolve() }
      }
      f.ctx.on('llm/stream', (_request, next) => {
        unused = next()
        if (mode === 'outer-throw') throw cause
        return (async function* (): AsyncIterable<StreamChunk> {
          if (mode === 'prefetch') {
            const iterator = unused![Symbol.asyncIterator]()
            expect((await iterator.next()).done).toBe(false)
            prefetched = iterator.next(); void prefetched.then(() => undefined, () => undefined)
            await entered.promise
          }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'visible outer cached text' } }
          yield { type: 'usage', usage: { inputTokens: 99, outputTokens: 12 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }, { prepend: true })
      await f.generate()
      expect(runtime.sources).toHaveLength(1)
      actual = pending(runtime.sources[0]!.actual)
      let drained: Promise<import("../src/storage/core/file-resource.js").StoreClosure> | undefined
      if (mode === 'prefetch') {
        const close = vi.spyOn(f.binding.store, 'close'), network = pending(exited.promise)
        drained = f.binding.drain(); const draining = pending(drained)
        expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
        await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
        expect(actual.settled).toBe(false); expect(network.settled).toBe(false); expect(draining.settled).toBe(false)
        expect(close).not.toHaveBeenCalled(); expect(runtime.acceptedEnds).toEqual([])
        const sql = new DatabaseSync(f.paths.databasePath, { readOnly: true })
        try {
          expect(sql.prepare('SELECT endActivityId FROM foreground_requests').get()!.endActivityId).toBeNull()
          expect(sql.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0)
        } finally { sql.close() }
        deliver.resolve(); await prefetched!.catch(() => undefined); await exited.promise
      }
      await runtime.sources[0]!.actual
      expect(runtime.starts).toHaveLength(1); expect(runtime.acceptedEnds).toHaveLength(1)
      expect(await (drained ?? f.binding.drain())).toEqual({ release: 'released', errors: [] })
      expect(f.failures).toEqual([])
      expect(f.adapter.requests).toHaveLength(mode==='prefetch' ? 1 : 0)
      expect(runtime.driverErrors).toEqual(mode === 'outer-throw' ? [cause] : [])
      const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        const call = database.prepare('SELECT endActivityId,endKind,endPullObserved,endPayloadId FROM foreground_requests').get()!
        expect(call.endActivityId).toBe(runtime.acceptedEnds[0]!.endActivityId)
        expect(call.endKind).toBe(mode === 'outer-throw' ? 'abandoned' : 'committed')
        expect(call.endPullObserved).toBe(mode === 'outer-throw' ? 0 : 1)
        if (call.endPayloadId !== null && typeof call.endPayloadId !== 'string') throw new Error('Actual SQL end lost its explicit payload address')
        const payload = call.endPayloadId === null ? null : JSON.parse(String(database.prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?').get(call.endPayloadId)!.payloadJson)) as JsonValue
        const raw = runtime.acceptedEnds[0]!.raw
        const event = raw === null ? null : runtime.ownedEvents.find(event => Number(event.seq) === Number(raw.seq))!
        const observed = readActualForegroundResponse(event, payload)
        if (mode === 'prefetch') {
          expect(observed).toMatchObject({ hasBillingEvidence: true, usage: { inputTokens: 99, outputTokens: 12 } })
          expect(observed.chunks).toEqual([
            { type: 'block-end', index: 0, block: { type: 'text', text: 'actual output excluded by outer cache' } },
            { type: 'usage', usage: { inputTokens: 200, outputTokens: 7 } },
          ])
          expect(event).toMatchObject({ data: { usage: { inputTokens: 99, outputTokens: 12 } } })
          expect(payload).toHaveProperty('responseDifference')
        } else {
          expect(observed).toEqual({chunks:[],usage:mode==='unused' ? {inputTokens:99,outputTokens:12} : undefined,hasBillingEvidence:mode==='unused'})
          if (mode === 'outer-throw') { expect(raw).toBeNull(); expect(payload).toMatchObject({ error: expect.stringContaining(cause.message) }) }
        }
        expect(database.prepare("SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='foreground'").get())
          .toEqual({ openCalls: 0, localIncompleteCalls: mode !== 'outer-throw' ? 1 : 0, providerIncompleteCalls: mode !== 'outer-throw' ? 1 : 0 })
        expect(database.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(mode !== 'outer-throw' ? 2 : 0)
        expect(database.prepare('SELECT COUNT(*) n FROM foreground_settlements WHERE hasBillingEvidence=1').get()!.n).toBe(mode !== 'outer-throw' ? 1 : 0)
        expect(database.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call'").get()!.n).toBe(0)
        expect(database.prepare('SELECT COUNT(*) n FROM provider_measurements').get()!.n).toBe(0)
        if (raw !== null) expect(database.prepare('SELECT priceActivityId FROM foreground_settlements WHERE eventActivityId=?').get(raw.activityId)!.priceActivityId)
          .toBe(runtime.starts[0]!.originalPriceActivityId)
        expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { database.close() }
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    } finally {
      deliver.resolve(); await prefetched?.catch(() => undefined)
      if (actual !== undefined && !actual.settled) {
        await unused?.[Symbol.asyncIterator]().return?.()
        await Promise.allSettled([f.handle.dispose(), ...runtime.sources.map(source => source.actual)])
      }
      runtime.unhook(); await f.close(); await meter.dispose()
    }
  })

  it.each([
    { dispatch: 'prepared', unload: 'consumer' }, { dispatch: 'ordinary', unload: 'consumer' },
    { dispatch: 'prepared', unload: 'root' }, { dispatch: 'ordinary', unload: 'root' },
  ] as const)('adopts the first real native context, accepts $dispatch call end and retires before the external tool tail on $unload unload', async ({ dispatch, unload }) => {
    const f = await fixture(), enteredTool = Promise.withResolvers<void>(), finishTool = Promise.withResolvers<void>()
    const meter = new ContextMeter(nativeArtifacts.meter)
    let unhook: (() => void) | undefined, toolFinished = false
    const generation = Promise.withResolvers<void>()
    try {
      f.ctx.tools.register(defineContentToolFixture({ name: 'source_finish_wait', description: 'controlled tool after real SQL end', parameters: {},
        async execute(_args, exec) { enteredTool.resolve(); await finishTool.promise; toolFinished = true; exec.concludeTurn(); return [{ type: 'text', text: 'real result after SQL finish' }] },
      }))
      const runtime = installActualFirstCall(f, meter); unhook = runtime.unhook
      const { sources, acceptedEnds, starts, firstManagedRawBoundary, firstStepSurfaces, eventsBeforeStream, driverErrors, ownedEvents } = runtime
      const publicStream = vi.spyOn(f.ctx.llm, 'stream'), preparation = vi.spyOn(f.adapter, 'prepareCall')
      if (dispatch === 'ordinary') {
        // Exercise the SDK's documented NO_ADAPTER preparation boundary once. Its ordinary
        // stream then resolves the actual registered adapter normally at the first pull.
        preparation.mockRejectedValueOnce(new LlmError('controlled preparation had no adapter', 'NO_ADAPTER'))
      }
      f.adapter.stream = async function* (request): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request)
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('real-finish-tool'), name: 'source_finish_wait', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
      void f.generate().then(generation.resolve, generation.reject)
      await Promise.race([enteredTool.promise, generation.promise.then(() => {
        throw new AggregateError(driverErrors, 'The actual first-call driver ended before its controlled tool')
      })])
      expect(sources).toHaveLength(1)
      const sourceExited = pending(sources[0]!.actual)
      expect(await sources[0]!.actual).toBe(acceptedEnds[0])
      expect(sourceExited.settled).toBe(true)
      expect(starts).toHaveLength(1); expect(acceptedEnds).toHaveLength(1); expect(acceptedEnds[0]!.raw?.eventType).toBe('assistant/message')
      const beforeUnload = await f.binding.ordered.reserve(() => ({
        startActivityId: starts[0]!.startActivityId, rawEnd: rawCut(f.handle.agent.session.seq),
      }), async fixed => ({
        detail: await f.binding.store.readCallDetails({ kind: 'call', startActivityId: fixed.startActivityId }),
        raw: await f.binding.store.readRawRefs({ fromSeq: rawSeq(0), toSeq: fixed.rawEnd }),
      }))
      expect(beforeUnload.detail.calls[0]!.end!.activityId).toBe(acceptedEnds[0]!.endActivityId)
      expect(beforeUnload.raw.filter(event => event.eventType === 'tool/result')).toEqual([])
      expect(firstStepSurfaces).toEqual([0]); expect(eventsBeforeStream[0]).toBeGreaterThan(Number(firstManagedRawBoundary))
      expect(preparation).toHaveBeenCalledTimes(dispatch === 'prepared' ? 1 : 2)
      expect(publicStream).toHaveBeenCalledTimes(dispatch === 'prepared' ? 0 : 1)
      expect(f.adapter.requests).toHaveLength(1)
      const step = pending(f.steps[0]!), close = vi.spyOn(f.binding.store, 'close')
      const stopping = Promise.withResolvers<void>()
      f.binding.signal.addEventListener('abort', () => stopping.resolve(), { once: true })
      const unloading = unload === 'consumer' ? f.consumer.dispose() : f.ctx.fiber.dispose(), unloaded = pending(unloading)
      await stopping.promise
      expect(await f.binding.draining).toEqual({ release: 'released', errors: [] })
      await f.steps[0]
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(sourceExited.settled).toBe(true); expect(step.settled).toBe(true)
      expect(toolFinished).toBe(false); expect(close).toHaveBeenCalledOnce()
      if (unload === 'consumer') await unloading
      else expect(unloaded.settled).toBe(false) // Actual SDK tools still belong to its live scope.
      finishTool.resolve(); await generation.promise; await unloading
      expect(toolFinished).toBe(true)
      expect(f.failures).toEqual([]); expect(driverErrors).toEqual([])
      const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        const baseline = database.prepare("SELECT activityId,baselineMeasurementActivityId,inputTokens FROM local_measurements WHERE kind='context'").all()
        expect(baseline).toHaveLength(1); expect(baseline[0]!.activityId).toBe(baseline[0]!.baselineMeasurementActivityId)
        expect(Number(baseline[0]!.activityId)).toBeLessThan(starts[0]!.startActivityId)
        expect(Number(baseline[0]!.inputTokens)).toBeGreaterThan(0)
        expect(database.prepare('SELECT resultOfActivityId FROM activities WHERE activityId=?').get(acceptedEnds[0]!.endActivityId)!.resultOfActivityId).toBe(starts[0]!.startActivityId)
        const raw = database.prepare('SELECT seq,eventType FROM raw_events ORDER BY seq').all()
        const stepEnd = ownedEvents.findLast(event => event.type === 'step/end')
        expect(stepEnd).toBeDefined()
        // The actual SDK receives its tool/terminal tail after this Binding has retired.
        // Only the already accepted own prefix remains here; later initialization catches up.
        expect(raw.map(row => row.seq)).toEqual(beforeUnload.raw.map(event => event.seq))
        expect(raw.some(row => row.eventType === 'tool/result')).toBe(false)
        expect(raw.some(row => row.eventType === 'step/end')).toBe(false)
        expect(ownedEvents.some(event => event.type === 'tool/result')).toBe(true)
        expect(ownedEvents.filter(event => event.seq > stepEnd!.seq).map(event => event.type)).toEqual(['turn/end'])
        expect(database.prepare('SELECT priceActivityId FROM foreground_settlements').get()!.priceActivityId).toBe(starts[0]!.originalPriceActivityId)
        expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { database.close() }
      if (unload === 'consumer') await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      else expect((await f.owner.closed).release).toBe('released')
    } finally { finishTool.resolve(); unhook?.(); await f.close(); await meter.dispose() }
  })

  it('fixes one surface, controls and complete raw prefix before a delayed public read returns', async () => {
    const entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const f = await fixture()
    // Hold the backend's real batching deadline, without replacing its read or private router.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      f.handle.agent.session.append('request/header', { header: { config: { provider: 'startup-test', model: 'fixed', temperature: 0 } }, reason: 'initial' })
      const first = f.append('the fixed source'), cut = f.handle.agent.session.seq
      const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      const reads: ReturnType<typeof vi.fn>[] = []
      let physicalReadEnd = -1
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args)
        if (args[0] === f.handle.agent.id && args[1] === 'read') {
          const read = handle.read.bind(handle)
          const spy = vi.fn(async (...parameters: Parameters<typeof read>) => {
            const value = await read(...parameters); physicalReadEnd = value.events.length
            entered.resolve(); await deliver.promise; return value
          })
          handle.read = spy; reads.push(spy)
        }
        return handle
      })
      const one = vi.spyOn(f.handle.agent.session, 'eventAt').mockImplementation(() => { throw new Error('Deprecated raw read') })
      const many = vi.spyOn(f.handle.agent.session, 'snapshotEvents').mockImplementation(() => { throw new Error('Deprecated history read') })
      const sqlCapture = vi.spyOn(f.binding.store, 'captureContext')
      expect(() => f.intake.capture({ ...controls, messages: [] } as unknown as FixedSourceRequestControls, [])).toThrow('request-control fields')
      expect(() => f.intake.capture({ ...controls, toolHistory: undefined } as unknown as FixedSourceRequestControls, [])).toThrow()
      expect(sqlCapture).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled()
      const requested = { ...controls, tools: [] as ToolSchema[], temperature: 0 }
      const capture = f.intake.capture(requested, [])
      const abort = new AbortController(), waiter = waitForExecution(capture, abort.signal)
      await entered.promise
      expect(physicalReadEnd).toBeLessThan(Number(cut))
      const cause = new Error('source read caller left'), close = vi.spyOn(f.binding.store, 'close')
      abort.abort(cause)
      await expect(waiter).rejects.toBe(cause)
      const drain = f.binding.drain(), drained = pending(drain)
      expect((await f.binding.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false); expect(close).not.toHaveBeenCalled()
      requested.tools.push({ name: 'later-tool', description: 'outside fixed source', parameters: { type: 'object' } })
      const late = f.append('later source must be excluded')
      f.handle.agent.session.append('request/header', { header: { config: { provider: 'startup-test', model: 'fixed', temperature: 0.8 } }, reason: 'change' })
      deliver.resolve()
      const material = await capture
      expect(Number(material.capture.rawEnd)).toBe(Number(cut)); expect(material.surface.rawEnd).toBe(cut)
      expect(material.rawPrefix).toHaveLength(cut)
      expect(material.rawPrefix[first.seq]).toBe(first) // The write is still held: the fixed live tail supplied it.
      expect(material.rawPrefix[late.seq]).toBeUndefined()
      expect(material.surface.nodes.map(node => node.seq)).toEqual([first.seq])
      expect(material.surface.nodes[0]!.message).toBe(deriveEventMessage(first))
      expect(material.controls.request.tools).toEqual([])
      expect(Object.hasOwn(material.controls.request, 'toolHistory')).toBe(false)
      expect(material.controls.loggedHeader?.config.temperature).toBe(0)
      expect(Object.isFrozen(material.controls.request.tools)).toBe(true)
      expect(reads).toHaveLength(1); expect(reads[0]).toHaveBeenCalledExactlyOnceWith(0, Number(cut))
      expect(one).not.toHaveBeenCalled(); expect(many).not.toHaveBeenCalled(); expect(f.failures).toEqual([])
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(close).toHaveBeenCalledOnce()
      open.mockRestore(); one.mockRestore(); many.mockRestore()
    } finally {
      deliver.resolve()
      try { await f.ctx.sessions.flush(f.handle.agent.session) } finally { vi.useRealTimers(); await f.close() }
    }
  })

  it.for(['consumer', 'root'] as const)('retires own intake before external tools finish during %s unload and rebinds real boundary metadata', async (mode, test) => {
    const f = await fixture(), toolEntered = Promise.withResolvers<void>(), finishTool = Promise.withResolvers<void>()
    const networkExited = Promise.withResolvers<void>()
    let toolFinished = false
    let next: typeof f.binding | undefined, rebound: SessionSourceIntake | undefined
    try {
      // Let the actual SDK establish its protected global head before the first block tag.
      await f.generate(); await Promise.all(f.steps)
      const managedFrom = f.handle.agent.session.seq
      f.handle.agent.session.append('user/message', createBlockStart(1, Buffer.alloc(32, 1).toString('base64url')), { surfaceOp: 'append' })
      f.ctx.tools.register(defineContentToolFixture({ name: 'source_wait', description: 'controlled actual tool', parameters: {},
        async execute(_args, exec) { toolEntered.resolve(); await finishTool.promise; toolFinished = true; exec.concludeTurn(); return [{ type: 'text', text: 'actual completed tool' }] },
      }))
      f.adapter.stream = async function* (): AsyncIterable<StreamChunk> {
        try {
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('source-wait-1'), name: 'source_wait', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } finally { networkExited.resolve() }
      }
      const generation = f.generate()
      await waitForExecution(toolEntered.promise, test.signal); await networkExited.promise
      expect(f.steps).toHaveLength(2)
      const close = vi.spyOn(f.binding.store, 'close')
      const stopping = Promise.withResolvers<void>()
      if (f.binding.signal.aborted) stopping.resolve()
      else f.binding.signal.addEventListener('abort', () => stopping.resolve(), { once: true })
      const unload = mode === 'consumer' ? f.consumer.dispose() : f.ctx.fiber.dispose(), unloaded = pending(unload)
      await waitForExecution(stopping.promise, test.signal)
      expect(await waitForExecution(f.binding.draining!, test.signal)).toEqual({ release: 'released', errors: [] })
      await f.steps.at(-1)
      expect(toolFinished).toBe(false); expect(close).toHaveBeenCalledOnce()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      const before = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        const types = before.prepare('SELECT eventType FROM raw_events WHERE seq>=? ORDER BY seq').all(managedFrom).map(row => row.eventType)
        expect(types).toContain('assistant/message')
        expect(types).not.toContain('tool/result'); expect(types).not.toContain('step/end')
      } finally { before.close() }
      const oldWrite = vi.spyOn(f.binding.store, 'acceptRaw')
      if (mode === 'consumer') {
        await unload
        next = claimStorageBinding(f.owner, held => SessionStore.open({ guard: held, meterSignature: 'source-intake-meter' }))
        await next.prepareResources()
        const pin = next.borrowInitializationSource()
        const read = await pin.run(async () => {
          const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read')
          try { return await reader.read(0) } finally { await reader.close() }
        }).finally(() => pin.release())
        const sink = new ForegroundSourceSink(f.handle.agent, next, cause => f.failures.push({ cause, event: undefined }))
        rebound = new SessionSourceIntake({ agent: f.handle.agent, binding: next, sink, persistence: f.ctx.sessionPersistence,
          entry: { rawEnd: rawCut(f.handle.agent.session.seq), read, tail: [] },
          loadSummary: async () => { throw new Error('No summary requested by this actual tool tail') },
          replacement: f.replacement, onFailure: (cause, event) => f.failures.push({ cause, event }),
        })
      } else expect(unloaded.settled).toBe(false) // The real SDK host still owns its blocked tool.
      finishTool.resolve()
      await generation; await unload
      expect(toolFinished).toBe(true); expect(f.failures).toEqual([]); expect(oldWrite).not.toHaveBeenCalled()
      if (mode === 'consumer') {
        await f.ctx.sessions.flush(f.handle.agent.session)
        const captured = await rebound!.capture(controls, [])
        expect(captured.rawPrefix.some(event => event.type === 'tool/result')).toBe(true)
        expect(captured.rawPrefix.some(event => event.type === 'step/end')).toBe(true)
        const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
        try {
          const types = database.prepare('SELECT eventType FROM raw_events WHERE seq>=? ORDER BY seq').all(managedFrom).map(row => row.eventType)
          expect(types).toContain('tool/result'); expect(types).toContain('step/end')
          expect(database.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0)
          expect(database.prepare('SELECT priceActivityId,tierOrdinal FROM foreground_settlements').get())
            .toEqual({ priceActivityId: null, tierOrdinal: null })
        } finally { database.close() }
        await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      } else {
        expect((await f.owner.closed).release).toBe('released')
        const successor = await tryAcquireTargetGuard(f.paths, true)
        expect(successor).toBeDefined(); await successor!.release()
      }
    } finally { finishTool.resolve(); await next?.drain(); await f.close() }
  })

  it('retires only local pre-step permission on detach without waiting for a future SDK turn end', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    try {
      f.ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (agent === f.handle.agent) { entered.resolve(); await resume.promise }
        return next()
      })
      const generation = f.generate()
      await entered.promise
      f.handle.agent.cancel({ kind: 'user' })
      const close = vi.spyOn(f.binding.store, 'close'), unload = f.consumer.dispose()
      await unload; await Promise.all(f.steps)
      expect(close).toHaveBeenCalledOnce()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      resume.resolve(); await generation
      expect(f.adapter.requests).toHaveLength(0); expect(f.failures).toEqual([])
      const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        const types = database.prepare('SELECT eventType FROM raw_events ORDER BY seq').all().map(row => row.eventType)
        expect(types).not.toContain('turn/end'); expect(types).not.toContain('step/start'); expect(types).not.toContain('step/end')
        expect(f.events.some(event => event.type === 'turn/end')).toBe(true) // Actual SDK fact exists; the retired generation cannot accept it.
      } finally { database.close() }
    } finally { resume.resolve(); await f.close() }
  })

  it('preserves an already registered late raw producer with no step and forgets handled healthy producer errors', async () => {
    const f = await fixture(), finish = Promise.withResolvers<void>()
    try {
      for (let index = 0; index < 16; index++) {
        const source = Promise.withResolvers<void>(), actual = f.binding.run(() => source.promise)
        f.intake.retainSource(f.binding, actual); f.intake.retainSource(f.binding, actual)
        const failure = new Error(`handled original producer ${index}`)
        source.reject(failure)
        await expect(actual).rejects.toBe(failure)
      }
      const before = f.append('healthy after handled producer failures')
      expect((await f.intake.capture(controls, [])).rawPrefix[before.seq]).toEqual(before)
      const actual = f.binding.run(() => finish.promise)
      f.intake.retainSource(f.binding, actual)
      expect(() => f.intake.retainSource(f.binding, f.owner.closed)).toThrow('Raw source does not name')
      const close = vi.spyOn(f.binding.store, 'close'), drain = f.binding.drain(), drained = pending(drain)
      const late = f.append('actual late owned raw')
      await f.intake.receivedRaw
      expect(await f.binding.ordered.captureCurrent(() => f.binding.store.readRawRefs({ fromSeq: rawSeq(late.seq), toSeq: rawCut(late.seq + 1) })))
        .toHaveLength(1)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false); expect(close).not.toHaveBeenCalled()
      finish.resolve(); await actual
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(f.failures).toEqual([])
    } finally { finish.resolve(); await f.close() }
  })

  it('gates a real committed assistant append without a current SDK start instead of inventing no-start proof', async () => {
    const f = await fixture()
    try {
      const event = f.handle.agent.session.append('assistant/message', { turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ source: { provider: 'startup-test', model: 'fixed' }, content: [{ type: 'text', text: 'not a known SDK settlement' }] }),
      }, { surfaceOp: 'append' })
      expect(f.handle.agent.session.seq).toBe(event.seq + 1) // Notification failure cannot undo DSH append.
      expect(f.events.find(value => value.seq === event.seq)).toBe(event)
      expect(f.failures).toHaveLength(1)
      const cause = f.failures[0]!.cause
      expect(() => f.intake.capture(controls, [])).toThrow(cause as Error)
      expect((await f.binding.drain()).errors).toContain(cause)
      const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try { expect(database.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0) }
      finally { database.close() }
    } finally { await f.close() }
  })

  it('keeps retired source callbacks on their old generation while a new Binding has fresh SQL', async () => {
    const f = await fixture()
    let next: typeof f.binding | undefined
    try {
      f.append('last old generation source')
      await f.intake.capture(controls, [])
      await f.consumer.dispose()
      next = claimStorageBinding(f.owner, held => SessionStore.open({ guard: held, meterSignature: 'source-intake-meter' }))
      await next.prepareResources()
      const close = vi.spyOn(next.store, 'close'), oldWrite = vi.spyOn(f.binding.store, 'acceptRaw')
      const gap = f.append('unmanaged gap after old detach')
      f.intake.observe(gap, undefined) // A delayed old notification cannot choose the new Binding through the Owner.
      await f.intake.close(); await f.sink.close()
      expect(() => f.intake.capture(controls, [])).toThrow('not accepting')
      expect(() => f.intake.admitStep(1, 1)).toThrow('not accepting')
      expect(() => f.intake.retainSource(next!, Promise.resolve())).toThrow('not accepting')
      expect((await next.store.readIdentity()).sessionId).toBe(f.handle.agent.id)
      expect(await next.store.readRawRefs({ fromSeq: rawSeq(gap.seq), toSeq: rawCut(gap.seq + 1) })).toEqual([])
      expect(close).not.toHaveBeenCalled(); expect(oldWrite).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    } finally { await next?.drain(); await f.close() }
  })
})

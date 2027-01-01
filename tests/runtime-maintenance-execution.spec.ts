import { expect, it, vi } from 'vitest'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { ApplicationDriver } from '../src/runtime/application-driver.js'
import type { CallInputMaterial } from '../src/call/call-input-reconstruction.js'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { measureFixedBlockReadings } from '../src/measurement/fixed-context-readings.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { DEFAULT_ROLLOVER_TOLERANCE } from '../src/maintenance/preparation-schedule.js'
import type { MaintenanceReference } from '../src/maintenance/maintenance-reference.js'
import { assembleFixedBlockReadingsInput, assembleFixedOriginalHistoryInput } from '../src/source/session-source-assembly.js'
import { RuntimeCallAccounting } from '../src/runtime/call-accounting.js'
import { RuntimeBlockBoundary } from '../src/runtime/block-boundary.js'
import { composeMaintenanceRuntime } from '../src/runtime/composition.js'
import { RuntimeExecutionSlots } from '../src/runtime/execution-slots.js'
import { nativeResult } from '../src/runtime/native-result.js'
import { RuntimeSourceWindow } from '../src/runtime/source-window.js'
import { ManualMaintenanceRecovery } from '../src/runtime/manual-recovery.js'
import { SessionArchiveReader } from '../src/retrieval/context-retrieval.js'
import { SearchIndex } from '../src/retrieval/search-index.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { activityId, blockNumber, rawCut } from '../src/storage/primitives.js'
import type { RawCut } from '../src/storage/primitives.js'
import { maintenanceDecisionFixture } from './maintenance-decision-fixture.js'
import { maintenanceKind } from './maintenance-context.js'
import { decisionJsonChunks } from './decision-json-fixture.js'

type Fixture = Awaited<ReturnType<typeof maintenanceDecisionFixture>>

/** Own these actual collaborators explicitly. No private Runtime lookup or shared method
 * is intercepted. The production Coordinator constructs every downstream actor itself. */
function maintenance(f: Fixture) {
  const agent = f.handle.agent, firstManaged = f.original.capture.firstManagedRawBoundary
  const sourceWindow = new RuntimeSourceWindow(f.original.rawPrefix, firstManaged, f.meter)
  const application = new ApplicationDriver({ agent, binding: f.binding, meter: f.meter })
  const slots = new RuntimeExecutionSlots()
  const accounting = new RuntimeCallAccounting(agent, f.binding, f.meter, f.intake)
  const components = composeMaintenanceRuntime({
    agent, binding: f.binding, meter: f.meter, intake: f.intake, application, slots,
    prices: { models: { fixed: f.price } }, tolerance: DEFAULT_ROLLOVER_TOLERANCE,
    sourceWindow, boundary: new RuntimeBlockBoundary(agent, f.binding, f.meter, sourceWindow, f.intake),
    accounting, firstManaged,
    onFailure: cause => f.faults.push(cause),
  })
  const step = f.original.rawPrefix.findLast(event => event.type === 'step/start')
  if (step?.type !== 'step/start') throw new Error('Owned fixture lost its real SDK whole step/start')
  const selection = agent.model.current()
  if (selection === undefined) throw new Error('The real fixture Agent lost its selected route')
  components.controls.admit(step.data.turn, step.data.step, selection)
  return { ...components, application, slots, sourceWindow, accounting }
}

/** A future real B2 and new Native m_I. This never changes the earlier Decision's fixed I
 * and does not assert scheduler volume/admission: the unit exercises the execution owner. */
async function futureSummary(f: Fixture) {
  const start = f.original.rawPrefix.flatMap(event => event.type === 'user/message'
    ? [readBlockTag(event.data)] : []).findLast(tag => tag?.kind === 'shutter-block-start' && tag.number === 2)
  if (start?.kind !== 'shutter-block-start') throw new Error('The fixture lacks its real open B2')
  f.handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'Actual future unprepared B2. '.repeat(120) }] }), { surfaceOp: 'append' })
  const end = f.handle.agent.session.append('user/message', createBlockEnd(start), { surfaceOp: 'append' })
  expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
  const original = await f.intake.capture(f.controls, [])
  const history = await nativeResult(measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(original), f.meter))
  const seal = await f.binding.ordered.captureCurrent(() => f.binding.store.sealBlock({ blockNumber: blockNumber(2), endEvent: end, history }))
  const current = await f.intake.capture(f.controls, [])
  const measured = await nativeResult(measureFixedBlockReadings(assembleFixedBlockReadingsInput(current, []), f.meter))
  const accepted = await f.binding.store.acceptPrecheck({ context: measured.context, blocks: [],
    history: { measurementActivityId: seal.foregroundHistoryMeasurementActivityId } })
  const selected = await f.binding.store.readPrecheckTargets({ contextMeasurementActivityId: accepted.contextMeasurementActivityId, purpose: 'summary' })
  if (selected.purpose !== 'summary') throw new Error('Future Summary selector returned another purpose')
  expect(selected.blockNumbers).toEqual([2])
  return selected
}

it.for([false, true])('isolates an invalid retry intent from request execution while preserving genuine storage failure=%s', async (storageFailure) => {
  const f = await maintenanceDecisionFixture({ count: 1 }), owned = maintenance(f)
  const index = new SearchIndex(nativeArtifacts.search)
  const readers = new SessionArchiveReader({ binding: f.binding, intake: f.intake, index })
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const A = new TypeError('Actual SQL boundary failure must not be treated as an invalid click')
  const read = f.binding.store.readMaintenanceMode.bind(f.binding.store)
  const gate = vi.spyOn(f.binding.store, 'readMaintenanceMode').mockImplementation(async () => {
    const mode = await read()
    entered.resolve(); await permit.promise
    if (storageFailure) throw A
    return mode
  })
  const manual = new ManualMaintenanceRecovery({
    agent: f.handle.agent, binding: f.binding, readers, intake: f.intake,
    slots: owned.slots, maintenance: owned.maintenance, precheck: owned.precheck,
    accounting: owned.accounting, ordinary: owned.ordinary, controls: owned.controls,
    sourceWindow: owned.sourceWindow, firstManaged: f.original.capture.firstManagedRawBoundary,
    onFailure: cause => f.faults.push(cause),
  })
  let request: ReturnType<typeof manual.runRequested> | undefined, retry: Promise<unknown> | undefined
  try {
    // Publication uses the actual source/readers; no empty reader or private Runtime lookup.
    await f.intake.capture(f.controls, [])
    f.binding.publishRuntime(readers)
    retry = manual.retry().then(value => ({ value }), cause => ({ cause }))
    request = manual.runRequested(new AbortController().signal)
    const outcome = request.then(check => ({ check }), cause => ({ cause }))
    await entered.promise
    expect(manual.active).toBe(true)
    permit.resolve()
    const invalid = await retry
    if (storageFailure) {
      expect(invalid).toEqual({ cause: A })
      expect(await outcome).toEqual({ cause: A })
    } else {
      expect(invalid).toEqual({ cause: expect.objectContaining({ message: 'Maintenance retry requires the current explicit silence' }) })
      expect(await outcome).toEqual({ check: 'ordinary' })
    }
    expect(manual.active).toBe(false)
    expect(await read()).toMatchObject({ mode: 'normal' })
    expect(f.faults).toEqual([])
  } finally {
    permit.resolve(); await Promise.allSettled([request, retry]); gate.mockRestore()
    try { await f.close() } finally { owned.sourceWindow.clear(); await index.dispose() }
  }
})

it('rechecks preparation membership after background completion during the original economic plan calculation', async (test) => {
  const f = await maintenanceDecisionFixture({ count: 1 }), owned = maintenance(f)
  const summaryEntered = Promise.withResolvers<void>(), finishSummary = Promise.withResolvers<void>()
  const planEntered = Promise.withResolvers<void>(), finishPlan = Promise.withResolvers<void>()
  const realStream = f.adapter.stream.bind(f.adapter), inspect = f.meter.inspect.bind(f.meter)
  const feed = f.ctx.on('session/event', (session, event) => {
    if (session === f.handle.agent.session) { owned.sourceWindow.projectionSources.observe(event); owned.sourceWindow.observe(event) }
  })
  const stream = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
    if (maintenanceKind(request) === 'preparation') {
      summaryEntered.resolve(); await finishSummary.promise
      yield* realStream(request)
    } else if (maintenanceKind(request) === 'decision') {
      const block = f.original.capture.blocks[0]!.block
      yield* decisionJsonChunks([{ id: block.blockNumber, hash: block.hash!.slice(0, 8), representation: 'raw', rating: { retentionLevel: 1 } }])
    } else yield* realStream(request)
  })
  const calculation = vi.spyOn(f.meter, 'inspect').mockImplementation((input, signal) => {
    const native = inspect(input, signal)
    if (!input.comparisons.some(item => item.id === 'rewrite')) return native
    return Object.assign(native.then(async value => {
      await native.actual; planEntered.resolve(); await finishPlan.promise; return value
    }), { actual: native.actual })
  })
  let background: Promise<void> | undefined, check: Promise<unknown> | undefined
  try {
    const selected = await futureSummary(f)
    background = owned.maintenance.startSummary(selected, f.controls)
    await summaryEntered.promise
    check = owned.precheck.precheck(new AbortController().signal)
    await Promise.race([planEntered.promise, check.then(() => { throw new Error('No real original economic plan was calculated') })])
    const before = await f.binding.store.readOverview()
    expect(before.statistics).toMatchObject({ sealedBlocks: 2, summarizedBlocks: 1 })
    finishSummary.resolve(); await background
    expect(owned.slots.background).toBeUndefined()
    const after = await f.binding.store.readOverview()
    expect(after.statistics).toMatchObject({ sealedBlocks: 2, summarizedBlocks: 2 })
    finishPlan.resolve(); await check
    expect(f.commits.filter(item => item.kind === 'summary-batch-start')).toHaveLength(2)
    expect(f.faults).toEqual([])
    expect(owned.slots.background).toBeUndefined()
    expect(f.binding.signal.aborted).toBe(false)
  } finally {
    finishSummary.resolve(); finishPlan.resolve()
    await Promise.allSettled([background, check]); calculation.mockRestore(); stream.mockRestore(); feed()
    try { await f.close() } finally { owned.sourceWindow.clear() }
  }
})

it('passes the Coordinator maintenance actor through an authorized Decision to the owned Driver before any new application IO', async (test) => {
  const f = await maintenanceDecisionFixture({ count: 1 }), owned = maintenance(f)
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const realRun = owned.application.run.bind(owned.application)
  const driver = vi.spyOn(owned.application, 'run').mockImplementation((...args) => {
    entered.resolve()
    return permit.promise.then(() => realRun(...args))
  })
  const A = new LlmError('Real future B2 preparation AUTH', 'AUTH')
  const stream = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
    if (maintenanceKind(request) === 'preparation') {
      yield { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 11 } }
      throw A
    }
    const block = f.original.capture.blocks[0]!.block
    yield* decisionJsonChunks([{ id: block.blockNumber, hash: block.hash!.slice(0, 8), representation: 'reduced', rating: { retentionLevel: 2 } }], { inputTokens: 17, outputTokens: 11 })
  })
  const operations: MaintenanceReference[] = []
  const stopStarted = f.ctx.on('shutter/maintenance-started', operation => {
    if (operation.session === f.handle.agent.session) operations.push(operation.reference)
  })
  const stopError = f.ctx.on('shutter/maintenance-error', async request => {
    expect(request.reference?.kind).toBe('summary')
    expect(request.cause).toMatchObject({ message: A.message })
    return 'silence' as const
  })
  let precheck: Promise<unknown> | undefined, background: Promise<void> | undefined
  let closing: Promise<void> | undefined, primary: { cause: unknown } | undefined
  const cleanup = () => closing ??= (async () => {
    const disposal = f.handle.dispose() // Begin real lifecycle closing before releasing the owned dependency gate.
    permit.resolve()
    const results = await Promise.allSettled([precheck, background, disposal])
    const exits = await Promise.allSettled([f.close()])
    const proof = await f.owner.closed
    const errors = [...results, ...exits].flatMap(value => value.status === 'rejected' ? [value.reason] : [])
    if (proof.release !== 'released') errors.push(new Error('Owned maintenance resources remain unproven'))
    stopStarted(); stopError()
    if (errors.length === 0) { driver.mockRestore(); stream.mockRestore(); owned.sourceWindow.clear() }
    if (errors.length !== 0) {
      const causes = [...new Set([...(primary === undefined ? [] : [primary.cause]), ...errors])]
      throw new AggregateError(causes, 'Owned maintenance dependency cleanup failed', { cause: primary === undefined ? causes[0] : primary.cause })
    }
  })()
  test.onTestFinished(cleanup)
  try {
    owned.maintenance.requestRollover()
    precheck = owned.precheck.precheck(new AbortController().signal)
    await Promise.race([entered.promise, precheck.then(() => { throw new Error('Actual Coordinator did not authorize and enter its Driver') })])
    const decision = driver.mock.calls[0]![2], actor = driver.mock.calls[0]![5]
    expect(actor).toBeDefined(); expect(actor!.aborted).toBe(false)
    expect(operations.map(operation => operation.kind)).toEqual(['decision'])
    const task = operations[0]!
    if (task.kind !== 'decision') throw new Error('Coordinator did not start its actual Decision')
    const frozen = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: task.taskStartActivityId })
    if (frozen.task?.kind !== 'decision') throw new Error('Addressed Decision lost its original task source')
    const mI = frozen.task.source.contextMeasurementActivityId
    const originalMeasurement = f.sql(db => db.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(mI))
    expect(frozen.decision!.activityId).toBe(decision)
    expect(frozen.decision!.force).toBe(true) // Controlled force admission, not ordinary H/K threshold evidence.
    expect(frozen.decision!.authorizedBlockNumbers).toEqual([1])
    const before = await f.binding.store.readPendingApplications({ decisionActivityId: decision })
    expect(before.applications).toHaveLength(1); expect(before.applications[0]!.before).toBeNull()
    const selected = await futureSummary(f)
    background = owned.maintenance.startSummary(selected, f.controls)
    await background
    const mode = await f.binding.store.readMaintenanceMode()
    expect(mode.mode).toBe('silenced')
    expect(actor!.aborted).toBe(true)
    expect(actor!.reason).toMatchObject({ cause: mode.instruction })
    expect(operations.map(operation => operation.kind)).toEqual(['decision', 'summary'])
    const summary = operations[1]!
    if (summary.kind !== 'summary') throw new Error('Actual B2 failure did not start its Summary')
    expect(mode.instruction).toMatchObject({ kind: 'silence', referenceTaskStartActivityId: summary.taskStartActivityId })
    const failed = await f.binding.store.readCallDetails({ kind: 'summary-task', taskStartActivityId: summary.taskStartActivityId })
    expect(failed.summaryResults).toEqual([]); expect(failed.calls).toHaveLength(1)
    expect(failed.calls[0]!.end!.kind).toBe('error')
    expect(failed.calls[0]!.response!.streamOutcome.error).toMatchObject({ code: 'AUTH' })
    expect(frozen.calls).toHaveLength(1)
    expect(frozen.calls[0]!.end!.kind).toBe('complete')
    expect(frozen.calls[0]!.localBill.status).toBe('known')
    // The provider reports 11 output tokens for AUTH. The local stream received none.
    expect(failed.calls[0]!.response).toMatchObject({ assembledResponse: [], retainedToolCalls: [], replayMessage: null })
    expect(failed.calls[0]!.localBill.status).toBe('known')
    expect(failed.calls[0]!.local).toMatchObject({ reasoningTokens: 0, visibleOutputTokens: 0 })
    for (const [details, reference] of [[frozen, task], [failed, summary]] as const) {
      const call = details.calls[0]!
      expect(call.taskStartActivityId).toBe(reference.taskStartActivityId)
      expect(call.local!.activityId).toBeGreaterThan(call.end!.activityId)
      expect(call.local!.inputTokens).toBeGreaterThan(0)
      expect(call.local!.priceActivityId).toBe(call.originalPrice.activityId)
      expect(call.provider!.priceActivityId).toBe(call.originalPrice.activityId)
      expect(call.originalPrice.tiers).toEqual(f.price.tiers)
      expect(call.providerBill).toEqual({ status: 'known', amount: 6.7, knownSubtotal: 6.7 })
      expect(call.provider!.quantities).toEqual({ uncachedInput: 17, cacheRead: 0, cacheWrite: 0, output: 11 })
      expect(call.pendingCalculations).toEqual([])
    }
    expect(frozen.calls[0]!.local!.activityId).not.toBe(failed.calls[0]!.local!.activityId)
    const seq = f.handle.agent.session.seq, inspect = vi.spyOn(f.meter, 'inspect')
    try {
      permit.resolve(); await precheck
      expect(await driver.mock.results[0]!.value).toEqual([])
      expect(inspect).not.toHaveBeenCalled()
      expect(f.handle.agent.session.seq).toBe(seq)
      const pending = await f.binding.store.readPendingApplications({ decisionActivityId: decision })
      expect(pending.applications).toHaveLength(1); expect(pending.applications[0]!.before).toBeNull()
      expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n)).toBe(0)
      expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n)).toBe(0)
      const current = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: task.taskStartActivityId })
      expect(current.decision).toEqual(frozen.decision)
      expect(current.calls).toEqual(frozen.calls)
      expect(current.task).toEqual(frozen.task)
      expect(f.sql(db => db.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(mI))).toEqual(originalMeasurement)
      expect(owned.slots.background).toBeUndefined(); expect(owned.slots.foreground).toBeUndefined()
      expect(f.faults).toEqual([])
    } finally { inspect.mockRestore() }
  } catch (cause: unknown) { primary = { cause }; throw cause } finally { await cleanup() }
})

it.for([false, true])('retires each original-I source before a real Coordinator retry or request stop (cancel after third source=%s)', async (cancelled, test) => {
  const f = await maintenanceDecisionFixture({ count: 1 })
  const request = new AbortController(), reason = new Error('Original request stopped after its third actual source exit')
  const A = new LlmError('Actual retryable foreground decision AUTH', 'AUTH')
  let decisions = 0, errors = 0, active = 0, peak = 0
  const exited: { readonly active: number; readonly cause: unknown }[] = []
  let owned: ReturnType<typeof maintenance> | undefined
  let source: { mockRestore(): void } | undefined, stream: { mockRestore(): void } | undefined
  let stopError: (() => void) | undefined
  let precheck: Promise<unknown> | undefined, closing: Promise<void> | undefined
  let primary: { readonly cause: unknown } | undefined
  const cleanup = () => closing ??= (async () => {
    const disposal = f.handle.dispose()
    const actuals = await Promise.allSettled([precheck, disposal])
    const closed = await Promise.allSettled([f.close()])
    const proof = await f.owner.closed
    const failures = [...actuals, ...closed].flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (proof.release !== 'released') failures.push(new Error('Actual retry source owner remains unproven'))
    if (failures.length !== 0) throw new AggregateError(
      [...(primary === undefined ? [] : [primary.cause]), ...failures], 'Owned retry sources did not actually exit',
      primary === undefined ? undefined : { cause: primary.cause })
    source?.mockRestore(); stream?.mockRestore(); stopError?.(); owned?.sourceWindow.clear()
  })()
  test.onTestFinished(cleanup)
  try {
    owned = maintenance(f)
    const withSource = f.intake.withApplicationSource
    source = vi.spyOn(f.intake, 'withApplicationSource').mockImplementation(function<Source extends CallInputMaterial, T>(
      this: typeof f.intake, load: (signal: AbortSignal) => Promise<Source>,
      consume: (initial: Source, at: (cut: RawCut) => CallInputMaterial, signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
      let at: ((cut: RawCut) => CallInputMaterial) | undefined
      active++; peak = Math.max(peak, active)
      let actual: Promise<T>
      try {
        actual = Reflect.apply(withSource, this, [load, (initial: Source, read: (cut: RawCut) => CallInputMaterial, signal: AbortSignal) => {
          at = read
          return consume(initial, read, signal)
        }])
      } catch (cause: unknown) { active--; throw cause }
      const retire = () => {
        active--
        let cause: unknown
        try {
          if (at === undefined) throw new Error('Actual source consumer never entered')
          at(rawCut(f.handle.agent.session.seq))
        } catch (caught: unknown) { cause = caught }
        exited.push({ active, cause })
        if (cancelled && errors === 3) request.abort(reason)
      }
      void actual.then(retire, retire)
      return actual // Observe the original scope actual, never a replacement waiter/owner.
    })
    stream = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      decisions++
      yield { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 11 } }
      if (decisions <= 3) throw A
      const block = f.original.capture.blocks[0]!.block
      yield* decisionJsonChunks([{ id: block.blockNumber, hash: block.hash!.slice(0, 8), representation: 'raw', rating: { retentionLevel: 1 } }])
    })
    stopError = f.ctx.on('shutter/maintenance-error', async failure => {
      expect(failure.reference?.kind).toBe('decision')
      // The official adapter boundary emits its AUTH finish evidence; Sender creates the
      // actual call failure from that chunk. This is not a lower-middleware throw-identity test.
      expect(failure.cause).toMatchObject({ code: 'AUTH', message: A.message })
      errors++
      return 'retry' as const
    })
    owned.maintenance.requestRollover() // Only controlled force admission; no ordinary H/K assertion.
    precheck = owned.precheck.precheck(request.signal)
    await precheck
    expect(errors).toBe(3); expect(decisions).toBe(cancelled ? 3 : 4)
    expect(active).toBe(0); expect(peak).toBe(1)
    expect(exited).toHaveLength(decisions)
    for (const scope of exited) {
      expect(scope.active).toBe(0)
      expect(scope.cause).toMatchObject({ message: 'Application source execution has ended' })
    }
    expect(request.signal.aborted).toBe(cancelled)
    if (cancelled) expect(request.signal.reason).toBe(reason)
    expect(owned.slots.foreground).toBeUndefined(); expect(owned.slots.background).toBeUndefined()
    expect((await f.binding.store.readMaintenanceMode()).mode).toBe('normal')
    expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n)).toBe(cancelled ? 0 : 1)
    expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n)).toBe(0)
    expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n)).toBe(0)
    expect(f.faults).toEqual([])
  } catch (cause: unknown) { primary = { cause }; throw cause } finally { await cleanup() }
})


// The public automatic C/D entry and protected first-volume cases retain scheduler/sample
// evidence; the no-UI Summary failure case retains AUTH bills and the next genuine SDK turn.
// This case replaces only the old private third-launch/borrowed-at probe: one explicit
// production start owns a genuinely cold source, its Pin and actual through a newer stop.
it('keeps the actual cold Summary source owned until its reader closes after the Coordinator adopts a newer hard limit', async (test) => {
  const f = await maintenanceDecisionFixture({ count: 1 }), owned = maintenance(f)
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  let background: Promise<void> | undefined, check: Promise<unknown> | undefined
  let closing: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
  let readClosed = false, exited = false, readers = 0, modelCalls = 0
  let restoreReader: (() => void) | undefined, restoreOpen: (() => void) | undefined
  const stopFeed = f.ctx.on('session/event', (session, event) => {
    if (session !== f.handle.agent.session) return
    owned.sourceWindow.projectionSources.observe(event)
    owned.sourceWindow.observe(event)
  })
  const stream = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
    modelCalls++
    throw new Error('The stopped source must never begin a new model call')
  })
  const cleanup = () => closing ??= (async () => {
    const disposal = f.handle.dispose() // Actual closing stops new work before releasing this reader gate.
    permit.resolve()
    const results = await Promise.allSettled([background, check, disposal])
    const closes = await Promise.allSettled([f.close()])
    const proof = await f.owner.closed
    const failures = [...results, ...closes].flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (proof.release !== 'released') failures.push(new Error('Cold Summary source resource exit remains unproven'))
    restoreReader?.(); restoreOpen?.(); stream.mockRestore(); stopFeed(); owned.sourceWindow.clear()
    if (failures.length !== 0) throw new AggregateError(
      [...(primary === undefined ? [] : [primary.cause]), ...failures], 'Cold source and actual cleanup failed',
      primary === undefined ? undefined : { cause: primary.cause })
  })()
  test.onTestFinished(cleanup, 90_000)
  try {
    const selected = await futureSummary(f)
    const before = f.sql(db => db.prepare('SELECT startActivityId,endActivityId FROM summary_batches ORDER BY startActivityId').all())
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    const observing = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      expect(args[0]).toBe(f.handle.agent.id); expect(args[1]).toBe('read')
      readers++
      if (readers !== 1) throw new Error('The explicit Summary acquired another cold reader')
      const reader = await open(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
      const reading = vi.spyOn(reader, 'read').mockImplementation(async (...range) => {
        const actual = await read(...range)
        entered.resolve(); await permit.promise
        return actual
      })
      const closing = vi.spyOn(reader, 'close').mockImplementation(() => {
        const actual = close()
        void actual.then(() => { readClosed = true }, () => undefined)
        return actual
      })
      restoreReader = () => { reading.mockRestore(); closing.mockRestore() }
      return reader
    })
    restoreOpen = () => observing.mockRestore()
    // Explicitly omit sourceAt: this exact production execution must acquire its own real
    // SSI/Pin/public reader, rather than borrowing a prior precheck's lexical material.
    background = owned.maintenance.startSummary(selected, f.controls)
    void background.then(() => { exited = true }, () => { exited = true })
    await Promise.race([entered.promise, background.then(() => { throw new Error('Summary skipped its real cold read') })])
    expect(readers).toBe(1); expect(readClosed).toBe(false)
    expect(owned.slots.background!.actual).toBe(background)
    f.handle.agent.session.append('user/message', createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')), { surfaceOp: 'append' })
    f.handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: '^~`|'.repeat(225_000) }] }), { surfaceOp: 'append' })
    expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
    check = owned.precheck.precheck(new AbortController().signal)
    await check
    const exhausted = (await f.binding.store.readOverview()).quality.firstExhaustion
    expect(exhausted!.inputTokens).toBeGreaterThanOrEqual(896_000)
    expect(owned.slots.background!.cancellation.signal.aborted).toBe(true)
    expect(readClosed).toBe(false); expect(exited).toBe(false)
    expect(owned.slots.background!.actual).toBe(background)
    expect(f.sql(db => db.prepare('SELECT startActivityId,endActivityId FROM summary_batches ORDER BY startActivityId').all())).toEqual(before)
    expect(modelCalls).toBe(0)
    permit.resolve(); await background
    expect(readClosed).toBe(true); expect(exited).toBe(true)
    expect(owned.slots.background).toBeUndefined(); expect(owned.slots.check).toBeUndefined()
    expect(f.sql(db => db.prepare('SELECT startActivityId,endActivityId FROM summary_batches ORDER BY startActivityId').all())).toEqual(before)
    expect((await f.binding.store.readOverview()).quality.firstExhaustion).toEqual(exhausted)
    expect(modelCalls).toBe(0); expect(f.faults).toEqual([])
  } catch (cause: unknown) { primary = { cause }; throw cause } finally { await cleanup() }
}, 90_000)

it('retires the original background retry actor after a real hard-limit precheck accepts exhaustion', async (test) => {
  const f = await maintenanceDecisionFixture({ count: 1 }), owned = maintenance(f)
  const errorUI = Promise.withResolvers<void>(), choice = Promise.withResolvers<'retry'>()
  const context = Promise.withResolvers<void>(), contextPermit = Promise.withResolvers<void>()
  const trace: string[] = []
  const A = new LlmError('Actual owned background AUTH before queued retry', 'AUTH')
  const large = '^~`|'.repeat(225_000)
  let background: Promise<void> | undefined, precheck: Promise<unknown> | undefined
  let closing: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
  let actor: AbortSignal | undefined, reading = 0, calls = 0
  let restoreMeter: (() => void) | undefined
  const stopFeed = f.ctx.on('session/event', (session, event) => {
    if (session !== f.handle.agent.session) return
    owned.sourceWindow.projectionSources.observe(event)
    owned.sourceWindow.observe(event)
  })
  const stream = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
    calls++
    yield { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    throw A
  })
  const stopError = f.ctx.on('shutter/maintenance-error', failure => {
    expect(failure.session).toBe(f.handle.agent.session)
    expect(failure.reference?.kind).toBe('summary')
    expect(failure.cause).toMatchObject({ code: 'AUTH', message: A.message })
    actor = failure.signal; errorUI.resolve()
    return choice.promise
  })
  const cleanup = () => closing ??= (async () => {
    const disposal = f.handle.dispose()
    contextPermit.resolve(); choice.resolve('retry')
    const executions = await Promise.allSettled([background, precheck, disposal])
    const resources = await Promise.allSettled([f.close()])
    const proof = await f.owner.closed
    const errors = [...executions, ...resources].flatMap(value => value.status === 'rejected' ? [value.reason] : [])
    if (proof.release !== 'released') errors.push(new Error('Queued background retry did not prove actual resource exit'))
    restoreMeter?.(); stream.mockRestore(); stopError(); stopFeed(); owned.sourceWindow.clear()
    if (errors.length !== 0) throw new AggregateError(
      [...(primary === undefined ? [] : [primary.cause]), ...errors], 'Queued retry and its actual cleanup failed',
      primary === undefined ? undefined : { cause: primary.cause })
  })()
  test.onTestFinished(cleanup, 90_000)
  try {
    const selected = await futureSummary(f)
    background = owned.maintenance.startSummary(selected, f.controls)
    await Promise.race([errorUI.promise, background.then(() => { throw new Error('Actual Summary did not reach its error interaction') })])
    expect(actor!.aborted).toBe(false)
    const task = f.sql(db => db.prepare('SELECT startActivityId FROM summary_batches ORDER BY startActivityId DESC LIMIT 1').get()!)
    const count = f.meter.countRequest.bind(f.meter)
    const meter = vi.spyOn(f.meter, 'countRequest').mockImplementation((input, signal) => {
      const operation = count(input, signal)
      if (!input.messages.some(message => message.content.some(part => part.type === 'text' && part.text === large))) return operation
      return Object.assign(operation.then(async result => {
        reading = result; trace.push('context-native-held'); context.resolve()
        await contextPermit.promise
        return result
      }), { actual: operation.actual })
    })
    restoreMeter = () => meter.mockRestore()
    f.handle.agent.session.append('user/message', createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')), { surfaceOp: 'append' })
    f.handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: large }] }), { surfaceOp: 'append' })
    expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
    precheck = owned.precheck.precheck(new AbortController().signal)
    await Promise.race([context.promise, precheck.then(() => { throw new Error('Actual hard-limit context was not measured') })])
    expect(reading).toBeGreaterThanOrEqual(896_000)
    expect(trace).toEqual(['context-native-held'])
    expect(actor!.aborted).toBe(false)
    trace.push('context-native-delivered'); contextPermit.resolve()
    await precheck
    // Until this real acceptance the result is unknown. C07 permits unrelated background
    // progress; only the committed hard-limit fact withdraws this actor's retry authority.
    choice.resolve('retry')
    await background
    expect(actor!.aborted).toBe(true)
    expect(f.sql(db => db.prepare('SELECT startActivityId FROM summary_batches ORDER BY startActivityId DESC LIMIT 1').get())).toEqual(task)
    expect(calls).toBe(1)
    expect((await f.binding.store.readOverview()).quality.firstExhaustion!.inputTokens).toBe(reading)
    const details = await f.binding.store.readCallDetails({ kind: 'summary-task', taskStartActivityId: activityId(Number(task.startActivityId)) })
    expect(details.calls).toHaveLength(1); expect(details.calls[0]!.end!.kind).toBe('error')
    expect(details.calls[0]!.response!.streamOutcome.error).toMatchObject({ code: 'AUTH' })
    expect(details.calls[0]!.local).not.toBeNull()
    expect(details.calls[0]!.provider!.quantities).toEqual({ uncachedInput: 17, cacheRead: 0, cacheWrite: 0, output: 11 })
    expect(details.calls[0]!.provider!.priceActivityId).toBe(details.calls[0]!.originalPrice.activityId)
    expect(details.calls[0]!.pendingCalculations).toEqual([]); expect(details.summaryResults).toEqual([])
    expect(owned.slots.background).toBeUndefined(); expect(owned.slots.interaction).toBeUndefined()
    expect(owned.slots.check).toBeUndefined(); expect(f.faults).toEqual([])
  } catch (cause: unknown) { primary = { cause }; throw cause } finally { await cleanup() }
}, 90_000)

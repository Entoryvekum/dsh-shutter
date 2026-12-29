import { duringApplicationRequest } from './application-request-fixture.js'
import { fixtureDirectory } from './fixture-directory.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { join } from 'node:path'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import { createDeveloperMessage, createSystemMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { expect } from 'vitest'
import { MaintenanceCallSender } from '../src/maintenance/maintenance-call.js'
import type { ActivityId } from '../src/storage/primitives.js'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ApplicationDriver } from '../src/runtime/application-driver.js'
import { CONTEXT_METER_SIGNATURE, ContextMeter } from '../src/measurement/context-meter.js'
import { measureDecisionEconomicEvidence } from '../src/measurement/decision-input-readings.js'
import { ForegroundSourceSink } from '../src/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../src/source/session-source-intake.js'
import { assembleFixedBlockReadingsInput, assembleFixedContextPlanInput, assembleFixedOriginalHistoryInput } from '../src/source/session-source-assembly.js'
import { inspectFixedContextPlan, measureFixedBlockReadings } from '../src/measurement/fixed-context-readings.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'

import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { reconstructCallInputs } from '../src/call/call-input-reconstruction.js'

import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { blockNumber, rawCut } from '../src/storage/primitives.js'
import type { BlockRepresentation } from '../src/storage/primitives.js'
import type { DecisionChoice } from '../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../src/storage/core/store-types.js'
import type { FixedSourceRequestControls } from '../src/call/request-controls.js'
import { createStartupTestContext } from './startup-context.js'
import { auditFixture, summaryRecords } from './preparation-record-fixture.js'
import { defineContentToolFixture } from './tool-fixture.js'

const { SessionStore } = await import(new URL('../dist/storage/session-store.js', import.meta.url).href) as typeof import('../src/storage/session-store.js')
const { installStorageOwner, claimStorageBinding } = await import(new URL('../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')
const meterOptions = nativeArtifacts.meter
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

/** Real public DSH/SSI/Guard/worker sources and Native clocks/samples/plan. Summary and decision
 * model responses are explicitly scripted domain observations, not network/model-quality tests.
 * Unlike older arithmetic counterparts, every history value here uses the same actual meter;
 * new ordinary content can therefore be continued without a fictitious prior token count. */
export async function applicationDriverFixture(representations: readonly Exclude<BlockRepresentation, 'raw'>[] = ['reduced'], sessionId = 'application-driver', withInitialMetadata = false) {
  const logs = join(fixtureDirectory, 'application-driver'); await mkdir(logs, { recursive: true })
  const directory = await mkdtemp(join(logs, 'actual-'))
  await writeFile(join(directory, 'config.json'), JSON.stringify({ execPath: process.execPath, node: process.version, representations, withInitialMetadata, meterOptions }, null, 2))
  const host = await createStartupTestContext(false, { storageRoot: join(directory, 'blocks'), persistenceRoot: join(directory, 'sessions') }), meter = new ContextMeter(meterOptions)
  const handle = await host.ctx.agents.create({ sessionId: SessionId(sessionId) })
  await host.ctx.sessions.flush(handle.agent.session)
  const initial = await host.ctx.sessionPersistence.open(handle.agent.id, 'read')
  let entry; try { entry = await initial.read(0) } finally { await initial.close() }
  const root = await materializeStorageRoot(host.storageRoot), paths = sessionPaths(root, handle.agent.id)
  const guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicit driver target lost its guard')
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: root, persistenceIdentity: host.ctx.sessionPersistence.identity, guard })
  const price = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] }
  const changes: StoreCommit[] = [], faults: unknown[] = [], observed: unknown[] = []
  let onReceipt: ((change: Extract<StoreCommit, { kind: 'replacement-receipt' }>) => void) | undefined
  const onCommitted = (change: StoreCommit) => {
    changes.push(change)
    if (change.kind !== 'replacement-receipt') return
    const db = new DatabaseSync(paths.databasePath, { readOnly: true })
    try { observed.push({ change, pending: db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n,
      receipts: db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n, completed: db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n,
      after: change.afterMeasurementActivityId === null ? null : db.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(change.afterMeasurementActivityId) }) }
    finally { db.close() }
    onReceipt?.(change)
  }
  const binding = claimStorageBinding(owner, held => SessionStore.initialize({ guard: held, meterSignature: CONTEXT_METER_SIGNATURE, onCommitted },
    { rawEvents: entry.events, routes: [{ provider: 'p', model: 'm', price }] }))
  const bindings = [binding]
  await binding.prepareResources()
  let firstStart = true
  const connect = (current: typeof binding, read: SessionHandleReadResult) => {
  const driverOptions = { agent: handle.agent, binding: current, meter }
  const driver = new ApplicationDriver(driverOptions), sink = new ForegroundSourceSink(handle.agent, current, cause => { faults.push(cause) })
  const intake = new SessionSourceIntake({ agent: handle.agent, binding: current, sink, persistence: host.ctx.sessionPersistence,
    entry: { rawEnd: rawCut(handle.agent.session.seq), read, tail: [] }, replacement: (event, preceding) => driver.observeReplacement(event, preceding), onFailure: cause => { faults.push(cause) },
    loadSummary: async captured => {
      const { summary, rating } = captured.block
      if (summary === null || rating === null) throw new Error('Metric source requires its actual visible accepted summary/rating')
      const [reduced, minimal] = await current.store.readPayloads({ payloadIds: [summary.reducedPayloadId, summary.minimalPayloadId] })
      if (typeof reduced?.value !== 'string' || typeof minimal?.value !== 'string') throw new Error('Accepted summary text is missing')
      return { summary, rating, reduced: reduced.value, minimal: minimal.value }
    } })
  const steps: Promise<void>[] = [], unsubscribe = host.ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    if (agent !== handle.agent) return next()
    steps.push(intake.admitStep(turn, step))
    const decision = await next()
    if (!firstStart || decision.kind === 'reject') return decision
    firstStart = false // One real initial managed start, ahead of the actual first user input.
    return { ...decision, messages: [createBlockStart(1, Buffer.alloc(32, 1).toString('base64url')), ...decision.messages] }
  })
  current.addCleanup(async () => { await unsubscribe() })
  return { driver, intake, steps, driverOptions }
  }
  const { driver, intake, steps, driverOptions } = connect(binding, entry)
  const initialMetadata: SessionEvent[] = []
  if (withInitialMetadata) {
    // The real request is inside the SDK's actual step. One transient listener commits
    // legal metadata before the SDK commits its returned start/input; it never invents IO ownership.
    const unhook = host.ctx.on('agent/request', async ({ agent, turn, step }, next) => {
      if (agent === handle.agent && initialMetadata.length === 0) {
        initialMetadata.push(agent.session.append('system/message', { turn, step, message: createSystemMessage('initial host policy') }, { surfaceOp: 'append' }))
        for (const text of ['', 'visible pre-start developer policy']) initialMetadata.push(agent.session.append('developer/message', {
          turn, step, message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: text === '' ? [] : [{ type: 'text', text }] }),
        }, { surfaceOp: 'append' }))
      }
      return next()
    })
    binding.addCleanup(async () => { await unhook() })
  }
  const append = (text: string) => handle.agent.session.append('user/message', user(text), { surfaceOp: 'append' })
  const close = async () => { try { await Promise.all(bindings.map(current => current.drain())); await handle.dispose(); await owner.closed } finally { try { await meter.dispose() } finally {
    try { await host.dispose() } finally { await writeFile(join(directory, 'events.json'), JSON.stringify(host.events, null, 2)) }
  } } }
  try {
    host.ctx.tools.register(defineContentToolFixture({ name: 'original_tool', description: 'fixed tool control',
      parameters: { zebra: { type: 'string' }, alpha: { type: 'integer' } }, execute: async () => [] }))
    handle.agent.model.select({ provider: 'startup-test', model: 'fixed' })
    // Real first pre-step returns start1 before its input; the SDK places its global head first. Its request is
    // deliberately unassociated (no fabricated Shutter CallStart/price); the local adapter is real.
    handle.agent.followup(user('initial actual SDK step before managed blocks'))
    await handle.agent.whenIdle(); await Promise.all(steps)
    const logged = handle.agent.session.requestHeader()
    if (logged === undefined) throw new Error('The actual SDK step produced no request header')
    const controls: FixedSourceRequestControls = { provider: 'p', model: 'm', system: 'original one-shot control',
      ...(logged.config.reasoningEffort === undefined ? {} : { reasoningEffort: logged.config.reasoningEffort }),
      ...(logged.tools === undefined ? {} : { tools: structuredClone(logged.tools) }) }
    const seals = [], hashes: string[] = []
    for (let number = 1; number <= representations.length; number++) {
      const hash = Buffer.alloc(32, number).toString('base64url'), tag = createBlockStart(number, hash); hashes.push(hash)
      if (number !== 1) handle.agent.session.append('user/message', tag, { surfaceOp: 'append' })
      append(`original ${number} content `.repeat(700))
      const end = handle.agent.session.append('user/message', createBlockEnd(readBlockTag(tag)!), { surfaceOp: 'append' })
      await host.ctx.sessions.flush(handle.agent.session)
      const source = await intake.capture(controls, []), clock = measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(source), meter)
      const history = await clock; await clock.actual
      seals.push(await binding.ordered.captureCurrent(() => binding.store.sealBlock({ blockNumber: blockNumber(number), endEvent: end, history })))
    }
    handle.agent.session.append('user/message', createBlockStart(representations.length + 1, Buffer.alloc(32, 99).toString('base64url')), { surfaceOp: 'append' })
    append('current open user')
    const ordinary = await intake.capture(controls, []), ordinaryReading = measureFixedBlockReadings(assembleFixedBlockReadingsInput(ordinary, []), meter)
    const history = measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(ordinary), meter)
    const context = await ordinaryReading, clock = await history; await Promise.all([ordinaryReading.actual, history.actual])
    const baseline = await binding.ordered.captureCurrent(() => binding.store.acceptPrecheck({ context: context.context, blocks: context.blocks,
      history: { dependsOnActivityId: context.context.dependsOnActivityId, reading: clock } }))
    const batch = await binding.store.beginSummaryBatch({ kind: 'fresh', sourceEndActivityId: seals.at(-1)!.sealActivityId,
      basisActivityId: ordinary.capture.basisActivityId, instruction: 'scripted complete preparation', blockNumbers: seals.map(seal => seal.blockNumber) })
    if (batch === null) throw new Error('New preparation has no real batch')
    const summaryText = JSON.stringify({ records: seals.flatMap((seal,index) => summaryRecords(seal.blockNumber, hashes[index]!, `reduced ${index}`, `minimal ${index}`, 0)) })
    let choiceText: string
    const actualCalls: GenerateOptions[] = []
    host.ctx.llm.registerAdapter(['summary','decision'],new class extends LlmAdapter {
      async *stream(options:GenerateOptions):AsyncIterable<StreamChunk> {
        actualCalls.push(options)
        const text = options.provider === 'summary' ? summaryText : choiceText
        yield {type:'text-delta',index:0,text}
        yield {type:'block-end',index:0,block:{type:'text',text}}
        yield {type:'usage',usage:{inputTokens:5,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0}}
        yield {type:'finish',reason:{kind:'stop'}}
      }
    })
    const sendTask = async (taskStartActivityId:ActivityId, provider:'summary'|'decision', instruction:string) => {
      const preparation = await binding.store.readMaintenanceTaskPreparation({taskStartActivityId})
      return intake.withApplicationSource(()=>intake.capture(controls,[]),async(_initial,at)=>{
        const sender: MaintenanceCallSender = new MaintenanceCallSender({ctx:host.ctx,binding,meter,taskStartActivityId,rawEnd:preparation.rawEnd,sourceAt:at,readLiveReferences:()=>[sender]})
        try {
          const result=await sender.send({route:{provider,model:provider==='summary'?'engine':'judge'},price,controls:{purpose:'compaction'},baseCallStartActivityId:null,parts:[{local:instruction}]},binding.signal)
          expect(result.outcome).toEqual({kind:'complete'})
          return result.end
        } finally {await sender.close()}
      })
    }
    const summaryEnd=await sendTask(batch.batchStartActivityId,'summary','scripted complete preparation')
    const validation = await binding.store.recordSummaryValidation({ callEndActivityId: summaryEnd.endActivityId, diagnostic: null,
      targets: seals.map(seal => ({ blockNumber: seal.blockNumber, status: 'accepted', reason: null })) })
    await binding.store.completeSummary({ batchStartActivityId: batch.batchStartActivityId, results: seals.map((seal, index) => ({ blockNumber: seal.blockNumber,
      acceptedAtValidationActivityId: validation.validationActivityId, reduced: `reduced ${index}`, minimal: `minimal ${index}`, retentionLevel: 0,
      audit: auditFixture(seal.blockNumber, hashes[index]!, `reduced ${index}`, `minimal ${index}`, 0) })) })
    const numbers = seals.map(seal => seal.blockNumber)
    const decide = async (targets: typeof numbers, selected: typeof representations, historyId: ActivityId) => {
      const source = await intake.capture(controls, targets), readings = measureFixedBlockReadings(assembleFixedBlockReadingsInput(source, source.capture.blocks), meter)
      const measured = await readings; await readings.actual
      const accepted = await binding.store.acceptPrecheck({ context: measured.context, blocks: measured.blocks,
        history: { measurementActivityId: historyId } })
      const task = await binding.store.beginDecisionTask({ contextMeasurementActivityId: accepted.contextMeasurementActivityId, force: true, schedulingRoute: { provider: 'p', model: 'm' },
        targets: accepted.samples.map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId })) })
      const choices: DecisionChoice[] = source.capture.blocks.map((captured, index) => {
        const identity = { blockNumber: captured.block.blockNumber, hash: captured.block.hash! }, target = selected[index]!
        return target === 'hidden' ? { ...identity, targetRepresentation: target, retentionLevel: null } : { ...identity, targetRepresentation: target, retentionLevel: target === 'minimal' ? 3 : 2 }
      })
      choiceText = JSON.stringify({ decisions: choices.map(choice => ({
        id: choice.blockNumber, hash: choice.hash.slice(0,8), representation: choice.targetRepresentation,
        ...(choice.retentionLevel === null ? {} : { rating: { retentionLevel: choice.retentionLevel } }),
      })) })
      const end=await sendTask(task.taskStartActivityId,'decision','scripted complete choices')
      const planInput = assembleFixedContextPlanInput(source, source.capture.blocks.map((captured, index) => ({ captured, targetRepresentation: selected[index]! })))
      const plan = inspectFixedContextPlan(planInput, meter)
      const planned = await plan; await plan.actual
      const economic = await binding.store.captureDecisionEconomics({ taskStartActivityId: task.taskStartActivityId, callEndActivityId: end.endActivityId, choices, planInputTokens: planned.planTokens, liveReferences: [] })
      const roots = economic.cache.routes.flatMap(route => route.alternatives.flatMap(alternative => alternative.source.kind === 'call' ? [alternative.source.callStartActivityId] : []))
      if (economic.tier.previewSource?.reference.kind === 'call') roots.push(economic.tier.previewSource.reference.callStartActivityId)
      const ids = [...new Set(economic.inputs.flatMap(input => input.purpose === 'foreground' ? input.inputOverridePayloadId === null ? [] : [input.inputOverridePayloadId]
        : input.parts.flatMap(part => 'payloadId' in part ? [part.payloadId] : [])))]
      const replayIds = [...new Set(economic.inputs.flatMap(input => input.purpose === 'foreground' ? [] : input.parts.flatMap(part => 'replayEndActivityId' in part ? [part.replayEndActivityId] : [])))]
      const payloads = await binding.store.readPayloads({ payloadIds: ids }), replays = await binding.store.readMaintenanceReplays({ endActivityIds: replayIds })
      const rebuilt = reconstructCallInputs(economic, roots, source, payloads, replays)
      const evidence = measureDecisionEconomicEvidence(planInput, planned, economic, [], rebuilt, meter)
      const economics = await evidence; await evidence.actual
      const completed = await binding.store.completeDecision({ taskStartActivityId: task.taskStartActivityId, callEndActivityId: end.endActivityId, choices, lowerTolerance: 0.1, plan: planned,
        economics })
      expect(completed.authorizedBlockNumbers).toEqual(targets)
      return { d: completed.decisionActivityId, source }
    }
    // Use actual first receipts and a new Native clock before requesting minimal or hidden.
    const first = await decide(numbers, numbers.map(() => 'reduced'), baseline.foregroundHistoryMeasurementActivityId)
    const source = first.source
    let d = first.d
    const later = numbers.filter((_, index) => representations[index] !== 'reduced')
    if (later.length > 0) {
      await duringApplicationRequest({ctx:host.ctx,handle}, position => driver.run(intake, controls, first.d, position, undefined, undefined))
      append('age '.repeat(33000))
      await host.ctx.sessions.flush(handle.agent.session)
      const current = await intake.capture(controls, [])
      const reading = measureFixedBlockReadings(assembleFixedBlockReadingsInput(current, []), meter)
      const elapsed = measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(current), meter)
      const { context } = await reading
      const history = await elapsed
      await Promise.all([reading.actual, elapsed.actual])
      const next = await binding.store.acceptPrecheck({ context, blocks: [], history: { dependsOnActivityId: context.dependsOnActivityId, reading: history } })
      d = (await decide(later, representations.filter(r => r !== 'reduced'), next.foregroundHistoryMeasurementActivityId)).d
    }
    expect(actualCalls.map(call=>call.provider)).toEqual(later.length ? ['summary','decision','decision'] : ['summary','decision'])
    expect((await binding.store.readPendingApplications({ decisionActivityId: d })).applications[0]!.targets).toHaveLength(later.length || representations.length)
    await writeFile(join(directory, 'input.json'), JSON.stringify({ decisionActivityId: d, controls, sessionHeader: handle.agent.session.header, firstManagedRawBoundary: source.capture.firstManagedRawBoundary }, null, 2))
    return { ...host, handle, owner, binding, intake, driver, driverOptions, meter, paths, d, changes, faults, observed, append, source, controls, directory, initialMetadata,
      onReceipt(callback: typeof onReceipt) { onReceipt = callback },
      async remount() {
        const current = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: CONTEXT_METER_SIGNATURE, onCommitted }))
        bindings.push(current); await current.prepareResources()
        const pin = current.borrowInitializationSource()
        const read = await pin.run(async () => {
          const reader = await host.ctx.sessionPersistence.open(handle.agent.id, 'read')
          try { return await reader.read(0) } finally { await reader.close() }
        }).finally(() => pin.release())
        return { binding: current, ...connect(current, read), read }
      },
      close }
  } catch (cause: unknown) {
    const [cleanup] = await Promise.allSettled([close()])
    if (cleanup.status === 'rejected') throw new AggregateError([cause, cleanup.reason], 'Application fixture setup and cleanup failed')
    throw cause
  }
}


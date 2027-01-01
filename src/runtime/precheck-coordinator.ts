import type { HistoryReading } from '../storage/core/source-types.js'
import type { RuntimeForcedDecision } from './forced-decision.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContextMeter } from '../measurement/context-meter.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import { isContextExhausted } from '../economics/context-quality.js'
import { decisionThreshold } from '../economics/comparison.js'
import { validatePreparationVolume } from '../economics/volume.js'
import { summaryBatches } from './summary-batches.js'
import {
  measureFixedBlockReadings,
  measureCapturedModelContext,
} from '../measurement/fixed-context-readings.js'
import { MaintenanceTaskFailure } from '../maintenance/maintenance-task-failure.js'
import type { RolloverTolerance } from '../maintenance/preparation-schedule.js'
import {
  createRequestControlOverrides,
  parseRequestControlOverrides,
  captureMeterControls,
  nativeRequestControls,
} from '../call/request-controls.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'
import { readRuntimePrice } from './runtime-prices.js'
import type { RuntimePrices } from './runtime-prices.js'
import { assembleFixedBlockReadingsInput } from '../source/session-source-assembly.js'
import { captureProjectionDefinitions } from '../source/session-source-intake.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import type { FixedSessionSource } from '../source/session-source-material.js'
import { publicShutterMessages } from '../source/shutter-context-projection.js'
import type { ShutterPublicContext } from '../source/shutter-context-projection.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'
import type {
  ContextCapture,
  ContextReading,
  PrecheckAcceptance,
  PrecheckTargets,
  SummarySelection,
} from '../storage/accounting/context-types.js'
import type { DecisionTaskStart } from '../storage/maintenance/maintenance-types.js'
import type { Binding } from '../storage/core/owner.js'
import { rawCut } from '../storage/primitives.js'
import type { ActivityId, RawCut } from '../storage/primitives.js'
import type { SessionStore } from '../storage/session-store.js'
import type { RuntimeBlockBoundary } from './block-boundary.js'
import type { RuntimeExecutionSlots, MaintenanceRecoveryOwner } from './execution-slots.js'
import type { MaintenanceExecution } from './maintenance-execution.js'
import { nativeResult } from './native-result.js'
import type { RuntimeOrdinaryReadings } from './ordinary-readings.js'
import type { RuntimePrecheckEvidence } from './precheck-evidence.js'
import { RuntimeRoutePriceUnavailable } from './request-controls.js'
import type { RuntimeRequestControls } from './request-controls.js'
import type { RuntimeSourceWindow } from './source-window.js'

interface FixedPrecheck {
  readonly force: boolean
  readonly surface: ShutterPublicContext
  readonly rawEnd: RawCut
  readonly controls: FixedSourceRequestControls
  readonly logged: FixedSessionSource['controls']
  readonly overrides: ContextReading['controlOverrides']
  readonly native: Parameters<typeof measureCapturedModelContext>[2]
  readonly definitions: CallInputMaterial['projectionDefinitions']
}

/** Former cross-callback local references, scoped to one issued round. No phase or
 * completion permission is represented, and no body outlives its real SSI consumer. */
interface PrecheckWork {
  summaries: SummarySelection[]
  original: FixedSessionSource | undefined
  decision: DecisionTaskStart | undefined
  reading: ContextReading | undefined
}

type EconomicTargets = Extract<PrecheckTargets, { purpose: 'economic' }>
interface MissingTargets {
  readonly samples: Extract<PrecheckTargets, { purpose: 'samples' }>
  readonly economic: EconomicTargets
  readonly targets: ReadonlyMap<number, CapturedBlock>
}

export interface PrecheckCoordinatorOptions {
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly meter: ContextMeter
  readonly prices: RuntimePrices
  readonly tolerance: RolloverTolerance
  readonly intake: SessionSourceIntake
  readonly boundary: RuntimeBlockBoundary
  readonly sourceWindow: RuntimeSourceWindow
  readonly slots: RuntimeExecutionSlots
  readonly maintenance: MaintenanceExecution
  readonly ordinary: RuntimeOrdinaryReadings
  readonly evidence: RuntimePrecheckEvidence
  readonly forced: RuntimeForcedDecision
  readonly requestControls: RuntimeRequestControls
  readonly firstManaged: RawCut
  readonly onFailure: (cause: unknown) => void
}

/** Each real round fixes I before its first await and reserves its source capture only.
 * Native/source/model IO stays outside Ordered; accepted facts join at actual completion. */
export class PrecheckCoordinator {
  private readonly agent: Agent
  private readonly binding: Binding<SessionStore>
  private readonly meter: ContextMeter
  private readonly prices: RuntimePrices
  private readonly tolerance: RolloverTolerance
  private readonly intake: SessionSourceIntake
  private readonly boundary: RuntimeBlockBoundary
  private readonly sourceWindow: RuntimeSourceWindow
  private readonly slots: RuntimeExecutionSlots
  private readonly maintenance: MaintenanceExecution
  private readonly ordinary: RuntimeOrdinaryReadings
  private readonly evidence: RuntimePrecheckEvidence
  private readonly forced: RuntimeForcedDecision
  private readonly requestControls: RuntimeRequestControls
  private readonly firstManaged: RawCut
  private readonly fail: (cause: unknown) => void

  constructor(options: PrecheckCoordinatorOptions) {
    this.agent = options.agent
    this.binding = options.binding
    this.meter = options.meter
    this.prices = options.prices
    this.tolerance = options.tolerance
    this.intake = options.intake
    this.boundary = options.boundary
    this.sourceWindow = options.sourceWindow
    this.slots = options.slots
    this.maintenance = options.maintenance
    this.ordinary = options.ordinary
    this.evidence = options.evidence
    this.forced = options.forced
    this.requestControls = options.requestControls
    this.firstManaged = options.firstManaged
    this.fail = options.onFailure
  }

  /** Join permanent pending applications before fixing this request's seal cut. This
   * producer registers before deferred IO and never waits for its own later queue action. */
  prepareBoundary(requestSignal: AbortSignal): Promise<void> {
    this.binding.assertCurrent()
    requestSignal.throwIfAborted()
    const { binding } = this
    const route = this.requestControls.selection
    const correction = route && readRuntimePrice(this.prices, route)?.tokenCorrection
    const actual = binding.run(async (signal) =>
      Promise.resolve().then(async () => {
        const pending = await binding.ordered.captureCurrent(() =>
          binding.store.readPendingApplications({ decisionActivityId: null }),
        )
        signal.throwIfAborted()
        if (requestSignal.aborted) return
        if (pending.applications.length !== 0) {
          const actor = AbortSignal.any([signal, requestSignal])
          await this.intake.withApplicationSource(
            () => this.intake.readCallInputMaterial(this.firstManaged),
            async (_initial, at) => this.maintenance.applyPending(at, pending, actor),
          )
        }
        signal.throwIfAborted()
        if (requestSignal.aborted) return
        await this.boundary.prepare(requestSignal, signal, correction)
      }),
    )
    this.intake.retainSource(binding, actual)
    void actual.then(undefined, (cause) => this.fail(cause))
    return actual
  }

  /** This one actual includes every retry/UI/source exit. New I is fixed only after the
   * previous round's actual source finally has exited; waiter cancellation retires no slot. */
  precheck(
    requestSignal: AbortSignal,
    recovery?: MaintenanceRecoveryOwner,
    sourceAt?: (cut: RawCut) => CallInputMaterial,
  ): Promise<PrecheckAcceptance | undefined> {
    const resumesActivityId = recovery?.resumesActivityId
    this.binding.assertCurrent()
    requestSignal.throwIfAborted()
    const selection =
      recovery === undefined ? this.requestControls.selection : this.agent.model.current()
    if (selection === undefined) {
      throw new RuntimeRoutePriceUnavailable('Maintenance has no known current route')
    }
    if (readRuntimePrice(this.prices, selection) === undefined) {
      throw new RuntimeRoutePriceUnavailable('Managed request route has no configured price')
    }
    if (this.slots.check !== undefined) {
      throw new Error('A foreground precheck still owns its issued work')
    }
    const { binding, agent } = this
    const done = Promise.withResolvers<PrecheckAcceptance | undefined>()
    const actual = binding.run(() => done.promise)
    this.intake.retainSource(binding, actual)
    this.slots.claimCheck(actual)
    void (async () => {
      for (;;) {
        binding.signal.throwIfAborted()
        if (requestSignal.aborted) return undefined
        const result = await this.precheckOnce(actual, requestSignal, recovery, sourceAt)
        if (result instanceof MaintenanceTaskFailure) continue
        return result
      }
    })().then(done.resolve, done.reject)
    void actual.then(
      () => this.slots.retireCheck(actual),
      (cause) => {
        if (cause instanceof MaintenanceTaskFailure && resumesActivityId === undefined) {
          agent.ctx.logger.error(cause)
        } else if (
          !(cause instanceof RuntimeRoutePriceUnavailable) &&
          !(cause instanceof MaintenanceTaskFailure)
        )
          this.fail(cause)
        this.slots.retireCheck(actual)
      },
    )
    return actual
  }

  /** Synchronous source/control capture before reservation and before any configuration await. */
  private fixPrecheck(requestSignal: AbortSignal, recovery: MaintenanceRecoveryOwner | undefined) {
    this.binding.assertCurrent()
    requestSignal.throwIfAborted()
    const { agent } = this
    const historical = {
      loggedHeader: agent.session.requestHeader(),
      loggedToolHistory: agent.session.toolHistory(),
    }
    const controls = this.requestControls.ordinary(
      historical,
      recovery === undefined ? this.requestControls.selection : agent.model.current(),
    )
    if (
      readRuntimePrice(this.prices, {
        provider: controls.provider!,
        model: controls.model!,
      }) === undefined
    ) {
      throw new RuntimeRoutePriceUnavailable('Managed request route has no configured price')
    }
    const force = recovery === undefined && this.maintenance.takeForceIntent()
    const surface = this.sourceWindow.projectionSources.capturePublic(agent.session)
    const rawEnd = rawCut(surface.rawEnd)
    const logged = this.intake.fixContextControls(controls, historical)
    const overrides = createRequestControlOverrides(logged)
    const native = nativeRequestControls(captureMeterControls(logged))
    const definitions = captureProjectionDefinitions(agent.ctx.sessions.messageProjections)
    return { force, surface, rawEnd, controls, logged, overrides, native, definitions }
  }

  /** The round fixes I synchronously; returned TF means retry only after its real source
   * finally exited. The existing check actual owns every issued operation. */
  private precheckOnce(
    execution: Promise<unknown>,
    requestSignal: AbortSignal,
    recovery: MaintenanceRecoveryOwner | undefined,
    sourceAt: ((cut: RawCut) => CallInputMaterial) | undefined,
  ): Promise<PrecheckAcceptance | MaintenanceTaskFailure | undefined> {
    const stop = this.maintenance.signal
    const maintenanceSignal =
      recovery === undefined
        ? AbortSignal.any([this.binding.signal, stop, requestSignal])
        : this.binding.signal
    const fixed = this.fixPrecheck(requestSignal, recovery)
    const captured = this.intake.captureContext(fixed.rawEnd, [])
    return this.acceptFixedPrecheck(
      fixed,
      captured,
      execution,
      requestSignal,
      maintenanceSignal,
      recovery,
      sourceAt,
    )
  }

  /** The source/SQL cut is already fixed. Native exits outside Ordered and actual result
   * acceptance joins the queue only when ready; later raw never replaces this round's I. */
  private async acceptFixedPrecheck(
    fixed: FixedPrecheck,
    captured: Promise<ContextCapture>,
    execution: Promise<unknown>,
    requestSignal: AbortSignal,
    maintenanceSignal: AbortSignal,
    recovery: MaintenanceRecoveryOwner | undefined,
    sourceAt: ((cut: RawCut) => CallInputMaterial) | undefined,
  ): Promise<PrecheckAcceptance | MaintenanceTaskFailure | undefined> {
    const { binding } = this
    const capture = await captured
    if (publicShutterMessages(fixed.surface, capture.firstManagedRawBoundary).length === 0) {
      if (fixed.force) this.maintenance.retainForceIntent()
      return undefined
    }
    const [ordinary, clock, accepted] = await this.ordinary.accept(
      capture,
      fixed.surface,
      fixed.native,
      fixed.overrides,
      binding.signal,
    )
    const allowed = await binding.ordered.captureCurrent(() =>
      this.maintenanceAllowed(capture, ordinary, clock, recovery),
    )
    if (!allowed || requestSignal.aborted) {
      if (fixed.force && requestSignal.aborted) this.maintenance.retainForceIntent()
      return accepted
    }
    const selected = await binding.ordered.captureCurrent(() =>
      this.readTargets(capture, fixed, accepted),
    )
    const work: PrecheckWork = {
      summaries: [],
      original: undefined,
      decision: undefined,
      reading: ordinary,
    }
    const finish = async (at?: (cut: RawCut) => CallInputMaterial) => {
      const result = await this.finishPrecheck(
        capture,
        fixed,
        accepted,
        selected,
        work,
        ordinary,
        clock,
        at,
        requestSignal,
        recovery,
      )
      return this.runSelectedMaintenance(
        result,
        work,
        fixed,
        execution,
        requestSignal,
        maintenanceSignal,
        recovery,
        at,
      )
    }
    if (selected.targets.size === 0) return finish()
    return this.intake.withApplicationSource(
      async () => ({
        ...(await (sourceAt === undefined
          ? this.intake.readCallInputMaterial(capture.firstManagedRawBoundary)
          : sourceAt(rawCut(this.agent.session.seq)))),
        projectionDefinitions: fixed.definitions,
      }),
      async (_initial, at) => finish(at),
    )
  }

  /** Pure calculations and real model execution own the existing lexical source. The
   * source is opened only for selected block/economic work, with no reverse deferred handoff. */
  private async runSelectedMaintenance(
    accepted: PrecheckAcceptance,
    work: PrecheckWork,
    fixed: FixedPrecheck,
    execution: Promise<unknown>,
    requestSignal: AbortSignal,
    maintenanceSignal: AbortSignal,
    recovery: MaintenanceRecoveryOwner | undefined,
    at: ((cut: RawCut) => CallInputMaterial) | undefined,
  ): Promise<PrecheckAcceptance | MaintenanceTaskFailure> {
    if (!requestSignal.aborted)
      this.maintenance.enqueueSummaries(work.summaries, fixed.controls, at)
    if (fixed.force && work.original !== undefined && work.reading !== undefined) {
      if (at === undefined) throw new Error('Force lost its actual fixed source')
      const retry = await this.forced.run(
        work.original,
        work.reading,
        accepted,
        at,
        execution,
        maintenanceSignal,
      )
      if (retry !== undefined) {
        this.maintenance.retainForceIntent()
        return retry
      }
    }
    if (work.decision !== undefined) {
      if (work.original === undefined || at === undefined)
        throw new Error('Real decision lost its original cold input')
      const retry = await this.maintenance.runDecision(
        work.decision,
        work.original,
        fixed.controls,
        at,
        execution,
        maintenanceSignal,
        recovery?.resumesActivityId,
      )
      if (retry !== undefined) return retry
    }
    return accepted
  }

  /** Samples and comparisons retain the original input. Only their completed acceptance
   * and the final current-eligibility check occupy short Ordered actions. */
  private async finishPrecheck(
    capture: ContextCapture,
    fixed: FixedPrecheck,
    initial: PrecheckAcceptance,
    selection: MissingTargets,
    work: PrecheckWork,
    ordinary: ContextReading,
    clock: HistoryReading,
    at: ((cut: RawCut) => CallInputMaterial) | undefined,
    requestSignal: AbortSignal,
    recovery: MaintenanceRecoveryOwner | undefined,
  ): Promise<PrecheckAcceptance> {
    let accepted = initial
    let selected = selection
    if (selected.targets.size !== 0) {
      if (at === undefined) throw new Error('Selected measurements lost their actual fixed source')
      const measured = await this.measureTargets(
        capture,
        fixed,
        accepted,
        selected,
        at,
        work,
        ordinary,
        requestSignal,
      )
      accepted = measured.accepted
      selected = measured.selected
    }
    this.binding.signal.throwIfAborted()
    if (requestSignal.aborted) {
      if (fixed.force) this.maintenance.retainForceIntent()
      this.sourceWindow.trimOriginals(capture, clock)
      return accepted
    }
    const comparison =
      fixed.force || selected.economic.candidates.length === 0
        ? null
        : await this.evidence.evaluate(
            work.original!,
            accepted,
            selected.economic.candidates,
            at!,
            this.binding.signal,
          )
    this.binding.signal.throwIfAborted()
    if (requestSignal.aborted) return accepted
    await this.binding.ordered.captureCurrent(async () => {
      if (!(await this.maintenanceAllowed(capture, ordinary, clock, recovery))) return
      if (requestSignal.aborted) return
      // Selection and reservations share the same ordered cut. Completed batches have
      // left SQL membership, running/queued batches own a disjoint prefix of the remainder.
      const stats = selected.samples.statistics
      // Recovery has already consumed every full batch at this same sealed boundary.
      if (recovery === undefined && stats.sealedBlocks > stats.summarizedBlocks) {
        const targets = await this.batchTargets(accepted)
        for await (const batch of summaryBatches(targets, this.binding.signal))
          work.summaries.push(batch)
      }
      const gate =
        comparison == null
          ? null
          : decisionThreshold(
              comparison.comparison.H,
              comparison.cache.Kcache,
              selected.economic.retryAfterEconomicRefusal,
              this.tolerance.upper,
            )
      // A live observation for this reader only. Never used as authorization or persisted.
      const readers = this.binding.readRuntime()
      if (readers)
        this.agent.ctx.emit(
          'shutter/decision-threshold',
          readers,
          gate === null
            ? null
            : {
                contextMeasurementActivityId: accepted.contextMeasurementActivityId,
                benefit: gate.benefit,
                threshold: gate.threshold,
              },
        )
      if (gate?.exceeded && (await this.sameCurrentCandidates(accepted, selected.economic))) {
        work.decision = await this.binding.store.beginDecisionTask({
          contextMeasurementActivityId: accepted.contextMeasurementActivityId,
          schedulingRoute: { provider: fixed.controls.provider!, model: fixed.controls.model! },
          force: false,
          targets: selected.economic.candidates.map((item) => ({
            blockNumber: item.block.block.blockNumber,
            measurementActivityId: item.interval.sample.activityId,
          })),
        })
      }
    })
    this.sourceWindow.trimOriginals(capture, clock)
    return accepted
  }

  /** A completed comparison never revives an exited/changed candidate. This exact current
   * read and beginDecisionTask share one acceptance position; newly arrived candidates are
   * not added to the original comparison. The later authorization has its own final check. */
  private async sameCurrentCandidates(
    accepted: PrecheckAcceptance,
    selected: EconomicTargets,
  ): Promise<boolean> {
    const current = await this.binding.store.readPrecheckTargets({
      contextMeasurementActivityId: accepted.contextMeasurementActivityId,
      purpose: 'economic',
    })
    if (current.purpose !== 'economic') throw new Error('Final precheck lost its economic domain')
    if (current.quality.baseline === null)
      throw new Error('Precheck lost its actual quality baseline')
    if (current.quality.baseline.activityId !== current.context.baselineMeasurementActivityId)
      return false
    const samples = new Map(
      current.candidates.map((item) => [
        item.block.block.blockNumber,
        item.interval.sample.activityId,
      ]),
    )
    return selected.candidates.every(
      (item) => samples.get(item.block.block.blockNumber) === item.interval.sample.activityId,
    )
  }

  /** Read only actual missing/candidate references at the already accepted mI. A force
   * supplement adds same-bI block facts, never a new context/header/history capture. */
  private async readTargets(
    capture: ContextCapture,
    fixed: FixedPrecheck,
    accepted: PrecheckAcceptance,
  ): Promise<MissingTargets> {
    const selection = { contextMeasurementActivityId: accepted.contextMeasurementActivityId }
    const samples = await this.binding.store.readPrecheckTargets({
      ...selection,
      purpose: 'samples',
    })
    const economic = await this.binding.store.readPrecheckTargets({
      ...selection,
      purpose: 'economic',
    })
    if (samples.purpose !== 'samples' || economic.purpose !== 'economic') {
      throw new Error('Precheck selector returned a different domain')
    }
    validatePreparationVolume(samples.statistics, samples.volume)
    const targets = new Map<number, CapturedBlock>()
    for (const captured of [
      ...samples.blocks,
      ...economic.missing,
      ...economic.candidates.map((item) => item.block),
    ]) {
      const previous = targets.get(captured.block.blockNumber)
      if (previous !== undefined && canonicalJson(previous) !== canonicalJson(captured)) {
        throw new Error('One fixed precheck has conflicting block sources')
      }
      if (previous === undefined) targets.set(captured.block.blockNumber, captured)
    }
    if (fixed.force) {
      const pending = await this.binding.store.readPrecheckTargets({
        ...selection,
        purpose: 'summary',
      })
      if (pending.purpose !== 'summary') throw new Error('Force lost its original summary domain')
      const numbers = pending.blockNumbers.filter((number) => !targets.has(number))
      if (numbers.length !== 0) {
        const supplement = await this.binding.store.captureContext({
          rawEnd: fixed.rawEnd,
          blockNumbers: numbers,
        })
        for (const captured of supplement.blocks) {
          this.checkForceSupplement(capture, captured)
          targets.set(captured.block.blockNumber, captured)
        }
        if (numbers.some((number) => !targets.has(number))) {
          throw new Error('Force lost an addressed original summary target')
        }
      }
    }
    return { samples, economic, targets }
  }

  /** Pure original-basis validation; no later content fact may supplement the fixed capture. */
  private checkForceSupplement(capture: ContextCapture, captured: CapturedBlock): void {
    if (
      captured.block.sealActivityId === null ||
      captured.block.sealActivityId > capture.basisActivityId ||
      captured.sources.raw.some((ref) => ref.activityId > capture.basisActivityId) ||
      (captured.sources.receipt !== null &&
        captured.sources.receipt.activityId > capture.basisActivityId) ||
      (captured.block.summary !== null &&
        captured.block.summary.completionActivityId > capture.basisActivityId) ||
      (captured.block.rating !== null && captured.block.rating.activityId > capture.basisActivityId)
    ) {
      throw new Error('Force supplement exceeds its original content basis')
    }
  }

  private async measureTargets(
    capture: ContextCapture,
    fixed: FixedPrecheck,
    accepted: PrecheckAcceptance,
    selected: MissingTargets,
    at: (cut: RawCut) => CallInputMaterial,
    work: PrecheckWork,
    ordinary: ContextReading,
    requestSignal: AbortSignal,
  ) {
    const { binding } = this
    const captured = Object.freeze({
      ...capture,
      blocks: this.evidence.originalKnowledge(capture, [...selected.targets.values()]),
    })
    binding.signal.throwIfAborted()
    if (requestSignal.aborted) {
      if (fixed.force) this.maintenance.retainForceIntent()
      return { accepted, selected }
    }
    work.original = await this.intake.loadFixedSource(
      captured,
      fixed.surface,
      fixed.logged,
      at(fixed.rawEnd),
    )
    const missing = new Set(
      [...selected.samples.blocks, ...selected.economic.missing].map(
        (item) => item.block.blockNumber,
      ),
    )
    if (missing.size === 0) return { accepted, selected }
    const hypotheses = await this.evidence.acceptedHypotheses(work.original, [
      ...selected.targets.values(),
    ])
    const sample = await nativeResult(
      measureFixedBlockReadings(
        assembleFixedBlockReadingsInput(
          work.original,
          work.original.capture.blocks.filter((item) => missing.has(item.block.blockNumber)),
          hypotheses,
        ),
        this.meter,
        binding.signal,
      ),
    )
    if (canonicalJson(sample.context) !== canonicalJson(ordinary)) {
      throw new Error('Supplemental sample changed its original ordinary I')
    }
    return binding.ordered.captureCurrent(async () => {
      accepted = await binding.store.acceptPrecheck({
        context: ordinary,
        history: { measurementActivityId: accepted.foregroundHistoryMeasurementActivityId },
        blocks: sample.blocks,
      })
      const selection = { contextMeasurementActivityId: accepted.contextMeasurementActivityId }
      const economic = await binding.store.readPrecheckTargets({
        ...selection,
        purpose: 'economic',
      })
      if (economic.purpose !== 'economic')
        throw new Error('Refreshed precheck lost its economic domain')
      return { accepted, selected: { ...selected, economic } }
    })
  }

  /** Mode is a real current-position SQL read. Its accepted hard limit stops only this BG
   * computation; no extra async helper is used for the ordinary no-maintenance policy. */
  private async maintenanceAllowed(
    capture: ContextCapture,
    ordinary: ContextReading,
    clock: HistoryReading,
    recovery: MaintenanceRecoveryOwner | undefined,
  ): Promise<boolean> {
    const mode = await this.binding.store.readMaintenanceMode()
    if (
      recovery !== undefined &&
      (mode.mode !== 'silenced' || mode.instruction?.activityId !== recovery.resumesActivityId)
    ) {
      throw new Error('Manual precheck lost its fixed current silence')
    }
    const exhausted =
      capture.quality.firstExhaustion !== null ||
      isContextExhausted(
        ordinary.inputTokens,
        parseRequestControlOverrides(ordinary.controlOverrides)?.tokenCorrection,
      )
    if (exhausted || (mode.mode === 'silenced' && recovery === undefined)) {
      if (exhausted) {
        this.maintenance.stopBackground(
          new Error('Background maintenance stopped by the accepted hard context limit'),
        )
      }
      this.sourceWindow.trimOriginals(capture, clock)
      return false
    }
    return true
  }

  /** Only a transient live reservation can exclude a still-unprepared seal. */
  private async batchTargets(accepted: PrecheckAcceptance) {
    const afterSeal = this.maintenance.reservedSeal
    const targets = await this.binding.store.readPrecheckTargets({
      contextMeasurementActivityId: accepted.contextMeasurementActivityId,
      purpose: 'batches',
      ...(afterSeal === undefined ? {} : { afterSeal }),
    })
    if (targets.purpose !== 'batches') throw new Error('Precheck lost its summary batch domain')
    return targets
  }
}

import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import { waitForExecution } from './execution.js'
import { measureFixedBlockReadings } from '../measurement/fixed-context-readings.js'
import type { MaintenanceTaskFailure } from '../maintenance/maintenance-task-failure.js'
import { assembleFixedBlockReadingsInput } from '../source/session-source-assembly.js'
import type { FixedSessionSource } from '../source/session-source-material.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import type {
  ContextReading,
  PrecheckAcceptance,
  PrecheckTargets,
} from '../storage/accounting/context-types.js'
import type { Binding } from '../storage/core/owner.js'
import type { RawCut } from '../storage/primitives.js'
import type { SessionStore } from '../storage/session-store.js'
import type { RuntimeExecutionSlots } from './execution-slots.js'
import type { MaintenanceExecution } from './maintenance-execution.js'
import { nativeResult } from './native-result.js'
import type { RuntimePrecheckEvidence } from './precheck-evidence.js'

type EconomicTargets = Extract<PrecheckTargets, { purpose: 'economic' }>

/** Explicit force waits outside Ordered while the original bounded source remains owned.
 * Late first summaries are hypotheses on that old I, never a new context or new authorization. */
export class RuntimeForcedDecision {
  constructor(
    private readonly binding: Binding<SessionStore>,
    private readonly meter: ContextMeter,
    private readonly slots: RuntimeExecutionSlots,
    private readonly maintenance: MaintenanceExecution,
    private readonly evidence: RuntimePrecheckEvidence,
  ) {}

  async run(
    original: FixedSessionSource,
    context: ContextReading,
    accepted: PrecheckAcceptance,
    at: (cut: RawCut) => CallInputMaterial,
    execution: Promise<unknown>,
    signal: AbortSignal,
  ): Promise<MaintenanceTaskFailure | undefined> {
    // A settled batch can hand the slot directly to the next reserved prefix.
    while (this.slots.background !== undefined) {
      if (!(await this.wait(this.slots.background.actual, signal))) return
    }
    if (this.stopped(signal)) return
    const selected = await this.binding.ordered.captureCurrent(() =>
      this.binding.store.readPrecheckTargets({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        purpose: 'summary',
      }),
    )
    if (selected.purpose !== 'summary') {
      throw new Error('Force continuation lost its real summary selection')
    }
    if (this.stopped(signal)) return
    if (selected.blockNumbers.length !== 0) {
      if (selected.sourceEndActivityId === null) {
        throw new Error('Force preparation has no real last source seal')
      }
      const actual = this.maintenance.startSummary(selected, original.controls.request, at)
      if (!(await this.wait(actual, signal))) return
    }
    if (this.stopped(signal)) return
    const task = await this.selectTask(original, context, accepted, signal)
    if (task !== undefined) {
      return this.maintenance.runDecision(
        task,
        original,
        original.controls.request,
        at,
        execution,
        signal,
      )
    }
  }

  /** Only this waiter stops. The background owner still owns its independent actual/error. */
  private async wait(actual: Promise<void>, signal: AbortSignal): Promise<boolean> {
    try {
      await waitForExecution(actual, signal)
    } catch (cause: unknown) {
      if (!this.binding.signal.aborted && signal.aborted && cause === signal.reason) {
        this.maintenance.retainForceIntent()
        return false
      }
      throw cause
    }
    return !this.stopped(signal)
  }

  /** Safe unissued boundary only; any already-issued result/actual rejection wins. */
  private stopped(signal: AbortSignal): boolean {
    this.binding.signal.throwIfAborted()
    if (!signal.aborted) return false
    this.maintenance.retainForceIntent()
    return true
  }

  /** Refresh source references in a short SQL view; optional Native hypotheses calculate
   * outside Ordered. Begin uses only still-continuous members of this original selection. */
  private async selectTask(
    original: FixedSessionSource,
    context: ContextReading,
    accepted: PrecheckAcceptance,
    signal: AbortSignal,
  ) {
    let targets = await this.binding.ordered.captureCurrent(async () => {
      const mode = await this.binding.store.readMaintenanceMode()
      if (mode.mode === 'silenced') return undefined
      const refreshed = await this.binding.store.acceptPrecheck({
        context,
        history: { measurementActivityId: accepted.foregroundHistoryMeasurementActivityId },
        blocks: [],
      })
      if (refreshed.contextMeasurementActivityId !== accepted.contextMeasurementActivityId)
        throw new Error('Force continuation replaced its original mI')
      const selected = await this.binding.store.readPrecheckTargets({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        purpose: 'economic',
      })
      if (selected.purpose !== 'economic')
        throw new Error('Force continuation lost its original candidate domain')
      return selected
    })
    if (targets === undefined) return undefined
    if (targets.missing.length !== 0) {
      targets = await this.measureMissing(original, context, accepted, targets, signal)
      if (targets === undefined) return undefined
    }
    if (targets.candidates.length === 0 || this.stopped(signal)) return undefined
    const selected = targets
    return this.binding.ordered.captureCurrent(async () => {
      if (this.stopped(signal)) return undefined
      const mode = await this.binding.store.readMaintenanceMode()
      if (mode.mode === 'silenced') return undefined
      const current = await this.binding.store.readPrecheckTargets({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        purpose: 'economic',
      })
      if (current.purpose !== 'economic')
        throw new Error('Force begin lost its current candidate domain')
      if (current.quality.baseline === null)
        throw new Error('Force lost its actual quality baseline')
      if (current.quality.baseline.activityId !== current.context.baselineMeasurementActivityId) {
        this.maintenance.retainForceIntent()
        return undefined
      }
      const samples = new Map(
        current.candidates.map((item) => [
          item.block.block.blockNumber,
          item.interval.sample.activityId,
        ]),
      )
      if (
        selected.candidates.some(
          (item) => samples.get(item.block.block.blockNumber) !== item.interval.sample.activityId,
        )
      ) {
        this.maintenance.retainForceIntent()
        return undefined // Do not apply the old computed plan to changed membership.
      }
      return this.binding.store.beginDecisionTask({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        schedulingRoute: {
          provider: original.controls.request.provider!,
          model: original.controls.request.model!,
        },
        force: true,
        targets: selected.candidates.map((item) => ({
          blockNumber: item.block.block.blockNumber,
          measurementActivityId: item.interval.sample.activityId,
        })),
      })
    })
  }

  /** Only same-I hypotheses supplement immutable sources. Accepted sample IDs still come
   * from the sole writer; no new raw/header/history can be substituted by a late result. */
  private async measureMissing(
    original: FixedSessionSource,
    context: ContextReading,
    accepted: PrecheckAcceptance,
    targets: EconomicTargets,
    signal: AbortSignal,
  ): Promise<EconomicTargets | undefined> {
    const byNumber = new Map(original.capture.blocks.map((item) => [item.block.blockNumber, item]))
    const missing = targets.missing.map((current) => {
      const captured = byNumber.get(current.block.blockNumber)
      if (captured === undefined) throw new Error('Force selected a block outside its original I')
      return captured
    })
    const hypotheses = await this.evidence.acceptedHypotheses(original, targets.missing)
    if (this.stopped(signal)) return undefined
    const measured = await nativeResult(
      measureFixedBlockReadings(
        assembleFixedBlockReadingsInput(original, missing, hypotheses),
        this.meter,
        this.binding.signal,
      ),
    )
    if (canonicalJson(measured.context) !== canonicalJson(context)) {
      throw new Error('Force hypothetical reading changed original I/controls')
    }
    if (this.stopped(signal)) return undefined
    return this.binding.ordered.captureCurrent(async () => {
      if (this.stopped(signal)) return undefined
      await this.binding.store.acceptPrecheck({
        context,
        history: { measurementActivityId: accepted.foregroundHistoryMeasurementActivityId },
        blocks: measured.blocks,
      })
      const refreshed = await this.binding.store.readPrecheckTargets({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        purpose: 'economic',
      })
      if (refreshed.purpose !== 'economic' || refreshed.missing.length !== 0)
        throw new Error('Force failed to accept its necessary same-I hypotheses')
      return refreshed
    })
  }
}

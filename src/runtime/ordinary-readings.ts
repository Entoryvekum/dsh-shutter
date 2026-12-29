import {
  reconstructPrefixSurface,
  restorePrefixRequestControls,
} from '../call/call-input-reconstruction.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import { correctedDelta } from '../economics/token-correction.js'
import { parseRequestControlOverrides, nativeRequestControls } from '../call/request-controls.js'
import { sampleVolumeTokens } from '../economics/volume.js'
import {
  measureFixedBlockReadings,
  measureCapturedModelContext,
} from '../measurement/fixed-context-readings.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import type { ShutterPublicContext } from '../source/shutter-context-projection.js'
import type { Binding } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import type {
  ContextCapture,
  ContextReading,
  MissingRecoveryVolume,
  PrecheckAcceptance,
} from '../storage/accounting/context-types.js'
import type { HistoryReading } from '../storage/core/source-types.js'
import { nativeResult } from './native-result.js'
import type { RuntimeSourceWindow } from './source-window.js'

/** Actual ordinary context and original-aging readings stay distinct. This helper runs
 * outside Ordered inside the caller's Binding actual. Only the completed result acceptance
 * occupies a queue position; no new source owner or completion identity is created. */
export class RuntimeOrdinaryReadings {
  constructor(
    private readonly binding: Binding<SessionStore>,
    private readonly meter: ContextMeter,
    private readonly sourceWindow: RuntimeSourceWindow,
  ) {}

  /** The sole acceptPrecheck domain transaction atomically accepts context/history and its
   * derived quality/expiry/member effects. Native results alone grant no completion fact. */
  async accept(
    capture: ContextCapture,
    surface: ShutterPublicContext,
    native: Parameters<typeof measureCapturedModelContext>[2],
    overrides: ContextReading['controlOverrides'],
    signal: AbortSignal,
  ): Promise<readonly [ContextReading, HistoryReading, PrecheckAcceptance]> {
    const context = measureCapturedModelContext(
      capture,
      surface,
      native,
      overrides,
      this.meter,
      signal,
    )
    const history = this.sourceWindow.measureHistory(capture, signal)
    const [ordinary, clock] = await Promise.allSettled([nativeResult(context), history])
    const errors = [ordinary, clock]
      .filter((value) => value.status === 'rejected')
      .map((value) => (value as PromiseRejectedResult).reason as unknown)
    if (errors.length === 1) throw errors[0]
    if (errors.length !== 0)
      throw new AggregateError(errors, 'Ordinary context/history readings failed')
    if (ordinary.status !== 'fulfilled' || clock.status !== 'fulfilled')
      throw new Error('Runtime ordinary reading was lost')
    const accepted = await this.binding.ordered.captureCurrent(() =>
      this.binding.store.acceptPrecheck({
        context: ordinary.value,
        history: { dependsOnActivityId: ordinary.value.dependsOnActivityId, reading: clock.value },
        blocks: [],
      }),
    )
    return [ordinary.value, clock.value, accepted]
  }

  /** Append a missing first sample through the ordinary precheck transaction. The
   * immutable context, clock and original control delta must resolve to the same IDs. */
  async measureRecoveryVolume(
    missing: MissingRecoveryVolume,
    source: CallInputMaterial,
    signal: AbortSignal,
  ): Promise<number> {
    const { context, rawEnd, captured, controlOverrides } = missing
    const controls = restorePrefixRequestControls(source, rawEnd, controlOverrides)
    const reading = await nativeResult(
      measureFixedBlockReadings(
        {
          capture: {
            basisActivityId: context.basisActivityId,
            dependsOnActivityId: context.dependsOnActivityId,
            rawEnd,
            firstManagedRawBoundary: source.capture.firstManagedRawBoundary,
            blocks: [captured],
          },
          surface: reconstructPrefixSurface(source, rawEnd),
          rawPrefix: source.rawPrefix,
          controls: nativeRequestControls(controls),
          controlOverrides,
          targets: [{ captured, prepared: null, rawModelNodes: null }],
        },
        this.meter,
        signal,
      ),
    )
    if (reading.context.inputTokens !== context.inputTokens)
      throw new Error('Recovery volume changed the historical context length')
    const accepted = await this.binding.ordered.captureCurrent(() =>
      this.binding.store.acceptPrecheck({
        context: reading.context,
        history: { measurementActivityId: context.foregroundHistoryMeasurementActivityId },
        blocks: reading.blocks,
      }),
    )
    if (accepted.contextMeasurementActivityId !== context.activityId)
      throw new Error('Recovery volume changed its historical input')
    return correctedDelta(
      sampleVolumeTokens(accepted.samples[0]!),
      parseRequestControlOverrides(controlOverrides)?.tokenCorrection,
    )
  }
}

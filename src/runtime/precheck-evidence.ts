import type { ContextMeter } from '../measurement/context-meter.js'
import {
  inspectFixedContextPlan,
  validatePreparedBlockText,
} from '../measurement/fixed-context-readings.js'
import { measureDecisionEconomicEvidence } from '../measurement/decision-input-readings.js'
import type { FixedSessionSource, FixedSourceSummary } from '../source/session-source-material.js'
import { assembleFixedContextPlanInput } from '../source/session-source-assembly.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'
import type {
  ContextCapture,
  PrecheckAcceptance,
  PrecheckTargets,
} from '../storage/accounting/context-types.js'
import { evaluatePrecheckEconomics } from '../storage/maintenance/precheck-economics.js'
import type { Binding } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import type { RawCut } from '../storage/primitives.js'
import { nativeResult } from './native-result.js'
import type { RuntimeExecutionSlots } from './execution-slots.js'
import type { RuntimeCallAccounting } from './call-accounting.js'

/** Build evidence only for this original I and the real selected interval/sample identities.
 * Uses the one shared SQL/pure economics, never a second price/quality/authorization rule. */
export class RuntimePrecheckEvidence {
  constructor(
    private readonly binding: Binding<SessionStore>,
    private readonly meter: ContextMeter,
    private readonly slots: RuntimeExecutionSlots,
    private readonly accounting: RuntimeCallAccounting,
  ) {}

  /** Pure original summary knowledge. The selector proves a legal late initial summary;
   * it cannot be installed into I as if known at b_I. Preserve original raw membership and
   * keep that accepted text on the existing explicit hypothesis path. No current state is written. */
  originalKnowledge(
    capture: ContextCapture,
    selected: readonly CapturedBlock[],
  ): readonly CapturedBlock[] {
    return Object.freeze(
      selected.map((captured) => {
        const block = captured.block
        if (block.summary === null || block.summary.completionActivityId <= capture.basisActivityId)
          return captured
        if (
          block.representation !== 'raw' ||
          captured.sources.receipt !== null ||
          block.rating?.activityId !== block.summary.completionActivityId
        )
          throw new Error('Precheck borrowed a later noninitial summary/rating')
        return Object.freeze({
          ...captured,
          block: Object.freeze({ ...block, summary: null, rating: null, expiryActivityId: null }),
        })
      }),
    )
  }

  /** SQL proved C/rating parents. Match full original identity and both immutable text
   * hashes before handing an explicit late-first hypothesis to the sole pure assembler. */
  async acceptedHypotheses(
    original: FixedSessionSource,
    current: readonly CapturedBlock[],
  ): Promise<readonly FixedSourceSummary[]> {
    const byNumber = new Map(original.capture.blocks.map((item) => [item.block.blockNumber, item]))
    const selected = current.flatMap((item) => {
      const captured = byNumber.get(item.block.blockNumber)
      const block = item.block
      if (
        captured === undefined ||
        captured.block.hash !== block.hash ||
        captured.block.startTagSeq !== block.startTagSeq ||
        captured.block.endTagSeq !== block.endTagSeq ||
        captured.block.sealActivityId !== block.sealActivityId ||
        captured.block.foregroundHistoryMeasurementActivityId !==
          block.foregroundHistoryMeasurementActivityId ||
        captured.block.representation !== block.representation ||
        canonicalJson(captured.sources) !== canonicalJson(item.sources)
      )
        throw new Error('Force continuation changed an original content source')
      if (captured.block.summary !== null) {
        if (
          canonicalJson(captured.block.summary) !== canonicalJson(block.summary) ||
          canonicalJson(captured.block.rating) !== canonicalJson(block.rating)
        )
          throw new Error('Force changed an already known accepted summary/rating')
        return []
      }
      if (block.summary === null || block.rating === null) return []
      return [{ captured, summary: block.summary, rating: block.rating }]
    })
    const ids = [
      ...new Set(
        selected.flatMap((item) => [item.summary.reducedPayloadId, item.summary.minimalPayloadId]),
      ),
    ]
    const payloads =
      ids.length === 0 ? [] : await this.binding.store.readPayloads({ payloadIds: ids })
    const text = new Map(payloads.map((payload) => [payload.payloadId, payload.value]))
    return Object.freeze(
      selected.map((item) => {
        const reduced = text.get(item.summary.reducedPayloadId)
        const minimal = text.get(item.summary.minimalPayloadId)
        if (typeof reduced !== 'string' || typeof minimal !== 'string')
          throw new Error('Force late summary lost its complete immutable body')
        const prepared = Object.freeze({
          summary: item.summary,
          rating: item.rating,
          reduced,
          minimal,
        })
        validatePreparedBlockText(item.captured, prepared, original.capture.basisActivityId)
        return Object.freeze({ captured: item.captured, prepared })
      }),
    )
  }

  /** Calculate from original I outside Ordered. Capture current eligible sources/live owners
   * in one short SQL position; a later exit invalidates this comparison without reviving it. */
  async evaluate(
    original: FixedSessionSource,
    accepted: PrecheckAcceptance,
    candidates: Extract<PrecheckTargets, { purpose: 'economic' }>['candidates'],
    at: (cut: RawCut) => CallInputMaterial,
    signal: AbortSignal,
  ) {
    const { meter } = this
    const byNumber = new Map(original.capture.blocks.map((item) => [item.block.blockNumber, item]))
    const choices = candidates.map((item) => {
      const captured = byNumber.get(item.block.block.blockNumber)
      const sample = item.interval.sample
      if (
        captured === undefined ||
        captured.block.hash !== item.block.block.hash ||
        canonicalJson(captured.sources) !== canonicalJson(item.block.sources) ||
        captured.block.representation !== sample.sourceRepresentation ||
        (captured.block.summary !== null &&
          (canonicalJson(captured.block.rating) !== canonicalJson(item.block.block.rating) ||
            canonicalJson(captured.block.summary) !== canonicalJson(item.block.block.summary)))
      )
        throw new Error('Economic candidate changed its original fixed content source')
      return {
        captured,
        targetRepresentation: item.targetRepresentation,
        ...(item.distilledText === undefined ? {} : { distilledText: item.distilledText }),
      }
    })
    const hypotheses = await this.acceptedHypotheses(
      original,
      candidates.map((item) => item.block),
    )
    const input = assembleFixedContextPlanInput(original, choices, hypotheses)
    const plan = await nativeResult(inspectFixedContextPlan(input, meter, signal))
    const selected = await this.captureSources(original, accepted, candidates, plan.planTokens)
    if (selected === undefined) return undefined
    const { sources, liveReferences } = selected
    const roots = [
      ...new Set(
        sources.cache.routes
          .flatMap((route) =>
            route.alternatives.flatMap((item) =>
              item.source.kind === 'call' ? [item.source.callStartActivityId] : [],
            ),
          )
          .concat(
            sources.tier.previewSource?.reference.kind === 'call'
              ? [sources.tier.previewSource.reference.callStartActivityId]
              : [],
          ),
      ),
    ]
    let cut = original.capture.rawEnd
    for (const source of sources.inputs) if (source.rawEnd > cut) cut = source.rawEnd
    const rebuilt = await this.accounting.rebuildInputs(
      sources.inputs,
      roots,
      at(cut),
      sources.basisActivityId,
    )
    const evidence = await nativeResult(
      measureDecisionEconomicEvidence(input, plan, sources, liveReferences, rebuilt, meter, signal),
    )
    return evaluatePrecheckEconomics(sources, {
      plan,
      routes: evidence.routes,
      preview: evidence.preview,
    })
  }

  /** Actual current qualification and owner/price/source capture share one SQL action.
   * No Native, source read or model invocation is awaited at this position. */
  private captureSources(
    original: FixedSessionSource,
    accepted: PrecheckAcceptance,
    candidates: Extract<PrecheckTargets, { purpose: 'economic' }>['candidates'],
    planInputTokens: number,
  ) {
    const { binding } = this
    return binding.ordered.captureCurrent(async () => {
      const current = await binding.store.readPrecheckTargets({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        purpose: 'economic',
      })
      if (current.purpose !== 'economic')
        throw new Error('Economic source lost its current candidate domain')
      if (current.quality.baseline === null)
        throw new Error('Economic source lost its actual quality baseline')
      if (current.quality.baseline.activityId !== current.context.baselineMeasurementActivityId)
        return undefined
      const samples = new Map(
        current.candidates.map((item) => [
          item.block.block.blockNumber,
          item.interval.sample.activityId,
        ]),
      )
      if (
        candidates.some(
          (item) => samples.get(item.block.block.blockNumber) !== item.interval.sample.activityId,
        )
      )
        return undefined // Real exit/representation/protection change: no new economic authority.
      const views = this.slots.liveReferences().flatMap((owner) => {
        const view = owner.readReference()
        return view === undefined ? [] : [view]
      })
      const liveReferences = Object.freeze(
        views.map((view) =>
          Object.freeze({
            startActivityId: view.startActivityId,
            participation:
              view.participation === 'observed-pull' ? ('pulled' as const) : ('unpulled' as const),
          }),
        ),
      )
      const sources = await binding.store.capturePrecheckEconomics({
        contextMeasurementActivityId: accepted.contextMeasurementActivityId,
        schedulingRoute: {
          provider: original.controls.request.provider!,
          model: original.controls.request.model!,
        },
        targets: candidates.map((item) => ({
          blockNumber: item.block.block.blockNumber,
          measurementActivityId: item.interval.sample.activityId,
        })),
        planInputTokens,
        liveReferences,
      })
      return { sources, liveReferences }
    })
  }
}

import { isDenseArray } from '../validation.js'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { validatePreparedBlockText } from '../measurement/fixed-context-readings.js'
import type {
  BlockMeasurementMaterial,
  FixedBlockReadingsInput,
  FixedContextPlanChoice,
  FixedContextPlanInput,
  PreparedBlockText,
} from '../measurement/fixed-context-readings.js'
import type { FixedOriginalHistoryInput } from '../measurement/fixed-original-history.js'
import {
  captureMeterControls,
  createRequestControlOverrides,
  nativeRequestControls,
} from '../call/request-controls.js'
import type { FixedSessionSource, FixedSourceSummary } from './session-source-material.js'
import { readShutterProjectionSource, projectShutterContext } from './shutter-context-projection.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../storage/primitives.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'
import type { RawRef } from '../storage/core/source-types.js'

/** Compile-time read-set of the ONE existing fixed source, not a new material protocol or old
 * format adapter. Full SourceIntake material passes directly; unconsumed quality/statistics are
 * neither copied nor fabricated, and capture/surface/captured identities stay unchanged.
 * Context/plan callers select their actual metric targets, not a general fetch/search read-set.
 * Hidden surface neighbors remain legal; hidden current blocks have no rating and must use their
 * accepted summary refs through a separate cold-text reader for fetch/search, not PreparedBlockText. */
export type SessionSourceAssemblyInput = Pick<
  FixedSessionSource,
  'surface' | 'rawPrefix' | 'projectedMessages' | 'controls' | 'summaries'
> & {
  readonly capture: Pick<
    FixedSessionSource['capture'],
    | 'basisActivityId'
    | 'rawEnd'
    | 'dependsOnActivityId'
    | 'firstManagedRawBoundary'
    | 'blocks'
    | 'historyAnchor'
    | 'historyWindow'
  >
}

function dense(values: readonly unknown[]): void {
  if (!isDenseArray(values)) throw new TypeError('Fixed source arrays must be dense')
}

/** Pure source checks and invocation-local verification reuse. Public rawPrefix objects remain
 * authoritative: canonical hashes validate whole envelopes, never reconstruct render inputs.
 * The caller already owns the source IO/pin; this creates no IO, fact ID, publication or cache
 * beyond this synchronous assembly. Cost is prefix positions plus the verified references' bytes. */
function checkedPrefix(source: SessionSourceAssemblyInput): (ref: RawRef) => SessionEvent {
  const capture = source.capture
  activityBasis(capture.basisActivityId)
  rawCut(capture.rawEnd)
  rawCut(capture.firstManagedRawBoundary)
  if (capture.dependsOnActivityId === null)
    throw new Error('Fixed source requires a real processed raw dependency')
  activityId(capture.dependsOnActivityId)
  if (
    capture.dependsOnActivityId > capture.basisActivityId ||
    capture.firstManagedRawBoundary > capture.rawEnd ||
    Number(source.surface.rawEnd) !== capture.rawEnd
  )
    throw new Error('Fixed source prefix differs from its captured basis')
  dense(source.rawPrefix)
  if (source.rawPrefix.length !== capture.rawEnd)
    throw new Error('Fixed source must contain exactly its complete raw prefix')
  for (const [index, event] of source.rawPrefix.entries())
    if (event.seq !== index) throw new Error('Fixed raw prefix is missing or reorders an event')
  const verified = new Map<number, RawRef>()
  return (ref) => {
    activityId(ref.activityId)
    rawSeq(ref.seq)
    if (ref.activityId > capture.basisActivityId || ref.seq >= capture.rawEnd)
      throw new Error('Raw reference exceeds the fixed source')
    const event = source.rawPrefix[ref.seq]!
    const previous = verified.get(ref.seq)
    if (previous !== undefined) {
      if (
        previous.activityId !== ref.activityId ||
        previous.eventType !== ref.eventType ||
        previous.eventHash !== ref.eventHash
      )
        throw new Error('One raw source has conflicting accepted references')
    } else {
      if (event.type !== ref.eventType || canonicalJsonHash(event).hash !== ref.eventHash)
        throw new Error('Raw source differs from its complete accepted envelope')
      verified.set(ref.seq, ref)
    }
    return event
  }
}

/** Pure same-capture selection. Current cold summary groups are accepted at this capture's basis;
 * late initial hypotheses use the producer's separate explicit material path, not a substituted
 * current block or a future summary smuggled into this fixed source's original knowledge. */
function currentSummaries(
  source: SessionSourceAssemblyInput,
  hypotheses: readonly FixedSourceSummary[],
): ReadonlyMap<CapturedBlock, PreparedBlockText> {
  dense(source.capture.blocks)
  dense(source.summaries)
  dense(hypotheses)
  const captured = new Set(source.capture.blocks)
  const result = new Map<CapturedBlock, PreparedBlockText>()
  for (const item of source.summaries) {
    if (!captured.has(item.captured) || result.has(item.captured))
      throw new Error('Summary does not belong to one exact captured block')
    const block = item.captured.block
    if (
      block.summary === null ||
      block.rating === null ||
      block.summary.completionActivityId > source.capture.basisActivityId ||
      block.rating.activityId > source.capture.basisActivityId ||
      canonicalJson(block.summary) !== canonicalJson(item.prepared.summary) ||
      canonicalJson(block.rating) !== canonicalJson(item.prepared.rating)
    )
      throw new Error('Cold summary differs from its accepted fixed references')
    validatePreparedBlockText(item.captured, item.prepared, source.capture.basisActivityId)
    result.set(item.captured, item.prepared)
  }
  for (const item of hypotheses) {
    if (!captured.has(item.captured) || result.has(item.captured))
      throw new Error(
        'Explicit hypothesis must use one otherwise unprepared original captured block',
      )
    const block = item.captured.block
    if (block.representation !== 'raw' || block.summary !== null || block.rating !== null)
      throw new Error('Only a late first summary can supplement the original raw input')
    validatePreparedBlockText(item.captured, item.prepared, source.capture.basisActivityId)
    result.set(item.captured, item.prepared) // Pure calculation arguments only; original source remains untouched.
  }
  return result
}

/** Pure assembly of the existing domain input. Capture/surface keep their real shared identities;
 * only the actual control values are detached/frozen here, before any native resolver can run. */
function contextBase(source: SessionSourceAssemblyInput): Omit<FixedBlockReadingsInput, 'targets'> {
  if (
    projectShutterContext(source.surface, source.capture.firstManagedRawBoundary, (seq) =>
      readShutterProjectionSource(source.rawPrefix[seq]!),
    ).nodes.length === 0
  )
    throw new Error('An ordinary fixed context must not be empty')
  return Object.freeze({
    capture: source.capture,
    surface: source.surface,
    rawPrefix: source.rawPrefix,
    controls: nativeRequestControls(captureMeterControls(source.controls)),
    controlOverrides: createRequestControlOverrides(source.controls),
  })
}

/** Only explicit newly needed samples are assembled. Old candidate/sample identity is not read,
 * replaced or reallocated. Explicit accepted late-first hypotheses supplement only this
 * calculation, without revising what the original source knew. Compressed originals use the SAME prefix's public projection map;
 * absence of a map override legally falls back to the original event through deriveEventMessage.
 * Original null members and real tags remain complete source members, not guessed model cuts. */
export function assembleFixedBlockReadingsInput(
  source: SessionSourceAssemblyInput,
  targets: readonly CapturedBlock[],
  hypotheses: readonly FixedSourceSummary[] = [],
): FixedBlockReadingsInput {
  const eventFor = checkedPrefix(source)
  const summaries = currentSummaries(source, hypotheses)
  const base = contextBase(source)
  dense(targets)
  const allowed = new Set(source.capture.blocks)
  const seen = new Set<CapturedBlock>()
  const materials = targets.map((captured): BlockMeasurementMaterial => {
    if (!allowed.has(captured) || seen.has(captured))
      throw new Error('Target must be one exact block from this capture')
    seen.add(captured)
    if (captured.block.representation === 'hidden')
      throw new Error('Hidden blocks do not create new metric hypotheses')
    if (captured.sources.blockNumber !== captured.block.blockNumber)
      throw new Error('Block sources belong to another block')
    dense(captured.sources.raw)
    const raw = []
    for (const ref of captured.sources.raw) {
      const event = eventFor(ref)
      if (!isAppendSurfaceEvent(event))
        throw new Error('Cold block originals require real append sources')
      // Current raw already has its actual captured surface. Only a compressed target needs
      // independent cold original nodes; do not derive a second current-raw model projection.
      if (captured.block.representation !== 'raw')
        raw.push(
          Object.freeze({
            seq: ref.seq,
            message: deriveEventMessage(event, source.projectedMessages),
          }),
        )
    }
    if (captured.sources.receipt !== null) eventFor(captured.sources.receipt)
    const prepared = summaries.get(captured) ?? null
    if (captured.block.summary !== null && prepared === null)
      throw new Error('Accepted block summary requires its fixed cold text')
    return Object.freeze({
      captured,
      prepared,
      rawModelNodes: captured.block.representation === 'raw' ? null : Object.freeze(raw),
    })
  })
  return Object.freeze({ ...base, targets: Object.freeze(materials) })
}

/** Pure extraction of the fixed history window. It never substitutes model projection or future
 * events; the original-history producer retains its independent K1/K2/offset validation and IO. */
export function assembleFixedOriginalHistoryInput(
  source: SessionSourceAssemblyInput,
): FixedOriginalHistoryInput {
  const eventFor = checkedPrefix(source)
  dense(source.capture.historyWindow)
  return Object.freeze({
    capture: source.capture,
    events: Object.freeze(source.capture.historyWindow.map(eventFor)),
  })
}

/** Pure actual-D plan assembly. choices are the business-selected final subset; no old candidate
 * is remeasured or reselected. Complete I/plan comparison and geometry remain the existing native
 * producer's job, with empty remaining plans represented by its explicit prefix input kind. */
export function assembleFixedContextPlanInput(
  source: SessionSourceAssemblyInput,
  choices: readonly Pick<
    FixedContextPlanChoice,
    'captured' | 'targetRepresentation' | 'distilledText'
  >[],
  hypotheses: readonly FixedSourceSummary[] = [],
): FixedContextPlanInput {
  const eventFor = checkedPrefix(source)
  const summaries = currentSummaries(source, hypotheses)
  const base = contextBase(source)
  dense(choices)
  if (choices.length === 0) throw new Error('An empty downgrade set has no actual plan')
  const allowed = new Set(source.capture.blocks)
  const seen = new Set<CapturedBlock>()
  const selected = choices.map((choice) => {
    const captured = choice.captured
    if (!allowed.has(captured) || seen.has(captured))
      throw new Error('Plan choice must be one exact block from this capture')
    seen.add(captured)
    if (captured.block.representation === 'hidden')
      throw new Error('A hidden source has no further downgrade')
    if (!['reduced', 'minimal', 'distilled', 'hidden'].includes(choice.targetRepresentation))
      throw new TypeError('Invalid plan target representation')
    if (captured.sources.blockNumber !== captured.block.blockNumber)
      throw new Error('Block sources belong to another block')
    dense(captured.sources.raw)
    for (const ref of captured.sources.raw) eventFor(ref)
    if (captured.sources.receipt !== null) eventFor(captured.sources.receipt)
    const prepared = summaries.get(captured) ?? null
    if (prepared === null) throw new Error('A downgrade plan requires an accepted fixed summary')
    return Object.freeze({
      captured,
      targetRepresentation: choice.targetRepresentation,
      ...(choice.distilledText === undefined ? {} : { distilledText: choice.distilledText }),
      prepared,
    })
  })
  return Object.freeze({ ...base, choices: Object.freeze(selected) })
}

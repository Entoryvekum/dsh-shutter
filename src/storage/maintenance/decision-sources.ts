import {
  decisionTransitionError,
  minimumDecisionLevel,
  nextRepresentation,
  representationRank,
  validRecordedChoice,
} from '../../maintenance/block.js'
import type { DatabaseSync } from 'node:sqlite'
import { validateBlockSample } from '../../economics/volume.js'
import { isSuccessfulMaintenanceTermination } from '../../maintenance/maintenance-response.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readCurrentBlockProtection } from './block-protection.js'
import type { CurrentBlockProtectionReader } from './block-protection.js'
import { readBlockSample } from '../reads/reads.js'
import { readCurrentBlockSources } from '../reads/block-current-sources.js'
import {
  readCurrentQuality,
  readInputQualityBaseline,
  readMeasurementCorrectionFields,
} from '../accounting/quality-period.js'
import { readMaintenanceTaskSource } from './task-sources.js'
import { originalCallPrice } from '../accounting/prices.js'
import { DomainCommandRejected, integer, text } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut, routeId } from '../primitives.js'
import type { ActivityId, RawCut, ActivityBasis } from '../primitives.js'
import type { AcceptedQualityMeasurement } from '../accounting/context-types.js'
import type {
  BeginDecisionTask,
  DecisionTaskSource,
  DecisionLiveReference,
  ReadDecisionTaskSource,
} from './maintenance-types.js'
import { economicCount as count } from '../accounting/economic-readings.js'
import { readDistillation } from './distillation.js'
import type { EconomicInterval } from '../accounting/economic-model.js'

/** Read prior decisions once per set. Only an uninterrupted candidate sample can
 * carry a rejected choice. New geometry and prices still come from the current plan. */
export function plannedDowngrades<T extends { readonly interval: EconomicInterval }>(
  database: DatabaseSync,
  basis: number,
  candidates: readonly T[],
) {
  const remaining = new Set(candidates.map(({ interval }) => interval.sample.activityId))
  const previous = new Map<
    number,
    { target: string; distilledText?: string; distilledReduction?: number }
  >()
  let first = basis
  for (const id of remaining) first = Math.min(first, id)
  if (first < basis) {
    const rows =
      database.prepare(`SELECT target.measurementActivityId, choice.*, context.inputTokens AS sourceTokens
      FROM decision_choices AS choice
      JOIN activities AS result ON result.activityId=choice.decisionActivityId
      JOIN decision_task_targets AS target ON target.taskStartActivityId=result.resultOfActivityId
        AND target.blockNumber=choice.blockNumber
      JOIN decision_tasks AS task ON task.startActivityId=target.taskStartActivityId
      JOIN local_measurements AS context ON context.activityId=task.contextMeasurementActivityId
      WHERE choice.decisionActivityId>? AND choice.decisionActivityId<=?
        AND NOT EXISTS (SELECT 1 FROM authorized_applications AS auth
          WHERE auth.decisionActivityId=choice.decisionActivityId AND auth.blockNumber=choice.blockNumber)
      ORDER BY choice.decisionActivityId DESC`)
    for (const row of rows.iterate(first, basis)) {
      const id = activityId(integer(row.measurementActivityId))
      if (remaining.delete(id)) {
        const target = text(row.targetRepresentation)
        if (target === 'distilled') {
          const item = readDistillation(database, row)
          previous.set(id, {
            target,
            distilledText: item.text,
            distilledReduction: integer(row.sourceTokens) - item.contextTokens,
          })
        } else previous.set(id, { target })
      }
      if (remaining.size === 0) break
    }
  }
  return candidates.map((candidate) => {
    const sample = candidate.interval.sample
    const source = sample.sourceRepresentation
    if (source === 'hidden') throw new Error('Hidden block remained a visible candidate')
    const { target: targetRepresentation, ...proposal } = previous.get(sample.activityId) ?? {
      target: nextRepresentation(source),
    }
    if (
      (targetRepresentation !== 'reduced' &&
        targetRepresentation !== 'minimal' &&
        targetRepresentation !== 'distilled' &&
        targetRepresentation !== 'hidden') ||
      representationRank[targetRepresentation] >= representationRank[source] ||
      !validRecordedChoice(source, targetRepresentation, proposal.distilledText !== undefined)
    )
      throw new Error('Historical choice conflicts with its continuous candidate')
    return { ...candidate, targetRepresentation, ...proposal } as const
  })
}

/** Pure ordinary-context source proof, with scalar projections only. Controls/source bodies
 * remain in the caller's fixed I; a late accepted m retains its actual earlier input basis. */
export function readDecisionContextSource(
  database: DatabaseSync,
  id: ActivityId,
): {
  basis: number
  history: ActivityId
  context: AcceptedQualityMeasurement & { readonly kind: 'context' }
  rawEnd: RawCut
} {
  if (!database.isTransaction)
    throw new Error('Decision context source requires its consistent transaction')
  const row = database
    .prepare(
      'SELECT reading.kind,reading.inputTokens,reading.basisActivityId,' +
        'reading.dependsOnActivityId,' +
        'reading.foregroundHistoryMeasurementActivityId,' +
        'reading.baselineMeasurementActivityId,\n    actual.kind AS ' +
        'activityKind,actual.resultOfActivityId,raw.seq,raw.eventHash,' +
        'source.kind AS sourceKind,\n    history.activityId AS historyId,' +
        'history.dependsOnActivityId AS clockSourceId,clock.kind AS clockKind,' +
        'clockRaw.seq AS clockSeq,clockSource.kind AS clockSourceKind\n    FROM ' +
        'local_measurements AS reading LEFT JOIN activities AS actual ON ' +
        'actual.activityId=reading.activityId\n    LEFT JOIN raw_events AS raw ' +
        'ON raw.activityId=reading.dependsOnActivityId LEFT JOIN activities AS ' +
        'source ON source.activityId=raw.activityId\n    LEFT JOIN ' +
        'foreground_history_measurements AS history ON ' +
        'history.activityId=reading.foregroundHistoryMeasurementActivityId\n    ' +
        'LEFT JOIN activities AS clock ON clock.activityId=history.activityId ' +
        'LEFT JOIN raw_events AS clockRaw ON ' +
        'clockRaw.activityId=history.dependsOnActivityId\n    LEFT JOIN ' +
        'activities AS clockSource ON ' +
        'clockSource.activityId=clockRaw.activityId WHERE reading.activityId=?',
    )
    .get(id)
  if (row === undefined || row.kind !== 'context')
    throw new DomainCommandRejected('Decision task requires an actual ordinary context')
  if (
    row.activityKind !== 'local-measurement' ||
    row.resultOfActivityId !== null ||
    row.sourceKind !== 'raw-event' ||
    !/^[0-9a-f]{64}$/.test(text(row.eventHash))
  )
    throw new Error('Decision context lost its actual measurement/raw source')
  if (
    row.foregroundHistoryMeasurementActivityId === null ||
    row.baselineMeasurementActivityId === null
  )
    throw new DomainCommandRejected('Decision task requires an adopted ordinary context/history')
  const basis = integer(row.basisActivityId)
  const depends = integer(row.dependsOnActivityId)
  const history = activityId(integer(row.historyId))
  const last = database
    .prepare(
      'SELECT activityId FROM raw_events WHERE activityId<=? ORDER BY activityId DESC LIMIT 1',
    )
    .get(basis)
  const baseline = readInputQualityBaseline(database, activityBasis(basis))
  if (
    depends > basis ||
    basis >= id ||
    last === undefined ||
    integer(last.activityId) !== depends ||
    row.clockKind !== 'foreground-history-measurement' ||
    row.clockSourceKind !== 'raw-event' ||
    integer(row.clockSeq) > integer(row.seq) ||
    integer(row.clockSourceId) > depends ||
    history >= id ||
    baseline === null ||
    baseline.activityId !== integer(row.baselineMeasurementActivityId)
  )
    throw new Error('Decision context has contradictory fixed history/baseline sources')
  return {
    basis,
    history,
    rawEnd: rawCut(integer(row.seq) + 1),
    context: {
      activityId: id,
      kind: 'context',
      basisActivityId: activityBasis(basis),
      dependsOnActivityId: activityId(depends),
      inputTokens: integer(row.inputTokens),
      ...readMeasurementCorrectionFields(database, id),
      foregroundHistoryMeasurementActivityId: history,
      baselineMeasurementActivityId: activityId(integer(row.baselineMeasurementActivityId)),
    },
  }
}

/** A pending authorization reserves its block, without ending its waiting interval.
 * Read the outstanding set once per operation, never scan past decisions per block. */
export function pendingReplacementBlocks(database: DatabaseSync): ReadonlySet<number> {
  if (!database.isTransaction) throw new Error('Pending replacements require a consistent view')
  const blocks = new Set<number>()
  for (const row of database.prepare('SELECT blockNumber FROM pending_applications').all()) {
    const number = blockNumber(integer(row.blockNumber))
    if (blocks.has(number)) throw new Error('Block has conflicting pending replacements')
    blocks.add(number)
  }
  return blocks
}

/** An unfinished decision must still be admissible when its response arrives. */
export function assertAvailableTargets(
  database: DatabaseSync,
  targets: readonly { readonly blockNumber: number }[],
): void {
  const pending = pendingReplacementBlocks(database)
  if (targets.some((target) => pending.has(target.blockNumber)))
    throw new DomainCommandRejected('Decision target has a pending replacement')
}

/** Pure current continuity/source validation shared by initial task admission and final
 * task-source capture. It never rebuilds I, resamples a target or changes an interval/rating. */
export function readDecisionTargetSource(
  database: DatabaseSync,
  target: BeginDecisionTask['targets'][number],
  contextBasis: number,
  protection: CurrentBlockProtectionReader,
): { readonly interval: EconomicInterval; readonly hash: string } {
  if (!database.isTransaction)
    throw new Error('Decision target source requires its consistent transaction')
  const row = readCurrentBlockSources(database, target.blockNumber)
  if (row === undefined) throw new DomainCommandRejected('Decision target does not exist')
  if (
    row.sealActivityId === null ||
    row.summaryActivityId === null ||
    row.representation === 'hidden' ||
    row.expiryActivityId === null
  )
    throw new DomainCommandRejected('Decision target is not a visible prepared expired block')
  if (protection.has(target.blockNumber))
    throw new DomainCommandRejected('Decision target is currently protected')
  if (
    row.candidateMeasurementActivityId === null ||
    integer(row.candidateMeasurementActivityId) !== target.measurementActivityId
  )
    throw new DomainCommandRejected('Decision target is not the selected current continuous sample')
  const selected = database
    .prepare(
      'SELECT sample.*,context.basisActivityId,context.kind AS contextKind,' +
        'context.dependsOnActivityId AS dependencyId,actual.kind AS ' +
        'activityKind,parent.kind AS contextParent,\n    dependency.kind AS ' +
        'dependencyKind,raw.activityId AS rawSourceId,call.endActivityId AS ' +
        'planEndId,context.decisionTaskStartActivityId AS planTask,' +
        'call.taskStartActivityId AS callTask,\n    ' +
        'interval.measurementActivityId AS intervalId,interval.exitActivityId ' +
        'FROM block_measurements AS sample LEFT JOIN activities AS actual ON ' +
        'actual.activityId=sample.activityId\n    LEFT JOIN local_measurements ' +
        'AS context ON context.activityId=sample.contextMeasurementActivityId ' +
        'LEFT JOIN activities AS parent ON ' +
        'parent.activityId=context.activityId\n    LEFT JOIN activities AS ' +
        'dependency ON dependency.activityId=context.dependsOnActivityId LEFT ' +
        'JOIN raw_events AS raw ON raw.activityId=context.dependsOnActivityId\n ' +
        '   LEFT JOIN maintenance_calls AS call ON ' +
        'call.endActivityId=context.dependsOnActivityId\n    LEFT JOIN ' +
        'economic_intervals AS interval ON ' +
        'interval.measurementActivityId=sample.activityId WHERE ' +
        'sample.activityId=?',
    )
    .get(target.measurementActivityId)
  if (
    selected === undefined ||
    selected.activityKind !== 'block-measurement' ||
    selected.contextParent !== 'local-measurement' ||
    !['context', 'plan', 'after'].includes(String(selected.contextKind)) ||
    selected.intervalId === null ||
    integer(selected.intervalId) !== target.measurementActivityId ||
    selected.exitActivityId !== null ||
    integer(selected.blockNumber) !== target.blockNumber
  )
    throw new Error('Current decision sample lost its actual open interval/context source')
  const sample = readBlockSample(database, selected)
  validateBlockSample(sample)
  if (
    selected.contextKind === 'plan'
      ? selected.dependencyKind !== 'maintenance-call-end' ||
        selected.planEndId === null ||
        selected.planTask === null ||
        selected.callTask !== selected.planTask
      : selected.dependencyKind !== 'raw-event' ||
        selected.rawSourceId === null ||
        integer(selected.dependencyId) > sample.basisActivityId
  )
    throw new Error('Decision sample lost its actual context dependency')
  if (sample.basisActivityId > contextBasis)
    throw new DomainCommandRejected('Decision sample has a future theoretical basis')
  if (
    sample.ratingActivityId === null ||
    BigInt(sample.ratingActivityId) !== row.currentRatingActivityId
  )
    throw new Error('Current decision sample changed its original rating')
  if (sample.sourceRepresentation !== row.representation)
    throw new Error('Current decision sample changed its original representation/preparation')
  if (sample.ratingActivityId > sample.basisActivityId && row.ratingKind !== 'summary-batch-end')
    throw new Error('Decision sample borrowed a future renewal/receipt rating')
  return { interval: { sample, exitActivityId: null }, hash: text(row.hash) }
}

function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys
  )
    throw new TypeError('Invalid exact decision source input')
}
/** Pure complete choice ingress. Sorting normalizes the explicit target set, not the model's
 * actual input/source order. No choices, plan or authorization are accepted by this check. */
export function prepareDecisionTaskSource(
  original: ReadDecisionTaskSource,
): ReadDecisionTaskSource {
  const input = JSON.parse(canonicalJson(original)) as ReadDecisionTaskSource
  exact(input, 'callEndActivityId,choices,taskStartActivityId')
  activityId(input.taskStartActivityId)
  activityId(input.callEndActivityId)
  if (!Array.isArray(input.choices) || input.choices.length === 0)
    throw new TypeError('Decision source requires a complete nonempty choice set')
  const seen = new Set<number>()
  for (const choice of input.choices) {
    const item = choice.distillation
    exact(
      choice,
      item === undefined
        ? 'blockNumber,hash,retentionLevel,targetRepresentation'
        : 'blockNumber,distillation,hash,retentionLevel,targetRepresentation',
    )
    if (item !== undefined) {
      exact(item, 'contextTokens,hiddenTokens,text')
      if (
        choice.targetRepresentation !== 'distilled' ||
        typeof item.text !== 'string' ||
        !item.text.trim() ||
        !item.text.isWellFormed()
      )
        throw new TypeError('Invalid distillation')
      count(item.contextTokens)
      count(item.hiddenTokens)
    }
    blockNumber(choice.blockNumber)
    if (seen.has(choice.blockNumber)) throw new TypeError('Decision choices repeat a target')
    seen.add(choice.blockNumber)
    if (
      typeof choice.hash !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(choice.hash) ||
      Buffer.from(choice.hash, 'base64url').toString('base64url') !== choice.hash
    )
      throw new TypeError('Decision choice requires the complete canonical block hash')
    if (choice.targetRepresentation === 'hidden') {
      if (choice.retentionLevel !== null) throw new TypeError('Hidden choices cannot have a rating')
    } else if (
      !['raw', 'reduced', 'minimal', 'distilled'].includes(choice.targetRepresentation) ||
      typeof choice.retentionLevel !== 'number' ||
      !Number.isInteger(choice.retentionLevel) ||
      choice.retentionLevel < 1 ||
      choice.retentionLevel > 4
    )
      throw new TypeError('Visible decision choices require L1..L4')
  }
  return {
    ...input,
    choices: [...input.choices].sort((left, right) => left.blockNumber - right.blockNumber),
  }
}

/** Pure promised successful call-end proof. A normal capacity terminal may carry valid full
 * choices. Cancel/error/missing termination cannot be promoted by an endKind='complete' row. */
export function validateDecisionCallEnd(
  database: DatabaseSync,
  task: ActivityId,
  end: ActivityId,
): void {
  const row = database
    .prepare(
      'SELECT call.startActivityId,call.taskStartActivityId,call.endKind,' +
        'call.endPullObserved,\n      actual.kind,actual.resultOfActivityId,' +
        'start.kind AS startKind,response.endActivityId AS responseId,\n      ' +
        "json_extract(response.streamOutcomeJson,'$.finish.kind') AS finishKind," +
        "json_type(response.streamOutcomeJson,'$.error') AS errorType," +
        'EXISTS(SELECT 1 FROM json_each(response.streamOutcomeJson) ' +
        "WHERE key NOT IN ('finish','usage','error')) AS unexpectedOutcomeFields\n FROM " +
        'maintenance_calls AS call LEFT JOIN activities AS actual ON ' +
        'actual.activityId=call.endActivityId\n    LEFT JOIN activities AS ' +
        'start ON start.activityId=call.startActivityId LEFT JOIN ' +
        'maintenance_responses AS response ON ' +
        'response.endActivityId=call.endActivityId\n    WHERE ' +
        'call.endActivityId=?',
    )
    .get(end)
  if (row === undefined)
    throw new DomainCommandRejected('Decision source has no actual maintenance end')
  if (
    row.kind !== 'maintenance-call-end' ||
    row.startKind !== 'maintenance-call-start' ||
    row.resultOfActivityId !== row.startActivityId ||
    row.responseId === null ||
    integer(row.startActivityId) >= end
  )
    throw new Error('Decision response lost its actual start/end source')
  if (integer(row.taskStartActivityId) !== task)
    throw new DomainCommandRejected('Decision response belongs to another task')
  if (row.unexpectedOutcomeFields !== 0n)
    throw new Error('Decision response has unsupported outcome fields')
  if (
    !isSuccessfulMaintenanceTermination(
      text(row.endKind),
      row.endPullObserved === 0n,
      row.finishKind === null ? null : text(row.finishKind),
      row.errorType !== null && row.errorType !== 'null',
    )
  )
    throw new DomainCommandRejected(
      'Failed or unterminated decision output cannot supply a new complete choice set',
    )
}

/** Pure unfinished-task source for a NEW final acceptance only. Completion replay is owned
 * by the writer BEFORE calling this reader; it must never rejudge old facts through current
 * candidates, prices, quality or later usage. The caller owns the outer short transaction. */
export function readDecisionTaskSource(
  database: DatabaseSync,
  original: ReadDecisionTaskSource,
): DecisionTaskSource {
  if (!database.isTransaction)
    throw new Error('Decision task source requires its outer consistent transaction')
  const input = prepareDecisionTaskSource(original)
  const source = readMaintenanceTaskSource(database, input.taskStartActivityId)
  if (source.purpose !== 'decision')
    throw new DomainCommandRejected('Requested task is not a decision task')
  if (source.endActivityId !== null)
    throw new DomainCommandRejected('Decision task is already complete')
  validateDecisionCallEnd(database, input.taskStartActivityId, input.callEndActivityId)
  const task = database
    .prepare(
      'SELECT task.schedulingRouteId,task.force,' +
        'task.foregroundHistoryMeasurementActivityId,route.provider,' +
        'route.model\n    FROM decision_tasks AS task LEFT JOIN routes AS route ' +
        'ON route.routeId=task.schedulingRouteId WHERE task.startActivityId=?',
    )
    .get(input.taskStartActivityId)!
  if (task.provider === null || task.model === null || (task.force !== 0n && task.force !== 1n))
    throw new Error('Decision task lost its actual scheduling route/intent')
  const root = database
    .prepare(
      'SELECT metadata.sessionId,enrollment.activityId,actual.kind FROM ' +
        'session_metadata AS metadata\n    CROSS JOIN enrollments AS enrollment ' +
        'LEFT JOIN activities AS actual ON ' +
        'actual.activityId=enrollment.activityId LIMIT 2',
    )
    .all()
  if (root.length !== 1 || root[0]!.kind !== 'enrollment' || text(root[0]!.sessionId).length === 0)
    throw new Error('Decision task lost its genuine managed session root')
  let fixed: ReturnType<typeof readDecisionContextSource>
  try {
    fixed = readDecisionContextSource(database, source.contextMeasurementActivityId)
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Decision task lost its promised adopted ordinary context', { cause })
    throw cause
  }
  if (
    fixed.basis !== source.basisActivityId ||
    fixed.rawEnd !== source.rawEnd ||
    BigInt(fixed.history) !== task.foregroundHistoryMeasurementActivityId
  )
    throw new Error('Decision task changed its fixed content/history source')
  const quality = readCurrentQuality(database)
  if (
    quality.current === null ||
    quality.baseline === null ||
    quality.baseline.activityId !== fixed.context.baselineMeasurementActivityId
  )
    throw new Error('Decision task crossed its actual quality baseline period')
  const targets = readDecisionCompletionTargets(database, input, fixed)
  return {
    taskStartActivityId: input.taskStartActivityId,
    contextMeasurementActivityId: source.contextMeasurementActivityId,
    foregroundHistoryMeasurementActivityId: fixed.history,
    schedulingRouteId: routeId(integer(task.schedulingRouteId)),
    force: task.force === 1n,
    sessionId: text(root[0]!.sessionId),
    enrollmentActivityId: activityId(integer(root[0]!.activityId)),
    schedulingRoute: { provider: text(task.provider), model: text(task.model) },
    context: fixed.context,
    rawEnd: fixed.rawEnd,
    callEndActivityId: input.callEndActivityId,
    targets,
    quality: {
      current: fixed.context,
      baseline: quality.baseline,
      firstExhaustion: quality.firstExhaustion,
    },
  }
}

/** Pure fixed-target eligibility in the same new-acceptance transaction. Quality has
 * already been checked; choices/protection keep their original query and error order. */
function readDecisionCompletionTargets(
  database: DatabaseSync,
  input: ReadDecisionTaskSource,
  fixed: ReturnType<typeof readDecisionContextSource>,
): DecisionTaskSource['targets'] {
  const selected = database
    .prepare(
      'SELECT target.blockNumber,target.measurementActivityId,block.number ' +
        'AS actualBlock,sample.activityId AS actualSample FROM ' +
        'decision_task_targets AS target\n    LEFT JOIN blocks AS block ON ' +
        'block.number=target.blockNumber LEFT JOIN block_measurements AS ' +
        'sample ON sample.activityId=target.measurementActivityId AND ' +
        'sample.blockNumber=target.blockNumber\n    WHERE ' +
        'target.taskStartActivityId=? ORDER BY target.blockNumber',
    )
    .all(input.taskStartActivityId)
  if (
    selected.length === 0 ||
    selected.some((target) => target.actualBlock === null || target.actualSample === null)
  )
    throw new Error('Decision task lost its immutable target/sample list')
  if (
    selected.length !== input.choices.length ||
    selected.some(
      (target, index) => integer(target.blockNumber) !== input.choices[index]!.blockNumber,
    )
  )
    throw new DomainCommandRejected('Decision choices must cover every fixed target exactly once')
  assertAvailableTargets(database, input.choices)
  const protection = readCurrentBlockProtection(database)
  return selected.map((target, index) => {
    const original = {
      blockNumber: blockNumber(integer(target.blockNumber)),
      measurementActivityId: activityId(integer(target.measurementActivityId)),
    }
    const choice = input.choices[index]!
    const accepted = readDecisionTargetSource(database, original, fixed.basis, protection)
    if (choice.hash !== accepted.hash)
      throw new DomainCommandRejected(
        'Decision choice does not match its original complete block identity',
      )
    const issue = decisionTransitionError(
      accepted.interval.sample.sourceRepresentation,
      choice.targetRepresentation,
    )
    if (issue) throw new DomainCommandRejected(issue)
    if (
      (choice.distillation !== undefined) !==
      (accepted.interval.sample.sourceRepresentation === 'minimal' &&
        choice.targetRepresentation === 'distilled')
    )
      throw new DomainCommandRejected('Only minimal to distilled requires a new measured text')
    if (
      choice.distillation &&
      accepted.interval.sample.contextMeasurementActivityId === fixed.context.activityId &&
      choice.distillation.hiddenTokens !== accepted.interval.sample.hiddenContextTokens
    )
      throw new DomainCommandRejected('Distillation changed its same-context hidden measurement')
    // Only new choices use the current minima. Replaying a completed task reads its original ratings.
    if (
      choice.targetRepresentation !== 'hidden' &&
      choice.retentionLevel < minimumDecisionLevel[choice.targetRepresentation]
    )
      throw new DomainCommandRejected(
        `Decision rating below the minimum for ${choice.targetRepresentation}`,
      )
    return { choice, interval: accepted.interval }
  })
}

/** Pure detached bounded Owner proof. IDs alone do not prove participation; the caller must
 * synchronously obtain these values from its real execution owners before this SQL check. */
export function prepareDecisionLiveReferences(
  original: readonly DecisionLiveReference[],
): readonly DecisionLiveReference[] {
  const input = JSON.parse(canonicalJson(original)) as readonly DecisionLiveReference[]
  if (!Array.isArray(input) || input.length > 2)
    throw new TypeError('Decision live references must name at most two actual owners')
  const seen = new Set<number>()
  for (const reference of input) {
    exact(reference, 'participation,startActivityId')
    activityId(reference.startActivityId)
    if (seen.has(reference.startActivityId))
      throw new TypeError('Decision live references repeat an owner')
    seen.add(reference.startActivityId)
    if (reference.participation !== 'pulled' && reference.participation !== 'unpulled')
      throw new TypeError('Invalid actual owner participation proof')
  }
  return input
}
/** Pure source/consistency validation. Persisted end participation is authoritative; these
 * transient proofs neither overwrite it nor turn an unknown historical end into observed. */
export function validateDecisionLiveReferences(
  database: DatabaseSync,
  original: readonly DecisionLiveReference[],
  basis: ActivityBasis,
): void {
  if (!database.isTransaction)
    throw new Error('Decision live reference check requires its outer consistent transaction')
  activityBasis(basis)
  for (const proof of prepareDecisionLiveReferences(original)) {
    const rows = database
      .prepare(
        'SELECT routeId,endActivityId,endKind,endPullObserved,' +
          "'foreground-request-start' AS expectedKind FROM foreground_requests " +
          'WHERE startActivityId=?\n      UNION ALL SELECT routeId,endActivityId,' +
          "endKind,endPullObserved,'maintenance-call-start' AS expectedKind FROM " +
          'maintenance_calls WHERE startActivityId=?',
      )
      .all(proof.startActivityId, proof.startActivityId)
    if (rows.length === 0 || proof.startActivityId > basis)
      throw new DomainCommandRejected(
        'Decision owner reference has no accepted call in this economic view',
      )
    const actual = database
      .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
      .get(proof.startActivityId)
    const row = rows[0]!
    if (
      rows.length !== 1 ||
      actual === undefined ||
      actual.kind !== row.expectedKind ||
      actual.resultOfActivityId !== null
    )
      throw new Error('Decision owner reference lost its unique actual start')
    if (
      database
        .prepare('SELECT 1 FROM call_cache_inputs WHERE callStartActivityId=?')
        .get(proof.startActivityId) === undefined
    )
      throw new Error('Decision owner reference lost its actual pre-pull evidence')
    const price = originalCallPrice(database, proof.startActivityId)
    if (price.routeId !== integer(row.routeId))
      throw new Error('Decision owner reference changed its original route/price')
    if (row.endActivityId !== null) {
      const end = activityId(integer(row.endActivityId))
      const parent = database
        .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
        .get(end)
      if (parent?.resultOfActivityId !== BigInt(proof.startActivityId))
        throw new Error('Decision owner reference lost its actual end association')
      if (
        row.expectedKind === 'maintenance-call-start'
          ? parent.kind !== 'maintenance-call-end' ||
            !['complete', 'error', 'cancelled'].includes(String(row.endKind)) ||
            database
              .prepare('SELECT 1 FROM maintenance_responses WHERE endActivityId=?')
              .get(end) === undefined
          : row.endKind === 'abandoned'
            ? parent.kind !== 'foreground-request-end'
            : row.endKind !== 'committed' ||
              parent.kind !== 'raw-event' ||
              database
                .prepare(
                  'SELECT 1 FROM raw_events WHERE activityId=? AND eventType IN ' +
                    "('assistant/message','assistant/attempt')",
                )
                .get(end) === undefined
      )
        throw new Error('Decision owner reference lost its actual terminal source')
      if (
        end > basis ||
        row.endPullObserved === null ||
        (row.endPullObserved === 1n) !== (proof.participation === 'pulled')
      )
        throw new DomainCommandRejected(
          'Transient owner proof cannot override an accepted end result',
        )
    } else if (row.endPullObserved !== null || row.endKind !== null)
      throw new Error('Decision owner reference has participation without a real end')
  }
}

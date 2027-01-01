import { validRecordedChoice } from '../../maintenance/block.js'
import { readDistillation } from './distillation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { validateBlockSample } from '../../economics/volume.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readDecisionContextSource, validateDecisionCallEnd } from './decision-sources.js'
import {
  exactEconomicFields as exact,
  economicCount as count,
  economicDigest as digest,
} from '../accounting/economic-readings.js'
import { readOriginalCallPriceSource } from '../accounting/prices.js'
import { readBlockSample } from '../reads/reads.js'
import { activityId, blockNumber, routeId } from '../primitives.js'
import { DomainCommandRejected, amount, integer, nullableText, text } from '../core/sql-domain.js'
import type { ActivityId } from '../primitives.js'
import type { CacheAlternative } from '../accounting/economic-model.js'
import type { CompleteDecision, DecisionCompletion } from './maintenance-types.js'

type Row = Record<string, SQLOutputValue>

/** Borrowed immutable facts of this caller's existing transaction; no new ownership,
 * completion state, current projection or retained replay cache is represented here. */
interface DecisionReplay {
  readonly database: DatabaseSync
  readonly input: CompleteDecision
  readonly task: Row
  readonly id: ActivityId
  readonly saved: Row
  readonly context: ReturnType<typeof readDecisionContextSource>['context']
}

function same(actual: unknown, expected: unknown, message: string): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) throw new DomainCommandRejected(message)
}

/** Pure original-source replay checks, deliberately independent of current blocks, waiting,
 * current quality/prices, mutable pending and legally discarded cache-reference calls. */
export function replayStoredDecision(
  database: DatabaseSync,
  input: CompleteDecision,
  task: Row,
  modelRule: string,
): DecisionCompletion {
  const { id, saved } = readCompletion(database, input, task, modelRule)
  const context = readOriginalContext(database, input, task)
  const source: DecisionReplay = { database, input, task, id, saved, context }
  const D = readOriginalChoices(source)
  const planId =
    saved.netMeasurementActivityId === null
      ? null
      : activityId(integer(saved.netMeasurementActivityId))
  if (D.size === 0) validateAllRenewal(source, planId)
  else validateDowngrade(source, planId, D)
  const authorized = database
    .prepare(
      'SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber',
    )
    .all(id)
    .map((row) => blockNumber(integer(row.blockNumber)))
  if (
    authorized.some((number) => !D.has(number)) ||
    (authorized.length !== 0 && authorized.length !== D.size)
  )
    throw new Error('Completed authorization is not the permanent original complete D')
  return {
    decisionActivityId: id,
    planMeasurementActivityId: planId,
    authorizedBlockNumbers: authorized,
  }
}

function readCompletion(
  database: DatabaseSync,
  input: CompleteDecision,
  task: Row,
  modelRule: string,
) {
  const id = activityId(integer(task.endActivityId))
  const actual = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(id)
  const saved = database.prepare('SELECT * FROM decisions WHERE activityId=?').get(id)
  if (
    saved === undefined ||
    actual?.kind !== 'decision' ||
    actual.resultOfActivityId !== BigInt(input.taskStartActivityId) ||
    id <= input.taskStartActivityId
  )
    throw new Error('Completed decision lost its genuine task/end fact')
  for (const [statusColumn, valueColumn] of [
    ['HStatus', 'Hkv'],
    ['qualityStatus', 'Hquality'],
    ['JStatus', 'J'],
    ['BStatus', 'Bnow'],
    ['KStatus', 'Kcache'],
  ] as const) {
    const status = text(saved[statusColumn])
    const value = saved[valueColumn]
    if (
      !['known', 'approximate', 'unknown', 'not-applicable', 'omitted-positive'].includes(status) ||
      (status === 'known' || status === 'approximate') !== (value !== null)
    )
      throw new Error('Completed decision lost its original amount/status facts')
    if (value !== null && amount(value) < 0 && valueColumn === 'Kcache')
      throw new Error('Completed decision has invalid original setup currency')
  }
  if (saved.modelRule !== modelRule)
    throw new Error('Completed decision has an unsupported model rule')
  const key = JSON.parse(text(saved.decisionKey)) as unknown
  if (
    !Array.isArray(key) ||
    key.length !== 2 ||
    typeof key[0] !== 'string' ||
    key[0].length === 0 ||
    key[1] !== input.taskStartActivityId ||
    canonicalJson(key) !== saved.decisionKey
  )
    throw new Error('Completed decision lost its canonical original owner/key')
  return { id, saved }
}

function readOriginalContext(database: DatabaseSync, input: CompleteDecision, task: Row) {
  let fixed: ReturnType<typeof readDecisionContextSource>
  try {
    fixed = readDecisionContextSource(
      database,
      activityId(integer(task.contextMeasurementActivityId)),
    )
  } catch (cause) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Completed decision lost original I/history/baseline', { cause })
    throw cause
  }
  const context = fixed.context
  if (
    context.activityId >= input.taskStartActivityId ||
    BigInt(fixed.history) !== task.foregroundHistoryMeasurementActivityId
  )
    throw new Error('Completed decision changed its original context/history')
  return context
}

function readReplayTargets(
  database: DatabaseSync,
  id: ActivityId,
  taskStartActivityId: ActivityId,
) {
  return database
    .prepare(
      'SELECT target.blockNumber AS targetNumber,target.measurementActivityId,block.hash,sample.*,context.basisActivityId,' +
        `context.kind AS sampleContextKind,actual.kind AS sampleKind,parent.kind AS contextKind,
    dependency.kind AS dependencyKind,raw.activityId AS rawId,context.dependsOnActivityId,` +
        `context.decisionTaskStartActivityId AS planTask,call.endActivityId AS planEnd,call.taskStartActivityId AS callTask,
    original.measurementActivityId AS intervalId,choice.targetRepresentation,choice.retentionLevel,choice.distilledPayloadId,choice.distilledContextTokens,choice.distilledHiddenTokens` +
        ` FROM decision_task_targets AS target LEFT JOIN blocks AS block ON block.number=target.blockNumber
    LEFT JOIN block_measurements AS sample ON sample.activityId=target.measurementActivityId` +
        ` AND sample.blockNumber=target.blockNumber LEFT JOIN activities AS actual ON actual.activityId=sample.activityId
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId ` +
        `LEFT JOIN activities AS parent ON parent.activityId=context.activityId
    LEFT JOIN activities AS dependency ON dependency.activityId=context.dependsOnActivityId ` +
        'LEFT JOIN raw_events AS raw ON raw.activityId=context.dependsOnActivityId ' +
        `LEFT JOIN maintenance_calls AS call ON call.endActivityId=context.dependsOnActivityId
    LEFT JOIN economic_intervals AS original ON original.measurementActivityId=sample.activityId ` +
        `LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=? AND choice.blockNumber=target.blockNumber
    WHERE target.taskStartActivityId=? ORDER BY target.blockNumber`,
    )
    .all(id, taskStartActivityId)
}

function readOriginalChoices(source: DecisionReplay): ReadonlySet<number> {
  const { database, input, id } = source
  const rows = readReplayTargets(database, id, input.taskStartActivityId)
  if (rows.length === 0) throw new Error('Completed decision lost its complete fixed target list')
  if (rows.length !== input.choices.length)
    throw new DomainCommandRejected('Conflicting completed decision target set')
  const storedChoices = database
    .prepare(
      'SELECT blockNumber FROM decision_choices WHERE decisionActivityId=? ORDER BY blockNumber',
    )
    .all(id)
    .map((row) => integer(row.blockNumber))
  if (canonicalJson(storedChoices) !== canonicalJson(rows.map((row) => integer(row.targetNumber))))
    throw new Error('Completed decision lost exact choice/target correspondence')
  const D = new Set<number>()
  for (const [index, row] of rows.entries()) {
    const choice = input.choices[index]!
    if (validateOriginalChoice(source, row, choice)) D.add(choice.blockNumber)
  }
  return D
}

function validateOriginalChoice(
  source: DecisionReplay,
  row: Row,
  choice: CompleteDecision['choices'][number],
): boolean {
  const { database, input, task, id, context } = source
  if (
    row.sampleKind !== 'block-measurement' ||
    row.contextKind !== 'local-measurement' ||
    !['context', 'plan', 'after'].includes(String(row.sampleContextKind)) ||
    row.intervalId !== row.measurementActivityId ||
    row.hash === null ||
    row.targetRepresentation === null
  )
    throw new Error('Completed decision lost original target/sample/choice')
  const sample = readBlockSample(database, row)
  validateBlockSample(sample)
  if (
    sample.activityId >= input.taskStartActivityId ||
    sample.basisActivityId > context.basisActivityId ||
    (row.sampleContextKind === 'plan'
      ? row.dependencyKind !== 'maintenance-call-end' ||
        row.planEnd === null ||
        row.planTask === null ||
        row.callTask !== row.planTask
      : row.dependencyKind !== 'raw-event' ||
        row.rawId === null ||
        integer(row.dependsOnActivityId) > sample.basisActivityId)
  )
    throw new Error('Completed target lost its original sample input source/order')
  if (
    !validRecordedChoice(
      sample.sourceRepresentation,
      text(row.targetRepresentation),
      row.distilledPayloadId !== null,
    )
  )
    throw new Error('Completed choice illegally restores a more detailed original representation')
  same(
    {
      blockNumber: integer(row.targetNumber),
      hash: text(row.hash),
      targetRepresentation: text(row.targetRepresentation),
      ...(row.distilledPayloadId === null ? {} : { distillation: readDistillation(database, row) }),
      retentionLevel: row.retentionLevel === null ? null : integer(row.retentionLevel),
    },
    choice,
    'Conflicting completed decision choices',
  )
  if (choice.targetRepresentation === sample.sourceRepresentation) {
    const rating = database
      .prepare(
        'SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=? AND blockNumber=?',
      )
      .get(id, choice.blockNumber)
    if (
      rating === undefined ||
      rating.foregroundHistoryMeasurementActivityId !==
        task.foregroundHistoryMeasurementActivityId ||
      integer(rating.retentionLevel) !== choice.retentionLevel
    )
      throw new Error('Completed renewal lost its original rating/history')
  }
  return choice.targetRepresentation !== sample.sourceRepresentation
}

function validateAllRenewal(source: DecisionReplay, planId: ActivityId | null): void {
  const { database, input, saved, id } = source
  if (input.plan !== null || input.economics !== null)
    throw new DomainCommandRejected('All-renewal replay cannot add economics')
  if (
    planId !== null ||
    saved.beforeMeasurementActivityId !== null ||
    saved.beforeAdoptionActivityId !== null ||
    ['HStatus', 'qualityStatus', 'JStatus', 'BStatus', 'KStatus'].some(
      (column) => saved[column] !== 'not-applicable',
    )
  )
    throw new Error('All-renewal completion invented economic facts')
  for (const table of [
    'decision_cache_evidence',
    'decision_tier_terms',
    'decision_uncached_targets',
  ])
    if (
      database.prepare(`SELECT 1 FROM ${table} WHERE decisionActivityId=? LIMIT 1`).get(id) !==
      undefined
    )
      throw new Error('All-renewal completion invented adopted economic evidence')
  if (input.callEndActivityId >= id)
    throw new DomainCommandRejected('All-renewal source must precede its accepted decision')
  validateDecisionCallEnd(database, input.taskStartActivityId, input.callEndActivityId)
}

function validateDowngrade(
  source: DecisionReplay,
  planId: ActivityId | null,
  D: ReadonlySet<number>,
): void {
  const { database, input, context, id } = source
  if (input.plan === null || input.economics === null)
    throw new DomainCommandRejected('Completed downgrade needs its original plan/vector')
  if (planId === null) throw new Error('Completed downgrade lost its original plan')
  const plan = database
    .prepare(
      'SELECT reading.*,actual.kind AS actualKind FROM local_measurements AS reading ' +
        'LEFT JOIN activities AS actual ON actual.activityId=reading.activityId WHERE reading.activityId=?',
    )
    .get(planId)
  if (
    plan === undefined ||
    plan.actualKind !== 'local-measurement' ||
    plan.kind !== 'plan' ||
    plan.decisionTaskStartActivityId !== BigInt(input.taskStartActivityId) ||
    plan.basisActivityId !== BigInt(context.basisActivityId) ||
    planId >= id ||
    planId <= integer(plan.dependsOnActivityId) ||
    plan.foregroundHistoryMeasurementActivityId !== null ||
    plan.baselineMeasurementActivityId !== null ||
    plan.controlOverridesJson !== null
  )
    throw new Error('Completed plan lost its actual original task/call/basis')
  try {
    validateDecisionCallEnd(
      database,
      input.taskStartActivityId,
      activityId(integer(plan.dependsOnActivityId)),
    )
  } catch (cause) {
    // This FK was accepted with the immutable completion. Its disappearance/failed source
    // is damage, whereas a different caller-supplied replay end is a rejected conflict.
    if (cause instanceof DomainCommandRejected)
      throw new Error('Completed plan lost its successful original response', { cause })
    throw cause
  }
  if (plan.dependsOnActivityId !== BigInt(input.callEndActivityId))
    throw new DomainCommandRejected('Conflicting completed decision call source')
  if (
    input.plan.inputTokens !== context.inputTokens ||
    input.plan.planTokens !== integer(plan.inputTokens)
  )
    throw new DomainCommandRejected('Conflicting completed plan lengths')
  validateCacheRoutes(source)
  validateCoverage(source, D)
  validateTerms(source)
}

function validateCacheRoutes(source: DecisionReplay): void {
  const { database, input, context, id } = source
  const routes = database
    .prepare('SELECT * FROM decision_cache_evidence WHERE decisionActivityId=? ORDER BY routeId')
    .all(id)
  const supplied = new Map(input.economics!.routes.map((route) => [route.routeId, route]))
  if (routes.length === 0 || supplied.size !== routes.length)
    throw new DomainCommandRejected('Conflicting completed cache route set')
  for (const row of routes) {
    const native = supplied.get(routeId(integer(row.routeId)))
    if (native === undefined || integer(row.rewritePosition) !== input.plan!.rewritePosition)
      throw new DomainCommandRejected('Conflicting completed cache position/route')
    if (!['none', 'observed', 'uncertain'].includes(text(row.referenceStatus)))
      throw new Error('Completed route lost its reference qualification')
    const alternatives = readCacheAlternatives(row, context.inputTokens)
    same(
      native.comparisons.map((comparison) => [
        comparison.referenceInputHash,
        comparison.sharedPrefixTokens,
      ]),
      alternatives.map((alternative) => [
        alternative.referenceInputHash,
        alternative.sharedPrefixTokens,
      ]),
      'Conflicting completed ordered comparison vector',
    )
  }
}

function readCacheAlternatives(row: Row, inputTokens: number): readonly CacheAlternative[] {
  const alternatives: readonly CacheAlternative[] =
    row.referenceStatus === 'uncertain'
      ? (JSON.parse(text(row.referenceAlternativesJson)) as CacheAlternative[])
      : [
          {
            qualification: row.referenceStatus === 'none' ? 'none' : 'observed',
            referenceInputHash: nullableText(row.referenceInputHash),
            sharedPrefixTokens:
              row.sharedPrefixTokens === null ? null : integer(row.sharedPrefixTokens),
          },
        ]
  if (
    row.referenceStatus === 'uncertain' &&
    (!Array.isArray(alternatives) ||
      alternatives.length < 2 ||
      canonicalJson(alternatives) !== row.referenceAlternativesJson)
  )
    throw new Error('Completed uncertain route lost its canonical complete alternative vector')
  for (const [index, alternative] of alternatives.entries()) {
    exact(alternative, 'qualification,referenceInputHash,sharedPrefixTokens')
    if (
      index === 0
        ? !['none', 'observed'].includes(alternative.qualification)
        : alternative.qualification !== 'uncertain'
    )
      throw new Error('Completed route lost its original ordered qualification vector')
    if (alternative.qualification === 'none') {
      if (alternative.referenceInputHash !== null || alternative.sharedPrefixTokens !== 0)
        throw new Error('Completed no-reference branch lost its proved zero')
    } else if (alternative.sharedPrefixTokens === null) {
      if (alternative.qualification === 'observed' || alternative.referenceInputHash !== null)
        throw new Error('Completed route lost a promised comparison')
    } else {
      count(alternative.sharedPrefixTokens)
      digest(alternative.referenceInputHash!)
      if (alternative.sharedPrefixTokens > inputTokens)
        throw new Error('Completed route comparison escapes its original complete I')
    }
  }
  return alternatives
}

function validateCoverage(source: DecisionReplay, D: ReadonlySet<number>): void {
  const { database, input, id } = source
  const coverage = new Map(input.plan!.coverage.map((block) => [block.id, block]))
  const ranges = database
    .prepare(
      'SELECT blockNumber,rangeStart,rangeEnd FROM decision_uncached_targets WHERE decisionActivityId=? ORDER BY blockNumber',
    )
    .all(id)
  if (ranges.length !== D.size || coverage.size !== D.size)
    throw new DomainCommandRejected('Conflicting completed D coverage')
  for (const range of ranges) {
    const number = integer(range.blockNumber)
    const supplied = coverage.get(String(number))
    if (
      !D.has(number) ||
      supplied === undefined ||
      supplied.start !== integer(range.rangeStart) ||
      supplied.end !== integer(range.rangeEnd)
    )
      throw new DomainCommandRejected('Conflicting completed coverage span')
  }
}

function validateTerms(source: DecisionReplay): void {
  const { database, id } = source
  for (const term of database
    .prepare('SELECT * FROM decision_tier_terms WHERE decisionActivityId=?')
    .all(id)) {
    if (term.previewMeasurementActivityId !== null) validatePreview(source, term)
    else {
      validateTermBoundary(source, term, readTermBoundary(database, term))
      validateTermOutput(source, term)
    }
  }
}

function validatePreview(source: DecisionReplay, term: Row): void {
  const { input, task, context } = source
  if (
    term.previewMeasurementActivityId !== task.contextMeasurementActivityId ||
    integer(term.inputTokens) !== context.inputTokens ||
    term.outputMeasurementActivityId !== null
  )
    throw new Error('Completed preview lost original mI')
  if (
    input.economics!.preview === null ||
    term.normalMissTokens !==
      (input.economics!.preview.normalMissTokens === null
        ? null
        : BigInt(input.economics!.preview.normalMissTokens)) ||
    term.hotReferenceInputHash !== input.economics!.preview.referenceInputHash
  )
    throw new DomainCommandRejected('Conflicting completed adopted preview vector')
}

function readTermBoundary(database: DatabaseSync, term: Row) {
  return database
    .prepare(
      'SELECT boundary.inputTokens,boundary.normalMissTokens,boundary.hotReferenceInputHash,boundary.routeId,' +
        `boundary.priceActivityId,
          settled.eventActivityId AS settlementId,settled.routeId AS settlementRoute,settled.priceActivityId ` +
        `AS settlementPrice,settled.hasBillingEvidence,settled.tierOrdinal AS settledTier,
          settled.routeEvidenceOrdinal,settled.priceEvidenceOrdinal,settled.groupEvidenceOrdinal,raw.activityId ` +
        `AS rawId,raw.seq,raw.eventType,raw.eventHash,
          actual.kind AS rawKind,actual.resultOfActivityId,call.startActivityId,call.routeId AS callRoute,` +
        `call.endKind,call.endPullObserved,start.kind AS startKind,start.resultOfActivityId AS startResult,
          crossed.tierOrdinal AS crossedTier,threshold.tierOrdinal AS thresholdTier,reset.kind AS resetKind,` +
        `enrollment.activityId AS enrollmentId,receipt.activityId AS receiptId
          FROM foreground_tier_boundaries AS boundary ` +
        `LEFT JOIN foreground_settlements AS settled ON settled.eventActivityId=boundary.crossingSettlementActivityId
          LEFT JOIN raw_events AS raw ON raw.activityId=settled.eventActivityId ` +
        `LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
          LEFT JOIN foreground_requests AS call ON call.startActivityId=actual.resultOfActivityId` +
        ' AND call.endActivityId=settled.eventActivityId ' +
        `LEFT JOIN activities AS start ON start.activityId=call.startActivityId
          LEFT JOIN price_tiers AS crossed ON crossed.priceActivityId=settled.priceActivityId` +
        ` AND crossed.tierOrdinal=settled.tierOrdinal
          LEFT JOIN price_tiers AS threshold ON threshold.priceActivityId=boundary.priceActivityId` +
        ` AND threshold.tierOrdinal=boundary.tierOrdinal
          LEFT JOIN activities AS reset ON reset.activityId=boundary.resetActivityId ` +
        `LEFT JOIN enrollments AS enrollment ON enrollment.activityId=reset.activityId
          LEFT JOIN replacement_receipts AS receipt ON receipt.activityId=reset.activityId` +
        ' WHERE boundary.crossingSettlementActivityId=? AND boundary.tierOrdinal=?',
    )
    .get(integer(term.boundarySettlementActivityId), integer(term.tierOrdinal))
}

function validateTermBoundary(source: DecisionReplay, term: Row, boundary: Row | undefined): void {
  const { database, task } = source
  if (
    boundary === undefined ||
    boundary.inputTokens !== term.inputTokens ||
    boundary.normalMissTokens !== term.normalMissTokens ||
    boundary.hotReferenceInputHash !== term.hotReferenceInputHash
  )
    throw new Error('Completed real term lost its original boundary vector')
  // These are the retained boundary's permanent parents, unlike disposable hot/cache
  // comparison addresses. Only point provenance is checked; J/cycle/price are not rejudged.
  if (
    boundary.settlementId !== term.boundarySettlementActivityId ||
    boundary.rawId !== boundary.settlementId ||
    boundary.rawKind !== 'raw-event' ||
    !['assistant/message', 'assistant/attempt'].includes(String(boundary.eventType)) ||
    !/^[0-9a-f]{64}$/.test(text(boundary.eventHash)) ||
    boundary.hasBillingEvidence !== 1n ||
    boundary.routeId !== task.schedulingRouteId ||
    boundary.settlementRoute !== boundary.routeId ||
    boundary.settlementPrice !== boundary.priceActivityId ||
    boundary.startActivityId === null ||
    boundary.startKind !== 'foreground-request-start' ||
    boundary.startResult !== null ||
    boundary.resultOfActivityId !== boundary.startActivityId ||
    boundary.callRoute !== boundary.routeId ||
    boundary.endKind !== 'committed' ||
    boundary.endPullObserved !== 1n ||
    integer(boundary.startActivityId) >= integer(term.boundarySettlementActivityId) ||
    boundary.crossedTier === null ||
    boundary.thresholdTier === null ||
    integer(boundary.settledTier) < integer(term.tierOrdinal) ||
    integer(boundary.groupEvidenceOrdinal) < 1 ||
    integer(boundary.groupEvidenceOrdinal) > integer(boundary.priceEvidenceOrdinal) ||
    integer(boundary.priceEvidenceOrdinal) > integer(boundary.routeEvidenceOrdinal) ||
    (boundary.resetKind === 'enrollment'
      ? boundary.enrollmentId === null
      : boundary.resetKind !== 'raw-event' || boundary.receiptId === null)
  )
    throw new Error('Completed real term lost its permanent settlement/raw/call parents')
  integer(boundary.seq)
  const originalPrice = readOriginalCallPriceSource(
    database,
    activityId(integer(boundary.startActivityId)),
  )
  if (
    BigInt(originalPrice.activityId) !== boundary.priceActivityId ||
    BigInt(originalPrice.routeId) !== boundary.routeId
  )
    throw new Error('Completed real term changed its original call price source')
}

function validateTermOutput(source: DecisionReplay, term: Row): void {
  const { database, id } = source
  if (term.outputMeasurementActivityId !== null) {
    const output = database
      .prepare(
        'SELECT reading.kind,reading.dependsOnActivityId,reading.reasoningTokens,reading.visibleOutputTokens,actual.kind ' +
          `AS actualKind
            FROM local_measurements AS reading ` +
          'LEFT JOIN activities AS actual ON actual.activityId=reading.activityId WHERE reading.activityId=?',
      )
      .get(integer(term.outputMeasurementActivityId))
    if (
      output === undefined ||
      output.actualKind !== 'local-measurement' ||
      output.kind !== 'call' ||
      output.dependsOnActivityId !== term.boundarySettlementActivityId ||
      integer(term.outputMeasurementActivityId) <= integer(term.boundarySettlementActivityId) ||
      integer(term.outputMeasurementActivityId) >= id ||
      output.reasoningTokens === null ||
      output.visibleOutputTokens === null
    )
      throw new Error('Completed real term lost its actual local output source')
    integer(output.reasoningTokens)
    integer(output.visibleOutputTokens)
  }
}

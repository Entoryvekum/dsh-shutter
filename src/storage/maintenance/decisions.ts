import { validRecordedChoice } from '../../maintenance/block.js'
import { insertDecisionChoice } from './distillation.js'
import { replayStoredDecision } from './decision-replay.js'
import { evaluateFixedEconomicSources } from '../accounting/economic-evaluation.js'
import {
  exactEconomicFields as exact,
  economicCount as count,
  validateEconomicComparisons,
  validateEconomicPlan,
} from '../accounting/economic-readings.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { readSelectedWaitingAmounts } from '../../economics/history.js'
import { readEconomicAuthorization } from '../../economics/comparison.js'
import { notApplicableAmount } from '../../economics/amount.js'
import { validateBlockSample } from '../../economics/volume.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readDecisionEconomicSources } from './decision-economics.js'
import {
  prepareDecisionLiveReferences,
  prepareDecisionTaskSource,
  pendingReplacementBlocks,
  readDecisionContextSource,
  readDecisionTaskSource,
} from './decision-sources.js'
import { readBlockSample } from '../reads/reads.js'
import { WaitingChanges } from '../accounting/waiting.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber } from '../primitives.js'
import type { ActivityId } from '../primitives.js'
import type {
  CaptureDecisionEconomics,
  CompleteDecision,
  DecisionCompletion,
  DecisionEconomicEvidence,
  DecisionEconomicSources,
  DecisionTaskSource,
} from './maintenance-types.js'

type Row = Record<string, SQLOutputValue>

const modelRule = canonicalJson(['fixed-source-cache-v1', 'common-support-v1', 'token-quality-v1'])
/** Pure external Native witness validation. No qualification, price, source identity or amount
 * is selected here; SQL proves which ordered sources these readings are allowed to describe. */
function evidence(value: DecisionEconomicEvidence): void {
  exact(value, 'basisActivityId,liveReferences,preview,routes')
  activityBasis(value.basisActivityId)
  prepareDecisionLiveReferences(value.liveReferences)
  validateEconomicComparisons(value)
}

/** Pure strict detachment before asynchronous submission. Fields that were only IO witnesses
 * remain witnesses on replay, but they must still be well-formed current-format input. */
export function prepareCompleteDecision(original: CompleteDecision): CompleteDecision {
  const input = JSON.parse(canonicalJson(original)) as CompleteDecision
  exact(input, 'callEndActivityId,choices,economics,plan,taskStartActivityId')
  const fixed = prepareDecisionTaskSource({
    taskStartActivityId: input.taskStartActivityId,
    callEndActivityId: input.callEndActivityId,
    choices: input.choices,
  })
  if ((input.plan === null) !== (input.economics === null))
    throw new TypeError('Plan and economic witnesses must be paired')
  if (input.plan !== null) {
    const plan = input.plan
    validateEconomicPlan(plan)
    evidence(input.economics!)
    for (const route of input.economics!.routes)
      for (const comparison of route.comparisons)
        if (
          comparison.sharedPrefixTokens !== null &&
          comparison.sharedPrefixTokens > plan.inputTokens
        )
          throw new TypeError('Comparison exceeds complete I')
  }
  return { ...input, ...fixed }
}

/** Pure strict ingress shared by the facade and SQL capture. Detachment and existing choice/live
 * validators run before asynchronous submission; no activity, read or execution permission exists. */
export function prepareCaptureDecisionEconomics(
  original: CaptureDecisionEconomics,
): CaptureDecisionEconomics {
  const input = JSON.parse(canonicalJson(original)) as CaptureDecisionEconomics
  exact(input, 'callEndActivityId,choices,liveReferences,planInputTokens,taskStartActivityId')
  count(input.planInputTokens)
  const source = prepareDecisionTaskSource({
    taskStartActivityId: input.taskStartActivityId,
    callEndActivityId: input.callEndActivityId,
    choices: input.choices,
  })
  return {
    ...input,
    ...source,
    liveReferences: prepareDecisionLiveReferences(input.liveReferences),
  }
}

/** Pure short consistent capture. Its ingress is also used before a facade's first await;
 * SQL source proof still occurs only here at the action's actual ordered position. */
export function captureDecisionEconomics(
  database: DatabaseSync,
  original: CaptureDecisionEconomics,
): DecisionEconomicSources {
  const input = prepareCaptureDecisionEconomics(original)
  return transaction(database, false, () => {
    const task = readDecisionTaskSource(database, {
      taskStartActivityId: input.taskStartActivityId,
      callEndActivityId: input.callEndActivityId,
      choices: input.choices,
    })
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined) throw new Error('Decision capture lost its actual accepted tail')
    return readDecisionEconomicSources(database, {
      basisActivityId: activityBasis(integer(tail.activityId)),
      task,
      planInputTokens: input.planInputTokens,
      liveReferences: input.liveReferences,
    })
  })
}

/** Pure final authorization after the same composition used by ordinary precheck. */
function calculate(source: DecisionEconomicSources, input: CompleteDecision) {
  const result = evaluateFixedEconomicSources(
    {
      basisActivityId: source.basisActivityId,
      context: source.task.context,
      schedulingRouteId: source.task.schedulingRouteId,
      targets: source.task.targets
        .filter(
          (target) =>
            target.choice.targetRepresentation !== target.interval.sample.sourceRepresentation,
        )
        .map((target) => ({
          interval: target.interval,
          ...(target.choice.distillation
            ? {
                distilledReduction:
                  source.task.context.inputTokens - target.choice.distillation.contextTokens,
              }
            : {}),
          targetRepresentation: target.choice.targetRepresentation as
            'reduced' | 'minimal' | 'distilled' | 'hidden',
        })),
      waiting: readSelectedWaitingAmounts(source.waiting),
      tier: source.tier,
      cache: source.cache,
      quality: source.quality,
    },
    { plan: input.plan!, routes: input.economics!.routes, preview: input.economics!.preview },
  )
  const authorization = readEconomicAuthorization({
    downgradeCount: source.waiting.intervals.length,
    beforeTokens: input.plan!.inputTokens,
    afterTokens: input.plan!.planTokens,
    force: source.task.force,
    exhausted: result.quality.exhausted,
    H: result.comparison.H,
    K: result.cache.Kcache,
  })
  return { ...result, authorization }
}

/** Pure check against prior authorizations already projected at this history position. */
function projectionTargets(database: DatabaseSync, rows: readonly Row[]): Set<number> {
  const targets = new Set(rows.map((row) => integer(row.targetNumber)))
  for (const number of pendingReplacementBlocks(database))
    if (targets.has(number))
      throw new Error('Decision history overlaps a prior pending replacement')
  return targets
}

/** Project a NEW retained decision only after its complete choices, renewal ratings and
 * permanent authorizations have been installed in the outer source transaction. The original
 * task/sample/history determine renewal; authorization is a fact, never re-evaluated here.
 * No activity/rating is allocated. Ordinary completion replay returns before this mutation. */
export function projectDecisionCurrent(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Decision projection requires its actual source transaction')
  const decision = database
    .prepare(
      'SELECT actual.kind,actual.resultOfActivityId,task.endActivityId,' +
        'task.foregroundHistoryMeasurementActivityId,' +
        '\n    task.contextMeasurementActivityId,parent.kind AS taskKind FROM decisions' +
        ' AS decision\n    LEFT JOIN activities AS actual ON' +
        ' actual.activityId=decision.activityId LEFT JOIN decision_tasks AS task ON' +
        ' task.startActivityId=actual.resultOfActivityId\n    LEFT JOIN activities' +
        ' AS parent ON parent.activityId=task.startActivityId WHERE' +
        ' decision.activityId=?',
    )
    .get(id)
  if (
    decision === undefined ||
    decision.kind !== 'decision' ||
    decision.taskKind !== 'decision-task-start' ||
    decision.endActivityId !== BigInt(id) ||
    integer(decision.resultOfActivityId) >= id
  )
    throw new Error('Decision projection lost its actual complete task source')
  let fixed: ReturnType<typeof readDecisionContextSource>
  try {
    fixed = readDecisionContextSource(
      database,
      activityId(integer(decision.contextMeasurementActivityId)),
    )
  } catch (cause) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Decision projection lost its promised original context', { cause })
    throw cause
  }
  if (BigInt(fixed.history) !== decision.foregroundHistoryMeasurementActivityId)
    throw new Error('Decision projection changed its original task history')
  const rows = database
    .prepare(
      'SELECT target.blockNumber AS targetNumber,target.measurementActivityId,' +
        'sample.*,context.basisActivityId,\n    sampleActual.kind AS sampleKind,' +
        'contextActual.kind AS contextKind,choice.targetRepresentation,' +
        'choice.retentionLevel,choice.distilledPayloadId,\n    block.representation,' +
        'block.currentRatingActivityId,block.candidateMeasurementActivityId,' +
        'interval.exitActivityId,interval.measurementActivityId AS intervalId\n    FROM' +
        ' decision_task_targets AS target LEFT JOIN block_measurements AS sample ON' +
        ' sample.activityId=target.measurementActivityId AND' +
        ' sample.blockNumber=target.blockNumber\n    LEFT JOIN activities' +
        ' AS sampleActual ON sampleActual.activityId=sample.activityId LEFT JOIN' +
        ' local_measurements AS context ON' +
        ' context.activityId=sample.contextMeasurementActivityId\n    LEFT JOIN' +
        ' activities AS contextActual ON contextActual.activityId=context.activityId' +
        ' LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=? AND' +
        ' choice.blockNumber=target.blockNumber\n    LEFT JOIN blocks AS block ON' +
        ' block.number=target.blockNumber LEFT JOIN economic_intervals AS interval ON' +
        ' interval.measurementActivityId=sample.activityId\n    WHERE' +
        ' target.taskStartActivityId=? ORDER BY target.blockNumber',
    )
    .all(id, decision.resultOfActivityId!)
  if (
    rows.length === 0 ||
    database
      .prepare(
        'SELECT 1 FROM decision_choices AS choice LEFT JOIN decision_task_targets' +
          ' AS target ON target.taskStartActivityId=? AND' +
          ' target.blockNumber=choice.blockNumber WHERE choice.decisionActivityId=? AND' +
          ' target.blockNumber IS NULL LIMIT 1',
      )
      .get(decision.resultOfActivityId!, id) !== undefined
  )
    throw new Error('Decision projection lost exact original targets/choices')
  const targetNumbers = projectionTargets(database, rows)
  const authorized = new Set(
    database
      .prepare('SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=?')
      .all(id)
      .map((row) => integer(row.blockNumber)),
  )
  const waiting = new WaitingChanges(database, id)
  let downgraded = 0
  for (const row of rows)
    downgraded += projectDecisionTarget(
      database,
      id,
      decision,
      fixed.basis,
      row,
      authorized,
      waiting,
    )
  if (
    authorized.size !== 0 &&
    (authorized.size !== downgraded || [...authorized].some((number) => !targetNumbers.has(number)))
  )
    throw new Error('Decision projection lost its complete permanent authorized subset')
  waiting.save()
}

/** Project one original target in place. Validation and renewal/pending writes stay
 * interleaved per target under the same WaitingChanges and outer decision transaction. */
function projectDecisionTarget(
  database: DatabaseSync,
  id: ActivityId,
  decision: Row,
  basis: number,
  row: Row,
  authorized: ReadonlySet<number>,
  waiting: WaitingChanges,
): number {
  if (
    row.sampleKind !== 'block-measurement' ||
    row.contextKind !== 'local-measurement' ||
    row.intervalId !== row.measurementActivityId ||
    row.exitActivityId !== null ||
    row.candidateMeasurementActivityId !== row.measurementActivityId ||
    row.targetRepresentation === null
  )
    throw new Error('Decision projection lost its original continuous sample/choice')
  const sample = readBlockSample(database, row)
  validateBlockSample(sample)
  const number = blockNumber(integer(row.targetNumber))
  const choice = text(row.targetRepresentation)
  if (
    sample.ratingActivityId === null ||
    sample.activityId >= integer(decision.resultOfActivityId) ||
    sample.basisActivityId > basis ||
    row.representation !== sample.sourceRepresentation ||
    row.currentRatingActivityId !== BigInt(sample.ratingActivityId) ||
    !validRecordedChoice(sample.sourceRepresentation, choice, row.distilledPayloadId !== null)
  )
    throw new Error('Decision projection changed its original prepared target source')
  if (
    choice === 'hidden'
      ? row.retentionLevel !== null
      : row.retentionLevel === null ||
        integer(row.retentionLevel) < 1 ||
        integer(row.retentionLevel) > 4
  )
    throw new Error('Decision projection lost its final choice rating semantics')
  if (choice === sample.sourceRepresentation) {
    if (authorized.has(number))
      throw new Error('A renewal cannot be a permanent downgrade authorization')
    const rating = database
      .prepare(
        'SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM' +
          ' block_ratings WHERE activityId=? AND blockNumber=?',
      )
      .get(id, number)
    if (
      rating === undefined ||
      rating.retentionLevel !== row.retentionLevel ||
      rating.foregroundHistoryMeasurementActivityId !==
        decision.foregroundHistoryMeasurementActivityId
    )
      throw new Error('Decision projection lost its original renewal rating')
    waiting.exit(number)
    database
      .prepare('UPDATE blocks SET currentRatingActivityId=?,expiryActivityId=NULL WHERE number=?')
      .run(id, number)
  } else {
    if (authorized.has(number))
      database.prepare('INSERT INTO pending_applications VALUES (?,?)').run(id, number)
    return 1
  }
  return 0
}

/** task.end + actual decision/resultOf prove completion. New plan, choices, all adopted
 * evidence, renewal/WaitingChanges and permanent auth/pending share this single transaction;
 * replay reads those facts first and never re-evaluates prices, late usage or current quality. */
export function completeDecision(
  database: DatabaseSync,
  original: CompleteDecision,
): { acceptance: DecisionCompletion; changed: boolean } {
  const input = prepareCompleteDecision(original)
  return transaction(database, true, () => {
    const task = database
      .prepare('SELECT * FROM decision_tasks WHERE startActivityId=?')
      .get(input.taskStartActivityId)
    if (task === undefined) throw new DomainCommandRejected('Decision task does not exist')
    const parent = database
      .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
      .get(input.taskStartActivityId)
    if (parent?.kind !== 'decision-task-start' || parent.resultOfActivityId !== null)
      throw new Error('Decision task lost its actual start')
    if (task.endActivityId !== null)
      return { acceptance: replayStoredDecision(database, input, task, modelRule), changed: false }
    const source = readDecisionTaskSource(database, {
      taskStartActivityId: input.taskStartActivityId,
      callEndActivityId: input.callEndActivityId,
      choices: input.choices,
    })
    const D = source.targets.filter(
      (target) =>
        target.choice.targetRepresentation !== target.interval.sample.sourceRepresentation,
    )
    let computed: ReturnType<typeof calculate> | null = null
    if (D.length === 0) {
      if (input.plan !== null || input.economics !== null)
        throw new DomainCommandRejected('All-renewal completion has no plan/economics')
    } else {
      if (input.plan === null || input.economics === null)
        throw new DomainCommandRejected(
          'Downgrade completion requires its same-I plan and final economic witnesses',
        )
      if (
        D.length === 1 &&
        D[0]!.choice.distillation &&
        D[0]!.choice.distillation.contextTokens !== input.plan.planTokens
      )
        throw new DomainCommandRejected('Single distillation disagrees with its whole plan')
      computed = calculate(
        readDecisionEconomicSources(database, {
          basisActivityId: input.economics.basisActivityId,
          task: source,
          planInputTokens: input.plan.planTokens,
          liveReferences: input.economics.liveReferences,
        }),
        input,
      )
    }
    const plan = installDecisionPlan(database, input, source, D)
    const id = installDecisionRecord(database, input, source, computed, plan)
    const authorized = installDecisionChoices(database, id, source, computed)
    projectDecisionCurrent(database, id)
    if (computed !== null) installDecisionEconomicEvidence(database, id, computed)
    return {
      acceptance: {
        decisionActivityId: id,
        planMeasurementActivityId: plan,
        authorizedBlockNumbers: authorized,
      },
      changed: true,
    }
  })
}

/** New same-I plan only after successful final computation, before its real decision ID. */
function installDecisionPlan(
  database: DatabaseSync,
  input: CompleteDecision,
  source: DecisionTaskSource,
  D: DecisionTaskSource['targets'],
): ActivityId | null {
  let plan: ActivityId | null = null
  if (D.length !== 0) {
    plan = activityId(
      Number(
        database.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run()
          .lastInsertRowid,
      ),
    )
    database
      .prepare(
        'INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,' +
          "basisActivityId,inputTokens,decisionTaskStartActivityId) VALUES (?,'plan',?,?,?,?)",
      )
      .run(
        plan,
        input.callEndActivityId,
        source.context.basisActivityId,
        input.plan!.planTokens,
        input.taskStartActivityId,
      )
  }
  return plan
}

/** Install the decision/result relation in this original TX; replay returned before here.
 * Model-rule validation retains its original position after the real ID allocation. */
function installDecisionRecord(
  database: DatabaseSync,
  input: CompleteDecision,
  source: DecisionTaskSource,
  computed: ReturnType<typeof calculate> | null,
  plan: ActivityId | null,
): ActivityId {
  const id = activityId(
    Number(
      database
        .prepare("INSERT INTO activities(kind,resultOfActivityId) VALUES ('decision',?)")
        .run(input.taskStartActivityId).lastInsertRowid,
    ),
  )
  const NA = notApplicableAmount()
  const values =
    computed === null
      ? { H: NA, quality: NA, J: NA, B: NA, K: NA }
      : {
          H: computed.H.Hkv,
          quality: computed.quality.contribution,
          J: computed.tier,
          B: computed.cache.Bnow,
          K: computed.cache.Kcache,
        }
  const { H, quality, J, B, K } = values
  const rule =
    computed === null
      ? modelRule
      : canonicalJson([
          computed.cache.modelRule,
          computed.tier.modelRule,
          computed.quality.modelRule,
        ])
  if (rule !== modelRule)
    throw new Error('Decision composition changed its static algorithm contract')
  database
    .prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?')
    .run(id, input.taskStartActivityId)
  database
    .prepare(
      'INSERT INTO decisions(activityId,decisionKey,Hkv,Hquality,J,' +
        'Bnow,Kcache,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule,' +
        'netMeasurementActivityId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      id,
      canonicalJson([source.sessionId, input.taskStartActivityId]),
      H.amount,
      quality.amount,
      J.amount,
      B.amount,
      K.amount,
      H.status,
      quality.status,
      J.status,
      B.status,
      K.status,
      rule,
      plan,
    )
  return id
}

/** Per-target source order is choice then renewal rating or permanent authorization.
 * These are new facts only; no completed decision is reclassified by this installation. */
function installDecisionChoices(
  database: DatabaseSync,
  id: ActivityId,
  source: DecisionTaskSource,
  computed: ReturnType<typeof calculate> | null,
) {
  const authorized: ReturnType<typeof blockNumber>[] = []
  for (const target of source.targets) {
    const choice = target.choice
    insertDecisionChoice(database, id, choice)
    if (choice.targetRepresentation === target.interval.sample.sourceRepresentation) {
      database
        .prepare('INSERT INTO block_ratings VALUES (?,?,?,?)')
        .run(
          id,
          choice.blockNumber,
          choice.retentionLevel,
          source.foregroundHistoryMeasurementActivityId,
        )
    } else if (computed!.authorization.allowed) {
      database
        .prepare('INSERT INTO authorized_applications VALUES (?,?)')
        .run(id, choice.blockNumber)
      authorized.push(choice.blockNumber)
    }
  }
  return authorized
}

/** Frozen vectors follow the original current projection in the same decision TX.
 * Unknown/zero/NA and original source identities are retained, never recomputed on replay. */
function installDecisionEconomicEvidence(
  database: DatabaseSync,
  id: ActivityId,
  computed: ReturnType<typeof calculate>,
): void {
  for (const route of computed.cache.routes)
    database
      .prepare('INSERT INTO decision_cache_evidence VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        route.routeId,
        route.priceActivityId,
        route.postTierOrdinal,
        route.referenceStatus,
        route.referenceInputHash,
        route.sharedPrefixTokens,
        route.rewritePosition,
        route.rebuildTokens,
        route.intersectionStatus,
        route.referenceStatus === 'uncertain' ? canonicalJson(route.alternatives) : null,
      )
  for (const term of computed.tier.terms)
    database
      .prepare('INSERT INTO decision_tier_terms VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        term.tierOrdinal,
        term.boundarySettlementActivityId,
        term.previewMeasurementActivityId,
        term.supportStartActivityId,
        term.priorEvidenceCalls,
        term.inputTokens,
        term.normalMissTokens,
        term.hotReferenceInputHash,
        term.outputMeasurementActivityId,
        term.termStatus,
      )
  for (const target of computed.cache.targets)
    database
      .prepare('INSERT INTO decision_uncached_targets VALUES (?,?,?,?,?)')
      .run(id, target.blockNumber, target.classification, target.rangeStart, target.rangeEnd)
}

import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { prepareEvent } from '../core/source-events.js'
import {
  acceptOriginalMessage,
  acceptProtection,
  projectUnassociatedAccounting,
} from '../core/raw.js'
import { projectBlockSeal } from '../maintenance/seal.js'
import { projectFirstPreparationVolume, projectBlockExpiry } from '../maintenance/precheck.js'
import { projectPriceWaitingGroups } from '../accounting/prices.js'
import { projectCallStart } from '../accounting/call-starts.js'
import { projectCallEndAccounting } from '../accounting/call-ends.js'
import { installForegroundSettlement } from '../accounting/settlement-source.js'
import { readCallInputSources } from '../accounting/call-references.js'
import { projectCallEntry } from '../accounting/call-entries.js'
import { readCallAccountingSource } from '../accounting/call-accounting-source.js'
import { adoptQualityMeasurement, initializeQualityBaseline } from '../accounting/quality-period.js'
import { projectSummaryCompletion } from '../maintenance/summary.js'
import { projectDecisionCurrent } from '../maintenance/decisions.js'
import {
  projectReplacementCurrent,
  projectCompressionCompletion,
} from '../maintenance/applications.js'
import { readAdoptedBeforeSource } from '../maintenance/application-sources.js'
import { WaitingChanges } from '../accounting/waiting.js'
import { activityBasis } from '../primitives.js'
import { DomainCommandRejected } from '../core/sql-domain.js'
import type { ActivityId } from '../primitives.js'
import type { CallCacheInput } from '../accounting/call-types.js'
import type { NormalHotEvidence } from '../accounting/economic-model.js'
import type {
  ForegroundEndSource,
  PreparedTargetReconstruction,
  RatingSource,
  ReconstructionFact,
} from './reconstruction-types.js'

/** Borrowed values of the caller's one synchronous source transaction, not resource ownership. */
export interface TargetInstallation {
  readonly db: DatabaseSync
  readonly input: PreparedTargetReconstruction
  readonly available: Map<ActivityId, boolean>
}

type Fact<K extends ReconstructionFact['kind']> = Extract<ReconstructionFact, { kind: K }>

/** Original (A, block) PKs are inserted once by the single new-target source transaction. */
function ratings(db: DatabaseSync, id: ActivityId, values: readonly RatingSource[]): void {
  for (const value of values)
    db.prepare('INSERT INTO block_ratings VALUES (?,?,?,?)').run(
      id,
      value.blockNumber,
      value.retentionLevel,
      value.foregroundHistoryMeasurementActivityId,
    )
}
/** The original start PK fixes this narrow vector once in its new-target source transaction. */
function cache(
  db: DatabaseSync,
  id: ActivityId,
  value: CallCacheInput,
  hot: NormalHotEvidence | null,
): void {
  db.prepare('INSERT INTO call_cache_inputs VALUES (?,?,?,?,?,?,?,?,?)').run(
    id,
    value.referenceStatus,
    value.referenceInputHash,
    value.sharedPrefixTokens,
    value.estimationRule,
    hot?.status ?? null,
    hot?.referenceInputHash ?? null,
    hot?.referenceInputTokens ?? null,
    hot?.normalMissTokens ?? null,
  )
}
/** Original end/resultOf plus the start's end one-fill own this single source-TX mutation. */
function foregroundEnd(db: DatabaseSync, id: ActivityId, end: ForegroundEndSource): void {
  if (
    db
      .prepare(
        'UPDATE foreground_requests SET endActivityId=?,endKind=?,endPullObserved=?,endPayloadId=?' +
          ' WHERE startActivityId=? AND endActivityId IS NULL',
      )
      .run(
        id,
        end.endKind,
        end.pullObserved === null ? null : Number(end.pullObserved),
        end.endPayloadId,
        end.startActivityId,
      ).changes !== 1n
  ) {
    throw new Error('Construction lost an uncompleted foreground start')
  }
}

/** The finite selected input graph is read through the same source reader as live/cold input
 * capture. A missing promised parent is damage, never a false availability flag. Only a genuine
 * cut beyond this retained public prefix is unavailable; SQL does not build a header or tokenize.
 * The memo owns only this synchronous transaction and does not become a recovery cache. */
function inputAvailability(
  db: DatabaseSync,
  start: ActivityId,
  at: ActivityId,
  C: number,
  memo: Map<ActivityId, boolean>,
): boolean {
  if (!memo.has(start)) {
    for (const source of readCallInputSources(db, [start], activityBasis(at))) {
      memo.set(source.startActivityId, source.rawEnd <= C)
    }
  }
  const available = memo.get(start)
  if (available === undefined) throw new Error('Construction lost its selected actual input root')
  return available
}

/** One new target transaction owns these inserts and reducer calls. They never allocate old
 * identities, re-run Finish normalization, or re-evaluate original prices/authorization. The
 * constructor is not a replay command: occupied targets reject before reaching this installer. */
export function installReconstructionFact(
  context: TargetInstallation,
  fact: ReconstructionFact,
): void {
  const { db } = context
  const id = fact.activityId
  switch (fact.kind) {
    case 'enrollment':
      db.prepare('INSERT INTO enrollments VALUES (?)').run(id)
      break
    case 'price-adoption':
      installPriceAdoption(context, fact)
      break
    case 'raw-event':
      installRawEvent(context, fact)
      break
    case 'foreground-history-measurement':
      db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,?,?,?,?)').run(
        id,
        fact.dependsOnActivityId,
        fact.tokens,
        fact.anchorStartSeq,
        fact.conversionBoundarySeq,
        fact.anchorOffset,
      )
      break
    case 'block-seal':
      projectBlockSeal(db, {
        blockNumber: fact.blockNumber,
        sealActivityId: id,
        foregroundHistoryMeasurementActivityId: fact.foregroundHistoryMeasurementActivityId,
      })
      break
    case 'foreground-request-start':
      installForegroundStart(context, fact)
      break
    case 'foreground-request-end':
      installForegroundEnd(context, fact)
      break
    case 'summary-batch-start':
      installSummaryStart(context, fact)
      break
    case 'maintenance-call-start':
      installMaintenanceStart(context, fact)
      break
    case 'maintenance-call-end':
      installMaintenanceEnd(context, fact)
      break
    case 'summary-validation':
      installSummaryValidation(context, fact)
      break
    case 'summary-batch-end':
      installSummaryEnd(context, fact)
      break
    case 'local-measurement':
      installLocalMeasurement(context, fact)
      break
    case 'block-measurement':
      installBlockMeasurement(context, fact)
      break
    case 'provider-measurement':
      installProviderMeasurement(context, fact)
      break
    case 'block-expiry':
      db.prepare('INSERT INTO block_expiries VALUES (?,?,?,?)').run(
        id,
        fact.blockNumber,
        fact.ratingActivityId,
        fact.foregroundHistoryMeasurementActivityId,
      )
      projectBlockExpiry(db, id)
      break
    case 'decision-task-start':
      installDecisionTask(context, fact)
      break
    case 'decision':
      installDecision(context, fact)
      break
    case 'maintenance-instruction': {
      const instruction = fact.instruction
      db.prepare('INSERT INTO maintenance_instructions VALUES (?,?,?,?,?)').run(
        id,
        instruction.kind,
        instruction.resumesActivityId,
        instruction.referenceTaskStartActivityId,
        instruction.reasonJson,
      )
      break
    }
    case 'before-adoption':
      installBeforeAdoption(context, fact)
      break
  }
}

/** Original provider entry PK and projection are installed together in the sole target transaction. */
function installProviderMeasurement(
  context: TargetInstallation,
  fact: Fact<'provider-measurement'>,
): void {
  const { db } = context
  const id = fact.activityId
  db.prepare('INSERT INTO provider_measurements VALUES (?,?,?,?,?,?,?,?)').run(
    id,
    fact.dependsOnActivityId,
    fact.priceActivityId,
    fact.tierOrdinal,
    fact.uncachedInput,
    fact.cacheRead,
    fact.cacheWrite,
    fact.output,
  )
  projectCallEntry(db, id, readCallAccountingSource(db, fact.dependsOnActivityId))
}

function installPriceAdoption(context: TargetInstallation, fact: Fact<'price-adoption'>): void {
  const { db } = context
  const id = fact.activityId
  db.prepare('INSERT INTO price_adoptions VALUES (?,?,?,?)').run(
    id,
    fact.rule.routeId,
    fact.rule.fixedCost,
    fact.rule.tokenCorrection ?? null,
  )
  for (const tier of fact.rule.tiers)
    db.prepare('INSERT INTO price_tiers VALUES (?,?,?,?,?,?)').run(
      id,
      tier.tierOrdinal,
      tier.lowerBoundTokens,
      tier.hitPrice,
      tier.missPrice,
      tier.outputPrice,
    )
  projectPriceWaitingGroups(db, id)
}

function installRawEvent(context: TargetInstallation, fact: Fact<'raw-event'>): void {
  const { db, input, available } = context
  const id = fact.activityId
  const raw = fact.raw
  const event = prepareEvent(input.rawPrefix[raw.seq]!)
  if (
    event.seq !== raw.seq ||
    event.eventHash !== raw.eventHash ||
    event.eventType !== raw.eventType
  )
    throw new Error('Construction raw lost its fixed complete public identity')
  db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(
    id,
    raw.seq,
    raw.eventType,
    raw.eventHash,
  )
  if (fact.receipt !== null) {
    db.prepare('INSERT INTO replacement_receipts VALUES (?,?,?)').run(
      id,
      fact.receipt.decisionActivityId,
      fact.receipt.blockNumber,
    )
    ratings(db, id, fact.ratings)
    projectReplacementCurrent(db, id)
  } else {
    const waiting = new WaitingChanges(db, id)
    if (id > input.boundary.source.enrollmentActivityId && input.enrollment.kind === 'inherited') {
      const owner = acceptOriginalMessage(db, event, raw)
      if (owner !== (fact.original?.blockNumber ?? null))
        throw new Error('Constructed raw membership differs from its original source')
      acceptProtection(db, event, raw, owner, waiting)
    } else if (
      fact.original !== null ||
      fact.userInput !== null ||
      fact.openedTools.length !== 0 ||
      fact.closedTools.length !== 0
    ) {
      throw new Error('Pre-enrollment raw acquired managed membership or protection')
    }
    if (fact.foregroundEnd !== null) foregroundEnd(db, id, fact.foregroundEnd)
    if (fact.settlement !== null) {
      installForegroundSettlement(db, id, fact.settlement)
      waiting.settle()
    }
    waiting.save()
    if (fact.foregroundEnd !== null)
      projectCallEndAccounting(
        db,
        id,
        inputAvailability(db, fact.foregroundEnd.startActivityId, id, input.boundary.C, available),
      )
    else if (fact.settlement !== null) projectUnassociatedAccounting(db, id)
    ratings(db, id, fact.ratings)
  }
  for (const boundary of fact.tierBoundaries)
    db.prepare('INSERT INTO foreground_tier_boundaries VALUES (?,?,?,?,?,?,?,?,?)').run(
      boundary.routeId,
      boundary.priceActivityId,
      boundary.resetActivityId,
      boundary.tierOrdinal,
      boundary.crossingSettlementActivityId,
      boundary.inputTokens,
      boundary.normalMissTokens,
      boundary.hotReferenceInputHash,
      boundary.supportStatus,
    )
}

function installForegroundStart(
  context: TargetInstallation,
  fact: Fact<'foreground-request-start'>,
): void {
  const { db } = context
  const id = fact.activityId
  db.prepare(
    'INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson,' +
      'inputOverridePayloadId) VALUES (?,?,?,?,?)',
  ).run(
    id,
    fact.routeId,
    fact.inputBasisActivityId,
    canonicalJson(fact.generationOptions),
    fact.inputOverridePayloadId,
  )
  cache(db, id, fact.cache, fact.hot)
  projectCallStart(db, id)
}

function installForegroundEnd(
  context: TargetInstallation,
  fact: Fact<'foreground-request-end'>,
): void {
  const { db, input, available } = context
  const id = fact.activityId
  foregroundEnd(db, id, fact.end)
  projectCallEndAccounting(
    db,
    id,
    inputAvailability(db, fact.end.startActivityId, id, input.boundary.C, available),
  )
}

function installSummaryStart(context: TargetInstallation, fact: Fact<'summary-batch-start'>): void {
  const { db } = context
  const id = fact.activityId
  db.prepare(
    'INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)',
  ).run(id, fact.sourceEndActivityId, fact.basisActivityId, fact.instructionPayloadId)
  for (const number of fact.blockNumbers)
    db.prepare('INSERT INTO summary_targets VALUES (?,?)').run(id, number)
}

function installMaintenanceStart(
  context: TargetInstallation,
  fact: Fact<'maintenance-call-start'>,
): void {
  const { db } = context
  const id = fact.activityId
  db.prepare(
    'INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson,' +
      'baseCallStartActivityId) VALUES (?,?,?,?,?)',
  ).run(
    id,
    fact.taskStartActivityId,
    fact.routeId,
    canonicalJson(fact.generationOptions),
    fact.baseCallStartActivityId,
  )
  for (const part of fact.parts)
    db.prepare('INSERT INTO maintenance_input_parts VALUES (?,?,?,?,?)').run(
      id,
      part.ordinal,
      'sourceEventActivityId' in part ? part.sourceEventActivityId : null,
      'payloadId' in part ? part.payloadId : null,
      'responseEndActivityId' in part ? part.responseEndActivityId : null,
    )
  cache(db, id, fact.cache, null)
  projectCallStart(db, id)
}

function installMaintenanceEnd(
  context: TargetInstallation,
  fact: Fact<'maintenance-call-end'>,
): void {
  const { db, input, available } = context
  const id = fact.activityId
  if (
    db
      .prepare(
        'UPDATE maintenance_calls SET endActivityId=?,endKind=?,endPullObserved=? WHERE startActivityId=? AND endActivityId IS NULL',
      )
      .run(
        id,
        fact.endKind,
        fact.pullObserved === null ? null : Number(fact.pullObserved),
        fact.startActivityId,
      ).changes !== 1n
  )
    throw new Error('Construction lost an uncompleted maintenance start')
  const response = fact.response
  db.prepare('INSERT INTO maintenance_responses VALUES (?,?,?,?,?)').run(
    id,
    canonicalJson(response.streamOutcome),
    response.assembledResponse === null ? null : canonicalJson(response.assembledResponse),
    response.replayMessage === null ? null : canonicalJson(response.replayMessage),
    response.retainedToolCalls === null ? null : canonicalJson(response.retainedToolCalls),
  )
  projectCallEndAccounting(
    db,
    id,
    inputAvailability(db, fact.startActivityId, id, input.boundary.C, available),
  )
}

function installSummaryValidation(
  context: TargetInstallation,
  fact: Fact<'summary-validation'>,
): void {
  const { db } = context
  const id = fact.activityId
  db.prepare('INSERT INTO summary_validations VALUES (?,?,?)').run(
    id,
    fact.callEndActivityId,
    canonicalJson(fact.diagnostic),
  )
  for (const target of fact.targets)
    db.prepare('INSERT INTO summary_validation_targets VALUES (?,?,?,?)').run(
      id,
      target.blockNumber,
      target.status,
      target.reason === null ? null : canonicalJson(target.reason),
    )
}

function installSummaryEnd(context: TargetInstallation, fact: Fact<'summary-batch-end'>): void {
  const { db } = context
  const id = fact.activityId
  if (
    db
      .prepare(
        'UPDATE summary_batches SET endActivityId=? WHERE startActivityId=? AND endActivityId IS NULL',
      )
      .run(id, fact.batchStartActivityId).changes !== 1n
  )
    throw new Error('Construction lost an uncompleted summary batch')
  for (const result of fact.results)
    db.prepare('INSERT INTO summary_results VALUES (?,?,?,?,?,?)').run(
      id,
      result.blockNumber,
      result.reducedPayloadId,
      result.minimalPayloadId,
      result.auditPayloadId,
      result.acceptedAtValidationActivityId,
    )
  ratings(db, id, fact.ratings)
  projectSummaryCompletion(db, id)
}

function installLocalMeasurement(
  context: TargetInstallation,
  fact: Fact<'local-measurement'>,
): void {
  const { db } = context
  const id = fact.activityId
  const m = fact.measurement
  db.prepare('INSERT INTO local_measurements VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    id,
    m.kind,
    m.dependsOnActivityId,
    m.basisActivityId,
    m.controlOverrides === null ? null : canonicalJson(m.controlOverrides),
    m.inputTokens,
    m.reasoningTokens,
    m.visibleOutputTokens,
    m.cacheRead,
    m.cacheWrite,
    m.priceActivityId,
    m.tierOrdinal,
    m.foregroundHistoryMeasurementActivityId,
    m.baselineMeasurementActivityId,
    m.decisionTaskStartActivityId,
  )
  if (m.kind === 'call')
    projectCallEntry(db, id, readCallAccountingSource(db, m.dependsOnActivityId))
  else if (m.kind === 'context' && m.baselineMeasurementActivityId === id)
    initializeQualityBaseline(db, id)
  else if (m.kind === 'after') {
    if (fact.completion === null) throw new Error('Actual after lost its compression completion')
    db.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(
      fact.completion.receiptActivityId,
      fact.completion.decisionActivityId,
      id,
    )
    projectCompressionCompletion(db, id)
  }
  if (m.kind === 'context' && m.baselineMeasurementActivityId !== null)
    adoptQualityMeasurement(db, id)
}

function installBlockMeasurement(
  context: TargetInstallation,
  fact: Fact<'block-measurement'>,
): void {
  const { db } = context
  const id = fact.activityId
  const sample = fact.sample
  db.prepare('INSERT INTO block_measurements VALUES (?,?,?,?,?,?,?,?,?)').run(
    id,
    sample.blockNumber,
    sample.contextMeasurementActivityId,
    sample.ratingActivityId,
    sample.rawContextTokens,
    sample.reducedContextTokens,
    sample.minimalContextTokens,
    sample.hiddenContextTokens,
    sample.prefixContextTokens,
  )
  projectFirstPreparationVolume(db, id)
  if (fact.interval !== null) {
    const waiting = new WaitingChanges(db, id)
    waiting.install(sample.blockNumber, id, sample.ratingActivityId === null)
    waiting.save()
  }
}

function installDecisionTask(context: TargetInstallation, fact: Fact<'decision-task-start'>): void {
  const { db } = context
  const id = fact.activityId
  db.prepare(
    'INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,' +
      'foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,?,?)',
  ).run(
    id,
    fact.contextMeasurementActivityId,
    fact.foregroundHistoryMeasurementActivityId,
    fact.schedulingRouteId,
    Number(fact.force),
  )
  for (const target of fact.targets)
    db.prepare('INSERT INTO decision_task_targets VALUES (?,?,?)').run(
      id,
      target.blockNumber,
      target.measurementActivityId,
    )
}

function installDecision(context: TargetInstallation, fact: Fact<'decision'>): void {
  const { db } = context
  const id = fact.activityId
  if (
    db
      .prepare(
        'UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=? AND endActivityId IS NULL',
      )
      .run(id, fact.taskStartActivityId).changes !== 1n
  )
    throw new Error('Construction lost an uncompleted decision task')
  const r = fact.record
  db.prepare(
    'INSERT INTO decisions(activityId,decisionKey,lowerTolerance,Hkv,Hquality,J,Bnow,Kcache,HStatus,qualityStatus,' +
      'JStatus,BStatus,KStatus,modelRule,netMeasurementActivityId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    r.decisionKey,
    r.lowerTolerance,
    r.Hkv,
    r.Hquality,
    r.J,
    r.Bnow,
    r.Kcache,
    r.HStatus,
    r.qualityStatus,
    r.JStatus,
    r.BStatus,
    r.KStatus,
    r.modelRule,
    r.netMeasurementActivityId,
  )
  for (const choice of fact.choices)
    db.prepare('INSERT INTO decision_choices VALUES (?,?,?,?)').run(
      id,
      choice.blockNumber,
      choice.targetRepresentation,
      choice.retentionLevel,
    )
  ratings(db, id, fact.ratings)
  for (const number of fact.authorizedBlockNumbers)
    db.prepare('INSERT INTO authorized_applications VALUES (?,?)').run(id, number)
  for (const e of fact.cacheEvidence)
    db.prepare('INSERT INTO decision_cache_evidence VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      id,
      e.routeId,
      e.priceActivityId,
      e.postTierOrdinal,
      e.referenceStatus,
      e.referenceInputHash,
      e.sharedPrefixTokens,
      e.rewritePosition,
      e.rebuildTokens,
      e.intersectionStatus,
      e.referenceAlternativesJson,
    )
  for (const t of fact.tierTerms)
    db.prepare('INSERT INTO decision_tier_terms VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      id,
      t.tierOrdinal,
      t.boundarySettlementActivityId,
      t.previewMeasurementActivityId,
      t.supportStartActivityId,
      t.priorEvidenceCalls,
      t.inputTokens,
      t.normalMissTokens,
      t.hotReferenceInputHash,
      t.outputMeasurementActivityId,
      t.termStatus,
    )
  for (const t of fact.uncachedTargets)
    db.prepare('INSERT INTO decision_uncached_targets VALUES (?,?,?,?,?)').run(
      id,
      t.blockNumber,
      t.classification,
      t.rangeStart,
      t.rangeEnd,
    )
  projectDecisionCurrent(db, id)
}

function installBeforeAdoption(context: TargetInstallation, fact: Fact<'before-adoption'>): void {
  const { db } = context
  const id = fact.activityId
  if (
    db
      .prepare(
        'UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=? WHERE activityId=?' +
          ' AND beforeAdoptionActivityId IS NULL',
      )
      .run(fact.measurementActivityId, id, fact.decisionActivityId).changes !== 1n
  )
    throw new Error('Construction cannot reselect an adopted before')
  try {
    readAdoptedBeforeSource(db, fact.decisionActivityId)
  } catch (cause) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Construction lost its promised adopted-before source', { cause })
    throw cause
  }
}

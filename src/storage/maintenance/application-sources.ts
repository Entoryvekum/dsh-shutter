import { validRecordedChoice } from '../../maintenance/block.js'
import type { DatabaseSync } from 'node:sqlite'
import { readDecisionContextSource, validateDecisionCallEnd } from './decision-sources.js'
import { readContextControls } from '../accounting/context-source.js'
import { readInputQualityBaseline } from '../accounting/quality-period.js'
import { readBlockSample } from '../reads/reads.js'
import { DomainCommandRejected, integer, text } from '../core/sql-domain.js'
import { activityBasis, activityId, rawCut } from '../primitives.js'
import type { ActivityId, BlockNumber, BlockRepresentation } from '../primitives.js'
import type { AdoptedBeforeSource, ApplicationAfterReference } from './maintenance-types.js'

/** Pure point proof of an already accepted permanent application. It neither recalculates
 * original economics nor applies today's protection/exhaustion to an old authorization. */
export function validateApplicationSource(
  database: DatabaseSync,
  decision: ActivityId,
  number: BlockNumber,
): BlockRepresentation {
  if (!database.isTransaction)
    throw new Error('Application source requires its consistent transaction')
  const row = readApplicationAuthorization(database, decision, number)
  const original = readDecisionContextSource(
    database,
    activityId(integer(row.contextMeasurementActivityId)),
  )
  if (BigInt(original.history) !== row.foregroundHistoryMeasurementActivityId)
    throw new Error('Application changed its original task history')
  const selected = database
    .prepare(
      'SELECT sample.*,context.basisActivityId,actual.kind,' +
        'contextSource.kind AS contextKind FROM block_measurements AS sample\n  ' +
        '  LEFT JOIN activities AS actual ON ' +
        'actual.activityId=sample.activityId LEFT JOIN local_measurements AS ' +
        'context ON context.activityId=sample.contextMeasurementActivityId\n    ' +
        'LEFT JOIN activities AS contextSource ON ' +
        'contextSource.activityId=context.activityId WHERE sample.activityId=? ' +
        'AND sample.blockNumber=?',
    )
    .get(integer(row.sampleId), number)
  if (
    selected === undefined ||
    selected.kind !== 'block-measurement' ||
    selected.contextKind !== 'local-measurement'
  )
    throw new Error('Application lost its original target sample')
  const sample = readBlockSample(database, selected)
  const choice = text(row.targetRepresentation)
  if (
    choice === sample.sourceRepresentation ||
    !validRecordedChoice(sample.sourceRepresentation, choice, row.distilledPayloadId !== null) ||
    sample.ratingActivityId === null ||
    sample.basisActivityId > original.basis
  )
    throw new Error('Application is not a real downgrade of its original prepared sample')
  if (
    choice === 'hidden'
      ? row.retentionLevel !== null
      : row.retentionLevel === null ||
        integer(row.retentionLevel) < 1 ||
        integer(row.retentionLevel) > 4
  )
    throw new Error('Application choice lost its final rating semantics')
  readBeforeReference(database, decision)
  return sample.sourceRepresentation
}

/** Pure permanent authorization/plan/successful-end proof. No current economics,
 * protection, or unfinished-task gate participates in this accepted source. */
function readApplicationAuthorization(
  database: DatabaseSync,
  decision: ActivityId,
  number: BlockNumber,
) {
  const row = database
    .prepare(
      'SELECT authorization.blockNumber,choice.targetRepresentation,' +
        'choice.retentionLevel,choice.distilledPayloadId,decision.decisionKey,\n      actual.kind AS ' +
        'decisionKind,actual.resultOfActivityId AS taskId,\n      ' +
        'task.endActivityId AS taskEnd,task.contextMeasurementActivityId,' +
        'context.kind AS contextKind,context.basisActivityId AS inputBasis,' +
        'context.inputTokens AS beforeTokens,\n      contextSource.kind AS ' +
        'contextSourceKind,task.foregroundHistoryMeasurementActivityId,\n      ' +
        'plan.activityId AS planId,plan.kind AS planKind,plan.basisActivityId ' +
        'AS planBasis,plan.inputTokens AS afterTokens,' +
        'plan.decisionTaskStartActivityId AS planTask,\n      planSource.kind ' +
        'AS planSourceKind,plan.dependsOnActivityId AS callEnd,' +
        'call.taskStartActivityId AS callTask,call.startActivityId AS ' +
        'callStart,\n      end.kind AS endKind,end.resultOfActivityId AS ' +
        'endStart,start.kind AS callKind,\n      target.measurementActivityId ' +
        'AS sampleId,taskSource.kind AS taskKind\n    FROM ' +
        'authorized_applications AS authorization\n    LEFT JOIN ' +
        'decision_choices AS choice ON ' +
        'choice.decisionActivityId=authorization.decisionActivityId AND ' +
        'choice.blockNumber=authorization.blockNumber\n    LEFT JOIN decisions ' +
        'AS decision ON decision.activityId=authorization.decisionActivityId ' +
        'LEFT JOIN activities AS actual ON ' +
        'actual.activityId=decision.activityId\n    LEFT JOIN decision_tasks AS ' +
        'task ON task.startActivityId=actual.resultOfActivityId LEFT JOIN ' +
        'activities AS taskSource ON ' +
        'taskSource.activityId=task.startActivityId\n    LEFT JOIN ' +
        'local_measurements AS context ON ' +
        'context.activityId=task.contextMeasurementActivityId LEFT JOIN ' +
        'activities AS contextSource ON ' +
        'contextSource.activityId=context.activityId\n    LEFT JOIN ' +
        'local_measurements AS plan ON ' +
        'plan.activityId=decision.netMeasurementActivityId LEFT JOIN ' +
        'activities AS planSource ON planSource.activityId=plan.activityId\n    ' +
        'LEFT JOIN maintenance_calls AS call ON ' +
        'call.endActivityId=plan.dependsOnActivityId LEFT JOIN activities AS ' +
        'end ON end.activityId=call.endActivityId\n    LEFT JOIN activities AS ' +
        'start ON start.activityId=call.startActivityId\n    LEFT JOIN ' +
        'decision_task_targets AS target ON ' +
        'target.taskStartActivityId=task.startActivityId AND ' +
        'target.blockNumber=authorization.blockNumber\n    WHERE ' +
        'authorization.decisionActivityId=? AND authorization.blockNumber=?',
    )
    .get(decision, number)
  if (
    row === undefined ||
    row.decisionKind !== 'decision' ||
    row.taskKind !== 'decision-task-start' ||
    row.taskEnd !== BigInt(decision) ||
    row.contextKind !== 'context' ||
    row.contextSourceKind !== 'local-measurement' ||
    row.planKind !== 'plan' ||
    row.planSourceKind !== 'local-measurement' ||
    row.planTask !== row.taskId ||
    row.planBasis !== row.inputBasis ||
    row.callTask !== row.taskId ||
    row.endKind !== 'maintenance-call-end' ||
    row.callKind !== 'maintenance-call-start' ||
    row.endStart !== row.callStart ||
    row.sampleId === null
  )
    throw new Error('Application lost its real authorized task/choice/plan source')
  if (
    text(row.decisionKey).length === 0 ||
    integer(row.contextMeasurementActivityId) >= integer(row.taskId) ||
    integer(row.taskId) >= integer(row.callStart) ||
    integer(row.callStart) >= integer(row.callEnd) ||
    integer(row.callEnd) >= integer(row.planId) ||
    integer(row.planId) >= decision ||
    integer(row.beforeTokens) <= integer(row.afterTokens)
  )
    throw new Error('Application has invalid actual authorization/plan order')
  // This end is already promised by an accepted authorization. An ordinary admission
  // rejection here is persisted-source corruption, not permission to reinterpret it unknown.
  try {
    validateDecisionCallEnd(
      database,
      activityId(integer(row.taskId)),
      activityId(integer(row.callEnd)),
    )
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Authorized application lost its successful maintenance response', { cause })
    throw cause
  }
  return row
}

/** Pure common adoption proof. Explicit execution and ordinary authorization/inspection
 * share this scalar path; current quality/protection and large control deltas are not inputs. */
export function readBeforeReference(
  database: DatabaseSync,
  decision: ActivityId,
): Omit<AdoptedBeforeSource, 'controlOverrides'> | null {
  if (!database.isTransaction)
    throw new Error('Adopted before source requires its consistent transaction')
  const row = database
    .prepare(
      'SELECT decision.beforeMeasurementActivityId,' +
        'decision.beforeAdoptionActivityId,actual.kind,' +
        'actual.resultOfActivityId,\n    task.endActivityId,taskParent.kind AS ' +
        'taskKind,adoption.kind AS adoptionKind,adoption.resultOfActivityId AS ' +
        'adoptionResult\n    FROM decisions AS decision LEFT JOIN activities AS ' +
        'actual ON actual.activityId=decision.activityId\n    LEFT JOIN ' +
        'decision_tasks AS task ON ' +
        'task.startActivityId=actual.resultOfActivityId LEFT JOIN activities ' +
        'AS taskParent ON taskParent.activityId=task.startActivityId\n    LEFT ' +
        'JOIN activities AS adoption ON ' +
        'adoption.activityId=decision.beforeAdoptionActivityId\n    WHERE ' +
        'decision.activityId=?',
    )
    .get(decision)
  if (row === undefined) throw new DomainCommandRejected('Application decision does not exist')
  if (
    row.kind !== 'decision' ||
    row.taskKind !== 'decision-task-start' ||
    row.resultOfActivityId === null ||
    row.endActivityId !== BigInt(decision) ||
    (row.beforeMeasurementActivityId === null) !== (row.beforeAdoptionActivityId === null)
  )
    throw new Error('Application lost its actual decision/adoption source')
  if (row.beforeMeasurementActivityId === null) {
    if (
      database
        .prepare('SELECT 1 FROM replacement_receipts WHERE decisionActivityId=? LIMIT 1')
        .get(decision) !== undefined
    )
      throw new Error('Applied receipt has no adopted actual before')
    return null
  }
  const id = activityId(integer(row.beforeMeasurementActivityId))
  const adoption = activityId(integer(row.beforeAdoptionActivityId))
  let source: ReturnType<typeof readDecisionContextSource>
  try {
    source = readDecisionContextSource(database, id)
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Application lost its promised ordinary before', { cause })
    throw cause
  }
  if (
    decision >= id ||
    id >= adoption ||
    source.basis < decision ||
    row.adoptionKind !== 'before-adoption' ||
    row.adoptionResult !== null
  )
    throw new Error('Application before violates its real d<m<a/source basis')
  return { measurement: source.context, adoptionActivityId: adoption, rawEnd: source.rawEnd }
}

/** Pure historical finalness at a selected verified receipt A. Callers prove that receipt's
 * raw/authorization identity before this narrow source read. The immutable authorized keys
 * and receipts <=A own completion; today's pending/current/quality never rejudge it. The
 * returned after is a promised address, validated through readApplicationAfterReference by
 * the caller that consumes it. No fact, control body or new completion is created here. */
export function readHistoricalReceiptAfter(
  database: DatabaseSync,
  decision: ActivityId,
  receipt: ActivityId,
): ActivityId | null {
  if (!database.isTransaction)
    throw new Error('Historical receipt completion requires its consistent transaction')
  if (
    database
      .prepare('SELECT 1 FROM replacement_receipts WHERE activityId=? AND decisionActivityId=?')
      .get(receipt, decision) === undefined
  )
    throw new Error('Historical completion lost its selected permanent receipt')
  const completion = database
    .prepare(
      'SELECT afterMeasurementActivityId FROM compression_completions WHERE ' +
        'activityId=? AND decisionActivityId=?',
    )
    .get(receipt, decision)
  const uncovered = database
    .prepare(
      'SELECT 1 FROM authorized_applications AS authorized WHERE ' +
        'authorized.decisionActivityId=? AND NOT EXISTS (\n    SELECT 1 FROM ' +
        'replacement_receipts AS received WHERE ' +
        'received.decisionActivityId=authorized.decisionActivityId\n    AND ' +
        'received.blockNumber=authorized.blockNumber AND ' +
        'received.activityId<=?) LIMIT 1',
    )
    .get(decision, receipt)
  if ((uncovered === undefined) !== (completion !== undefined))
    throw new Error(
      uncovered === undefined
        ? 'Historically final receipt lost its complete after'
        : 'Historically partial receipt has a final completion',
    )
  return completion === undefined
    ? null
    : activityId(integer(completion.afterMeasurementActivityId))
}
/** Pure addressed control expansion. Ordinary permanent-authorization/inspection proof above
 * uses only the narrow reference helper; it does not fetch a large tools/history delta. */
export function readAdoptedBeforeSource(
  database: DatabaseSync,
  decision: ActivityId,
): AdoptedBeforeSource | null {
  const source = readBeforeReference(database, decision)
  if (source === null) return null
  return {
    ...source,
    controlOverrides: readContextControls(database, source.measurement.activityId),
  }
}
/** Pure explicit after/control path. after.NULL means controls live at its adopted before,
 * not that this consumer may use the after/latest header defaults. No new reading is created. */
export function readApplicationAfterReference(
  database: DatabaseSync,
  id: ActivityId,
): ApplicationAfterReference {
  if (!database.isTransaction)
    throw new Error('Application after source requires its consistent transaction')
  const row = database
    .prepare(
      'SELECT reading.kind,reading.basisActivityId,' +
        'reading.dependsOnActivityId,reading.inputTokens,' +
        'reading.foregroundHistoryMeasurementActivityId,\n    ' +
        'reading.baselineMeasurementActivityId,reading.controlOverridesJson IS ' +
        'NULL AS inheritedControls,actual.kind AS actualKind,' +
        'actual.resultOfActivityId,\n    completion.activityId AS ' +
        'completedReceipt,completion.decisionActivityId,receipt.activityId AS ' +
        'receiptId,receipt.blockNumber,authorization.blockNumber AS ' +
        'authorizedBlock,decision.decisionKey,\n    raw.seq,parent.kind AS ' +
        'rawKind,parent.resultOfActivityId AS rawResult\n    FROM ' +
        'local_measurements AS reading LEFT JOIN activities AS actual ON ' +
        'actual.activityId=reading.activityId\n    LEFT JOIN ' +
        'compression_completions AS completion ON ' +
        'completion.activityId=reading.dependsOnActivityId AND ' +
        'completion.afterMeasurementActivityId=reading.activityId\n    LEFT ' +
        'JOIN replacement_receipts AS receipt ON ' +
        'receipt.activityId=completion.activityId AND ' +
        'receipt.decisionActivityId=completion.decisionActivityId\n    LEFT ' +
        'JOIN authorized_applications AS authorization ON ' +
        'authorization.decisionActivityId=receipt.decisionActivityId AND ' +
        'authorization.blockNumber=receipt.blockNumber\n    LEFT JOIN decisions ' +
        'AS decision ON decision.activityId=completion.decisionActivityId\n    ' +
        'LEFT JOIN raw_events AS raw ON raw.activityId=receipt.activityId LEFT ' +
        'JOIN activities AS parent ON parent.activityId=raw.activityId\n    ' +
        'WHERE reading.activityId=?',
    )
    .get(id)
  if (row === undefined) throw new DomainCommandRejected('Application after does not exist')
  if (
    row.kind !== 'after' ||
    row.actualKind !== 'local-measurement' ||
    row.resultOfActivityId !== null ||
    row.inheritedControls !== 1n ||
    row.baselineMeasurementActivityId !== BigInt(id) ||
    row.receiptId === null ||
    row.authorizedBlock !== row.blockNumber ||
    row.completedReceipt !== row.receiptId ||
    row.dependsOnActivityId !== row.receiptId ||
    row.basisActivityId !== row.receiptId ||
    row.decisionKey === null ||
    row.rawKind !== 'raw-event' ||
    row.rawResult !== null ||
    integer(row.receiptId) >= id
  )
    throw new Error('Application after lost its final receipt/control source')
  const basis = activityBasis(integer(row.basisActivityId))
  const period = readInputQualityBaseline(database, basis)
  if (
    period === null ||
    period.activityId !== id ||
    period.kind !== 'after' ||
    period.dependsOnActivityId !== integer(row.receiptId)
  )
    throw new Error('Application after lost its real quality baseline')
  const decision = activityId(integer(row.decisionActivityId))
  const before = readBeforeReference(database, decision)
  if (before === null || before.adoptionActivityId >= integer(row.receiptId))
    throw new Error('Application after lost its original adopted before')
  return {
    measurement: {
      activityId: id,
      kind: 'after',
      basisActivityId: basis,
      dependsOnActivityId: activityId(integer(row.dependsOnActivityId)),
      inputTokens: integer(row.inputTokens),
      foregroundHistoryMeasurementActivityId: activityId(
        integer(row.foregroundHistoryMeasurementActivityId),
      ),
      baselineMeasurementActivityId: id,
    },
    rawEnd: rawCut(integer(row.seq) + 1),
    decisionActivityId: decision,
    decisionKey: text(row.decisionKey),
    before,
  }
}

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { readImmutableBlockSources } from '../reads/block-current-sources.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readHistoryCoverage } from '../accounting/context-source.js'
import { readDecisionContextSource } from './decision-sources.js'
import { readBlockOriginalSources, readBlockSample, readBlockRatingSource } from '../reads/reads.js'
import {
  DomainCommandRejected,
  integer,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { readMaintenanceTaskSource } from './task-sources.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq, routeId } from '../primitives.js'
import type { ActivityId, RawCut } from '../primitives.js'
import type {
  MaintenanceTaskPreparation,
  ReadMaintenanceTaskPreparation,
} from './maintenance-types.js'
import type { TaskPreparationBlock } from './block-types.js'

/** Pure exact execution-source selection, detached before the first worker IO. Neither
 * this selector nor a cold task with no end grants a new transient execution owner. */
export function prepareMaintenanceTaskPreparation(
  original: ReadMaintenanceTaskPreparation,
): ReadMaintenanceTaskPreparation {
  const input = JSON.parse(canonicalJson(original)) as ReadMaintenanceTaskPreparation
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).join(',') !== 'taskStartActivityId'
  )
    throw new TypeError('Maintenance preparation requires one exact task identity')
  activityId(input.taskStartActivityId)
  return input
}
function promised<T>(read: () => T): T {
  try {
    return read()
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Maintenance task lost its promised fixed preparation source', { cause })
    throw cause
  }
}
function blockSource(database: DatabaseSync, number: number, cut: RawCut, sealBound: number) {
  const row = readImmutableBlockSources(database, number)
  if (row === undefined || row.sealActivityId === null || integer(row.sealActivityId) > sealBound)
    throw new Error('Maintenance preparation lost its original covered sealed target')
  const original = readBlockOriginalSources(database, blockNumber(number), cut)
  const startRaw = original.find((raw) => raw.seq === integer(row.startTagSeq))
  const endRaw = original.find((raw) => raw.seq === integer(row.endTagSeq))
  if (startRaw === undefined || endRaw === undefined)
    throw new Error('Maintenance preparation lost its real original start/end membership')
  const block: TaskPreparationBlock = {
    blockNumber: blockNumber(number),
    hash: text(row.hash),
    sealActivityId: activityId(integer(row.sealActivityId)),
    startRaw,
    endRaw,
    original,
  }
  return [block, row] as const
}

/** Pure one-view sources for a NEW real task execution, before any model call/end exists.
 * Original seal/mI/sample facts are used even after later summary/current changes. Body
 * addresses remain cold; actual same-cut raw/projection/controls still belong to the real
 * source owner/sole producer. Completed task sources remain legal for cold call graph reads
 * through readMaintenanceTaskSource; only this execution-source entry rejects an actual end. */
export function readMaintenanceTaskPreparation(
  database: DatabaseSync,
  original: ReadMaintenanceTaskPreparation,
): MaintenanceTaskPreparation {
  const input = prepareMaintenanceTaskPreparation(original)
  return transaction(database, false, () => {
    const root = database
      .prepare(
        'SELECT actual.kind FROM enrollments AS enrollment ' +
          'LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1',
      )
      .get()
    if (root === undefined) throw new DomainCommandRejected('Session is not managed')
    if (root.kind !== 'enrollment')
      throw new Error('Maintenance preparation lost its actual enrollment')
    const source = readMaintenanceTaskSource(database, input.taskStartActivityId)
    if (source.endActivityId !== null)
      throw new DomainCommandRejected('Completed maintenance task cannot start another execution')
    const base = {
      taskStartActivityId: input.taskStartActivityId,
      basisActivityId: source.basisActivityId,
      rawEnd: source.rawEnd,
    }
    if (source.purpose === 'summary') {
      const targets = database
        .prepare(
          'SELECT blockNumber FROM summary_targets WHERE batchStartActivityId=? ORDER BY blockNumber',
        )
        .all(input.taskStartActivityId)
        .map(
          (target) =>
            blockSource(
              database,
              integer(target.blockNumber),
              source.rawEnd,
              source.sourceEndActivityId,
            )[0],
        )
      if (targets.length === 0)
        throw new Error('Summary preparation lost its original full target set')
      return {
        ...base,
        purpose: 'summary',
        sourceEndActivityId: source.sourceEndActivityId,
        sourceEndRaw: source.sourceEndRaw,
        foregroundHistoryMeasurementActivityId: source.foregroundHistoryMeasurementActivityId,
        instructionPayloadId: source.instructionPayloadId,
        targets,
      }
    }
    return readDecisionPreparation(database, input, source, base)
  })
}

/** Pure frozen decision preparation; context/history precede route and target reads. */
function readDecisionPreparation(
  database: DatabaseSync,
  input: ReadMaintenanceTaskPreparation,
  source: Extract<ReturnType<typeof readMaintenanceTaskSource>, { purpose: 'decision' }>,
  base: Pick<MaintenanceTaskPreparation, 'taskStartActivityId' | 'basisActivityId' | 'rawEnd'>,
): Extract<MaintenanceTaskPreparation, { purpose: 'decision' }> {
  const context = promised(() =>
    readDecisionContextSource(database, source.contextMeasurementActivityId),
  )
  const history = promised(() => readHistoryCoverage(database, context.history, source.rawEnd))
  const route = database
    .prepare(
      `SELECT task.force,route.routeId,route.provider,route.model FROM decision_tasks AS task
      LEFT JOIN routes AS route ON route.routeId=task.schedulingRouteId WHERE task.startActivityId=?`,
    )
    .get(input.taskStartActivityId)
  if (
    route === undefined ||
    route.routeId === null ||
    (route.force !== 0n && route.force !== 1n) ||
    text(route.provider).length === 0 ||
    text(route.model).length === 0
  )
    throw new Error('Decision preparation lost its original scheduling route/force')
  const targets = database
    .prepare(
      'SELECT target.blockNumber AS targetNumber,sample.*,context.basisActivityId,actual.kind,contextParent.kind ' +
        `AS contextKind
      FROM decision_task_targets AS target ` +
        'LEFT JOIN block_measurements AS sample ON sample.activityId=target.measurementActivityId' +
        ` AND sample.blockNumber=target.blockNumber
      LEFT JOIN activities AS actual ON actual.activityId=sample.activityId ` +
        `LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId
      LEFT JOIN activities AS contextParent ON contextParent.activityId=context.activityId` +
        ' WHERE target.taskStartActivityId=? ORDER BY target.blockNumber',
    )
    .all(input.taskStartActivityId)
    .map((row) => readPreparationDecisionTarget(database, input.taskStartActivityId, source, row))
  if (targets.length === 0)
    throw new Error('Decision preparation lost its original complete targets')
  return {
    ...base,
    purpose: 'decision',
    ...decisionPositions(database, source.rawEnd, source.basisActivityId),
    context: context.context,
    history: {
      activityId: context.history,
      dependsOnActivityId: activityId(integer(history.dependsOnActivityId)),
      sourceRawEnd: rawCut(integer(history.seq) + 1),
      reading: {
        tokens: integer(history.tokens),
        anchorStartSeq: rawSeq(integer(history.anchorStartSeq)),
        conversionBoundarySeq: rawCut(integer(history.conversionBoundarySeq)),
        anchorOffset: signedInteger(history.anchorOffset),
      },
    },
    schedulingRoute: {
      routeId: routeId(integer(route.routeId)),
      provider: text(route.provider),
      model: text(route.model),
    },
    force: route.force === 1n,
    targets,
  }
}

/** Pure location read at the task cut. Later seals and queued user inputs are outside I. */
function decisionPositions(database: DatabaseSync, end: RawCut, basis: number) {
  const block = database
    .prepare(
      'SELECT number,endTagSeq FROM blocks WHERE startTagSeq<? ORDER BY startTagSeq DESC LIMIT 1',
    )
    .get(end)
  const user = database
    .prepare(
      'SELECT member.blockNumber FROM user_inputs u JOIN raw_events r ON r.activityId=u.eventActivityId ' +
        'LEFT JOIN block_sources member ON member.seq=r.seq WHERE u.eventActivityId<=? AND r.seq<? ORDER BY u.eventActivityId DESC LIMIT 1',
    )
    .get(basis, end)
  return {
    openBlock:
      block && (block.endTagSeq === null || integer(block.endTagSeq) >= end)
        ? blockNumber(integer(block.number))
        : null,
    latestUserBlock:
      user && user.blockNumber !== null ? blockNumber(integer(user.blockNumber)) : null,
  }
}

/** Pure original target/sample/rating decode. Later current ratings never replace this source. */
function readPreparationDecisionTarget(
  database: DatabaseSync,
  taskStartActivityId: ActivityId,
  source: Extract<ReturnType<typeof readMaintenanceTaskSource>, { purpose: 'decision' }>,
  row: Record<string, SQLOutputValue>,
) {
  if (
    row.kind !== 'block-measurement' ||
    row.contextKind !== 'local-measurement' ||
    row.blockNumber !== row.targetNumber
  )
    throw new Error('Decision preparation lost its original target sample')
  const sample = readBlockSample(database, row)
  const [block, summary] = blockSource(
    database,
    sample.blockNumber,
    source.rawEnd,
    source.basisActivityId,
  )
  if (
    sample.activityId >= taskStartActivityId ||
    sample.basisActivityId > source.basisActivityId ||
    sample.ratingActivityId === null ||
    sample.sourceRepresentation === 'hidden' ||
    summary.summaryActivityId === null ||
    integer(summary.summaryActivityId) >= taskStartActivityId
  )
    throw new Error('Decision preparation changed its frozen prepared target source')
  if (
    sample.ratingActivityId > source.basisActivityId &&
    BigInt(sample.ratingActivityId) !== summary.summaryActivityId
  )
    throw new Error('Decision preparation borrowed a later noninitial rating')
  const rating = readBlockRatingSource(database, block.blockNumber, sample.ratingActivityId)
  return {
    ...block,
    sample,
    rating,
    summary: {
      completionActivityId: activityId(integer(summary.summaryActivityId)),
      reducedPayloadId: text(summary.reducedId),
      minimalPayloadId: text(summary.minimalId),
      auditPayloadId: text(summary.auditId),
    },
  }
}

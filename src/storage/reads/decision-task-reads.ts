import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  readApplicationAfterReference,
  readBeforeReference,
  readHistoricalReceiptAfter,
  validateApplicationSource,
} from '../maintenance/application-sources.js'
import { readDecisionContextSource } from '../maintenance/decision-sources.js'
import {
  prepareLoadedTaskSelection,
  readLoadedTaskRange,
  taskActivityBounds,
  inTaskRange,
} from './loaded-task-range.js'
import type { LoadedTaskRange, LoadedTaskSelection } from './loaded-task-range.js'
import { readBlockSample, readRawReferenceRow, readRawRefsInTransaction } from './reads.js'
import { DomainCommandRejected, integer, transaction } from '../core/sql-domain.js'
import { readMaintenanceTaskSource } from '../maintenance/task-sources.js'
import { activityId, blockNumber, rawSeq } from '../primitives.js'
import type { ActivityId, BlockNumber } from '../primitives.js'
import type { RawRef } from '../core/source-types.js'

export interface DecisionTaskSelection extends LoadedTaskSelection {}
export interface DecisionTaskReference {
  readonly startActivityId: ActivityId
  /** No accepted d is not evidence of a running executor. */
  readonly endActivityId: ActivityId | null
  readonly contextMeasurementActivityId: ActivityId
  readonly anchor: RawRef
  readonly compression: null | {
    readonly decisionActivityId: ActivityId
    readonly authorizedTargets: number
    readonly receivedTargets: number
    readonly before: null | {
      readonly measurementActivityId: ActivityId
      readonly adoptionActivityId: ActivityId
      readonly inputTokens: number
    }
    readonly completion: null | {
      readonly receipt: RawRef
      readonly afterMeasurementActivityId: ActivityId
      readonly inputTokens: number
    }
  }
}
export interface DecisionTaskPage extends LoadedTaskRange {
  readonly items: readonly DecisionTaskReference[]
  readonly refreshed: readonly DecisionTaskReference[]
  readonly nextCursor: ActivityId | null
  readonly hasMore: boolean
}

/** Pure detached domain selection before any worker IO. */
export function prepareDecisionTaskSelection(
  original: DecisionTaskSelection,
): DecisionTaskSelection {
  return prepareLoadedTaskSelection(original, 'decision')
}
function promised<T>(read: () => T): T {
  try {
    return read()
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Decision task lost its promised original source', { cause })
    throw cause
  }
}

/** Pure addressed historical proof in the caller's short read view. Original task/sample
 * identity and permanent receipt coverage are read without today's eligibility, pricing,
 * mutable quality totals or response/control bodies. Never use the new-acceptance reader. */
export function readDecisionTaskReference(
  database: DatabaseSync,
  id: ActivityId,
): DecisionTaskReference {
  if (!database.isTransaction)
    throw new Error('Decision task reference requires its consistent read transaction')
  const source = readMaintenanceTaskSource(database, id)
  if (source.purpose !== 'decision')
    throw new DomainCommandRejected('Requested task is not a decision task')
  const context = promised(() =>
    readDecisionContextSource(database, source.contextMeasurementActivityId),
  )
  const anchor = readRawRefsInTransaction(database, {
    fromSeq: rawSeq(source.rawEnd - 1),
    toSeq: source.rawEnd,
  })[0]
  if (
    anchor === undefined ||
    anchor.activityId !== context.context.dependsOnActivityId ||
    source.rawEnd !== context.rawEnd
  )
    throw new Error('Decision task lost its original input anchor')
  const targets = database
    .prepare(
      `SELECT target.blockNumber AS targetNumber,sample.*,context.basisActivityId,actual.kind,` +
        `contextParent.kind AS contextKind,
      choice.blockNumber AS chosenNumber FROM decision_task_targets AS target
    LEFT JOIN block_measurements AS sample ON sample.activityId=target.measurementActivityId` +
        ` AND sample.blockNumber=target.blockNumber
    LEFT JOIN activities AS actual ON actual.activityId=sample.activityId` +
        ` LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId
    LEFT JOIN activities AS contextParent ON contextParent.activityId=context.activityId
    LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=?` +
        ` AND choice.blockNumber=target.blockNumber
    WHERE target.taskStartActivityId=? ORDER BY target.blockNumber`,
    )
    .all(source.endActivityId, id)
  if (targets.length === 0) throw new Error('Decision task lost its original complete target set')
  validateDecisionTaskSamples(database, targets, source)
  const base = {
    startActivityId: id,
    endActivityId: source.endActivityId,
    contextMeasurementActivityId: source.contextMeasurementActivityId,
    anchor,
  }
  if (source.endActivityId === null) return { ...base, compression: null }
  const d = source.endActivityId
  if (database.prepare('SELECT 1 FROM decisions WHERE activityId=?').get(d) === undefined)
    throw new Error('Decision task lost its actual accepted decision')
  if (
    database
      .prepare('SELECT COUNT(*) AS n FROM decision_choices WHERE decisionActivityId=?')
      .get(d)!.n !== BigInt(targets.length)
  )
    throw new Error('Decision task changed its complete accepted choice set')
  const authorization = database
    .prepare(
      'SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber',
    )
    .all(d)
  const before = promised(() => readBeforeReference(database, d))
  const completion = database
    .prepare(
      'SELECT activityId,afterMeasurementActivityId FROM compression_completions WHERE decisionActivityId=?',
    )
    .get(d)
  if (authorization.length === 0) {
    if (
      before !== null ||
      completion !== undefined ||
      database
        .prepare('SELECT 1 FROM replacement_receipts WHERE decisionActivityId=? LIMIT 1')
        .get(d) !== undefined
    )
      throw new Error('Unauthorised decision has actual application facts')
    return { ...base, compression: null }
  }
  const authorized = new Set(authorization.map((row) => blockNumber(integer(row.blockNumber))))
  for (const number of authorized) promised(() => validateApplicationSource(database, d, number))
  const receipts = readCompressionReceipts(database, d, authorized, before)
  const completed = readCompressionCompletion(database, d, receipts, completion)
  return {
    ...base,
    compression: {
      decisionActivityId: d,
      authorizedTargets: authorization.length,
      receivedTargets: receipts.length,
      before:
        before === null
          ? null
          : {
              measurementActivityId: before.measurement.activityId,
              adoptionActivityId: before.adoptionActivityId,
              inputTokens: before.measurement.inputTokens,
            },
      completion: completed,
    },
  }
}

/** Prove each selected task sample/complete choice at its original basis. */
function validateDecisionTaskSamples(
  database: DatabaseSync,
  targets: readonly Record<string, SQLOutputValue>[],
  source: ReturnType<typeof readMaintenanceTaskSource>,
): void {
  for (const target of targets) {
    if (
      target.kind !== 'block-measurement' ||
      target.contextKind !== 'local-measurement' ||
      target.blockNumber !== target.targetNumber ||
      (source.endActivityId !== null && target.chosenNumber === null)
    )
      throw new Error('Decision task lost its original target sample or complete choice')
    const sample = readBlockSample(database, target)
    if (sample.ratingActivityId === null || sample.basisActivityId > source.basisActivityId)
      throw new Error('Decision task changed its original prepared sample')
  }
}

/** Actual permanent receipt sources only, after authorization/before have been proved. */
function readCompressionReceipts(
  database: DatabaseSync,
  d: ActivityId,
  authorized: ReadonlySet<BlockNumber>,
  before: ReturnType<typeof readBeforeReference>,
): readonly RawRef[] {
  const receipts = database
    .prepare(
      `SELECT receipt.blockNumber,raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind AS activityKind,actual.resultOfActivityId
    FROM replacement_receipts AS receipt LEFT JOIN raw_events AS raw ON raw.activityId=receipt.activityId
    LEFT JOIN activities AS actual ON actual.activityId=raw.activityId WHERE receipt.decisionActivityId=? ORDER BY receipt.activityId`,
    )
    .all(d)
    .map((row) => {
      const raw = readRawReferenceRow(row)
      if (
        !authorized.has(blockNumber(integer(row.blockNumber))) ||
        row.resultOfActivityId !== null ||
        before === null ||
        before.adoptionActivityId >= raw.activityId ||
        (raw.eventType !== 'user/message' && raw.eventType !== 'system/message')
      )
        throw new Error('Decision compression lost its permanent independent receipt source')
      return raw
    })
  return receipts
}

/** Only the retained last receipt can prove this compression's historical after/completion. */
function readCompressionCompletion(
  database: DatabaseSync,
  d: ActivityId,
  receipts: readonly RawRef[],
  completion: Record<string, SQLOutputValue> | undefined,
): NonNullable<DecisionTaskReference['compression']>['completion'] {
  const last = receipts.at(-1)
  let completed: NonNullable<DecisionTaskReference['compression']>['completion'] = null
  if (last !== undefined) {
    const afterId = readHistoricalReceiptAfter(database, d, last.activityId)
    if (afterId !== null) {
      const after = promised(() => readApplicationAfterReference(database, afterId))
      if (
        after.decisionActivityId !== d ||
        after.measurement.dependsOnActivityId !== last.activityId ||
        completion?.activityId !== BigInt(last.activityId)
      )
        throw new Error('Decision compression changed its actual final after source')
      completed = {
        receipt: last,
        afterMeasurementActivityId: afterId,
        inputTokens: after.measurement.inputTokens,
      }
    } else if (completion !== undefined)
      throw new Error('Partial decision compression has an unrelated final completion')
  } else if (completion !== undefined)
    throw new Error('Decision compression completion lost its actual receipt')
  return completed
}

/** Pure loaded-I domain page. Actual context/raw ranges and context->start indexes select
 * only this window; explicit open IDs refresh late d/receipts/after even past the start cursor.
 * Work includes range contexts/candidates, selected original targets/auth and refresh IDs. */
export function readDecisionTasks(
  database: DatabaseSync,
  original: DecisionTaskSelection,
): DecisionTaskPage {
  const input = prepareDecisionTaskSelection(original)
  return transaction(database, false, () => {
    const range = readLoadedTaskRange(database, input.rawRange)
    const candidates: ActivityId[] = []
    const bounds = taskActivityBounds(database, range)
    if (bounds) {
      // A completed replacement belongs to its last real receipt, even when the
      // original input has left the window. Other decisions stay at that input.
      const { lower, upper } = bounds
      const cursor = input.afterStartActivityId ?? 0
      const contexts = database
        .prepare(
          "SELECT activityId FROM local_measurements WHERE kind='context' AND dependsOnActivityId BETWEEN ? AND ? ORDER BY dependsOnActivityId,activityId",
        )
        .all(lower, upper)
      const starts = database.prepare(
        `SELECT startActivityId FROM decision_tasks WHERE contextMeasurementActivityId=? AND startActivityId>?
        AND NOT EXISTS (SELECT 1 FROM compression_completions WHERE decisionActivityId=decision_tasks.endActivityId)
        ORDER BY startActivityId LIMIT ?`,
      )
      for (const context of contexts)
        for (const task of starts.all(integer(context.activityId), cursor, input.limit + 1))
          candidates.push(activityId(integer(task.startActivityId)))
      const receipts = database
        .prepare(
          `SELECT t.startActivityId FROM compression_completions c
           JOIN decision_tasks t ON t.endActivityId=c.decisionActivityId
         WHERE c.activityId BETWEEN ? AND ? AND t.startActivityId>? ORDER BY c.activityId`,
        )
        .all(lower, upper, cursor)
      for (const row of receipts) candidates.push(activityId(integer(row.startActivityId)))
      candidates.sort((a, b) => a - b)
    }
    const cache = new Map<ActivityId, DecisionTaskReference>()
    const read = (id: ActivityId) => {
      let task = cache.get(id)
      if (task === undefined) {
        task = readDecisionTaskReference(database, id)
        if (
          !inTaskRange(task.anchor.seq, input.rawRange) &&
          !inTaskRange(task.compression?.completion?.receipt.seq ?? task.anchor.seq, input.rawRange)
        )
          throw new DomainCommandRejected('Refreshed decision task is outside the loaded raw range')
        cache.set(id, task)
      }
      return task
    }
    const page = candidates.slice(0, input.limit)
    return {
      ...range,
      items: page.map(read),
      refreshed: input.openTaskStartActivityIds.map(read),
      nextCursor: page.at(-1) ?? input.afterStartActivityId,
      hasMore: candidates.length > input.limit,
    }
  })
}

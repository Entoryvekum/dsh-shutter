import { readRawReferenceRow } from './reads.js'
import type { DatabaseSync } from 'node:sqlite'
import {
  prepareLoadedTaskSelection,
  readLoadedTaskRange,
  taskActivityBounds,
  inTaskRange,
} from './loaded-task-range.js'
import type { LoadedTaskRange, LoadedTaskSelection } from './loaded-task-range.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../primitives.js'
import type { ActivityBasis, ActivityId, BlockNumber, RawCut, RawSeq } from '../primitives.js'
import type { RawRef } from '../core/source-types.js'

export interface SummaryTaskSelection extends LoadedTaskSelection {
  /** The UI's actually loaded raw range. A changed range starts its own query/cursor; a cursor
   * from another range never proves that earlier tasks in the new range have been covered. */
  readonly rawRange: { readonly fromSeq: RawSeq; readonly toSeq: RawCut }
  /** A summary-domain start position, not a global activities/history page or source-end order. */
  readonly afterStartActivityId: ActivityId | null
  readonly limit: number
  readonly openTaskStartActivityIds: readonly ActivityId[]
}
export interface SummaryTaskReference {
  readonly startActivityId: ActivityId
  /** Null proves no accepted complete batch, never that an execution is currently running. */
  readonly endActivityId: ActivityId | null
  readonly sourceEndActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  /** Original last-source seal's raw end, including for a retry with fewer remaining targets. */
  readonly anchor: RawRef
  /** A completed batch may still be waiting for its chat position to become final. */
  readonly displayAnchor: RawRef
  readonly awaitingForeground: boolean
  readonly blockNumbers: readonly BlockNumber[]
}
export interface SummaryTaskPage extends LoadedTaskRange {
  readonly items: readonly SummaryTaskReference[]
  readonly refreshed: readonly SummaryTaskReference[]
  readonly nextCursor: ActivityId | null
  readonly hasMore: boolean
}

/** Pure detached external selection. Source positions/cursors need not themselves be surviving
 * activity FKs; open-task identities, in contrast, must resolve to this actual summary domain. */
export function prepareSummaryTaskSelection(original: SummaryTaskSelection): SummaryTaskSelection {
  return prepareLoadedTaskSelection(original, 'summary')
}

/** Pure addressed narrow source proof within the caller's consistent read. Detail readers reuse
 * it without fetching instructions, controls, response/audit bodies, or any other task's history. */
export function readSummaryTaskReference(
  database: DatabaseSync,
  id: ActivityId,
): SummaryTaskReference {
  if (!database.isTransaction)
    throw new Error('Summary task reference requires its consistent read transaction')
  const row = database
    .prepare(
      `SELECT batch.sourceEndActivityId,batch.basisActivityId,batch.endActivityId,` +
        `start.kind AS startKind,start.resultOfActivityId,
      end.kind AS endKind,end.resultOfActivityId AS endStart,seal.kind AS sealKind,` +
        `seal.resultOfActivityId AS sealResult,
      raw.activityId AS rawId,raw.seq,raw.eventType,raw.eventHash,parent.kind AS rawKind,` +
        `instruction.payloadId AS instructionId
    FROM summary_batches AS batch LEFT JOIN activities AS start` +
        ` ON start.activityId=batch.startActivityId
    LEFT JOIN activities AS end ON end.activityId=batch.endActivityId` +
        ` LEFT JOIN activities AS seal ON seal.activityId=batch.sourceEndActivityId
    LEFT JOIN request_payloads AS instruction` +
        ` ON instruction.payloadId=batch.instructionPayloadId
    LEFT JOIN blocks AS source ON source.sealActivityId=batch.sourceEndActivityId` +
        ` LEFT JOIN raw_events AS raw ON raw.seq=source.endTagSeq
    LEFT JOIN activities AS parent ON parent.activityId=raw.activityId` +
        ` WHERE batch.startActivityId=?`,
    )
    .get(id)
  if (row === undefined) throw new DomainCommandRejected('Requested summary task does not exist')
  const source = activityId(integer(row.sourceEndActivityId))
  const basis = activityBasis(integer(row.basisActivityId))
  const end = row.endActivityId === null ? null : activityId(integer(row.endActivityId))
  if (
    row.startKind !== 'summary-batch-start' ||
    row.resultOfActivityId !== null ||
    source > basis ||
    basis >= id ||
    row.sealKind !== 'block-seal' ||
    row.sealResult !== null ||
    row.rawKind !== 'raw-event' ||
    row.rawId === null ||
    row.instructionId === null ||
    integer(row.rawId) >= source ||
    (end !== null &&
      (end <= id || row.endKind !== 'summary-batch-end' || integer(row.endStart) !== id))
  )
    throw new Error('Summary task lost its actual fixed source or completion identity')
  const targets = database
    .prepare(
      `SELECT target.blockNumber,block.sealActivityId,actual.kind FROM summary_targets AS target
    LEFT JOIN blocks AS block ON block.number=target.blockNumber` +
        ` LEFT JOIN activities AS actual ON actual.activityId=block.sealActivityId
    WHERE target.batchStartActivityId=? ORDER BY target.blockNumber`,
    )
    .all(id)
    .map((target) => {
      if (
        target.sealActivityId === null ||
        integer(target.sealActivityId) > source ||
        target.kind !== 'block-seal'
      )
        throw new Error('Summary task target lost its original covered seal')
      return blockNumber(integer(target.blockNumber))
    })
  if (targets.length === 0) throw new Error('Summary task lost its complete target list')
  if (end !== null) validateSummaryTaskCompletion(database, id, end, targets)
  const hash = text(row.eventHash)
  if (!/^[0-9a-f]{64}$/.test(hash))
    throw new Error('Summary source has a damaged complete raw identity')
  const anchor = {
    activityId: activityId(integer(row.rawId)),
    seq: rawSeq(integer(row.seq)),
    eventType: text(row.eventType),
    eventHash: hash,
  }
  return {
    startActivityId: id,
    endActivityId: end,
    sourceEndActivityId: source,
    basisActivityId: basis,
    anchor,
    ...(end === null
      ? { displayAnchor: anchor, awaitingForeground: false }
      : summaryPosition(database, end)),
    blockNumbers: targets,
  }
}

/** Pure completion correspondence proof in the original read transaction. Unfinished tasks
 * never call this helper or read result rows; accepted results are checked before the raw anchor. */
function validateSummaryTaskCompletion(
  database: DatabaseSync,
  id: ActivityId,
  end: ActivityId,
  targets: readonly BlockNumber[],
): void {
  const results = database
    .prepare(
      `SELECT result.blockNumber,result.acceptedAtValidationActivityId,` +
        `validation.kind AS validationKind,checked.status,call.taskStartActivityId,
        reduced.payloadId AS reducedId,minimal.payloadId AS minimalId,` +
        `audit.payloadId AS auditId
      FROM summary_results AS result LEFT JOIN summary_validations AS proof` +
        ` ON proof.activityId=result.acceptedAtValidationActivityId
      LEFT JOIN activities AS validation ON validation.activityId=proof.activityId
      LEFT JOIN summary_validation_targets AS checked` +
        ` ON checked.validationActivityId=proof.activityId` +
        ` AND checked.blockNumber=result.blockNumber
      LEFT JOIN maintenance_calls AS call ON call.endActivityId=proof.callEndActivityId
      LEFT JOIN request_payloads AS reduced ON reduced.payloadId=result.reducedPayloadId` +
        ` LEFT JOIN request_payloads AS minimal ON minimal.payloadId=result.minimalPayloadId
      LEFT JOIN request_payloads AS audit ON audit.payloadId=result.auditPayloadId` +
        ` WHERE result.completionActivityId=? ORDER BY result.blockNumber`,
    )
    .all(end)
  if (
    results.length !== targets.length ||
    results.some(
      (result, index) =>
        integer(result.blockNumber) !== targets[index] ||
        integer(result.acceptedAtValidationActivityId) >= end ||
        result.validationKind !== 'summary-validation' ||
        result.status !== 'accepted' ||
        integer(result.taskStartActivityId) !== id ||
        result.reducedId === null ||
        result.minimalId === null ||
        result.auditId === null,
    )
  ) {
    throw new Error('Completed summary task lost its complete accepted results')
  }
}

/** The foreground lane is serial. Only the last start preceding a boundary can
 * straddle it. An unresolved call delays presentation, never batch acceptance. */
function precedingCall(database: DatabaseSync, at: number) {
  const call = database
    .prepare(
      'SELECT startActivityId,endActivityId FROM foreground_requests WHERE startActivityId<? ORDER BY startActivityId DESC LIMIT 1',
    )
    .get(at)
  if (!call) return undefined
  return {
    start: integer(call.startActivityId),
    end: call.endActivityId === null ? null : integer(call.endActivityId),
  }
}

/** Pure presentation only. The original sealed source is never repointed. */
function summaryPosition(database: DatabaseSync, end: ActivityId) {
  const call = precedingCall(database, end)
  return {
    displayAnchor: eventAt(database, Math.max(end, call?.end ?? end)),
    awaitingForeground: call?.end === null,
  }
}

function eventAt(database: DatabaseSync, position: number): RawRef {
  const row = database
    .prepare(
      `SELECT r.activityId,r.seq,r.eventType,r.eventHash,a.kind AS activityKind FROM raw_events r
      LEFT JOIN activities a ON a.activityId=r.activityId
      WHERE r.activityId<=? ORDER BY r.activityId DESC LIMIT 1`,
    )
    .get(position)
  if (!row) throw new Error('Completed summary lost its preceding event')
  return readRawReferenceRow(row)
}

/** Indexed union of unfinished source seals and actual completions. For a
 * settled call, all completions during it move together to its end. Adjust
 * the two interval cuts instead of looking up every past summary individually. */
function summaryCandidates(
  database: DatabaseSync,
  range: LoadedTaskRange,
  input: SummaryTaskSelection,
) {
  const bounds = taskActivityBounds(database, range)
  if (!bounds) return []
  const { lower, upper } = bounds
  const left = precedingCall(database, lower)
  const right = precedingCall(database, upper)
  const earliest = left?.end != null && left.end >= lower ? left.start : lower
  const latest = right?.end != null && right.end > upper ? right.start : upper
  const cursor = input.afterStartActivityId ?? 0
  const ids: ActivityId[] = []
  const seals = database
    .prepare(
      'SELECT sealActivityId FROM blocks WHERE endTagSeq>=? AND endTagSeq<? AND sealActivityId IS NOT NULL ORDER BY endTagSeq',
    )
    .all(range.rawRange.fromSeq, range.rawRange.toSeq)
  const starts = database.prepare(
    'SELECT startActivityId FROM summary_batches INDEXED BY summary_batches_source_end WHERE sourceEndActivityId=? AND startActivityId>? AND endActivityId IS NULL ORDER BY startActivityId LIMIT ?',
  )
  for (const seal of seals)
    for (const task of starts.all(integer(seal.sealActivityId), cursor, input.limit + 1))
      ids.push(activityId(integer(task.startActivityId)))
  const completed = database
    .prepare(
      'SELECT startActivityId FROM summary_batches WHERE endActivityId BETWEEN ? AND ? AND startActivityId>? ORDER BY endActivityId',
    )
    .all(earliest, latest, cursor)
  for (const row of completed) ids.push(activityId(integer(row.startActivityId)))
  return ids.sort((a, b) => a - b)
}

/** Pure same-view loaded-range page plus addressed old-open refresh. */
export function readSummaryTasks(
  database: DatabaseSync,
  original: SummaryTaskSelection,
): SummaryTaskPage {
  const input = prepareSummaryTaskSelection(original)
  return transaction(database, false, () => {
    const range = readLoadedTaskRange(database, input.rawRange)
    const candidates = summaryCandidates(database, range, input)
    const cache = new Map<ActivityId, SummaryTaskReference>()
    const read = (id: ActivityId) => {
      let task = cache.get(id)
      if (task === undefined) {
        task = readSummaryTaskReference(database, id)
        if (
          !inTaskRange(task.anchor.seq, input.rawRange) &&
          !inTaskRange(task.displayAnchor.seq, input.rawRange) &&
          // A previously addressed in-flight completion can move past the old
          // right edge before the client receives the next DSH event.
          (task.endActivityId === null ||
            !inTaskRange(eventAt(database, task.endActivityId).seq, input.rawRange))
        )
          throw new DomainCommandRejected('Refreshed summary task is outside the loaded raw range')
        cache.set(id, task)
      }
      return task
    }
    const page = candidates.slice(0, input.limit)
    const items = page.map(read)
    const refreshed = input.openTaskStartActivityIds.map(read)
    return {
      ...range,
      items,
      refreshed,
      nextCursor: page.at(-1) ?? input.afterStartActivityId,
      hasMore: candidates.length > input.limit,
    }
  })
}

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../primitives.js'
import type { ActivityBasis, ActivityId, RawCut } from '../primitives.js'
import type { RawRef, ReadRawRefsBySeqs } from '../core/source-types.js'
import type { SummaryBatchStart } from './maintenance-types.js'

function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys
  )
    throw new TypeError('Invalid explicit task source selection')
}
function enrolled(database: DatabaseSync): void {
  const row = database
    .prepare(
      'SELECT actual.kind FROM enrollments AS enrollment ' +
        'LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1',
    )
    .get()
  if (row === undefined) throw new DomainCommandRejected('Session is not managed')
  if (row.kind !== 'enrollment') throw new Error('Task source reader lost its real enrollment')
}
/** Pure actual raw identity lookup. A source promised by a committed task may never be repaired. */
function raw(database: DatabaseSync, id: number): RawRef {
  const row = database
    .prepare(
      `SELECT raw.seq,raw.eventType,raw.eventHash,actual.kind FROM raw_events AS raw
    LEFT JOIN activities AS actual ON actual.activityId=raw.activityId WHERE raw.activityId=?`,
    )
    .get(id)
  if (row === undefined || row.kind !== 'raw-event' || !/^[0-9a-f]{64}$/.test(text(row.eventHash)))
    throw new Error('Task source lost its actual complete raw identity')
  const eventType = text(row.eventType)
  if (eventType.length === 0) throw new Error('Task source has an invalid event type')
  return {
    activityId: activityId(id),
    seq: rawSeq(integer(row.seq)),
    eventType,
    eventHash: text(row.eventHash),
  }
}

/** Pure indexed predecessor read in the caller's same view. Absence proves this exact prefix
 * contains no raw; it is not a default for unavailable material or a broken promised source. */
export function readRawCutAtBasis(database: DatabaseSync, basis: ActivityBasis): RawCut {
  if (!database.isTransaction)
    throw new Error('Task input cut requires a consistent source transaction')
  const row = database
    .prepare(
      'SELECT activityId FROM raw_events WHERE activityId<=? ORDER BY activityId DESC LIMIT 1',
    )
    .get(basis)
  return row === undefined ? rawCut(0) : rawCut(raw(database, integer(row.activityId)).seq + 1)
}

export type MaintenanceTaskSource =
  | (Omit<SummaryBatchStart, 'blockNumbers'> & {
      readonly sourceEndRaw: RawRef
      readonly rawEnd: RawCut
      readonly purpose: 'summary'
      readonly endActivityId: ActivityId | null
    })
  | {
      readonly purpose: 'decision'
      readonly taskStartActivityId: ActivityId
      readonly contextMeasurementActivityId: ActivityId
      readonly basisActivityId: ActivityBasis
      readonly rawEnd: RawCut
      readonly endActivityId: ActivityId | null
    }

/** Pure real raw-part admission. SQL proves message-producing type and the exact original
 * cut; the unique public cold decoder must also prove same-cut deriveEventMessage nonnull.
 * Surface replacement/hidden carriers are legal actual inputs, unlike raw-history aging. */
export function readMaintenanceRawPart(
  database: DatabaseSync,
  id: ActivityId,
  source: { readonly basisActivityId: ActivityBasis; readonly rawEnd: RawCut },
): RawRef {
  if (!database.isTransaction)
    throw new Error('Maintenance raw part requires its consistent transaction')
  if (database.prepare('SELECT 1 FROM raw_events WHERE activityId=?').get(id) === undefined)
    throw new DomainCommandRejected('Maintenance raw source does not exist')
  const event = raw(database, id)
  if (id > source.basisActivityId || event.seq >= source.rawEnd)
    throw new DomainCommandRejected('Maintenance source is outside its fixed task input')
  if (
    ![
      'system/message',
      'developer/message',
      'user/message',
      'assistant/message',
      'tool/result',
    ].includes(event.eventType)
  )
    throw new DomainCommandRejected('Maintenance raw part is not a message-producing event')
  return event
}

/** Pure original task-source interpretation shared by actual call ingress and selected input
 * recovery. Summary uses its original seal, including retry; decision uses its immutable m_I.
 * No current model, future header, response body or input snapshot participates in this cut. */
export function readMaintenanceTaskSource(
  database: DatabaseSync,
  id: ActivityId,
): MaintenanceTaskSource {
  if (!database.isTransaction)
    throw new Error('Maintenance task source requires its consistent transaction')
  const parent = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(id)
  const summary = database
    .prepare(
      'SELECT basisActivityId,sourceEndActivityId,instructionPayloadId,endActivityId FROM summary_batches' +
        ' WHERE startActivityId=?',
    )
    .get(id)
  const decision = database
    .prepare(
      `SELECT task.contextMeasurementActivityId,task.foregroundHistoryMeasurementActivityId,task.endActivityId,
      context.kind AS contextKind,context.basisActivityId,context.dependsOnActivityId,` +
        `context.foregroundHistoryMeasurementActivityId AS contextHistory,
      actual.kind AS measurementKind,actual.resultOfActivityId AS measurementResult,history.dependsOnActivityId ` +
        `AS historyRaw,clock.kind AS historyKind
    FROM decision_tasks AS task ` +
        `LEFT JOIN local_measurements AS context ON context.activityId=task.contextMeasurementActivityId
    LEFT JOIN activities AS actual ON actual.activityId=context.activityId
    ` +
        `LEFT JOIN foreground_history_measurements AS history ON history.activityId=task.foregroundHistoryMeasurementActivityId
    LEFT JOIN activities AS clock ON clock.activityId=history.activityId WHERE task.startActivityId=?`,
    )
    .get(id)
  if (summary === undefined && decision === undefined) {
    if (parent?.kind === 'summary-batch-start' || parent?.kind === 'decision-task-start')
      throw new Error('Actual maintenance task lost its source row')
    throw new DomainCommandRejected('Maintenance task does not exist')
  }
  if (
    (summary !== undefined && decision !== undefined) ||
    parent?.resultOfActivityId !== null ||
    parent.kind !== (summary === undefined ? 'decision-task-start' : 'summary-batch-start')
  )
    throw new Error('Maintenance task lost its unique real source kind')
  const selected = (summary ?? decision)!
  const basis = activityBasis(integer(selected.basisActivityId))
  const end = selected.endActivityId === null ? null : activityId(integer(selected.endActivityId))
  if (basis >= id) throw new Error('Maintenance task has invalid original input order')
  if (end !== null) {
    const actual = database
      .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
      .get(end)
    if (
      end <= id ||
      actual?.resultOfActivityId !== BigInt(id) ||
      actual.kind !== (summary === undefined ? 'decision' : 'summary-batch-end')
    )
      throw new Error('Maintenance task lost its genuine completion source')
  }
  if (summary === undefined) return readDecisionTaskInput(database, id, decision!, basis, end)
  return readSummaryTaskInput(database, id, summary, basis, end)
}

/** Pure decision branch proof in the caller's existing view; never grants execution. */
function readDecisionTaskInput(
  database: DatabaseSync,
  id: ActivityId,
  decision: Record<string, SQLOutputValue>,
  basis: ActivityBasis,
  end: ActivityId | null,
): Extract<MaintenanceTaskSource, { purpose: 'decision' }> {
  const row = decision!
  const context = activityId(integer(row.contextMeasurementActivityId))
  const history = activityId(integer(row.foregroundHistoryMeasurementActivityId))
  if (
    row.contextKind !== 'context' ||
    row.measurementKind !== 'local-measurement' ||
    row.measurementResult !== null ||
    row.contextHistory !== row.foregroundHistoryMeasurementActivityId ||
    row.historyKind !== 'foreground-history-measurement' ||
    basis >= context ||
    history >= context ||
    context >= id
  )
    throw new Error('Decision task lost its fixed actual context/history')
  const input = raw(database, integer(row.dependsOnActivityId))
  const clock = raw(database, integer(row.historyRaw))
  const rawEnd = readRawCutAtBasis(database, basis)
  if (input.activityId > basis || input.seq + 1 !== rawEnd || clock.seq > input.seq)
    throw new Error('Decision task has contradictory original raw/history input')
  return {
    purpose: 'decision',
    taskStartActivityId: id,
    contextMeasurementActivityId: context,
    basisActivityId: basis,
    rawEnd,
    endActivityId: end,
  }
}

/** Pure original summary seal/instruction proof. Retry keeps that original later seal. */
function readSummaryTaskInput(
  database: DatabaseSync,
  id: ActivityId,
  summary: Record<string, SQLOutputValue>,
  basis: ActivityBasis,
  end: ActivityId | null,
): Extract<MaintenanceTaskSource, { purpose: 'summary' }> {
  const sourceEnd = activityId(integer(summary.sourceEndActivityId))
  const row = database
    .prepare(
      `SELECT block.number,block.startTagSeq,block.endTagSeq,
      seal.kind AS sealKind,seal.resultOfActivityId AS sealResult,history.activityId AS historyId,` +
        `history.dependsOnActivityId,clock.kind AS historyKind,
      ending.activityId AS endId,starting.activityId AS startId,rawEnd.resultOfActivityId AS endResult,` +
        `rawStart.resultOfActivityId AS startResult
    FROM blocks AS block LEFT JOIN activities AS seal ON seal.activityId=block.sealActivityId
    ` +
        `LEFT JOIN foreground_history_measurements AS history ON history.activityId=block.foregroundHistoryMeasurementActivityId
    LEFT JOIN activities AS clock ON clock.activityId=history.activityId
    LEFT JOIN raw_events AS ending ON ending.seq=block.endTagSeq ` +
        `LEFT JOIN activities AS rawEnd ON rawEnd.activityId=ending.activityId
    LEFT JOIN raw_events AS starting ON starting.seq=block.startTagSeq ` +
        `LEFT JOIN activities AS rawStart ON rawStart.activityId=starting.activityId
    WHERE block.sealActivityId=?`,
    )
    .get(sourceEnd)
  if (
    row === undefined ||
    row.sealKind !== 'block-seal' ||
    row.sealResult !== null ||
    row.historyKind !== 'foreground-history-measurement' ||
    row.endResult !== null ||
    row.startResult !== null ||
    row.dependsOnActivityId !== row.endId
  )
    throw new Error('Summary reference lost its actual source seal/raw/history')
  const first = raw(database, integer(row.startId))
  const last = raw(database, integer(row.endId))
  const history = activityId(integer(row.historyId))
  if (
    first.eventType !== 'user/message' ||
    last.eventType !== 'user/message' ||
    first.seq >= last.seq ||
    first.activityId >= last.activityId ||
    last.activityId >= history ||
    history >= sourceEnd ||
    sourceEnd > basis
  )
    throw new Error('Summary reference has invalid original source order')
  const instruction = text(summary.instructionPayloadId)
  if (
    !/^[0-9a-f]{64}$/.test(instruction) ||
    database.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(instruction) ===
      undefined
  )
    throw new Error('Summary source lost its promised instruction payload')
  return {
    purpose: 'summary',
    batchStartActivityId: id,
    sourceEndActivityId: sourceEnd,
    basisActivityId: basis,
    foregroundHistoryMeasurementActivityId: history,
    instructionPayloadId: instruction,
    sourceEndRaw: last,
    rawEnd: rawCut(last.seq + 1),
    endActivityId: end,
  }
}

/** Pure model-order selection, without an arbitrary business cap or seq/activity conversion. */
export function prepareRawRefsBySeqs(original: ReadRawRefsBySeqs): ReadRawRefsBySeqs {
  const input = JSON.parse(canonicalJson(original)) as ReadRawRefsBySeqs
  exact(input, 'seqs')
  if (!Array.isArray(input.seqs))
    throw new TypeError('Raw reference selection requires explicit seqs')
  const seen = new Set<number>()
  for (const seq of input.seqs) {
    rawSeq(seq)
    if (seen.has(seq)) throw new TypeError('Raw reference selection repeats a seq')
    seen.add(seq)
  }
  return input
}
/** Pure indexed lookup for the actual selected model messages; result order is input order.
 * Work grows with the explicit I selection, never the complete log or activity-ID distance. */
export function readRawRefsBySeqs(
  database: DatabaseSync,
  original: ReadRawRefsBySeqs,
): readonly RawRef[] {
  const input = prepareRawRefsBySeqs(original)
  return transaction(database, false, () => {
    enrolled(database)
    return input.seqs.map((seq) => {
      const row = database.prepare('SELECT activityId FROM raw_events WHERE seq=?').get(seq)
      if (row === undefined)
        throw new DomainCommandRejected('Requested raw source seq does not exist')
      return raw(database, integer(row.activityId))
    })
  })
}

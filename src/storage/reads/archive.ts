import { adoptedDistillation } from '../maintenance/distillation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { prepareBlockSelector, readLatestBlockReceipt } from './reads.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { ARCHIVE_HASH_AMBIGUOUS } from './archive-types.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../primitives.js'
import type {
  ArchiveBlock,
  ArchiveOriginalSources,
  ArchiveSelection,
  ReadArchiveSelection,
} from './archive-types.js'
import type { PreparedSummaryReference } from '../maintenance/block-types.js'
import type { RawRef } from '../core/source-types.js'
import type { BlockRepresentation } from '../primitives.js'

type Row = Record<string, SQLOutputValue>
const fields =
  'number,hash,startTagSeq,endTagSeq,sealActivityId,foregroundHistoryMeasurementActivityId,summaryActivityId,' +
  'representation'
const archived = "representation IN ('reduced','minimal','distilled','hidden')"
function exact(value: unknown, keys: readonly string[]): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    throw new TypeError('Invalid archive selection shape')
}
/** Pure external ingress. Only an explicit same-corpus identity set may suppress source expansion;
 * it is not an acceptance fact, and no arbitrary history/page limit is introduced. */
export function prepareArchiveSelection(original: ReadArchiveSelection): ReadArchiveSelection {
  const input = JSON.parse(canonicalJson(original)) as ReadArchiveSelection
  exact(input, ['rawEnd', 'selection'])
  if (input.rawEnd !== null) rawCut(input.rawEnd)
  const selected = input.selection
  if (selected?.kind === 'fetch') {
    exact(selected, ['kind', 'number', 'hash', 'detail'])
    if (
      selected.detail !== 'raw' &&
      selected.detail !== 'reduced' &&
      selected.detail !== 'minimal' &&
      selected.detail !== 'distilled'
    )
      throw new TypeError('Invalid archive detail')
    if (!Object.hasOwn(selected, 'number') && !Object.hasOwn(selected, 'hash'))
      throw new TypeError('Archive fetch requires a block identity')
    if (Object.hasOwn(selected, 'number')) prepareBlockSelector({ number: selected.number! })
    if (Object.hasOwn(selected, 'hash')) prepareBlockSelector({ hash: selected.hash! })
  } else if (selected?.kind === 'search') {
    exact(selected, ['kind', 'indexed'])
    if (!Array.isArray(selected.indexed))
      throw new TypeError('Archive search requires its actual corpus identities')
    const seen = new Set<number>()
    for (const identity of selected.indexed) {
      exact(identity, ['blockNumber', 'hash', 'sealActivityId'])
      blockNumber(identity.blockNumber)
      activityId(identity.sealActivityId)
      prepareBlockSelector({ hash: identity.hash })
      if (identity.hash.length !== 43)
        throw new TypeError('Archive corpus identity requires a full block hash')
      if (seen.has(identity.blockNumber))
        throw new TypeError('Archive corpus repeats a block identity')
      seen.add(identity.blockNumber)
    }
  } else throw new TypeError('Unknown archive selection')
  return input
}
function decodeRaw(row: Row | undefined): RawRef {
  if (
    row === undefined ||
    row.kind !== 'raw-event' ||
    typeof row.eventHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(row.eventHash)
  )
    throw new Error('Archive lost its real raw source')
  const eventType = text(row.eventType)
  if (eventType.length === 0) throw new Error('Archive lost its real raw event type')
  return {
    activityId: activityId(integer(row.activityId)),
    seq: rawSeq(integer(row.seq)),
    eventType,
    eventHash: row.eventHash,
  }
}
function summary(database: DatabaseSync, row: Row): PreparedSummaryReference | null {
  if (row.summaryActivityId === null) return null
  // No body, rating, sample or quality read: complete summary identity and validation are
  // immutable sources. Addressed payload contents are expanded by the separate cold reader.
  const accepted = database
    .prepare(
      `SELECT result.reducedPayloadId,result.minimalPayloadId,result.auditPayloadId,
    batch.startActivityId,batch.endActivityId,parent.kind AS startKind,ending.kind AS endKind,` +
        `ending.resultOfActivityId,
    validation.kind AS validationKind,checked.status,call.taskStartActivityId,call.startActivityId AS callStart,
    callParent.kind AS callKind,callEnd.kind AS callEndKind,callEnd.resultOfActivityId AS callEndOf,
    reduced.payloadId AS reducedId,minimal.payloadId AS minimalId,audit.payloadId AS auditId
    FROM summary_results AS result ` +
        `LEFT JOIN summary_batches AS batch ON batch.endActivityId=result.completionActivityId
    LEFT JOIN activities AS parent ON parent.activityId=batch.startActivityId ` +
        `LEFT JOIN activities AS ending ON ending.activityId=result.completionActivityId
    LEFT JOIN summary_validations AS proof ON proof.activityId=result.acceptedAtValidationActivityId ` +
        `LEFT JOIN activities AS validation ON validation.activityId=proof.activityId
    LEFT JOIN summary_validation_targets AS checked ON checked.validationActivityId=proof.activityId` +
        ` AND checked.blockNumber=result.blockNumber
    LEFT JOIN maintenance_calls AS call ON call.endActivityId=proof.callEndActivityId ` +
        `LEFT JOIN activities AS callParent ON callParent.activityId=call.startActivityId
    LEFT JOIN activities AS callEnd ON callEnd.activityId=proof.callEndActivityId
    LEFT JOIN request_payloads AS reduced ON reduced.payloadId=result.reducedPayloadId ` +
        `LEFT JOIN request_payloads AS minimal ON minimal.payloadId=result.minimalPayloadId
    LEFT JOIN request_payloads AS audit ON audit.payloadId=result.auditPayloadId WHERE result.completionActivityId=?` +
        ' AND result.blockNumber=?',
    )
    .get(row.summaryActivityId!, row.number!)
  if (
    accepted === undefined ||
    accepted.startKind !== 'summary-batch-start' ||
    accepted.endKind !== 'summary-batch-end' ||
    accepted.endActivityId !== row.summaryActivityId ||
    accepted.resultOfActivityId !== accepted.startActivityId ||
    accepted.validationKind !== 'summary-validation' ||
    accepted.status !== 'accepted' ||
    accepted.taskStartActivityId !== accepted.startActivityId ||
    accepted.callKind !== 'maintenance-call-start' ||
    accepted.callEndKind !== 'maintenance-call-end' ||
    accepted.callEndOf !== accepted.callStart ||
    accepted.reducedId === null ||
    accepted.minimalId === null ||
    accepted.auditId === null
  )
    throw new Error('Archive lost its complete summary source')
  return {
    completionActivityId: activityId(integer(row.summaryActivityId)),
    reducedPayloadId: text(accepted.reducedPayloadId),
    minimalPayloadId: text(accepted.minimalPayloadId),
    auditPayloadId: text(accepted.auditPayloadId),
  }
}
function selectedBlock(
  database: DatabaseSync,
  row: Row,
  cut: number,
  includeSources: boolean,
): ArchiveBlock {
  const number = blockNumber(integer(row.number))
  const sealId = activityId(integer(row.sealActivityId))
  const hash = text(row.hash)
  preparePersistedHash(hash)
  const rawBySeq = database.prepare(
    'SELECT raw.*,actual.kind,actual.resultOfActivityId FROM raw_events AS raw ' +
      'LEFT JOIN activities AS actual ON actual.activityId=raw.activityId WHERE raw.seq=?',
  )
  const startRow = rawBySeq.get(row.startTagSeq!)
  const endRow = rawBySeq.get(row.endTagSeq!)
  const start = decodeRaw(startRow)
  const end = decodeRaw(endRow)
  const seal = database
    .prepare(
      'SELECT actual.kind,actual.resultOfActivityId,history.activityId AS historyId,history.dependsOnActivityId,clock.kind ' +
        `AS clockKind
    FROM activities AS actual LEFT JOIN foreground_history_measurements AS history ON history.activityId=? ` +
        'LEFT JOIN activities AS clock ON clock.activityId=history.activityId WHERE actual.activityId=?',
    )
    .get(row.foregroundHistoryMeasurementActivityId!, sealId)
  if (
    startRow!.resultOfActivityId !== null ||
    endRow!.resultOfActivityId !== null ||
    start.eventType !== 'user/message' ||
    end.eventType !== 'user/message' ||
    start.seq >= end.seq ||
    end.seq >= cut ||
    seal?.kind !== 'block-seal' ||
    seal.resultOfActivityId !== null ||
    seal.clockKind !== 'foreground-history-measurement' ||
    seal.dependsOnActivityId !== BigInt(end.activityId) ||
    integer(seal.historyId) <= end.activityId ||
    integer(seal.historyId) >= sealId
  )
    throw new Error('Archive lost its actual sealed boundary')
  const kind = row.representation
  if (
    kind !== 'raw' &&
    kind !== 'reduced' &&
    kind !== 'minimal' &&
    kind !== 'distilled' &&
    kind !== 'hidden'
  )
    throw new Error('Invalid archive representation')
  const receipt = readLatestBlockReceipt(database, number, Number.MAX_SAFE_INTEGER)
  if (
    (receipt === null ? 'raw' : receipt.representation) !== kind ||
    (receipt !== null && receipt.source.seq >= cut)
  )
    throw new Error('Archive representation disagrees with its fixed actual receipt')
  const distillation =
    kind === 'distilled' || kind === 'hidden' ? adoptedDistillation(database, number) : undefined
  if (kind === 'distilled' && !distillation)
    throw new Error('Archive lost its adopted distilled content')
  const prepared = summary(database, row)
  if (kind !== 'raw' && prepared === null)
    throw new Error('Archived representation lost its complete summary')
  let sources: ArchiveOriginalSources = { kind: 'not-requested' }
  if (includeSources) {
    const refs = database
      .prepare(
        `SELECT raw.activityId,source.seq,raw.eventType,raw.eventHash,actual.kind FROM block_sources AS source
      LEFT JOIN raw_events AS raw ON raw.seq=source.seq ` +
          'LEFT JOIN activities AS actual ON actual.activityId=raw.activityId WHERE source.blockNumber=? ORDER BY source.seq',
      )
      .all(number)
      .map(decodeRaw)
    if (
      refs.length === 0 ||
      refs.some((ref) => ref.seq >= cut) ||
      !refs.some((ref) => ref.activityId === start.activityId) ||
      !refs.some((ref) => ref.activityId === end.activityId)
    )
      throw new Error('Archive lost its complete original block membership')
    sources = { kind: 'raw', refs }
  }
  return {
    blockNumber: number,
    hash,
    sealActivityId: sealId,
    startRaw: start,
    endRaw: end,
    representation: kind as BlockRepresentation,
    summary: prepared,
    ...(distillation ? { distilledPayloadId: distillation.payloadId } : {}),
    sources,
  }
}
function preparePersistedHash(hash: string): void {
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(hash) ||
    Buffer.from(hash, 'base64url').toString('base64url') !== hash
  )
    throw new Error('Invalid archive block identity')
}
/** Pure short SQL view. The exact raw cut is fixed only after this corpus owns its search tail.
 * No tokenizer, body IO, accepted activity, rating/expiry evaluation or commit notification occurs. */
export function readArchiveSelection(
  database: DatabaseSync,
  original: ReadArchiveSelection,
): ArchiveSelection {
  const input = prepareArchiveSelection(original)
  return transaction(database, false, () => {
    const enrollment = database
      .prepare(
        'SELECT root.activityId,actual.kind FROM enrollments AS root ' +
          'LEFT JOIN activities AS actual ON actual.activityId=root.activityId LIMIT 1',
      )
      .get()
    if (enrollment === undefined) throw new DomainCommandRejected('Session is not managed')
    if (enrollment.kind !== 'enrollment')
      throw new Error('Archive lost its genuine enrollment source')
    const tail = database
      .prepare(
        'SELECT raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind FROM raw_events AS raw ' +
          'LEFT JOIN activities AS actual ON actual.activityId=raw.activityId ORDER BY raw.seq DESC LIMIT 1',
      )
      .get()
    const cut = rawCut(tail === undefined ? 0 : decodeRaw(tail).seq + 1)
    if (input.rawEnd !== null && input.rawEnd !== cut)
      throw new DomainCommandRejected('Archive source cut differs from its ordered intake prefix')
    const latest = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (latest === undefined) throw new Error('Enrolled archive has no actual activity')
    const fixed = { basisActivityId: activityBasis(integer(latest.activityId)), rawEnd: cut }
    if (input.selection.kind === 'fetch') {
      const selected = input.selection
      let row: Row | undefined
      if (selected.number !== undefined) {
        row = database.prepare(`SELECT ${fields} FROM blocks WHERE number=?`).get(selected.number)
        if (
          row !== undefined &&
          selected.hash !== undefined &&
          (selected.hash.length === 43
            ? row.hash !== selected.hash
            : typeof row.hash !== 'string' || !row.hash.startsWith(selected.hash))
        )
          row = undefined
      } else {
        const hash = selected.hash!
        const rows =
          hash.length === 43
            ? database.prepare(`SELECT ${fields} FROM blocks WHERE hash=?`).all(hash)
            : database
                .prepare(
                  `SELECT ${fields} FROM blocks WHERE sealActivityId IS NOT NULL AND hash>=? AND hash<? ORDER BY hash LIMIT 2`,
                )
                .all(hash, hash + '\uffff')
        if (rows.length > 1) {
          const cause = new DomainCommandRejected('Ambiguous block hash prefix')
          Object.defineProperty(cause, 'code', { value: ARCHIVE_HASH_AMBIGUOUS, enumerable: true })
          throw cause
        }
        row = rows[0]
      }
      return {
        ...fixed,
        kind: 'fetch',
        block:
          row === undefined || row.sealActivityId === null
            ? null
            : selectedBlock(database, row, cut, selected.detail === 'raw'),
      }
    }
    const indexed = new Map(
      input.selection.indexed.map((identity) => [identity.blockNumber, identity]),
    )
    const rows = database
      .prepare(
        `SELECT ${fields} FROM blocks INDEXED BY blocks_archived WHERE ${archived} ORDER BY number`,
      )
      .all()
    return {
      ...fixed,
      kind: 'search',
      blocks: rows.map((row) => {
        const previous = indexed.get(blockNumber(integer(row.number)))
        const same =
          previous !== undefined &&
          previous.hash === row.hash &&
          BigInt(previous.sealActivityId) === row.sealActivityId
        return selectedBlock(database, row, cut, !same)
      }),
    }
  })
}

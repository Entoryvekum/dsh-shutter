import { adoptedDistillation } from '../maintenance/distillation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { SESSION_READS } from '../core/schema.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readCurrentQuality, readAgeCorrection } from '../accounting/quality-period.js'
import { readCurrentBlockProtection } from '../maintenance/block-protection.js'
import type { CurrentBlockProtectionReader } from '../maintenance/block-protection.js'
import {
  DomainCommandRejected,
  integer,
  nullableText,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../primitives.js'
import type { ActivityId, BlockNumber, BlockRepresentation, RawCut } from '../primitives.js'
import type {
  BlockPage,
  BlockPageInput,
  BlockSelector,
  BlockSourceReferences,
  CapturedBlock,
  CurrentBlock,
  CurrentBlockRating,
  SourceReferences,
  SourceReferencesInput,
} from '../maintenance/block-types.js'
import type { CaptureContextInput, ContextCapture } from '../accounting/context-types.js'
import type { HistoryAnchorReference, RawRef, RawRefRange } from '../core/source-types.js'
import type { BlockSample, SessionStatistics, VolumeSummary } from '../accounting/economic-model.js'

type Row = Record<string, SQLOutputValue>
const rawFields = 'raw.activityId,raw.seq,raw.eventType,raw.eventHash,activity.kind AS activityKind'
function nullableId(value: SQLOutputValue | undefined): ActivityId | null {
  return value === null ? null : activityId(integer(value))
}
function nullableCount(value: SQLOutputValue | undefined): number | null {
  return value === null ? null : integer(value)
}
function representation(value: SQLOutputValue | undefined): BlockRepresentation {
  if (
    value !== 'raw' &&
    value !== 'reduced' &&
    value !== 'minimal' &&
    value !== 'distilled' &&
    value !== 'hidden'
  )
    throw new Error('Invalid persisted block representation')
  return value
}
/** Pure sole metadata decoder; callers still prove their own source relation and bounds. */
export function readRawReferenceRow(row: Row): RawRef {
  const eventType = text(row.eventType)
  const eventHash = text(row.eventHash)
  if (
    row.activityKind !== 'raw-event' ||
    eventType.length === 0 ||
    !/^[0-9a-f]{64}$/.test(eventHash)
  )
    throw new Error('Invalid persisted raw identity')
  return {
    activityId: activityId(integer(row.activityId)),
    seq: rawSeq(integer(row.seq)),
    eventType,
    eventHash,
  }
}
/** Pure explicit-range ingress; capture primitive bounds before any worker IO or await. */
export function prepareRawRefRange(range: RawRefRange): RawRefRange {
  const fromSeq = rawSeq(range.fromSeq)
  const toSeq = rawCut(range.toSeq)
  if (fromSeq > toSeq) throw new TypeError('Inverted raw reference range')
  return { fromSeq, toSeq }
}
/** Pure short consistent metadata read. The existing seq-range SQL and sole raw mapper
 * validate only requested identities; public body equality/whole-prefix coverage is the
 * caller's alignment proof, not a hash calculation or a history scan in this reader. */
export function readRawRefs(database: DatabaseSync, original: RawRefRange): readonly RawRef[] {
  const range = prepareRawRefRange(original)
  return transaction(database, false, () => readRawRefsInTransaction(database, range))
}
/** Pure same-view narrow range for readers that already own their short transaction. */
export function readRawRefsInTransaction(
  database: DatabaseSync,
  range: RawRefRange,
): readonly RawRef[] {
  if (!database.isTransaction)
    throw new Error('Raw reference source requires its consistent transaction')
  return database
    .prepare(SESSION_READS.rawRefs)
    .all(range.fromSeq, range.toSeq)
    .map(readRawReferenceRow)
}
function enrolled(database: DatabaseSync): ActivityId {
  const row = database.prepare('SELECT activityId FROM enrollments LIMIT 1').get()
  if (row === undefined) throw new DomainCommandRejected('Session is not managed')
  return activityId(integer(row.activityId))
}
function lastRaw(database: DatabaseSync): RawRef | null {
  const row = database
    .prepare(
      `SELECT ${rawFields}` +
        ` FROM raw_events AS raw LEFT JOIN activities AS activity ON activity.activityId=raw.activityId` +
        ` ORDER BY raw.seq DESC LIMIT 1`,
    )
    .get()
  return row === undefined ? null : readRawReferenceRow(row)
}
/** Pure actual accepted raw tail in the caller's short consistent view; no body/history scan. */
export function readAcceptedRawEnd(database: DatabaseSync): RawCut {
  if (!database.isTransaction)
    throw new Error('Accepted raw end requires its consistent transaction')
  const raw = lastRaw(database)
  return rawCut(raw === null ? 0 : raw.seq + 1)
}
function basis(database: DatabaseSync): number {
  const row = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (row === undefined) throw new Error('Enrolled target has no actual activity')
  return integer(row.activityId)
}
function sourceEnd(database: DatabaseSync, dependsOn: ActivityId): RawCut {
  const event = database
    .prepare(
      `SELECT ${rawFields}` +
        ` FROM raw_events AS raw LEFT JOIN activities AS activity ON activity.activityId=raw.activityId` +
        ` WHERE raw.activityId=?`,
    )
    .get(dependsOn)
  if (event === undefined) throw new Error('History source has no actual raw boundary')
  return rawCut(readRawReferenceRow(event).seq + 1)
}
/** Pure indexed receipt proof shared by historical/current projections and role inspection. */
export function readLatestBlockReceipt(
  database: DatabaseSync,
  number: number,
  upper: number,
): {
  readonly source: RawRef
  readonly representation: BlockRepresentation
  readonly decisionActivityId: ActivityId
} | null {
  const row = database
    .prepare(
      `SELECT ${rawFields}` +
        `,choice.targetRepresentation,receipt.decisionActivityId,activity.resultOfActivityId AS receiptResult` +
        ` FROM replacement_receipts AS receipt
    LEFT JOIN raw_events AS raw ON raw.activityId=receipt.activityId LEFT JOIN activities AS activity` +
        ` ON activity.activityId=raw.activityId
    LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=receipt.decisionActivityId` +
        ` AND choice.blockNumber=receipt.blockNumber
    WHERE receipt.blockNumber=? AND receipt.activityId<=? ORDER BY receipt.activityId DESC LIMIT 1`,
    )
    .get(number, upper)
  if (row === undefined) return null
  const kind = representation(row.targetRepresentation)
  if (kind === 'raw' || row.receiptResult !== null)
    throw new Error('Replacement receipt has no actual downgrade target/raw source')
  return {
    source: readRawReferenceRow(row),
    representation: kind,
    decisionActivityId: activityId(integer(row.decisionActivityId)),
  }
}
/** Pure point proof of the prepared sample's immutable original rating parent/clock.
 * Current rating, expiry, representation and prices are deliberately not inputs. The source
 * presence checks preserve the DDL rating-source obligations; they do not replay aging. */
export function readBlockRatingSource(
  database: DatabaseSync,
  number: BlockNumber,
  id: ActivityId,
): CurrentBlockRating {
  const row = database
    .prepare(
      `SELECT rating.retentionLevel,rating.foregroundHistoryMeasurementActivityId,history.tokens,actual.kind,` +
        `history.activityId AS historyId,clock.kind AS clockKind,
      raw.activityId AS rawId,rawParent.kind AS rawKind,summary.completionActivityId AS summaryId,
      renewal.targetRepresentation AS renewedRepresentation,renewal.retentionLevel AS renewedLevel,
      receipt.activityId AS receiptId,applied.targetRepresentation AS appliedRepresentation,` +
        `applied.retentionLevel AS appliedLevel
    FROM block_ratings AS rating LEFT JOIN activities AS actual ON actual.activityId=rating.activityId
    LEFT JOIN foreground_history_measurements AS history` +
        ` ON history.activityId=rating.foregroundHistoryMeasurementActivityId
    LEFT JOIN activities AS clock ON clock.activityId=history.activityId LEFT JOIN raw_events AS raw` +
        ` ON raw.activityId=history.dependsOnActivityId
    LEFT JOIN activities AS rawParent ON rawParent.activityId=raw.activityId
    LEFT JOIN summary_results AS summary ON summary.completionActivityId=rating.activityId` +
        ` AND summary.blockNumber=rating.blockNumber
    LEFT JOIN decision_choices AS renewal ON renewal.decisionActivityId=rating.activityId` +
        ` AND renewal.blockNumber=rating.blockNumber
    LEFT JOIN replacement_receipts AS receipt ON receipt.activityId=rating.activityId` +
        ` AND receipt.blockNumber=rating.blockNumber
    LEFT JOIN decision_choices AS applied ON applied.decisionActivityId=receipt.decisionActivityId` +
        ` AND applied.blockNumber=receipt.blockNumber
    WHERE rating.activityId=? AND rating.blockNumber=?`,
    )
    .get(id, number)
  if (
    row === undefined ||
    row.historyId === null ||
    row.clockKind !== 'foreground-history-measurement' ||
    row.rawId === null ||
    row.rawKind !== 'raw-event' ||
    integer(row.rawId) >= integer(row.historyId) ||
    integer(row.historyId) >= id
  )
    throw new Error('Prepared sample lost its original rating/clock source')
  const level = integer(row.retentionLevel)
  if (
    level > 4 ||
    (row.kind !== 'summary-batch-end' && level === 0) ||
    (row.kind === 'summary-batch-end'
      ? row.summaryId === null
      : row.kind === 'decision'
        ? row.renewedRepresentation === null ||
          row.renewedRepresentation === 'hidden' ||
          row.renewedLevel !== row.retentionLevel
        : row.kind === 'raw-event'
          ? row.receiptId === null ||
            row.appliedRepresentation === null ||
            row.appliedRepresentation === 'hidden' ||
            row.appliedLevel !== row.retentionLevel
          : true)
  )
    throw new Error('Prepared sample lost its original accepted rating source')
  return {
    activityId: id,
    retentionLevel: level as CurrentBlockRating['retentionLevel'],
    foregroundHistoryMeasurementActivityId: activityId(
      integer(row.foregroundHistoryMeasurementActivityId),
    ),
    ratedAtTokens: integer(row.tokens),
  }
}

/** Pure historical sample projection shared with source-bound task admission. Callers supply
 * an actual selected row in their same transaction; current block attributes are never inputs. */
export function readBlockSample(database: DatabaseSync, row: Row): BlockSample {
  const number = blockNumber(integer(row.blockNumber))
  const inputBasis = activityBasis(integer(row.basisActivityId))
  const id = activityId(integer(row.activityId))
  const context = activityId(integer(row.contextMeasurementActivityId))
  const parent = database
    .prepare(
      `SELECT sample.blockNumber,sample.contextMeasurementActivityId,actual.kind,actual.resultOfActivityId,
    context.kind AS contextKind,context.inputTokens,context.basisActivityId,parent.kind AS parentKind,` +
        `parent.resultOfActivityId AS contextResult
    FROM block_measurements AS sample LEFT JOIN activities AS actual ON actual.activityId=sample.activityId
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId` +
        ` LEFT JOIN activities AS parent ON parent.activityId=context.activityId WHERE sample.activityId=?`,
    )
    .get(id)
  if (
    parent === undefined ||
    parent.kind !== 'block-measurement' ||
    parent.resultOfActivityId !== null ||
    parent.parentKind !== 'local-measurement' ||
    parent.contextResult !== null ||
    !['context', 'plan', 'after'].includes(String(parent.contextKind)) ||
    integer(parent.blockNumber) !== number ||
    integer(parent.contextMeasurementActivityId) !== context ||
    integer(parent.basisActivityId) !== inputBasis ||
    inputBasis >= context ||
    context >= id
  )
    throw new Error('Block sample lost its actual measurement/context parent')
  // Initial representation is raw. Only a real receipt at/before this measurement's input
  // basis can change its historical source; current blocks.representation is irrelevant here.
  const prior = readLatestBlockReceipt(database, number, inputBasis)
  const sourceRepresentation = prior === null ? 'raw' : prior.representation
  const reduced = nullableCount(row.reducedContextTokens)
  const minimal = nullableCount(row.minimalContextTokens)
  const rating = nullableId(row.ratingActivityId)
  if ((reduced === null) !== (minimal === null) || (reduced === null) !== (rating === null))
    throw new Error('Incomplete persisted block sample')
  if (rating !== null) readBlockRatingSource(database, number, rating)
  return {
    activityId: id,
    blockNumber: number,
    contextMeasurementActivityId: context,
    basisActivityId: inputBasis,
    ratingActivityId: rating,
    sourceRepresentation,
    ...(sourceRepresentation === 'distilled'
      ? { distilledContextTokens: integer(parent.inputTokens) }
      : {}),
    rawContextTokens: integer(row.rawContextTokens),
    reducedContextTokens: reduced,
    minimalContextTokens: minimal,
    hiddenContextTokens: integer(row.hiddenContextTokens),
    prefixContextTokens: integer(row.prefixContextTokens),
  }
}
function currentBlock(
  database: DatabaseSync,
  row: Row,
  protectedSources: CurrentBlockProtectionReader,
): CurrentBlock {
  const number = blockNumber(integer(row.number))
  const kind = representation(row.representation)
  const summaryId = nullableId(row.summaryActivityId)
  const ratingId = nullableId(row.currentRatingActivityId)
  const hash = text(row.hash)
  const start = rawSeq(integer(row.startTagSeq))
  const end = row.endTagSeq === null ? null : rawSeq(integer(row.endTagSeq))
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(hash) ||
    Buffer.from(hash, 'base64url').toString('base64url') !== hash
  )
    throw new Error('Invalid block digest identity')
  const summary =
    summaryId === null
      ? undefined
      : database
          .prepare(
            'SELECT reducedPayloadId,minimalPayloadId,auditPayloadId FROM summary_results WHERE completionActivityId=? AND blockNumber=?',
          )
          .get(summaryId, number)
  if (summaryId !== null && summary === undefined)
    throw new Error('Missing complete summary source')
  const rating =
    ratingId === null
      ? undefined
      : database
          .prepare(
            `SELECT rating.retentionLevel,rating.foregroundHistoryMeasurementActivityId,history.tokens` +
              ` FROM block_ratings AS rating
    LEFT JOIN foreground_history_measurements AS history` +
              ` ON history.activityId=rating.foregroundHistoryMeasurementActivityId WHERE rating.activityId=?` +
              ` AND rating.blockNumber=?`,
          )
          .get(ratingId, number)
  if (ratingId !== null && rating === undefined)
    throw new Error('Missing current block rating source')
  const level = rating === undefined ? null : integer(rating.retentionLevel)
  if (level !== null && level > 4) throw new Error('Invalid persisted retention level')
  if (kind === 'hidden' && ratingId !== null) throw new Error('Hidden block cannot have a rating')
  const actual = readLatestBlockReceipt(database, number, Number.MAX_SAFE_INTEGER)
  if ((actual === null ? 'raw' : actual.representation) !== kind)
    throw new Error('Current representation disagrees with its actual receipt')
  const distillation =
    kind === 'distilled' || kind === 'hidden' ? adoptedDistillation(database, number) : undefined
  if (kind === 'distilled' && !distillation) throw new Error('Missing adopted distillation')
  const complete = database.prepare(SESSION_READS.completeBlockSample).get(number)
  const { volumeId } = readBlockVolumeSource(database, row, number, summaryId)
  // Pure indexed source selection. Current U1/candidate pointers own no historical reading
  // permission. A late raw-only acceptance cannot hide already accepted complete evidence.
  const sample =
    complete ??
    database
      .prepare(
        'SELECT sample.*,context.basisActivityId FROM block_measurements AS sample' +
          ' LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId' +
          ' WHERE sample.blockNumber=? ORDER BY sample.activityId DESC LIMIT 1',
      )
      .get(number)
  return {
    blockNumber: number,
    hash,
    startTagSeq: start,
    endTagSeq: end,
    sealActivityId: nullableId(row.sealActivityId),
    foregroundHistoryMeasurementActivityId: nullableId(row.foregroundHistoryMeasurementActivityId),
    representation: kind,
    ...(distillation ? { distillation } : {}),
    summary:
      summaryId === null
        ? null
        : {
            completionActivityId: summaryId,
            reducedPayloadId: text(summary!.reducedPayloadId),
            minimalPayloadId: text(summary!.minimalPayloadId),
            auditPayloadId: text(summary!.auditPayloadId),
          },
    rating:
      ratingId === null
        ? null
        : {
            activityId: ratingId,
            retentionLevel: level as 0 | 1 | 2 | 3 | 4,
            foregroundHistoryMeasurementActivityId: activityId(
              integer(rating!.foregroundHistoryMeasurementActivityId),
            ),
            ratedAtTokens: integer(rating!.tokens),
          },
    expiryActivityId: nullableId(row.expiryActivityId),
    protection: protectedSources.read(number),
    candidateMeasurementActivityId: nullableId(row.candidateMeasurementActivityId),
    volumeMeasurementActivityId: volumeId,
    sample: sample === undefined ? null : readBlockSample(database, sample),
  }
}
/** This current block's fixed preparation-volume source, in the caller's same read view. */
function readBlockVolumeSource(
  database: DatabaseSync,
  row: Row,
  number: BlockNumber,
  summaryId: ActivityId | null,
): { readonly volumeId: ActivityId | null; readonly volumeRow: Row | undefined } {
  const volumeId = nullableId(row.volumeMeasurementActivityId)
  const volumeRow =
    volumeId === null
      ? undefined
      : database
          .prepare(
            `SELECT sample.*,context.basisActivityId FROM block_measurements AS sample
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId WHERE sample.activityId=?`,
          )
          .get(volumeId)
  if (
    volumeId !== null &&
    (row.sealActivityId === null ||
      volumeRow === undefined ||
      integer(volumeRow.blockNumber) !== number ||
      volumeRow.ratingActivityId !== null ||
      volumeRow.reducedContextTokens !== null ||
      volumeRow.minimalContextTokens !== null ||
      summaryId !== null)
  )
    throw new Error('Block lost its fixed preparation-volume sample')
  if (volumeRow !== undefined) readBlockSample(database, volumeRow)
  return { volumeId, volumeRow }
}

/** Pure original member lookup in the caller's view. Identity/tag and empty-selection
 * interpretation belong to that domain; no current receipt/surface/body is read here. */
export function readBlockOriginalSources(
  database: DatabaseSync,
  number: BlockNumber,
  cut: RawCut,
): readonly RawRef[] {
  if (!database.isTransaction)
    throw new Error('Original block source requires its consistent transaction')
  return database
    .prepare(
      `SELECT ${rawFields} FROM block_sources AS source
    LEFT JOIN raw_events AS raw ON raw.seq=source.seq LEFT JOIN activities AS activity ON activity.activityId=raw.activityId
    WHERE source.blockNumber=? AND source.seq<? ORDER BY source.seq`,
    )
    .all(number, cut)
    .map(readRawReferenceRow)
}
function sources(database: DatabaseSync, number: number, cut: RawCut): BlockSourceReferences {
  const original = readBlockOriginalSources(database, blockNumber(number), cut)
  if (original.length === 0)
    throw new DomainCommandRejected('Block has no original source in the fixed prefix')
  const upper = database
    .prepare('SELECT activityId FROM raw_events WHERE seq<? ORDER BY seq DESC LIMIT 1')
    .get(cut)
  const receipt =
    upper === undefined ? null : readLatestBlockReceipt(database, number, integer(upper.activityId))
  return {
    blockNumber: blockNumber(number),
    raw: original,
    receipt: receipt === null ? null : receipt.source,
  }
}
function block(
  database: DatabaseSync,
  number: number,
  protectedSources: CurrentBlockProtectionReader,
): CurrentBlock | undefined {
  const row = database.prepare('SELECT * FROM blocks WHERE number=?').get(number)
  return row === undefined ? undefined : currentBlock(database, row, protectedSources)
}
/** Pure selected block/source proof shared by fixed captures and precheck target selection. */
export function readCapturedBlock(
  database: DatabaseSync,
  number: number,
  cut: RawCut,
  protectedSources: CurrentBlockProtectionReader,
): CapturedBlock {
  if (!database.isTransaction)
    throw new Error('Captured block requires its consistent read transaction')
  const value = block(database, number, protectedSources)
  if (value === undefined) throw new DomainCommandRejected('Unknown block in context selection')
  return { block: value, sources: sources(database, number, cut) }
}
/** Pure source-owned eight statistics; no history replay or inferred running state. */
export function readSessionStatistics(database: DatabaseSync): SessionStatistics {
  if (!database.isTransaction)
    throw new Error('Session statistics require their consistent transaction')
  const row = database.prepare('SELECT * FROM session_statistics LIMIT 1').get()
  if (row === undefined) throw new Error('Missing accepted session statistics')
  return {
    sealedBlocks: integer(row.sealedBlocks),
    summarizedBlocks: integer(row.summarizedBlocks),
    reducedBlocks: integer(row.reducedBlocks),
    minimalBlocks: integer(row.minimalBlocks),
    distilledBlocks: integer(row.distilledBlocks),
    hiddenBlocks: integer(row.hiddenBlocks),
    completedCompressions: integer(row.completedCompressions),
    compressibleTokens: signedInteger(row.compressibleTokens),
  }
}
/** Pure first-sample signed volume and explicit missing count in the caller's view. */
export function readPreparationVolume(database: DatabaseSync): VolumeSummary {
  if (!database.isTransaction)
    throw new Error('Preparation volume requires its consistent transaction')
  const row = database.prepare('SELECT * FROM preparation_volume LIMIT 1').get()
  if (row === undefined) throw new Error('Missing accepted preparation volume')
  return {
    pendingTokens: signedInteger(row.pendingTokens),
    pendingMeasurements: integer(row.pendingMeasurements),
  }
}
/** Pure source-ordered adopted foreground clock shared by captures, overview and pages.
 * A later lower calibration stays real; context/quality input length is never substituted. */
export function readForegroundHistory(
  database: DatabaseSync,
  cut: RawCut,
): HistoryAnchorReference | null {
  if (!database.isTransaction)
    throw new Error('Foreground history requires its consistent transaction')
  const row = database.prepare(SESSION_READS.historyAnchor).get()
  if (row === undefined) return null
  const id = activityId(integer(row.activityId))
  const dependsOn = activityId(integer(row.dependsOnActivityId))
  const sourceRawEnd = sourceEnd(database, dependsOn)
  const actual = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(id)
  if (
    actual?.kind !== 'foreground-history-measurement' ||
    actual.resultOfActivityId !== null ||
    dependsOn >= id
  )
    throw new Error('Foreground history lost its actual measurement/raw source')
  const reading = {
    tokens: integer(row.tokens),
    anchorStartSeq: rawSeq(integer(row.anchorStartSeq)),
    conversionBoundarySeq: rawCut(integer(row.conversionBoundarySeq)),
    anchorOffset: signedInteger(row.anchorOffset),
  }
  if (
    reading.anchorStartSeq > reading.conversionBoundarySeq ||
    reading.conversionBoundarySeq > sourceRawEnd ||
    sourceRawEnd > cut
  )
    throw new Error('Invalid persisted history calibration window')
  return { activityId: id, dependsOnActivityId: dependsOn, sourceRawEnd, reading }
}

/** Pure short consistent capture at the caller's actual ordered position; no native/model work or
 * new completion identity. A mismatched cut is a source error, never permission to take a newer input. */
export function captureContext(database: DatabaseSync, input: CaptureContextInput): ContextCapture {
  return transaction(database, false, () => {
    const enrollment = enrolled(database)
    const tail = lastRaw(database)
    const cut = rawCut(tail === null ? 0 : tail.seq + 1)
    if (cut !== input.rawEnd)
      throw new DomainCommandRejected('Context source cut differs from its ordered intake prefix')
    const before = database
      .prepare('SELECT seq FROM raw_events WHERE activityId<=? ORDER BY activityId DESC LIMIT 1')
      .get(enrollment)
    const firstManagedRawBoundary = rawCut(before === undefined ? 0 : integer(before.seq) + 1)
    const anchor = readForegroundHistory(database, cut)
    const start = anchor === null ? 0 : anchor.reading.anchorStartSeq
    const historyWindow = readRawRefsInTransaction(database, { fromSeq: rawSeq(start), toSeq: cut })
    for (const [index, event] of historyWindow.entries())
      if (event.seq !== start + index) throw new Error('Incomplete history source window')
    if (historyWindow.length !== cut - start) throw new Error('Incomplete history source window')
    const protectedSources = readCurrentBlockProtection(database)
    const blocks = input.blockNumbers.map((number) =>
      readCapturedBlock(database, number, cut, protectedSources),
    )
    const latest = database
      .prepare('SELECT number,sealActivityId FROM blocks ORDER BY number DESC LIMIT 1')
      .get()
    const open =
      latest !== undefined && latest.sealActivityId === null
        ? blockNumber(integer(latest.number))
        : null
    return {
      quality: readCurrentQuality(database),
      basisActivityId: activityBasis(basis(database)),
      rawEnd: cut,
      dependsOnActivityId: tail?.activityId ?? null,
      firstManagedRawBoundary,
      blocks,
      openBlock:
        open === null
          ? null
          : (blocks.find((value) => value.block.blockNumber === open) ??
            readCapturedBlock(database, open, cut, protectedSources)),
      historyAnchor: anchor,
      historyWindow,
      statistics: readSessionStatistics(database),
      volume: readPreparationVolume(database),
    }
  })
}

/** Pure paged metadata read. Explicit count and PK order bound this operation; bodies remain cold. */
export function readBlocks(database: DatabaseSync, input: BlockPageInput): BlockPage {
  return transaction(database, false, () => {
    enrolled(database)
    const protectedSources = readCurrentBlockProtection(database)
    const rows = database
      .prepare('SELECT * FROM blocks WHERE number>? ORDER BY number LIMIT ?')
      .all(input.afterNumber ?? 0, input.limit + 1)
    const page = rows
      .slice(0, input.limit)
      .map((row) => currentBlock(database, row, protectedSources))
    return {
      basisActivityId: activityBasis(basis(database)),
      ...readAgeCorrection(database),
      foregroundHistory: readForegroundHistory(database, readAcceptedRawEnd(database)),
      blocks: page,
      nextAfterNumber: rows.length > input.limit ? page.at(-1)!.blockNumber : null,
    }
  })
}
/** Pure selector read. The short prefix is case-sensitive and explicitly ambiguous at two rows. */
export function readBlock(database: DatabaseSync, input: BlockSelector): CurrentBlock | undefined {
  return transaction(database, false, () => {
    enrolled(database)
    const protectedSources = readCurrentBlockProtection(database)
    if ('number' in input) return block(database, input.number, protectedSources)
    const rows =
      input.hash.length === 43
        ? database.prepare('SELECT * FROM blocks WHERE hash=?').all(input.hash)
        : database
            .prepare('SELECT * FROM blocks WHERE hash>=? AND hash<? ORDER BY hash LIMIT 2')
            .all(input.hash, input.hash + '\uffff')
    if (rows.length > 1) throw new DomainCommandRejected('Ambiguous block hash prefix')
    return rows[0] === undefined ? undefined : currentBlock(database, rows[0], protectedSources)
  })
}
/** Pure explicit-prefix source read. Only real original/receipt identities are returned; no body IO,
 * future tag assignment, asynchronous current reread, or persistent snapshot is introduced. */
export function readSourceRefs(
  database: DatabaseSync,
  input: SourceReferencesInput,
): SourceReferences {
  return transaction(database, false, () => {
    enrolled(database)
    const tail = lastRaw(database)
    const cut = rawCut(tail === null ? 0 : tail.seq + 1)
    if (input.rawEnd > cut) throw new DomainCommandRejected('Source prefix has not been accepted')
    return {
      basisActivityId: activityBasis(basis(database)),
      rawEnd: input.rawEnd,
      blocks: input.blockNumbers.map((number) => sources(database, number, input.rawEnd)),
    }
  })
}

/** Pure external read ingress: detach exact selectors, rejecting duplicate/sparse/invalid identities. */
export function prepareContextCapture(original: CaptureContextInput): CaptureContextInput {
  const input = JSON.parse(canonicalJson(original)) as CaptureContextInput
  rawCut(input.rawEnd)
  validateNumbers(input.blockNumbers)
  return input
}
/** Pure external prefix/source selection; no source IO or publication occurs here. */
export function prepareSourceReferences(original: SourceReferencesInput): SourceReferencesInput {
  const input = JSON.parse(canonicalJson(original)) as SourceReferencesInput
  rawCut(input.rawEnd)
  validateNumbers(input.blockNumbers)
  return input
}
function validateNumbers(numbers: readonly number[]): void {
  if (!Array.isArray(numbers)) throw new TypeError('Block selection must be an explicit array')
  for (const number of numbers) blockNumber(number)
  if (new Set(numbers).size !== numbers.length)
    throw new TypeError('Block selection repeats an identity')
}
/** Pure page ingress with an explicit safe limit; no whole-history/default-page expansion. */
export function prepareBlockPage(original: BlockPageInput): BlockPageInput {
  const input = JSON.parse(canonicalJson(original)) as BlockPageInput
  if (input.afterNumber !== null) blockNumber(input.afterNumber)
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit >= Number.MAX_SAFE_INTEGER
  )
    throw new TypeError('Invalid explicit block page limit')
  return input
}
/** Pure XOR selector ingress, including canonical full digests and case-sensitive eight-character prefixes. */
export function prepareBlockSelector(original: BlockSelector): BlockSelector {
  const input = JSON.parse(canonicalJson(original)) as BlockSelector
  if (input === null || typeof input !== 'object' || Object.keys(input).length !== 1)
    throw new TypeError('Block selector requires exactly one identity')
  if ('number' in input) blockNumber(input.number)
  else if ('hash' in input) {
    if (
      typeof input.hash !== 'string' ||
      !(
        /^[A-Za-z0-9_-]{8}$/.test(input.hash) ||
        (/^[A-Za-z0-9_-]{43}$/.test(input.hash) &&
          Buffer.from(input.hash, 'base64url').toString('base64url') === input.hash)
      )
    )
      throw new TypeError('Invalid block hash selector')
  } else throw new TypeError('Unknown block selector')
  return input
}

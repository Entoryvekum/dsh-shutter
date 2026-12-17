import { readLatestBlockReceipt } from './reads.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { integer, text } from '../core/sql-domain.js'
import { blockNumber } from '../primitives.js'

/** Internal selected-row facts, never an arbitrary SQL or public projection interface. */
type Row = Record<string, SQLOutputValue>
/** Pure permanent identity/seal/summary proof. Historical receipt replay needs these actual
 * parents, never a later current rating, expiry, representation or member projection. */
export function readImmutableBlockSources(database: DatabaseSync, number: number): Row | undefined {
  if (!database.isTransaction)
    throw new Error('Immutable block sources require their consistent transaction')
  blockNumber(number)
  const row = database
    .prepare(
      `SELECT block.number,block.hash,block.startTagSeq,block.endTagSeq,block.sealActivityId,` +
        `block.foregroundHistoryMeasurementActivityId,block.summaryActivityId,
    seal.kind AS sealKind,history.activityId AS sealHistory,clock.kind AS sealHistoryKind,
    history.dependsOnActivityId AS sealedRaw,ending.activityId AS endId,` +
        `ending.seq AS endSeq,endParent.kind AS endKind,ending.eventType AS endType,` +
        `endParent.resultOfActivityId AS endResult,
    starting.seq AS startSeq,startParent.kind AS startKind,` +
        `starting.eventType AS startType,startParent.resultOfActivityId AS startResult,
    result.completionActivityId,batch.startActivityId AS summaryStart,` +
        `batch.endActivityId AS summaryEnd,summary.kind AS summaryKind,` +
        `summary.resultOfActivityId AS summaryOf,
    summaryParent.kind AS summaryStartKind,checked.status,` +
        `call.taskStartActivityId AS validationTask,validation.kind AS validationKind,
    call.startActivityId AS validationCallStart,callEnd.kind AS validationEndKind,` +
        `callEnd.resultOfActivityId AS validationEndOf,callStart.kind AS validationCallKind,
    reduced.payloadId AS reducedId,minimal.payloadId AS minimalId,` +
        `audit.payloadId AS auditId
    FROM blocks AS block LEFT JOIN activities AS seal` +
        ` ON seal.activityId=block.sealActivityId
    LEFT JOIN foreground_history_measurements AS history` +
        ` ON history.activityId=block.foregroundHistoryMeasurementActivityId` +
        ` LEFT JOIN activities AS clock ON clock.activityId=history.activityId
    LEFT JOIN raw_events AS ending ON ending.seq=block.endTagSeq` +
        ` LEFT JOIN activities AS endParent ON endParent.activityId=ending.activityId
    LEFT JOIN raw_events AS starting ON starting.seq=block.startTagSeq` +
        ` LEFT JOIN activities AS startParent ON startParent.activityId=starting.activityId
    LEFT JOIN summary_results AS result` +
        ` ON result.completionActivityId=block.summaryActivityId` +
        ` AND result.blockNumber=block.number
    LEFT JOIN summary_batches AS batch ON batch.endActivityId=result.completionActivityId` +
        ` LEFT JOIN activities AS summary ON summary.activityId=result.completionActivityId
    LEFT JOIN activities AS summaryParent` +
        ` ON summaryParent.activityId=batch.startActivityId
    LEFT JOIN summary_validations AS proof` +
        ` ON proof.activityId=result.acceptedAtValidationActivityId` +
        ` LEFT JOIN activities AS validation ON validation.activityId=proof.activityId
    LEFT JOIN summary_validation_targets AS checked` +
        ` ON checked.validationActivityId=proof.activityId AND checked.blockNumber=block.number` +
        ` LEFT JOIN maintenance_calls AS call ON call.endActivityId=proof.callEndActivityId
    LEFT JOIN activities AS callEnd ON callEnd.activityId=proof.callEndActivityId` +
        ` LEFT JOIN activities AS callStart ON callStart.activityId=call.startActivityId
    LEFT JOIN request_payloads AS reduced ON reduced.payloadId=result.reducedPayloadId` +
        ` LEFT JOIN request_payloads AS minimal ON minimal.payloadId=result.minimalPayloadId` +
        ` LEFT JOIN request_payloads AS audit ON audit.payloadId=result.auditPayloadId` +
        ` WHERE block.number=?`,
    )
    .get(number)
  if (row === undefined) return undefined
  validateImmutableBlockRow(row)
  return row
}

/** Pure selected-row validation: no SQL or mutable eligibility lookup. The caller already
 * holds the consistent transaction that produced this permanent source row. */
function validateImmutableBlockRow(row: Row): void {
  if ((row.hash === null) !== (row.startTagSeq === null))
    throw new Error('Current block lost its paired real start identity')
  if (
    row.hash !== null &&
    (!/^[A-Za-z0-9_-]{43}$/.test(text(row.hash)) ||
      Buffer.from(text(row.hash), 'base64url').toString('base64url') !== row.hash)
  )
    throw new Error('Current block has an invalid full identity')
  if (
    row.startTagSeq !== null &&
    (row.startKind !== 'raw-event' ||
      row.startType !== 'user/message' ||
      row.startResult !== null ||
      row.startSeq !== row.startTagSeq)
  )
    throw new Error('Current block lost its real start raw')
  if (
    row.endTagSeq !== null &&
    (row.endKind !== 'raw-event' ||
      row.endType !== 'user/message' ||
      row.endResult !== null ||
      row.endSeq !== row.endTagSeq ||
      row.startTagSeq === null ||
      integer(row.startTagSeq) >= integer(row.endTagSeq))
  )
    throw new Error('Current block lost its real end raw')
  if (
    row.sealActivityId !== null &&
    (row.sealKind !== 'block-seal' ||
      row.sealHistory === null ||
      row.sealHistoryKind !== 'foreground-history-measurement' ||
      row.endKind !== 'raw-event' ||
      row.startKind !== 'raw-event' ||
      row.sealedRaw !== row.endId ||
      row.endSeq !== row.endTagSeq ||
      row.startSeq !== row.startTagSeq ||
      integer(row.startSeq) >= integer(row.endSeq) ||
      integer(row.endId) >= integer(row.sealHistory) ||
      integer(row.sealHistory) >= integer(row.sealActivityId))
  )
    throw new Error('Decision target lost its complete seal source')
  if (
    row.summaryActivityId !== null &&
    (row.summaryKind !== 'summary-batch-end' ||
      row.summaryEnd !== row.summaryActivityId ||
      row.summaryOf !== row.summaryStart ||
      row.summaryStartKind !== 'summary-batch-start' ||
      row.status !== 'accepted' ||
      row.validationKind !== 'summary-validation' ||
      row.validationTask !== row.summaryStart ||
      row.validationEndKind !== 'maintenance-call-end' ||
      row.validationCallKind !== 'maintenance-call-start' ||
      row.validationEndOf !== row.validationCallStart ||
      row.reducedId === null ||
      row.minimalId === null ||
      row.auditId === null)
  )
    throw new Error('Decision target lost its complete summary source')
}

/** Pure current source proof shared by task admission and role inspection. All original
 * permanent checks stay in the sole helper above; this second PK read owns current facts. */
export function readCurrentBlockSources(database: DatabaseSync, number: number): Row | undefined {
  const original = readImmutableBlockSources(database, number)
  if (original === undefined) return undefined
  const current = database
    .prepare(
      `SELECT block.*,
    rating.activityId AS ratingId,rating.retentionLevel,` +
        `rating.foregroundHistoryMeasurementActivityId AS ratingHistory,` +
        `ratingSource.kind AS ratingKind,ratingClock.activityId AS ratingClockId,
    renewal.targetRepresentation AS renewedRepresentation,` +
        `renewal.retentionLevel AS renewedLevel,` +
        `applied.targetRepresentation AS appliedRepresentation,` +
        `applied.retentionLevel AS appliedLevel,
    expiry.blockNumber AS expiredBlock,expiry.ratingActivityId AS expiredRating,` +
        `expirySource.kind AS expiryKind,expiryClock.activityId AS expiryClockId
    FROM blocks AS block LEFT JOIN block_ratings AS rating` +
        ` ON rating.activityId=block.currentRatingActivityId AND rating.blockNumber=block.number` +
        ` LEFT JOIN activities AS ratingSource ON ratingSource.activityId=rating.activityId
    LEFT JOIN foreground_history_measurements AS ratingClock` +
        ` ON ratingClock.activityId=rating.foregroundHistoryMeasurementActivityId
    LEFT JOIN decision_choices AS renewal ON renewal.decisionActivityId=rating.activityId` +
        ` AND renewal.blockNumber=block.number
    LEFT JOIN replacement_receipts AS receipt ON receipt.activityId=rating.activityId` +
        ` AND receipt.blockNumber=block.number LEFT JOIN decision_choices AS applied` +
        ` ON applied.decisionActivityId=receipt.decisionActivityId` +
        ` AND applied.blockNumber=block.number
    LEFT JOIN block_expiries AS expiry ON expiry.activityId=block.expiryActivityId` +
        ` LEFT JOIN activities AS expirySource ON expirySource.activityId=expiry.activityId
    LEFT JOIN foreground_history_measurements AS expiryClock` +
        ` ON expiryClock.activityId=expiry.foregroundHistoryMeasurementActivityId` +
        ` WHERE block.number=?`,
    )
    .get(number)
  if (current === undefined)
    throw new Error('Current block vanished inside its consistent source view')
  const row = { ...original, ...current }
  if (
    row.currentRatingActivityId !== null &&
    (row.ratingId === null ||
      row.ratingClockId === null ||
      !['summary-batch-end', 'decision', 'raw-event'].includes(String(row.ratingKind)))
  )
    throw new Error('Decision target lost its current rating source')
  if (
    row.summaryActivityId !== null &&
    row.representation !== 'hidden' &&
    row.currentRatingActivityId === null
  )
    throw new Error('Visible prepared block lost its current rating')
  if (
    row.expiryActivityId !== null &&
    (row.expiryKind !== 'block-expiry' ||
      row.expiryClockId === null ||
      integer(row.expiredBlock) !== number ||
      row.expiredRating !== row.currentRatingActivityId)
  )
    throw new Error('Decision target lost its current expiry source')
  if (row.representation === 'hidden' && row.currentRatingActivityId !== null)
    throw new Error('Hidden block cannot retain a current rating')
  if (row.currentRatingActivityId !== null) {
    if (
      row.ratingKind === 'summary-batch-end'
        ? row.ratingId !== row.summaryActivityId
        : row.ratingKind === 'decision'
          ? row.renewedRepresentation !== row.representation ||
            row.renewedLevel !== row.retentionLevel
          : row.appliedRepresentation !== row.representation ||
            row.appliedLevel !== row.retentionLevel
    )
      throw new Error('Decision rating has no matching initial/renewal/receipt source')
    if (integer(row.retentionLevel) > 4)
      throw new Error('Decision target has an invalid current rating')
  }
  const receipt = readLatestBlockReceipt(database, number, Number.MAX_SAFE_INTEGER)
  if ((receipt === null ? 'raw' : receipt.representation) !== row.representation)
    throw new Error('Current representation disagrees with its actual receipt')
  row.receiptDecisionActivityId = receipt === null ? null : BigInt(receipt.decisionActivityId)
  return row
}

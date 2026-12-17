import type { DatabaseSync } from 'node:sqlite'
import { readRawReferenceRow, readRawRefsInTransaction } from '../reads/reads.js'
import { validateApplicationSource } from '../maintenance/application-sources.js'
import { prepareReconstructionCapture } from './target-reconstruction-sources.js'
import { DomainCommandRejected, integer, transaction } from '../core/sql-domain.js'
import { activityId, blockNumber, rawSeq } from '../primitives.js'
import type { RawCut } from '../primitives.js'
import type { RawRef } from '../core/source-types.js'

/** Fixed receipt-PK seek. The seq boundary is resolved to its original activity first;
 * filtering receipts by raw.seq instead would scan unrelated newer receipts. */
export const RECOVERY_ANCHOR_SQL = `SELECT receipt.activityId AS receiptId,receipt.decisionActivityId,receipt.blockNumber,
  raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind AS activityKind,actual.resultOfActivityId,
  decision.beforeAdoptionActivityId
  FROM replacement_receipts AS receipt LEFT JOIN raw_events AS raw ON raw.activityId=receipt.activityId
  LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
  LEFT JOIN decisions AS decision ON decision.activityId=receipt.decisionActivityId
  WHERE receipt.activityId<=? ORDER BY receipt.activityId DESC LIMIT 1`

/** Pure single-view candidate proof, not public-body equality, UUID decoding, full-prefix
 * certification or recovery. The caller compares this exact raw identity to its one DSH read. */
export function readRecoveryAnchor(
  database: DatabaseSync,
  original: { readonly rawEnd: RawCut },
): RawRef | null {
  const { rawEnd } = prepareReconstructionCapture(original)
  return transaction(database, false, () => {
    if (rawEnd === 0) return null
    const bound = readRawRefsInTransaction(database, {
      fromSeq: rawSeq(rawEnd - 1),
      toSeq: rawEnd,
    })[0]
    if (bound === undefined) {
      // Only a missing point needs this indexed tail read. A future external cut is a
      // healthy refusal; a hole inside an accepted prefix is promised-source damage.
      const tail = database.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()
      if (rawEnd > (tail === undefined ? 0 : integer(tail.seq) + 1))
        throw new DomainCommandRejected('Recovery anchor prefix has not been accepted')
      throw new Error('Recovery anchor lost its promised raw cut source')
    }
    const row = database.prepare(RECOVERY_ANCHOR_SQL).get(bound.activityId)
    if (row === undefined) return null
    const source = readRawReferenceRow(row)
    const receipt = activityId(integer(row.receiptId))
    const decision = activityId(integer(row.decisionActivityId))
    const number = blockNumber(integer(row.blockNumber))
    if (
      source.activityId !== receipt ||
      source.activityId > bound.activityId ||
      source.seq >= rawEnd ||
      row.resultOfActivityId !== null ||
      (source.eventType !== 'user/message' && source.eventType !== 'system/message') ||
      row.beforeAdoptionActivityId === null ||
      integer(row.beforeAdoptionActivityId) >= receipt
    )
      throw new Error('Recovery anchor lost its actual replacement receipt source/order')
    validateApplicationSource(database, decision, number)
    return source
  })
}

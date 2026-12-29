import type { DatabaseSync } from 'node:sqlite'
import { correctedTokens, correctedDelta } from '../../economics/token-correction.js'
import { measurementCorrection } from '../accounting/quality-period.js'
import { initialSummaryIndex } from '../../economics/volume.js'
import { readContextControls } from '../accounting/context-source.js'
import type {
  AcceptedQualityMeasurement,
  SummaryBatchTargets,
  SummarySelection,
} from '../accounting/context-types.js'
import { integer, signedInteger } from '../core/sql-domain.js'
import { activityId, blockNumber, type ActivityId } from '../primitives.js'
import { readCapturedBlock } from '../reads/reads.js'
import { readCurrentBlockProtection } from './block-protection.js'
import { readDecisionContextSource } from './decision-sources.js'

/** Pure selection of the unreserved suffix in the same view as the current adopted context. The two
 * ordered cursors associate an unsampled seal with the first real input covering it.
 * A later recovery can reuse every already accepted first volume and completed batch. */
export function readSummaryBatchTargets(
  database: DatabaseSync,
  current: AcceptedQualityMeasurement,
  first: boolean,
  afterSeal?: ActivityId,
): SummaryBatchTargets {
  const blocks = database
    .prepare(
      `SELECT b.number,b.sealActivityId,b.volumeMeasurementActivityId,context.contextTokenCorrection,
       sample.rawContextTokens-sample.hiddenContextTokens AS volume
     FROM blocks AS b INDEXED BY blocks_missing_summary LEFT JOIN block_measurements AS sample
       ON sample.activityId=b.volumeMeasurementActivityId AND sample.blockNumber=b.number
         AND sample.ratingActivityId IS NULL
     LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId
     WHERE b.sealActivityId IS NOT NULL AND b.sealActivityId>? AND b.sealActivityId<=? AND b.summaryActivityId IS NULL
     ORDER BY b.number`,
    )
    .all(afterSeal ?? 0, current.basisActivityId)
  if (blocks.length === 0) return { initial: null, pending: [] }
  const initialBatch = first && afterSeal === undefined
  const contexts =
    initialBatch || blocks.some((row) => row.volumeMeasurementActivityId === null)
      ? database
          .prepare(
            `SELECT activityId,basisActivityId,inputTokens,contextTokenCorrection FROM local_measurements
     WHERE kind='context' AND foregroundHistoryMeasurementActivityId IS NOT NULL
       AND basisActivityId BETWEEN ? AND ? AND activityId<=? AND activityId>?
     ORDER BY basisActivityId,activityId`,
          )
          .all(
            integer(blocks[0]!.sealActivityId),
            current.basisActivityId,
            current.activityId,
            integer(blocks[0]!.sealActivityId),
          )
      : []
  let initial: SummarySelection | null = null
  let cursor = 0
  let start = 0
  if (initialBatch) {
    cursor = initialSummaryIndex(contexts, (row) =>
      correctedTokens(integer(row.inputTokens), measurementCorrection(row.contextTokenCorrection)),
    )
    if (cursor < 0) return { initial: null, pending: [] }
    const { context } = readDecisionContextSource(
      database,
      activityId(integer(contexts[cursor]!.activityId)),
    )
    while (
      start < blocks.length &&
      integer(blocks[start]!.sealActivityId) <= context.basisActivityId
    )
      start++
    initial = {
      context: { basisActivityId: context.basisActivityId },
      sourceEndActivityId: activityId(integer(blocks[start - 1]!.sealActivityId)),
      blockNumbers: blocks.slice(0, start).map((row) => blockNumber(integer(row.number))),
    }
  }
  const protection = readCurrentBlockProtection(database)
  const pending = blocks.slice(start).map((row) => {
    const target = {
      blockNumber: blockNumber(integer(row.number)),
      sealActivityId: activityId(integer(row.sealActivityId)),
    }
    if (row.volumeMeasurementActivityId !== null)
      return {
        ...target,
        volume: correctedDelta(
          signedInteger(row.volume),
          measurementCorrection(row.contextTokenCorrection),
        ),
      }
    while (
      cursor < contexts.length &&
      integer(contexts[cursor]!.basisActivityId) < target.sealActivityId
    )
      cursor++
    const position = contexts[cursor]
    if (!position) throw new Error('Pending seal has no covering recovery input')
    const { context, rawEnd } = readDecisionContextSource(
      database,
      activityId(integer(position.activityId)),
    )
    return {
      ...target,
      volume: {
        context,
        rawEnd,
        controlOverrides: readContextControls(database, context.activityId),
        captured: readCapturedBlock(database, target.blockNumber, rawEnd, protection),
      },
    }
  })
  return { initial, pending }
}

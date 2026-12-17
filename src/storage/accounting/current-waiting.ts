import type { DatabaseSync } from 'node:sqlite'
import { readWaitingAmounts } from '../../economics/history.js'
import type { WaitingAmounts } from '../../economics/history.js'
import { readBlockSample } from '../reads/reads.js'
import { integer } from '../core/sql-domain.js'
import {
  readSettlementSource,
  settlementEvidence,
  SETTLEMENT_FIELDS,
  SETTLEMENT_JOINS,
  readWaitingGroupTail,
} from './waiting-read-sources.js'
import type { ActivityBasis } from '../primitives.js'
import type { EconomicInterval, PriceRule, SessionStatistics } from './economic-model.js'

/** Pure current H sources in one existing short read view. The common path reads G actual
 * original-group tails plus an indexed E existence probe, never blocks/calls/raw history.
 * Actual missing-price/tier evidence alone opens the exceptional current-interval path;
 * its cost follows open members and relevant E rows, not a fabricated decision or plan. */
export function readCurrentWaiting(
  database: DatabaseSync,
  basis: ActivityBasis,
  prices: readonly PriceRule[],
  statistics: SessionStatistics,
): WaitingAmounts {
  if (!database.isTransaction)
    throw new Error('Current waiting read requires its consistent transaction')
  const groups = prices.flatMap((price) =>
    price.tiers.map((tier) => {
      const group = readWaitingGroupTail(database, price, tier.tierOrdinal, basis)
      if (
        group.compressibleTokens !== statistics.compressibleTokens ||
        group.unpreparedWaitingTokens !== statistics.unpreparedWaitingTokens
      )
        throw new Error('Current waiting group contradicts its source-owned Q/U')
      return group
    }),
  )
  const exceptional = database
    .prepare(
      'SELECT eventActivityId FROM foreground_settlements WHERE hasBillingEvidence=1 AND (priceActivityId IS NULL' +
        ' OR tierOrdinal IS NULL) AND eventActivityId<=? ORDER BY eventActivityId LIMIT 1',
    )
    .get(basis)
  const intervals: EconomicInterval[] = []
  if (exceptional !== undefined) {
    for (const row of database
      .prepare(
        `SELECT sample.*,context.basisActivityId,block.candidateMeasurementActivityId,block.unpreparedMeasurementActivityId
      FROM economic_intervals AS interval ` +
          `LEFT JOIN block_measurements AS sample ON sample.activityId=interval.measurementActivityId
      LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId ` +
          `LEFT JOIN blocks AS block ON block.number=sample.blockNumber
      WHERE interval.exitActivityId IS NULL ORDER BY interval.measurementActivityId`,
      )
      .all()) {
      const sample = readBlockSample(database, row)
      const prepared = sample.ratingActivityId !== null
      if (
        sample.activityId > basis ||
        sample.basisActivityId > basis ||
        (prepared
          ? row.unpreparedMeasurementActivityId !== null ||
            integer(row.candidateMeasurementActivityId) !== sample.activityId
          : row.candidateMeasurementActivityId !== null ||
            integer(row.unpreparedMeasurementActivityId) !== sample.activityId)
      )
        throw new Error('Current exceptional waiting interval lost its actual member reference')
      intervals.push({ sample, exitActivityId: null })
    }
  }
  const first = intervals.reduce<number>(
    (minimum, interval) => Math.min(minimum, interval.sample.basisActivityId),
    basis,
  )
  const exceptions =
    exceptional === undefined || intervals.length === 0
      ? []
      : database
          .prepare(
            `SELECT ${SETTLEMENT_FIELDS}${SETTLEMENT_JOINS}
    WHERE settled.hasBillingEvidence=1 AND (settled.priceActivityId IS NULL OR settled.tierOrdinal IS NULL)` +
              ' AND settled.eventActivityId>? AND settled.eventActivityId<=? ORDER BY settled.eventActivityId',
          )
          .all(first, basis)
          .map((row) => settlementEvidence(readSettlementSource(database, row)))
  return readWaitingAmounts({ basisActivityId: basis, prices, groups, intervals, exceptions })
}

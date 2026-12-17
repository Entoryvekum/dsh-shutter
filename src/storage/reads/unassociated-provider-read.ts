import type { DatabaseSync } from 'node:sqlite'
import { readCallAccountingSource } from '../accounting/call-accounting-source.js'
import { prepareProviderCallEntry } from '../accounting/call-entries.js'
import { canonicalJson } from '../core/canonical-json.js'
import { DomainCommandRejected, integer, transaction } from '../core/sql-domain.js'
import { activityId } from '../primitives.js'
import type { ActivityId } from '../primitives.js'
import type { ProviderQuantities } from '../accounting/economic-model.js'
import type { RawRef } from '../core/source-types.js'

export interface ReadUnassociatedProviderEntry {
  readonly endActivityId: ActivityId
}
export interface UnassociatedProviderEntry {
  readonly raw: RawRef
  /** NULL entry quantities are an accepted final observation, distinct from no entry. */
  readonly provider: null | {
    readonly activityId: ActivityId
    readonly quantities: ProviderQuantities | null
  }
}

/** Pure detached exact raw address. This is neither an unassociated-history scan nor an
 * instruction to calculate/upgrade an already accepted provider observation. */
export function prepareUnassociatedProviderEntry(
  original: ReadUnassociatedProviderEntry,
): ReadUnassociatedProviderEntry {
  const input = JSON.parse(canonicalJson(original)) as ReadUnassociatedProviderEntry
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).join(',') !== 'endActivityId'
  )
    throw new TypeError('Unassociated provider read requires one actual end address')
  activityId(input.endActivityId)
  return input
}

/** Pure addressed same-view read. R02 identity/route/raw comes from the sole accounting
 * source reader. Any accepted provider entry, including all-NULL quantities, is permanent;
 * this read never creates a start/pending/price, reclassifies or mutates accepted evidence. */
export function readUnassociatedProviderEntry(
  database: DatabaseSync,
  original: ReadUnassociatedProviderEntry,
): UnassociatedProviderEntry {
  const input = prepareUnassociatedProviderEntry(original)
  return transaction(database, false, () => {
    const settlement = database
      .prepare('SELECT 1 FROM foreground_settlements WHERE eventActivityId=?')
      .get(input.endActivityId)
    if (settlement === undefined) {
      if (
        database
          .prepare('SELECT 1 FROM provider_measurements WHERE dependsOnActivityId=?')
          .get(input.endActivityId) !== undefined &&
        database
          .prepare(
            'SELECT 1 FROM foreground_requests WHERE endActivityId=? UNION ALL SELECT 1 FROM maintenance_calls' +
              ' WHERE endActivityId=?',
          )
          .get(input.endActivityId, input.endActivityId) === undefined
      )
        throw new Error('Unassociated provider entry lost its promised settlement')
      throw new DomainCommandRejected('Requested unassociated settlement does not exist')
    }
    const source = readCallAccountingSource(database, input.endActivityId)
    if (source.kind !== 'unassociated')
      throw new DomainCommandRejected('Requested settlement belongs to an actual linked call')
    const row = database
      .prepare(
        'SELECT measurement.activityId,measurement.priceActivityId,measurement.tierOrdinal,measurement.uncachedInput,' +
          `measurement.cacheRead,measurement.cacheWrite,measurement.output,
      actual.kind,actual.resultOfActivityId FROM provider_measurements AS measurement ` +
          'LEFT JOIN activities AS actual ON actual.activityId=measurement.activityId WHERE measurement.dependsOnActivityId=?',
      )
      .get(input.endActivityId)
    if (row === undefined) return { raw: source.raw, provider: null }
    const id = activityId(integer(row.activityId))
    const values = [row.uncachedInput, row.cacheRead, row.cacheWrite, row.output]
    if (
      id <= input.endActivityId ||
      row.kind !== 'provider-measurement' ||
      row.resultOfActivityId !== null ||
      row.priceActivityId !== null ||
      row.tierOrdinal !== null ||
      (values.some((value) => value === null) && !values.every((value) => value === null))
    )
      throw new Error('Unassociated provider entry lost its actual unknown-priced observation')
    const quantities = values.every((value) => value === null)
      ? null
      : {
          uncachedInput: integer(row.uncachedInput),
          cacheRead: integer(row.cacheRead),
          cacheWrite: integer(row.cacheWrite),
          output: integer(row.output),
        }
    prepareProviderCallEntry({ dependsOnActivityId: input.endActivityId, quantities })
    if (
      database.prepare('SELECT 1 FROM provider_prefixes WHERE entryActivityId=?').get(id) !==
      undefined
    )
      throw new Error('Unassociated provider entry has a fabricated priced prefix')
    return { raw: source.raw, provider: { activityId: id, quantities } }
  })
}

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { readCurrentBlockSources } from '../reads/block-current-sources.js'
import { readCurrentBlockProtection } from '../maintenance/block-protection.js'
import { readDecisionTargetSource } from '../maintenance/decision-sources.js'
import { validateApplicationSource } from '../maintenance/application-sources.js'
import { readBlockSample } from '../reads/reads.js'
import { readCurrentQuality } from '../accounting/quality-period.js'
import { readMaintenanceModeReference } from '../maintenance/maintenance-mode.js'
import { readPriceRule } from '../accounting/prices.js'
import { SESSION_TABLE_NAMES, validateSessionSchema } from './schema.js'
import { integer, signedInteger, text, transaction } from './sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut } from '../primitives.js'
import type { ActivityBasis, ActivityId } from '../primitives.js'
import type { SessionFileContents } from './store-types.js'

type Row = Record<string, SQLOutputValue>
function singleton(
  database: DatabaseSync,
  table: 'session_statistics' | 'preparation_volume',
): Row {
  const rows = database.prepare(`SELECT * FROM ${table} LIMIT 2`).all()
  if (rows.length !== 1) throw new Error('Session target lost its initial ' + table + ' singleton')
  const row = rows[0]!
  for (const [key, value] of Object.entries(row))
    (key === 'compressibleTokens' || key === 'pendingTokens' ? signedInteger : integer)(value)
  return row
}

/** Pure point validation of a referenced actual measurement. Unprepared/volume readings need
 * not have four tiers, quality adoption or an interval; a waiting reference additionally does. */
function sample(
  database: DatabaseSync,
  id: ActivityId,
  number: number,
  role: 'unprepared' | 'volume',
): void {
  const row = database
    .prepare(
      `SELECT sample.*,context.basisActivityId,context.kind AS contextKind,context.dependsOnActivityId,
      actual.kind AS sampleKind,parent.kind AS parentKind,dependency.kind AS dependencyKind,` +
        `raw.activityId AS rawId,
      call.taskStartActivityId AS callTask,context.decisionTaskStartActivityId AS planTask,` +
        `interval.measurementActivityId AS intervalId,interval.exitActivityId
    FROM block_measurements AS sample LEFT JOIN activities AS actual ON actual.activityId=sample.activityId
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId` +
        ` LEFT JOIN activities AS parent ON parent.activityId=context.activityId
    LEFT JOIN activities AS dependency ON dependency.activityId=context.dependsOnActivityId` +
        ` LEFT JOIN raw_events AS raw ON raw.activityId=context.dependsOnActivityId
    LEFT JOIN maintenance_calls AS call ON call.endActivityId=context.dependsOnActivityId` +
        ` LEFT JOIN economic_intervals AS interval ON interval.measurementActivityId=sample.activityId
    WHERE sample.activityId=? AND sample.blockNumber=?`,
    )
    .get(id, number)
  if (
    row === undefined ||
    row.sampleKind !== 'block-measurement' ||
    row.parentKind !== 'local-measurement' ||
    !['context', 'plan', 'after'].includes(String(row.contextKind))
  )
    throw new Error('Current ' + role + ' reference lost its actual sample/context')
  const reading = readBlockSample(database, row)
  if (
    row.contextKind === 'plan'
      ? row.dependencyKind !== 'maintenance-call-end' ||
        row.callTask === null ||
        row.callTask !== row.planTask
      : row.dependencyKind !== 'raw-event' ||
        row.rawId === null ||
        integer(row.dependsOnActivityId) > reading.basisActivityId
  )
    throw new Error('Current ' + role + ' sample lost its actual dependency')
  if (reading.ratingActivityId !== null)
    throw new Error('Current ' + role + ' reference is not an original unprepared reading')
  if (role === 'unprepared' && (row.intervalId === null || row.exitActivityId !== null))
    throw new Error('Current unprepared reference lost its real open interval')
}

/** Pure necessary current projections only. Index-selected live collections can grow with C/P;
 * no old block/call history or body is loaded to certify an entire historical database. */
function currentSources(database: DatabaseSync, basis: ActivityBasis): void {
  const protection = readCurrentBlockProtection(database)
  const selected = database
    .prepare(
      `SELECT number FROM blocks WHERE candidateMeasurementActivityId IS NOT NULL
    UNION SELECT number FROM blocks WHERE unpreparedMeasurementActivityId IS NOT NULL
    UNION SELECT number FROM blocks INDEXED BY blocks_missing_summary WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NULL
    UNION SELECT blockNumber AS number FROM pending_applications
    UNION SELECT number FROM (SELECT number FROM blocks ORDER BY number DESC LIMIT 1)
    UNION SELECT blockNumber AS number FROM (SELECT blockNumber FROM replacement_receipts ORDER BY activityId DESC LIMIT 1)`,
    )
    .all()
  for (const item of selected) {
    const number = blockNumber(integer(item.number))
    const row = readCurrentBlockSources(database, number)
    if (row === undefined) throw new Error('Current source collection lost its actual block')
    if (row.receiptDecisionActivityId !== null)
      validateApplicationSource(
        database,
        activityId(integer(row.receiptDecisionActivityId)),
        number,
      )
    if (row.candidateMeasurementActivityId !== null)
      readDecisionTargetSource(
        database,
        {
          blockNumber: number,
          measurementActivityId: activityId(integer(row.candidateMeasurementActivityId)),
        },
        basis,
        protection,
      )
    if (row.unpreparedMeasurementActivityId !== null) {
      if (row.summaryActivityId !== null || row.sealActivityId === null || protection.has(number))
        throw new Error('Unprepared waiting reference has incompatible current state')
      sample(
        database,
        activityId(integer(row.unpreparedMeasurementActivityId)),
        number,
        'unprepared',
      )
    }
    if (row.volumeMeasurementActivityId !== null) {
      if (row.summaryActivityId !== null || row.sealActivityId === null)
        throw new Error('Volume reference outlived its unprepared source')
      sample(database, activityId(integer(row.volumeMeasurementActivityId)), number, 'volume')
    }
  }
  for (const pending of database
    .prepare(
      'SELECT decisionActivityId,blockNumber FROM pending_applications ORDER BY decisionActivityId,blockNumber',
    )
    .all()) {
    const decision = activityId(integer(pending.decisionActivityId))
    const number = blockNumber(integer(pending.blockNumber))
    const original = validateApplicationSource(database, decision, number)
    const current = database.prepare('SELECT representation FROM blocks WHERE number=?').get(number)
    if (current === undefined || current.representation !== original)
      throw new Error('Pending application changed its original before representation')
    if (
      database
        .prepare('SELECT 1 FROM replacement_receipts WHERE decisionActivityId=? AND blockNumber=?')
        .get(decision, number) !== undefined
    )
      throw new Error('Pending application already has its real receipt')
  }
  const receipt = database
    .prepare(
      `SELECT receipt.activityId,receipt.decisionActivityId,receipt.blockNumber,raw.eventHash,raw.eventType,` +
        `actual.kind,actual.resultOfActivityId
    FROM replacement_receipts AS receipt LEFT JOIN raw_events AS raw ON raw.activityId=receipt.activityId
    LEFT JOIN activities AS actual ON actual.activityId=raw.activityId ORDER BY receipt.activityId DESC` +
        ` LIMIT 1`,
    )
    .get()
  if (receipt !== undefined) {
    if (
      receipt.kind !== 'raw-event' ||
      receipt.resultOfActivityId !== null ||
      !/^[0-9a-f]{64}$/.test(text(receipt.eventHash)) ||
      ![
        'system/message',
        'developer/message',
        'user/message',
        'assistant/message',
        'tool/result',
      ].includes(text(receipt.eventType))
    )
      throw new Error('Latest applied receipt lost its actual raw source')
    validateApplicationSource(
      database,
      activityId(integer(receipt.decisionActivityId)),
      blockNumber(integer(receipt.blockNumber)),
    )
  }
}

/** Actual current-format category in one short read. It never installs schema, replays
 * history, repairs data, mutates a summary/statistic or certifies DSH/fork publication. */
export function readSessionFileContentsInTransaction(
  database: DatabaseSync,
  input: { readonly sessionId: string; readonly meterSignature: string },
): Exclude<SessionFileContents, { kind: 'needs-recovery' }> {
  if (!database.isTransaction)
    throw new Error('Session contents validation requires its actual transaction')
  if (
    database
      .prepare("SELECT 1 FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_' LIMIT 1")
      .get() === undefined
  )
    return { kind: 'empty-sqlite' }
  validateSessionSchema(database)
  const metadata = database
    .prepare('SELECT sessionId,meterSignature,parentSessionId FROM session_metadata LIMIT 2')
    .all()
  if (metadata.length === 0) {
    for (const table of SESSION_TABLE_NAMES)
      if (database.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined)
        throw new Error('Current format has business data without its complete initialization root')
    return { kind: 'current-empty' }
  }
  if (
    metadata.length !== 1 ||
    text(metadata[0]!.sessionId) !== input.sessionId ||
    text(metadata[0]!.meterSignature) !== input.meterSignature
  )
    throw new Error('Session file identity or meter signature mismatch')
  const parent = metadata[0]!.parentSessionId
  if (parent !== null && (text(parent).length === 0 || !text(parent).isWellFormed()))
    throw new Error('Invalid parent session identity')
  const enrollments = database
    .prepare(
      'SELECT enrollment.activityId,actual.kind,actual.resultOfActivityId FROM enrollments AS enrollment' +
        ' LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 2',
    )
    .all()
  if (
    enrollments.length !== 1 ||
    enrollments[0]!.kind !== 'enrollment' ||
    enrollments[0]!.resultOfActivityId !== null
  )
    throw new Error('Session target has no genuine complete enrollment')
  const enrollment = activityId(integer(enrollments[0]!.activityId))
  singleton(database, 'session_statistics')
  singleton(database, 'preparation_volume')
  validateInitialPriceGroups(database, enrollment)
  const last = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (last === undefined) throw new Error('Initialized target lost its accepted activity tail')
  const basis = activityBasis(integer(last.activityId))
  const raw = database
    .prepare(
      `SELECT raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind FROM raw_events AS raw
    LEFT JOIN activities AS actual ON actual.activityId=raw.activityId ORDER BY raw.seq DESC LIMIT 1`,
    )
    .get()
  if (
    raw !== undefined &&
    (raw.kind !== 'raw-event' ||
      integer(raw.activityId) > basis ||
      text(raw.eventType).length === 0 ||
      !/^[0-9a-f]{64}$/.test(text(raw.eventHash)))
  )
    throw new Error('Target raw tail lost its actual complete identity')
  const quality = readCurrentQuality(database)
  readMaintenanceModeReference(database)
  // R02 gap outputs may precede the first ordinary context. Only a genuine managed
  // start promises that baseline; aggregate calls also count legal unassociated output.
  if (
    quality.baseline === null &&
    database.prepare('SELECT 1 FROM foreground_requests LIMIT 1').get() !== undefined
  )
    throw new Error('Managed foreground start has no real adopted initial quality baseline')
  validateCurrentAccounting(database, quality)
  currentSources(database, basis)
  return {
    kind: 'target',
    identity: {
      sessionId: input.sessionId,
      meterSignature: input.meterSignature,
      parentSessionId: parent === null ? null : text(parent),
      enrollmentActivityId: enrollment,
    },
    basisActivityId: basis,
    rawEnd: rawCut(raw === undefined ? 0 : integer(raw.seq) + 1),
  }
}

/** Same-transaction initialization-root price and empty waiting evidence; never repair/adopt a price. */
function validateInitialPriceGroups(database: DatabaseSync, enrollment: ActivityId): void {
  const initial = database
    .prepare('SELECT activityId FROM price_adoptions ORDER BY activityId LIMIT 1')
    .get()
  if (initial === undefined || integer(initial.activityId) <= enrollment)
    throw new Error('Session target lost its initial price adoption')
  const price = readPriceRule(database, activityId(integer(initial.activityId)))
  for (const tier of price.tiers) {
    const start = database
      .prepare(
        'SELECT compressibleTokens,unpreparedWaitingTokens,compressibleTokenCalls,unpreparedTokenCalls' +
          ' FROM foreground_waiting_history WHERE activityId=? AND priceActivityId=? AND tierOrdinal=?',
      )
      .get(price.activityId, price.activityId, tier.tierOrdinal)
    if (start === undefined || Object.values(start).some((value) => signedInteger(value) !== 0))
      throw new Error('Initial price lost its real empty waiting group')
  }
}

/** Same-view current accounting parent/group validation only; no history or repair IO. */
function validateCurrentAccounting(
  database: DatabaseSync,
  quality: ReturnType<typeof readCurrentQuality>,
): void {
  for (const count of database
    .prepare(
      `SELECT counts.*,route.routeId AS actualRouteId FROM call_accounting_counts AS counts` +
        ` LEFT JOIN routes AS route ON route.routeId=counts.routeId`,
    )
    .all()) {
    if (count.actualRouteId === null) throw new Error('Current accounting lost its actual route')
    for (const key of [
      'calls',
      'openCalls',
      'localIncompleteCalls',
      'providerIncompleteCalls',
      'unassociatedSettlements',
    ])
      integer(count[key])
  }
  for (const group of database
    .prepare(
      `SELECT usage.routeId,usage.priceActivityId,usage.tierOrdinal,usage.uncachedInput,usage.cacheRead,` +
        `usage.cacheWrite,usage.output,usage.unresolvedCalls,
      route.routeId AS actualRouteId,price.activityId AS actualPrice,price.routeId AS priceRoute,` +
        `tier.tierOrdinal AS actualTier
    FROM quality_usage_totals AS usage LEFT JOIN routes AS route ON route.routeId=usage.routeId
    LEFT JOIN price_adoptions AS price ON price.activityId=usage.priceActivityId` +
        ` LEFT JOIN price_tiers AS tier ON tier.priceActivityId=usage.priceActivityId` +
        ` AND tier.tierOrdinal=usage.tierOrdinal`,
    )
    .all()) {
    if (
      quality.baseline === null ||
      group.actualRouteId === null ||
      (group.priceActivityId !== null &&
        (group.actualPrice === null || group.priceRoute !== group.routeId)) ||
      (group.tierOrdinal !== null && group.actualTier === null)
    )
      throw new Error('Current quality usage lost its real period/route/price/tier')
    for (const key of ['uncachedInput', 'cacheRead', 'cacheWrite', 'output', 'unresolvedCalls'])
      integer(group[key])
  }
}

/** Pure ordinary short-view wrapper. Its bounded current-source contract is unchanged; this
 * never promotes routine opens into full historical foreign-key certification. */
export function readSessionFileContents(
  database: DatabaseSync,
  input: { readonly sessionId: string; readonly meterSignature: string },
): Exclude<SessionFileContents, { kind: 'needs-recovery' }> {
  return transaction(database, false, () => readSessionFileContentsInTransaction(database, input))
}

/** The enclosing complete-target transaction owns all selected fact installation. This tail
 * check validates every installed foreign key plus the same complete root/current sources;
 * original fact semantics/selection remain the constructor's per-source acceptance duty.
 * It performs no writes, allocation, COMMIT, repair or publication. Cost includes all target
 * foreign-key relationships; ordinary reads do not call this low-frequency validator. */
export function validateConstructedSessionTarget(
  database: DatabaseSync,
  input: { readonly sessionId: string; readonly meterSignature: string },
): Extract<SessionFileContents, { kind: 'target' }> {
  if (!database.isTransaction)
    throw new Error('Constructed target validation requires its actual transaction')
  if (database.prepare('PRAGMA foreign_key_check').all().length !== 0)
    throw new Error('Constructed target has broken selected foreign-key relationships')
  const contents = readSessionFileContentsInTransaction(database, input)
  if (contents.kind !== 'target')
    throw new Error('Constructed target lacks its complete initialization root')
  return contents
}

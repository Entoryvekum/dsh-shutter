import type { DatabaseSync } from 'node:sqlite'
import { finiteAmount, knownAmount, unknownAmount } from '../../economics/amount.js'
import type { EconomicAmount } from '../../economics/amount.js'
import type { WaitingAmounts } from '../../economics/history.js'
import { readCurrentWaiting } from '../accounting/current-waiting.js'
import { readAcceptedRawEnd, readForegroundHistory } from './reads.js'
import { priceTierQuantities } from '../../economics/prices.js'
import { readMaintenanceModeReference } from '../maintenance/maintenance-mode.js'
import type { MaintenanceModeReference } from '../maintenance/maintenance-mode.js'
import { readPriceRule } from '../accounting/prices.js'
import { readCurrentQuality } from '../accounting/quality-period.js'
import { LOCAL_ENTRY_PREDICATE, PROVIDER_ENTRY_PREDICATE } from '../core/schema-business.js'
import {
  DomainCommandRejected,
  integer,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, routeId } from '../primitives.js'
import type { ActivityBasis, ActivityId, CallPurpose, RouteId, RawCut } from '../primitives.js'
import type { CurrentQuality } from '../accounting/context-types.js'
import type { RouteIdentity } from '../accounting/economic-model.js'
import type { HistoryAnchorReference } from '../core/source-types.js'
import type {
  PriceRule,
  ProviderQuantities,
  SessionStatistics,
  VolumeSummary,
} from '../accounting/economic-model.js'

const purposes = ['foreground', 'summary', 'decision'] as const
const quantityNames = ['UncachedInput', 'CacheRead', 'CacheWrite', 'Output'] as const
const prefixColumns = purposes.flatMap((purpose) =>
  quantityNames.map((quantity) => purpose + quantity),
)
type PurposeAmounts = Readonly<Record<CallPurpose, EconomicAmount>>
type PurposeQuantities = Readonly<Record<CallPurpose, ProviderQuantities>>

export interface CallAccountingOverview {
  readonly routeId: RouteId
  readonly purpose: CallPurpose
  readonly calls: number
  readonly openCalls: number
  readonly localIncompleteCalls: number
  readonly providerIncompleteCalls: number
  readonly unassociatedSettlements: number
  readonly lastUnassociatedSettlementActivityId: ActivityId | null
}
export interface OriginalGroupPrefix {
  readonly priceActivityId: ActivityId
  readonly tierOrdinal: number
  readonly routeId: RouteId
  /** Null is the proved absence of an effective entry in this original price/tier group. */
  readonly entryActivityId: ActivityId | null
  readonly quantities: PurposeQuantities
}
export interface CalculatorOverview {
  readonly modelRule: 'ideal-prefix-v1' | null
  readonly groups: readonly OriginalGroupPrefix[]
  readonly purposes: PurposeAmounts
  readonly total: EconomicAmount
}
export interface SummaryCostRatio {
  readonly status: 'known' | 'unknown' | 'not-applicable'
  readonly value: number | null
}
export interface Overview {
  readonly sessionId: string
  readonly enrollmentActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly acceptedRawEnd: RawCut
  readonly foregroundHistory: HistoryAnchorReference | null
  readonly waiting: WaitingAmounts
  readonly statistics: SessionStatistics
  readonly rawBlocks: number
  readonly volume: VolumeSummary
  readonly maintenance: MaintenanceModeReference
  readonly quality: CurrentQuality
  readonly routes: readonly (RouteIdentity & { readonly routeId: RouteId })[]
  readonly prices: readonly PriceRule[]
  readonly counts: readonly CallAccountingOverview[]
  readonly local: CalculatorOverview
  readonly provider: CalculatorOverview
  readonly summaryCostRatio: SummaryCostRatio
}

/** Pure bounded aggregate-row read. The schema/writers own these projections; reading never
 * repairs them from historical blocks or silently converts a missing row to an empty session. */
function readStatistics(database: DatabaseSync): SessionStatistics {
  const row = database
    .prepare(
      'SELECT sealedBlocks,summarizedBlocks,reducedBlocks,minimalBlocks,distilledBlocks,hiddenBlocks,completedCompressions,' +
        'compressibleTokens FROM session_statistics LIMIT 1',
    )
    .get()
  if (row === undefined) throw new Error('Managed overview lost its accepted session statistics')
  const result = {
    sealedBlocks: integer(row.sealedBlocks),
    summarizedBlocks: integer(row.summarizedBlocks),
    reducedBlocks: integer(row.reducedBlocks),
    minimalBlocks: integer(row.minimalBlocks),
    distilledBlocks: integer(row.distilledBlocks),
    hiddenBlocks: integer(row.hiddenBlocks),
    completedCompressions: integer(row.completedCompressions),
    compressibleTokens: signedInteger(row.compressibleTokens),
  }
  if (
    result.summarizedBlocks > result.sealedBlocks ||
    BigInt(result.reducedBlocks) +
      BigInt(result.minimalBlocks) +
      BigInt(result.distilledBlocks) +
      BigInt(result.hiddenBlocks) >
      BigInt(result.summarizedBlocks)
  ) {
    throw new Error('Accepted overview statistics contradict their sealed/summary inventory')
  }
  return result
}

/** Pure source-owned counters. Only registered route/purpose rows are enumerated, never calls. */
function readCounts(
  database: DatabaseSync,
  routes: ReadonlySet<RouteId>,
): readonly CallAccountingOverview[] {
  return database
    .prepare(
      'SELECT routeId,purpose,calls,openCalls,localIncompleteCalls,providerIncompleteCalls,unassociatedSettlements,' +
        'lastUnassociatedSettlementActivityId FROM call_accounting_counts ORDER BY routeId,purpose',
    )
    .all()
    .map((row) => {
      const route = routeId(integer(row.routeId))
      const purpose = text(row.purpose) as CallPurpose
      if (!routes.has(route) || !purposes.includes(purpose))
        throw new Error('Accounting overview lost its registered route or purpose')
      const calls = integer(row.calls)
      const open = integer(row.openCalls)
      const local = integer(row.localIncompleteCalls)
      const provider = integer(row.providerIncompleteCalls)
      const unassociated = integer(row.unassociatedSettlements)
      const last =
        row.lastUnassociatedSettlementActivityId === null
          ? null
          : activityId(integer(row.lastUnassociatedSettlementActivityId))
      if (
        open > calls ||
        local > calls ||
        provider > calls ||
        open > local ||
        open > provider ||
        unassociated > calls ||
        unassociated > local ||
        unassociated > provider ||
        (unassociated === 0) !== (last === null) ||
        (purpose !== 'foreground' && unassociated !== 0)
      )
        throw new Error('Accepted accounting counters contradict their source responsibilities')
      if (last !== null) {
        const source = database
          .prepare(
            'SELECT settlement.routeId,settlement.priceActivityId,settlement.tierOrdinal,activity.kind,' +
              `activity.resultOfActivityId,raw.eventType
        FROM foreground_settlements AS settlement ` +
              `LEFT JOIN activities AS activity ON activity.activityId=settlement.eventActivityId
        LEFT JOIN raw_events AS raw ON raw.activityId=settlement.eventActivityId WHERE settlement.eventActivityId=?`,
          )
          .get(last)
        if (
          source === undefined ||
          integer(source.routeId) !== route ||
          source.priceActivityId !== null ||
          source.tierOrdinal !== null ||
          source.kind !== 'raw-event' ||
          source.resultOfActivityId !== null ||
          (source.eventType !== 'assistant/message' && source.eventType !== 'assistant/attempt')
        )
          throw new Error('Accounting overview lost its actual unassociated tail source')
      }
      return {
        routeId: route,
        purpose,
        calls,
        openCalls: open,
        localIncompleteCalls: local,
        providerIncompleteCalls: provider,
        unassociatedSettlements: unassociated,
        lastUnassociatedSettlementActivityId: last,
      }
    })
}

/** Pure narrow identity proof. Full rules are validated once outside the G-group loop; this
 * checks the accepted entry/end/start/count references without reloading T sibling tiers. */
function checkTailSource(
  database: DatabaseSync,
  calculator: 'local' | 'provider',
  id: ActivityId,
  rule: PriceRule,
  counts: ReadonlyMap<string, CallAccountingOverview>,
): void {
  const row = database
    .prepare(
      'SELECT measurement.dependsOnActivityId,parent.kind,parent.resultOfActivityId,end.kind AS endKind,' +
        `end.resultOfActivityId AS startId,
      foreground.routeId AS foregroundRoute,foreground.startActivityId AS foregroundStart,foreground.endKind ` +
        `AS foregroundKind,foreground.endPullObserved AS foregroundPull,raw.eventType,
      maintenance.routeId AS maintenanceRoute,maintenance.startActivityId AS maintenanceStart,maintenance.endKind ` +
        'AS maintenanceKind,maintenance.endPullObserved AS maintenancePull,task.kind AS taskKind,response.endActivityId ' +
        `AS responseId
    FROM ${calculator}_measurements AS measurement ` +
        `LEFT JOIN activities AS parent ON parent.activityId=measurement.activityId
    LEFT JOIN activities AS end ON end.activityId=measurement.dependsOnActivityId
    LEFT JOIN foreground_requests AS foreground ON foreground.endActivityId=end.activityId
    LEFT JOIN maintenance_calls AS maintenance ON maintenance.endActivityId=end.activityId
    LEFT JOIN raw_events AS raw ON raw.activityId=end.activityId
    LEFT JOIN maintenance_responses AS response ON response.endActivityId=end.activityId
    LEFT JOIN activities AS task ON task.activityId=maintenance.taskStartActivityId WHERE measurement.activityId=?`,
    )
    .get(id)
  if (
    row === undefined ||
    row.kind !== `${calculator}-measurement` ||
    row.resultOfActivityId !== null ||
    row.startId === null ||
    integer(row.dependsOnActivityId) >= id ||
    (row.foregroundRoute === null) === (row.maintenanceRoute === null)
  )
    throw new Error('Effective overview entry lost its actual invocation/end identity')
  const start = activityId(integer(row.startId))
  const parent = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(start)
  const observed = row.foregroundRoute === null ? row.maintenancePull : row.foregroundPull
  if (observed !== null && observed !== 0n && observed !== 1n)
    throw new Error('Effective overview entry has invalid actual participation')
  let purpose: CallPurpose
  if (row.foregroundRoute !== null) {
    if (
      integer(row.foregroundRoute) !== rule.routeId ||
      integer(row.foregroundStart) !== start ||
      parent?.kind !== 'foreground-request-start' ||
      (row.foregroundKind === 'committed'
        ? row.endKind !== 'raw-event'
        : row.foregroundKind !== 'abandoned' || row.endKind !== 'foreground-request-end') ||
      (row.foregroundKind === 'committed' &&
        row.eventType !== 'assistant/message' &&
        row.eventType !== 'assistant/attempt') ||
      row.foregroundPull === 0n ||
      (calculator === 'local' && row.foregroundPull !== 1n)
    )
      throw new Error('Effective overview foreground entry contradicts its original source')
    purpose = 'foreground'
  } else {
    if (
      integer(row.maintenanceRoute) !== rule.routeId ||
      integer(row.maintenanceStart) !== start ||
      parent?.kind !== 'maintenance-call-start' ||
      row.endKind !== 'maintenance-call-end' ||
      row.responseId === null ||
      (row.maintenanceKind !== 'complete' &&
        row.maintenanceKind !== 'error' &&
        row.maintenanceKind !== 'cancelled') ||
      row.maintenancePull === 0n ||
      (calculator === 'local' && row.maintenancePull !== 1n) ||
      (row.taskKind !== 'summary-batch-start' && row.taskKind !== 'decision-task-start')
    )
      throw new Error('Effective overview maintenance entry contradicts its actual task source')
    purpose = row.taskKind === 'summary-batch-start' ? 'summary' : 'decision'
  }
  const count = counts.get(rule.routeId + ':' + purpose)
  if (
    rule.activityId >= start ||
    start >= integer(row.dependsOnActivityId) ||
    count === undefined ||
    count.calls === 0
  ) {
    throw new Error('Effective overview entry lost its original accounting responsibility')
  }
}

/** Pure bounded original-group tail read. Empty effective groups have twelve proved zeros;
 * existing entries without their same-transaction prefix are fatal, never an empty subtotal. */
function readPrefix(
  database: DatabaseSync,
  calculator: 'local' | 'provider',
  rule: PriceRule,
  tier: number,
  counts: ReadonlyMap<string, CallAccountingOverview>,
): OriginalGroupPrefix {
  const predicate = calculator === 'local' ? LOCAL_ENTRY_PREDICATE : PROVIDER_ENTRY_PREDICATE
  const row = database
    .prepare(
      `SELECT activityId FROM ${calculator}_measurements WHERE ${predicate} AND priceActivityId=? AND tierOrdinal=?` +
        ' ORDER BY activityId DESC LIMIT 1',
    )
    .get(rule.activityId, tier)
  const entry = row === undefined ? null : activityId(integer(row.activityId))
  let values = Array<number>(12).fill(0)
  if (entry !== null) {
    checkTailSource(database, calculator, entry, rule, counts)
    const prefix = database
      .prepare(
        `SELECT routeId,${prefixColumns.join(',')} FROM ${calculator}_prefixes WHERE entryActivityId=?`,
      )
      .get(entry)
    if (prefix === undefined || integer(prefix.routeId) !== rule.routeId)
      throw new Error('Effective overview entry lost its complete original-group prefix')
    values = prefixColumns.map((column) => integer(prefix[column]))
  }
  const quantities = Object.fromEntries(
    purposes.map((purpose, index) => [
      purpose,
      {
        uncachedInput: values[index * 4]!,
        cacheRead: values[index * 4 + 1]!,
        cacheWrite: values[index * 4 + 2]!,
        output: values[index * 4 + 3]!,
      },
    ]),
  ) as unknown as PurposeQuantities
  return {
    priceActivityId: rule.activityId,
    tierOrdinal: tier,
    routeId: rule.routeId,
    entryActivityId: entry,
    quantities,
  }
}

/** Pure independent-suite bill. Integer groups are priced only at their frozen original tier;
 * fixed K never enters real token bills, and one suite's incompleteness cannot infect the other. */
function readCalculator(
  database: DatabaseSync,
  calculator: 'local' | 'provider',
  rules: readonly PriceRule[],
  counts: ReadonlyMap<string, CallAccountingOverview>,
): CalculatorOverview {
  const groups: OriginalGroupPrefix[] = []
  const totals: Record<CallPurpose, number> = { foreground: 0, summary: 0, decision: 0 }
  for (const rule of rules)
    for (const tier of rule.tiers) {
      const group = readPrefix(database, calculator, rule, tier.tierOrdinal, counts)
      groups.push(group)
      for (const purpose of purposes) {
        const quantities = group.quantities[purpose]
        if (
          Object.values(quantities).some((value) => value !== 0) &&
          (counts.get(rule.routeId + ':' + purpose)?.calls ?? 0) === 0
        )
          throw new Error('Original-group prefix lost its purpose accounting source')
        totals[purpose] = finiteAmount(
          totals[purpose] + priceTierQuantities(tier, quantities),
          'overview original-price subtotal',
        )
      }
    }
  const missing = new Set<CallPurpose>()
  for (const count of counts.values())
    if ((calculator === 'local' ? count.localIncompleteCalls : count.providerIncompleteCalls) !== 0)
      missing.add(count.purpose)
  const incomplete = (purpose: CallPurpose) => missing.has(purpose)
  const amounts = Object.fromEntries(
    purposes.map((purpose) => [
      purpose,
      incomplete(purpose) ? unknownAmount(totals[purpose]) : knownAmount(totals[purpose]),
    ]),
  ) as unknown as PurposeAmounts
  const total = finiteAmount(
    totals.foreground + totals.summary + totals.decision,
    'overview suite subtotal',
  )
  return {
    modelRule: calculator === 'local' ? 'ideal-prefix-v1' : null,
    groups,
    purposes: amounts,
    total: purposes.some(incomplete) ? unknownAmount(total) : knownAmount(total),
  }
}

/** Pure local-summary ratio. An empty complete denominator is inapplicable; provider evidence
 * and current route prices play no part, and an incomplete local bill is never treated as zero. */
function summaryRatio(local: CalculatorOverview): SummaryCostRatio {
  if (local.total.amount === null) return { status: 'unknown', value: null }
  if (local.total.amount === 0) return { status: 'not-applicable', value: null }
  return {
    status: 'known',
    value: finiteAmount(
      local.purposes.summary.amount! / local.total.amount,
      'local summary cost ratio',
    ),
  }
}

/** Pure one-view overview, never a write, tokenizer invocation, DSH history read or completion
 * authority. Work grows with registered routes and adopted rule/tier groups (G indexed tails),
 * rather than historical call count or response bytes. Only actual committed sources are read. */
export function readOverview(database: DatabaseSync): Overview {
  return transaction(database, false, () => {
    const enrollment = database
      .prepare(
        'SELECT enrollment.activityId,actual.kind FROM enrollments AS enrollment ' +
          'LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1',
      )
      .get()
    if (enrollment === undefined) throw new DomainCommandRejected('Session is not managed')
    if (enrollment.kind !== 'enrollment')
      throw new Error('Overview lost its actual enrollment activity')
    const metadata = database.prepare('SELECT sessionId FROM session_metadata LIMIT 2').all()
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (metadata.length !== 1 || tail === undefined)
      throw new Error('Managed overview lost its singleton identity or accepted basis')
    const sessionId = text(metadata[0]!.sessionId)
    if (sessionId.length === 0) throw new Error('Managed overview has an empty session identity')
    const routes = database
      .prepare('SELECT routeId,provider,model FROM routes ORDER BY routeId')
      .all()
      .map((row) => {
        const provider = text(row.provider)
        const model = text(row.model)
        if (provider.length === 0 || model.length === 0)
          throw new Error('Overview lost its actual registered route')
        return { routeId: routeId(integer(row.routeId)), provider, model }
      })
    const registered = new Set(routes.map((route) => route.routeId))
    const counts = readCounts(database, registered)
    const indexed = new Map(counts.map((count) => [count.routeId + ':' + count.purpose, count]))
    const prices = database
      .prepare(
        'SELECT adoption.activityId,actual.kind FROM price_adoptions AS adoption ' +
          'LEFT JOIN activities AS actual ON actual.activityId=adoption.activityId ORDER BY adoption.activityId',
      )
      .all()
      .map((row) => {
        if (row.kind !== 'price-adoption')
          throw new Error('Overview lost its actual adopted original price activity')
        const rule = readPriceRule(database, activityId(integer(row.activityId)))
        if (!registered.has(rule.routeId))
          throw new Error('Adopted original price lost its registered route')
        return rule
      })
    const pricedRoutes = new Set(prices.map((rule) => rule.routeId))
    for (const count of counts)
      if (count.calls > count.unassociatedSettlements && !pricedRoutes.has(count.routeId))
        throw new Error('Registered calls lost their promised original price history')
    const statistics = readStatistics(database)
    const row = database
      .prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume LIMIT 1')
      .get()
    if (row === undefined) throw new Error('Managed overview lost its accepted preparation volume')
    const local = readCalculator(database, 'local', prices, indexed)
    const provider = readCalculator(database, 'provider', prices, indexed)
    const basisActivityId = activityBasis(integer(tail.activityId))
    const acceptedRawEnd = readAcceptedRawEnd(database)
    return {
      sessionId,
      enrollmentActivityId: activityId(integer(enrollment.activityId)),
      basisActivityId,
      acceptedRawEnd,
      foregroundHistory: readForegroundHistory(database, acceptedRawEnd),
      waiting: readCurrentWaiting(database, basisActivityId, prices, statistics),
      statistics,
      rawBlocks:
        statistics.sealedBlocks -
        statistics.reducedBlocks -
        statistics.minimalBlocks -
        statistics.distilledBlocks -
        statistics.hiddenBlocks,
      volume: {
        pendingTokens: signedInteger(row.pendingTokens),
        pendingMeasurements: integer(row.pendingMeasurements),
      },
      maintenance: readMaintenanceModeReference(database),
      quality: readCurrentQuality(database),
      routes,
      prices,
      counts,
      local,
      provider,
      summaryCostRatio: summaryRatio(local),
    }
  })
}

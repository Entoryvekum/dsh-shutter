import {
  readSettlementSource as settlement,
  settlementEvidence as evidence,
  SETTLEMENT_FIELDS as settlementFields,
  SETTLEMENT_JOINS as settlementJoins,
  readWaitingGroupTail,
} from '../accounting/waiting-read-sources.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { nextRepresentationReduction } from '../../economics/volume.js'
import { readTierSupport } from '../../economics/tier-correction.js'
import type { EvidencePredecessor, SelectedWaitingInput } from '../../economics/history.js'
import type {
  TierBoundaryEvidence,
  TierOrdinalPredecessor,
} from '../../economics/tier-correction.js'
import { readCallInputSources } from '../accounting/call-references.js'
import {
  prepareDecisionLiveReferences,
  validateDecisionLiveReferences,
} from './decision-sources.js'
import { readOriginalCallPriceSource, readPriceRule } from '../accounting/prices.js'
import { readCurrentQuality } from '../accounting/quality-period.js'
import { DomainCommandRejected, integer, nullableText, text } from '../core/sql-domain.js'
import { activityBasis, activityId, rawSeq, routeId } from '../primitives.js'
import type { ActivityBasis, ActivityId, RouteId } from '../primitives.js'
import type { ActualHotReference } from '../accounting/call-types.js'
import type {
  DecisionCacheAlternativeSource,
  DecisionCacheRouteSource,
  DecisionEconomicSelection,
  DecisionEconomicSources,
  DecisionPreviewSource,
  DecisionLiveReference,
} from './maintenance-types.js'
import type { RawRef } from '../core/source-types.js'
import type { AcceptedQualityMeasurement } from '../accounting/context-types.js'
import type {
  PriceRule,
  SettlementEvidence,
  EconomicInterval,
} from '../accounting/economic-model.js'

/** Actual common source fields only; no task/end facade is manufactured for precheck. */
export interface EconomicSourceSelection {
  readonly basisActivityId: ActivityBasis
  readonly context: AcceptedQualityMeasurement & { readonly kind: 'context' }
  readonly schedulingRouteId: RouteId | null
  readonly enrollmentActivityId: ActivityId
  readonly intervals: readonly EconomicInterval[]
  readonly planInputTokens: number
  readonly liveReferences: readonly DecisionLiveReference[]
}

/** Pure indexed inclusive predecessor; null means an actually empty prefix, including fork holes. */
function groupPredecessor(
  database: DatabaseSync,
  price: PriceRule,
  tier: number,
  bound: ActivityBasis,
): EvidencePredecessor {
  const row = database
    .prepare(
      `SELECT ${settlementFields}${settlementJoins} WHERE settled.priceActivityId=? AND settled.tierOrdinal=?` +
        ' AND settled.hasBillingEvidence=1 AND settled.eventActivityId<=? ORDER BY settled.eventActivityId DESC LIMIT 1',
    )
    .get(price.activityId, tier, bound)
  return {
    bound: { position: bound, comparison: '<=' },
    settlement: row === undefined ? null : evidence(settlement(database, row)),
  }
}
function pricePredecessor(
  database: DatabaseSync,
  price: PriceRule,
  bound: ActivityBasis,
  inclusive: boolean,
): TierOrdinalPredecessor {
  const row = database
    .prepare(
      `SELECT ${settlementFields}${settlementJoins} WHERE settled.priceActivityId=? AND settled.hasBillingEvidence=1` +
        ` AND settled.eventActivityId${inclusive ? '<=' : '<'}? ORDER BY settled.eventActivityId DESC LIMIT 1`,
    )
    .get(price.activityId, bound)
  const source = row === undefined ? null : settlement(database, row)
  if (source !== null && (source.priceEvidenceOrdinal === null || source.routeId !== price.routeId))
    throw new Error('J predecessor has no matching original price ordinal')
  return {
    routeId: price.routeId,
    priceActivityId: price.activityId,
    boundActivityId: bound,
    inclusive,
    settlementActivityId: source?.eventActivityId ?? null,
    ordinal: source?.priceEvidenceOrdinal ?? 0,
  }
}

/** Pure original-sample H sources. Each different theoretical cut is queried once per group;
 * samples retain separate identities. No current all-member P can replace final-subset H. */
export function readSelectedWaitingSources(
  database: DatabaseSync,
  basis: ActivityBasis,
  prices: readonly PriceRule[],
  intervals: SelectedWaitingInput['intervals'],
): SelectedWaitingInput {
  const cuts = [...new Set(intervals.map((interval) => interval.sample.basisActivityId))]
  const groups = prices.flatMap((price) =>
    price.tiers.map((tier) => {
      readWaitingGroupTail(database, price, tier.tierOrdinal, basis)
      const lower = new Map(
        cuts.map((cut) => [cut, groupPredecessor(database, price, tier.tierOrdinal, cut)]),
      )
      return {
        routeId: price.routeId,
        priceActivityId: price.activityId,
        tierOrdinal: tier.tierOrdinal,
        upper: groupPredecessor(database, price, tier.tierOrdinal, basis),
        entries: intervals.map((interval) => ({
          measurementActivityId: interval.sample.activityId,
          lower: lower.get(interval.sample.basisActivityId)!,
        })),
      }
    }),
  )
  const first = cuts.reduce((minimum, cut) => Math.min(minimum, cut), Infinity)
  const exceptions = database
    .prepare(
      `SELECT ${settlementFields}${settlementJoins} WHERE settled.hasBillingEvidence=1 AND (settled.priceActivityId IS NULL` +
        ' OR settled.tierOrdinal IS NULL) AND settled.eventActivityId>? AND settled.eventActivityId<=?' +
        ' ORDER BY settled.eventActivityId',
    )
    .all(first, basis)
    .map((row) => evidence(settlement(database, row)))
  return { basisActivityId: basis, prices, intervals, groups, exceptions }
}

/** Pure actual cycle read; authorization, pending and task starts are not resets. */
function receipt(database: DatabaseSync, basis: ActivityBasis): ActivityId | null {
  const row = database
    .prepare(
      'SELECT receipt.activityId,raw.activityId AS rawId,actual.kind,actual.resultOfActivityId,decision.activityId ' +
        `AS decisionId,source.kind AS decisionKind,choice.targetRepresentation,authorized.blockNumber AS authorizedBlock
    FROM replacement_receipts AS receipt LEFT JOIN raw_events AS raw ON raw.activityId=receipt.activityId ` +
        `LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    LEFT JOIN decisions AS decision ON decision.activityId=receipt.decisionActivityId ` +
        `LEFT JOIN activities AS source ON source.activityId=decision.activityId
    LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=receipt.decisionActivityId` +
        ` AND choice.blockNumber=receipt.blockNumber
    LEFT JOIN authorized_applications AS authorized ON authorized.decisionActivityId=receipt.decisionActivityId` +
        ` AND authorized.blockNumber=receipt.blockNumber
    WHERE receipt.activityId<=? ORDER BY receipt.activityId DESC LIMIT 1`,
    )
    .get(basis)
  if (row === undefined) return null
  if (
    row.rawId !== row.activityId ||
    row.kind !== 'raw-event' ||
    row.resultOfActivityId !== null ||
    row.decisionId === null ||
    row.decisionKind !== 'decision' ||
    row.authorizedBlock === null ||
    !['reduced', 'minimal', 'distilled', 'hidden'].includes(String(row.targetRepresentation))
  )
    throw new Error('J reset lost its actual authorized replacement source')
  return activityId(integer(row.activityId))
}
function localOutput(
  database: DatabaseSync,
  end: ActivityId,
  length: number,
): TierBoundaryEvidence['output'] {
  const row = database
    .prepare(
      'SELECT measurement.activityId,measurement.inputTokens,measurement.reasoningTokens,measurement.visibleOutputTokens,' +
        'actual.kind,actual.resultOfActivityId FROM local_measurements AS measurement ' +
        "LEFT JOIN activities AS actual ON actual.activityId=measurement.activityId WHERE measurement.kind='call'" +
        ' AND measurement.dependsOnActivityId=?',
    )
    .get(end)
  if (row === undefined) return null
  const id = activityId(integer(row.activityId))
  if (
    id <= end ||
    row.kind !== 'local-measurement' ||
    row.resultOfActivityId !== null ||
    integer(row.inputTokens) !== length
  )
    throw new Error('J boundary contradicts its actual local call reading')
  const reasoning = row.reasoningTokens === null ? null : integer(row.reasoningTokens)
  const visible = row.visibleOutputTokens === null ? null : integer(row.visibleOutputTokens)
  if (reasoning === null || visible === null) return null
  return {
    measurementActivityId: id,
    dependsOnActivityId: end,
    reasoningTokens: reasoning,
    visibleOutputTokens: visible,
  }
}

/** Pure old-I hot source selection. Economic ordinals use b_E, while comparison content
 * remains the original m_I/b_I; maintenance participation never supplies a hot predecessor. */
function preview(
  database: DatabaseSync,
  input: EconomicSourceSelection,
  price: PriceRule,
  reset: ActivityId,
  roots: Set<ActivityId>,
): DecisionPreviewSource {
  const row = database
    .prepare(
      `SELECT ${settlementFields}${settlementJoins} WHERE settled.routeId=? AND settled.hasBillingEvidence=1` +
        ' AND settled.eventActivityId<=? ORDER BY settled.eventActivityId DESC LIMIT 1',
    )
    .get(price.routeId, input.context.basisActivityId)
  let reference: ActualHotReference = { kind: 'no-prior' }
  if (row !== undefined) {
    const prior = settlement(database, row)
    if (prior.eventActivityId > Math.max(reset, price.activityId)) {
      if (prior.priceActivityId === null) reference = { kind: 'unknown', settlement: prior.raw }
      else if (prior.priceActivityId === price.activityId) {
        const local = database
          .prepare(
            'SELECT reading.inputTokens,actual.kind FROM local_measurements AS reading ' +
              "LEFT JOIN activities AS actual ON actual.activityId=reading.activityId WHERE reading.kind='call'" +
              ' AND reading.dependsOnActivityId=?',
          )
          .get(prior.eventActivityId)
        if (local !== undefined && local.kind !== 'local-measurement')
          throw new Error('Preview lost its actual local input measurement')
        let length = local === undefined ? null : integer(local.inputTokens)
        for (const boundary of database
          .prepare(
            'SELECT inputTokens FROM foreground_tier_boundaries WHERE crossingSettlementActivityId=? ORDER BY tierOrdinal',
          )
          .all(prior.eventActivityId)) {
          const value = integer(boundary.inputTokens)
          if (length !== null && value !== length)
            throw new Error('Preview hot input has conflicting original lengths')
          length = value
        }
        roots.add(prior.start!)
        reference = {
          kind: 'call',
          callStartActivityId: prior.start!,
          settlement: prior.raw,
          inputTokens: length,
        }
      }
    }
  }
  return {
    contextMeasurementActivityId: input.context.activityId,
    contextBasisActivityId: input.context.basisActivityId,
    routeId: price.routeId,
    priceActivityId: price.activityId,
    resetActivityId: reset,
    inputTokens: input.context.inputTokens,
    priorOrdinal: pricePredecessor(database, price, input.basisActivityId, true),
    reference,
  }
}

/** Pure finite first-boundary/exception read. R01 unknown and unsupported rows still occupy
 * their real first key even when the common support starts after that crossing. */
function tierSources(
  database: DatabaseSync,
  input: EconomicSourceSelection,
  price: PriceRule | null,
  intervals: SelectedWaitingInput['intervals'],
  roots: Set<ActivityId>,
): DecisionEconomicSources['tier'] {
  const reset = receipt(database, input.basisActivityId)
  const tierInput = {
    basisActivityId: input.basisActivityId,
    routeId: input.schedulingRouteId,
    enrollmentActivityId: input.enrollmentActivityId,
    receiptActivityId: reset,
    price,
    targets: intervals.map((interval) => ({
      blockNumber: interval.sample.blockNumber,
      measurementActivityId: interval.sample.activityId,
      basisActivityId: interval.sample.basisActivityId,
      reclaimableTokens: nextRepresentationReduction(interval.sample),
    })),
    beforeTokens: input.context.inputTokens,
    afterTokens: input.planInputTokens,
  }
  const support = readTierSupport(tierInput)
  if (
    support === null ||
    support.supportStartActivityId === null ||
    support.tierOrdinals.length === 0
  )
    return {
      input: tierInput,
      evidence: { supportOrdinal: null, boundaries: [], unclassified: [] },
      previewSource: null,
    }
  const rule = price!
  const cycle = reset ?? input.enrollmentActivityId
  const boundaries: TierBoundaryEvidence[] = []
  for (const ordinal of support.tierOrdinals) {
    const row = database
      .prepare(
        'SELECT * FROM foreground_tier_boundaries WHERE routeId=? AND priceActivityId=? AND resetActivityId=?' +
          ' AND tierOrdinal=?',
      )
      .get(rule.routeId, rule.activityId, cycle, ordinal)
    if (row === undefined) continue
    boundaries.push(readTierBoundaryEvidence(database, input, rule, cycle, ordinal, row))
  }
  const unclassified = database
    .prepare(
      `SELECT ${settlementFields}${settlementJoins} WHERE settled.routeId=? AND settled.hasBillingEvidence=1` +
        ' AND (settled.priceActivityId IS NULL OR settled.tierOrdinal IS NULL) AND settled.eventActivityId>?' +
        ' AND settled.eventActivityId<=? ORDER BY settled.eventActivityId',
    )
    .all(rule.routeId, Math.max(cycle, rule.activityId), input.basisActivityId)
    .map((row) => settlement(database, row))
    .filter(
      (source) => source.priceActivityId === null || source.priceActivityId === rule.activityId,
    )
    .flatMap((source) =>
      support.tierOrdinals.map((ordinal) => ({
        routeId: rule.routeId,
        priceActivityId: source.priceActivityId,
        resetActivityId: cycle,
        tierOrdinal: ordinal,
        sourceSettlementActivityId: source.eventActivityId,
      })),
    )
  return {
    input: tierInput,
    evidence: {
      supportOrdinal: pricePredecessor(database, rule, support.supportStartActivityId, true),
      boundaries,
      unclassified,
    },
    previewSource: preview(database, input, rule, cycle, roots),
  }
}

/** Pure one actual first-boundary decode. Its predecessor/output reads stay inside the
 * same per-threshold sequence and never substitute provider output or later support. */
function readTierBoundaryEvidence(
  database: DatabaseSync,
  input: EconomicSourceSelection,
  rule: PriceRule,
  cycle: ActivityId,
  ordinal: number,
  row: Record<string, SQLOutputValue>,
): TierBoundaryEvidence {
  const end = activityId(integer(row.crossingSettlementActivityId))
  const length = integer(row.inputTokens)
  const source = database
    .prepare(`SELECT ${settlementFields}${settlementJoins} WHERE settled.eventActivityId=?`)
    .get(end)
  if (source === undefined) throw new Error('First tier boundary lost its actual settlement')
  const settled = settlement(database, source)
  if (
    end > input.basisActivityId ||
    settled.routeId !== rule.routeId ||
    settled.priceActivityId !== rule.activityId ||
    settled.routeEvidenceOrdinal === null
  )
    throw new Error('First tier boundary changed its real original segment')
  const status = text(row.supportStatus)
  if (!['hot-append', 'unknown', 'unsupported-prefix'].includes(status))
    throw new Error('First boundary has invalid hot support evidence')
  return {
    routeId: rule.routeId,
    priceActivityId: rule.activityId,
    resetActivityId: cycle,
    tierOrdinal: ordinal,
    crossingSettlementActivityId: end,
    inputTokens: length,
    normalMissTokens: row.normalMissTokens === null ? null : integer(row.normalMissTokens),
    hotReferenceInputHash: nullableText(row.hotReferenceInputHash),
    supportStatus: status as TierBoundaryEvidence['supportStatus'],
    priorOrdinal: pricePredecessor(database, rule, activityBasis(end), false),
    output: localOutput(database, end, length),
  }
}

/** Pure complete K potential-source set. The current observed input is retained beneath ALL
 * later uncertain intents; no-pull exclusions require an actual end or live Owner proof. */
function cacheRoutes(
  database: DatabaseSync,
  input: EconomicSourceSelection,
  latest: ReadonlyMap<RouteId, PriceRule>,
  roots: Set<ActivityId>,
): readonly DecisionCacheRouteSource[] {
  const route = input.schedulingRouteId
  if (route === null) return []
  const live = new Map(
    input.liveReferences.map((proof) => [proof.startActivityId, proof.participation]),
  )

  const registered = database
    .prepare('SELECT provider,model FROM routes WHERE routeId=?')
    .get(route)
  if (
    registered === undefined ||
    text(registered.provider).length === 0 ||
    text(registered.model).length === 0
  )
    throw new Error('Economic cache route lost its actual identity')
  const observed = readLatestCacheObserved(database, input, route)
  const alternatives: DecisionCacheAlternativeSource[] =
    observed === 0
      ? [{ qualification: 'none', source: { kind: 'none' } }]
      : [
          {
            qualification: 'observed',
            source: { kind: 'call', callStartActivityId: activityId(observed) },
          },
        ]
  if (observed !== 0) roots.add(activityId(observed))
  appendPendingCacheAlternatives(database, input, route, observed, live, roots, alternatives)
  return [
    {
      routeId: route,
      route: { provider: text(registered.provider), model: text(registered.model) },
      price: latest.get(route) ?? null,
      referenceStatus: alternatives.length > 1 ? 'uncertain' : alternatives[0]!.qualification,
      alternatives,
    },
  ]
}

/** Pure indexed persisted/live observed tail; never scans older masked NULL intents. */
function readLatestCacheObserved(
  database: DatabaseSync,
  input: EconomicSourceSelection,
  route: RouteId,
): number {
  let observed = 0
  for (const table of ['foreground_requests', 'maintenance_calls']) {
    const row = database
      .prepare(
        `SELECT startActivityId FROM ${table} WHERE routeId=? AND endPullObserved=1 AND startActivityId<=?` +
          ' ORDER BY startActivityId DESC LIMIT 1',
      )
      .get(route, input.basisActivityId)
    if (row !== undefined) observed = Math.max(observed, integer(row.startActivityId))
  }
  for (const proof of input.liveReferences)
    if (proof.participation === 'pulled') {
      const row = database
        .prepare(
          'SELECT routeId FROM foreground_requests WHERE startActivityId=? UNION ALL SELECT routeId FROM maintenance_calls' +
            ' WHERE startActivityId=?',
        )
        .get(proof.startActivityId, proof.startActivityId)!
      if (integer(row.routeId) === route) observed = Math.max(observed, proof.startActivityId)
    }
  return observed
}

/** Operation-local collection only: append the three original indexed unknown streams
 * in order, retaining the same roots Set. No cache or business fact survives this read. */
function appendPendingCacheAlternatives(
  database: DatabaseSync,
  input: EconomicSourceSelection,
  route: RouteId,
  observed: number,
  live: ReadonlyMap<ActivityId, DecisionLiveReference['participation']>,
  roots: Set<ActivityId>,
  alternatives: DecisionCacheAlternativeSource[],
): void {
  const streams: { position: number; value: DecisionCacheAlternativeSource }[][] = []
  for (const table of ['foreground_requests', 'maintenance_calls']) {
    const pending: (typeof streams)[number] = []
    for (const row of database
      .prepare(
        `SELECT startActivityId,endPullObserved FROM ${table} WHERE routeId=? AND (endPullObserved IS NULL` +
          ' OR endPullObserved=1) AND startActivityId>? AND startActivityId<=? ORDER BY startActivityId',
      )
      .all(route, observed, input.basisActivityId)) {
      const id = activityId(integer(row.startActivityId))
      if (live.get(id) === 'unpulled') continue
      if (row.endPullObserved !== null)
        throw new Error('Potential cache set skipped a newer observed source')
      roots.add(id)
      pending.push({
        position: id,
        value: {
          qualification: 'uncertain',
          source: { kind: 'call', callStartActivityId: id },
        },
      })
    }
    streams.push(pending)
  }
  const unassociated: (typeof streams)[number] = []
  for (const row of database
    .prepare(
      `SELECT ${settlementFields}${settlementJoins} WHERE settled.routeId=? AND settled.priceActivityId IS NULL` +
        ' AND settled.eventActivityId>? AND settled.eventActivityId<=? ORDER BY settled.eventActivityId',
    )
    .all(route, observed, input.basisActivityId)) {
    const source = settlement(database, row)
    unassociated.push({
      position: source.eventActivityId,
      value: { qualification: 'uncertain', source: { kind: 'unassociated', raw: source.raw } },
    })
  }
  streams.push(unassociated)
  // Three already indexed streams merge in O(Z), without sorting a materialized history.
  const positions = [0, 0, 0]
  for (;;) {
    let selected = -1
    let first = Infinity
    for (let i = 0; i < streams.length; i++) {
      const item = streams[i]![positions[i]!]
      if (item !== undefined && item.position < first) {
        first = item.position
        selected = i
      }
    }
    if (selected < 0) break
    alternatives.push(streams[selected]![positions[selected]!]!.value)
    positions[selected]!++
  }
}

/** Pure same-transaction economic source capture, never a fact/write/completion shell.
 * Costs: H O((q+1)G log N), pure consumers O(DG). J normally O(T log N+D);
 * its unclassified E_J source checks add O(E_J log N), and the actual per-threshold
 * blocker vector adds O(T*E_J) output/combination work, not a normal constant allowance.
 * K O(R log N+Z) source seeks/merge, explicit input/base/parts bytes extra.
 * Native comparisons and all currency arithmetic stay outside this SQL source reader. */
export function readDecisionEconomicSources(
  database: DatabaseSync,
  original: DecisionEconomicSelection,
): DecisionEconomicSources {
  if (!database.isTransaction)
    throw new Error('Decision sources require their outer consistent transaction')
  const intervals = original.task.targets
    .filter(
      (target) =>
        target.choice.targetRepresentation !== target.interval.sample.sourceRepresentation,
    )
    .map((target) => target.interval)
  if (intervals.length === 0)
    throw new DomainCommandRejected('An all-renewal decision has no economic source capture')
  if (
    original.task.callEndActivityId > original.basisActivityId ||
    original.task.context.baselineMeasurementActivityId !==
      original.task.quality.baseline.activityId
  )
    throw new Error('Decision sources exceed or change their original economic view')
  const shared = readEconomicSourceFields(database, {
    basisActivityId: original.basisActivityId,
    context: original.task.context,
    schedulingRouteId: original.task.schedulingRouteId,
    enrollmentActivityId: original.task.enrollmentActivityId,
    intervals,
    planInputTokens: original.planInputTokens,
    liveReferences: original.liveReferences,
  })
  return {
    basisActivityId: original.basisActivityId,
    task: original.task,
    waiting: readSelectedWaitingSources(
      database,
      original.basisActivityId,
      shared.quality.prices,
      intervals,
    ),
    ...shared,
  }
}

/** Pure same-view real sources shared by precheck and final D. Caller supplies genuine
 * context/interval identities; prices, current original baseline-period totals, cache route
 * qualifications, real boundaries and hot predecessors still come from the sole SQL paths.
 * No activity, adopted rule or task/end is allocated by this read. */
export function readEconomicSourceFields(
  database: DatabaseSync,
  original: EconomicSourceSelection,
): Omit<DecisionEconomicSources, 'basisActivityId' | 'task' | 'waiting'> {
  if (!database.isTransaction)
    throw new Error('Economic sources require their outer consistent transaction')
  const input = {
    ...original,
    liveReferences: prepareDecisionLiveReferences(original.liveReferences),
  }
  activityBasis(input.basisActivityId)
  const tail = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (tail === undefined || integer(tail.activityId) !== input.basisActivityId)
    throw new DomainCommandRejected('Decision economic basis is no longer the actual fixed tail')
  if (!Number.isSafeInteger(input.planInputTokens) || input.planInputTokens < 0)
    throw new TypeError('Decision economics require a complete measured plan length')
  if (input.context.basisActivityId > input.basisActivityId)
    throw new Error('Original context exceeds its economic view')
  validateDecisionLiveReferences(database, input.liveReferences, input.basisActivityId)
  const prices = database
    .prepare('SELECT activityId FROM price_adoptions WHERE activityId<=? ORDER BY activityId')
    .all(input.basisActivityId)
    .map((row) => readPriceRule(database, activityId(integer(row.activityId))))
  const latest = new Map(prices.map((price) => [price.routeId, price]))
  const byId = new Map(prices.map((price) => [price.activityId, price]))
  const roots = new Set<ActivityId>()
  const current = readCurrentQuality(database)
  if (
    current.baseline === null ||
    input.context.baselineMeasurementActivityId !== current.baseline.activityId
  )
    throw new Error('Decision economics crossed the original quality period')
  const groups = database
    .prepare(
      'SELECT usage.*,route.routeId AS actualRoute FROM quality_usage_totals AS usage ' +
        'LEFT JOIN routes AS route ON route.routeId=usage.routeId',
    )
    .all()
    .map((row) => {
      const route = routeId(integer(row.routeId))
      const price = row.priceActivityId === null ? null : activityId(integer(row.priceActivityId))
      const tier = row.tierOrdinal === null ? null : integer(row.tierOrdinal)
      const rule = price === null ? null : byId.get(price)
      if (
        row.actualRoute === null ||
        (price !== null && rule?.routeId !== route) ||
        (tier !== null && (rule === null || rule?.tiers[tier] === undefined))
      )
        throw new Error('Quality usage lost its original route/price source')
      return {
        routeId: route,
        priceActivityId: price,
        tierOrdinal: tier,
        uncachedInput: integer(row.uncachedInput),
        cacheRead: integer(row.cacheRead),
        cacheWrite: integer(row.cacheWrite),
        output: integer(row.output),
        unresolvedCalls: integer(row.unresolvedCalls),
      }
    })
  const tier = tierSources(
    database,
    input,
    input.schedulingRouteId === null ? null : (latest.get(input.schedulingRouteId) ?? null),
    input.intervals,
    roots,
  )
  const routes = cacheRoutes(database, input, latest, roots)
  const inputs = readCallInputSources(database, [...roots], input.basisActivityId)
  return {
    tier,
    cache: { routes },
    inputs,
    quality: {
      basisActivityId: input.basisActivityId,
      targetCount: input.intervals.length,
      current: input.context,
      baseline: current.baseline,
      firstExhaustion: current.firstExhaustion,
      prices,
      groups,
    },
  }
}

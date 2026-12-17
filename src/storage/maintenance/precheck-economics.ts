import type { DatabaseSync } from 'node:sqlite'
import { readSelectedWaitingAmounts } from '../../economics/history.js'
import { readCurrentBlockProtection } from './block-protection.js'
import { readCurrentBlockSources } from '../reads/block-current-sources.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readCurrentWaiting } from '../accounting/current-waiting.js'
import { readEconomicSourceFields, readSelectedWaitingSources } from './decision-economics.js'
import {
  plannedDowngrades,
  prepareDecisionLiveReferences,
  readDecisionContextSource,
  readDecisionTargetSource,
} from './decision-sources.js'
import { evaluateFixedEconomicSources } from '../accounting/economic-evaluation.js'
import { exactEconomicFields, economicCount } from '../accounting/economic-readings.js'
import { readProtectionBreakCheck } from './precheck.js'
import { readAcceptedRawEnd, readBlockSample, readSessionStatistics } from '../reads/reads.js'
import { DomainCommandRejected, integer, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, routeId } from '../primitives.js'
import type {
  CapturePrecheckEconomics,
  PrecheckEconomicSources,
  PrecheckEconomicReading,
  PrecheckEconomicEvaluation,
} from './maintenance-types.js'
import type { EconomicInterval } from '../accounting/economic-model.js'
import type { RawCut, ActivityBasis } from '../primitives.js'

/** Pure detached explicit selection before the first worker await. No task, route or source
 * permission is invented; source qualification belongs to the actual ordered SQL position. */
export function prepareCapturePrecheckEconomics(
  original: CapturePrecheckEconomics,
): CapturePrecheckEconomics {
  const input = JSON.parse(canonicalJson(original)) as CapturePrecheckEconomics
  exactEconomicFields(
    input,
    'contextMeasurementActivityId,liveReferences,planInputTokens,schedulingRoute,targets',
  )
  activityId(input.contextMeasurementActivityId)
  economicCount(input.planInputTokens)
  exactEconomicFields(input.schedulingRoute, 'model,provider')
  if (
    typeof input.schedulingRoute.provider !== 'string' ||
    input.schedulingRoute.provider.length === 0 ||
    typeof input.schedulingRoute.model !== 'string' ||
    input.schedulingRoute.model.length === 0
  )
    throw new TypeError('Precheck requires the actual scheduling route identity')
  if (!Array.isArray(input.targets) || input.targets.length === 0)
    throw new TypeError('Precheck economics requires explicit nonempty downgrade targets')
  const numbers = new Set<number>()
  const samples = new Set<number>()
  for (const target of input.targets) {
    exactEconomicFields(target, 'blockNumber,measurementActivityId')
    blockNumber(target.blockNumber)
    activityId(target.measurementActivityId)
    if (numbers.has(target.blockNumber) || samples.has(target.measurementActivityId))
      throw new TypeError('Precheck economics repeats a target/sample')
    numbers.add(target.blockNumber)
    samples.add(target.measurementActivityId)
  }
  return {
    ...input,
    targets: [...input.targets].sort((a, b) => a.blockNumber - b.blockNumber),
    liveReferences: prepareDecisionLiveReferences(input.liveReferences),
  }
}

/** Pure sufficient proof in this same SQL view, after every distinct target was checked as
 * the exact current candidate. Equal cardinality then proves prepared identity coverage.
 * No new raw/seal means no later protection boundary. The newest local parent must be m_I,
 * with its predecessor already <=b_I: CHECK(basis<A) puts every other possible sample parent
 * basis before b_I, while m_I itself has the proved basis b_I. Thus every current U belongs
 * to the original I without visiting U rows. Unproved/late views use the exact path below.
 * Candidate COUNT costs O(D_current); the two local PK rows and last seal are bounded seeks. */
function coversCurrentWaiting(
  database: DatabaseSync,
  fixed: ReturnType<typeof readDecisionContextSource>,
  rawEnd: RawCut,
  targetCount: number,
): boolean {
  if (rawEnd !== fixed.rawEnd) return false
  const parents = database
    .prepare('SELECT activityId FROM local_measurements ORDER BY activityId DESC LIMIT 2')
    .all()
  if (
    integer(parents[0]!.activityId) !== fixed.context.activityId ||
    (parents[1] !== undefined && integer(parents[1].activityId) > fixed.basis)
  )
    return false
  const seal = database
    .prepare(
      "SELECT activityId FROM activities WHERE kind='block-seal' ORDER BY activityId DESC LIMIT 1",
    )
    .get()
  if (seal !== undefined && integer(seal.activityId) > fixed.basis) return false
  const candidates = database
    .prepare(
      'SELECT COUNT(*) AS count FROM blocks INDEXED BY blocks_candidates WHERE' +
        ' candidateMeasurementActivityId IS NOT NULL',
    )
    .get()!
  return integer(candidates.count) === targetCount
}

/** Pure one-view capture after this ordered action accepted its real context/history/expiry/
 * samples. Content remains original m_I/b_I/rawEnd even when BG was awaited outside Ordered.
 * Proved whole-current H uses the existing O(G log N) tails (E retains its exceptional path),
 * without repeated U rows or member*G work. The proof's candidate count and existing selected
 * target/J/K reads remain additional costs. Otherwise H uses explicit prepared intervals plus
 * eligible original-I U: O((q+1)G log N+U log N+E) IO and O((D+U)G) pure selected work. */
export function capturePrecheckEconomics(
  database: DatabaseSync,
  original: CapturePrecheckEconomics,
): PrecheckEconomicSources {
  const input = prepareCapturePrecheckEconomics(original)
  return transaction(database, false, () => {
    const fixed = readDecisionContextSource(database, input.contextMeasurementActivityId)
    const R = readAcceptedRawEnd(database)
    if (R < fixed.rawEnd) throw new Error('Precheck lost its accepted original intake prefix')
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined) throw new Error('Precheck economics lost its actual reading tail')
    const basis = activityBasis(integer(tail.activityId))
    const protection = readCurrentBlockProtection(database)
    const broken =
      R === fixed.rawEnd
        ? (number: number) => protection.has(number)
        : readProtectionBreakCheck(database, fixed.basis)
    const targets = readPrecheckEconomicTargets(database, input, fixed, protection, broken)
    const root = database
      .prepare(
        'SELECT enrollment.activityId,actual.kind FROM enrollments AS enrollment' +
          ' LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 2',
      )
      .all()
    if (root.length !== 1 || root[0]!.kind !== 'enrollment')
      throw new Error('Precheck lost its genuine enrollment')
    const registered = database
      .prepare('SELECT routeId FROM routes WHERE provider=? AND model=?')
      .get(input.schedulingRoute.provider, input.schedulingRoute.model)
    const s = registered === undefined ? null : routeId(integer(registered.routeId))
    const shared = readEconomicSourceFields(database, {
      basisActivityId: basis,
      context: fixed.context,
      schedulingRouteId: s,
      enrollmentActivityId: activityId(integer(root[0]!.activityId)),
      intervals: targets.map((target) => target.interval),
      planInputTokens: input.planInputTokens,
      liveReferences: input.liveReferences,
    })
    let waiting
    if (coversCurrentWaiting(database, fixed, R, targets.length)) {
      waiting = readCurrentWaiting(
        database,
        basis,
        shared.quality.prices,
        readSessionStatistics(database),
      )
    } else {
      waiting = readSubsetPrecheckWaiting(
        database,
        fixed,
        basis,
        targets,
        broken,
        shared.quality.prices,
      )
    }
    return {
      basisActivityId: basis,
      context: fixed.context,
      rawEnd: fixed.rawEnd,
      schedulingRoute: { ...input.schedulingRoute, routeId: s },
      targets,
      waiting,
      ...shared,
    }
  })
}

/** Pure original sample/interval proof, never borrowing later blocks or source representations. */
function readPrecheckEconomicTargets(
  database: DatabaseSync,
  input: CapturePrecheckEconomics,
  fixed: ReturnType<typeof readDecisionContextSource>,
  protection: ReturnType<typeof readCurrentBlockProtection>,
  broken: (number: number) => boolean,
): PrecheckEconomicSources['targets'] {
  const candidates = input.targets.map((target) => {
    if (broken(target.blockNumber))
      throw new DomainCommandRejected('Precheck target crossed protection in the original input')
    const selected = readDecisionTargetSource(database, target, fixed.basis, protection)
    const row = readCurrentBlockSources(database, target.blockNumber)!
    if (integer(row.sealActivityId) > fixed.basis)
      throw new DomainCommandRejected('Precheck target was sealed after the original input')
    return { interval: selected.interval }
  })
  return plannedDowngrades(database, fixed.basis, candidates)
}

/** Pure selected H waiting path; keep original signed samples and only legal unprepared members. */
function readSubsetPrecheckWaiting(
  database: DatabaseSync,
  fixed: ReturnType<typeof readDecisionContextSource>,
  basis: ActivityBasis,
  targets: PrecheckEconomicSources['targets'],
  broken: (number: number) => boolean,
  prices: ReturnType<typeof readEconomicSourceFields>['quality']['prices'],
): PrecheckEconomicSources['waiting'] {
  const intervals: EconomicInterval[] = targets.map((target) => target.interval)
  for (const row of database
    .prepare(
      'SELECT block.number,block.sealActivityId,block.summaryActivityId,' +
        'block.unpreparedMeasurementActivityId,sample.*,context.basisActivityId,' +
        'interval.exitActivityId,interval.measurementActivityId AS intervalId' +
        '\n      FROM blocks AS block INDEXED BY blocks_unprepared LEFT JOIN' +
        ' block_measurements AS sample ON' +
        ' sample.activityId=block.unpreparedMeasurementActivityId AND' +
        ' sample.blockNumber=block.number\n      LEFT JOIN local_measurements' +
        ' AS context ON context.activityId=sample.contextMeasurementActivityId' +
        ' LEFT JOIN economic_intervals AS interval ON' +
        ' interval.measurementActivityId=sample.activityId\n      WHERE' +
        ' block.unpreparedMeasurementActivityId IS NOT NULL ORDER BY block.number',
    )
    .all()) {
    const sample = readBlockSample(database, row)
    const number = blockNumber(integer(row.number))
    if (
      row.intervalId !== row.unpreparedMeasurementActivityId ||
      row.exitActivityId !== null ||
      sample.activityId !== integer(row.unpreparedMeasurementActivityId) ||
      sample.ratingActivityId !== null ||
      row.summaryActivityId !== null
    )
      throw new Error('Unprepared waiting lost its actual open member/sample')
    if (
      integer(row.sealActivityId) > fixed.basis ||
      sample.basisActivityId > fixed.basis ||
      broken(number)
    )
      continue
    const source = readCurrentBlockSources(database, number)
    if (
      source === undefined ||
      source.unpreparedMeasurementActivityId !== BigInt(sample.activityId) ||
      source.candidateMeasurementActivityId !== null
    )
      throw new Error('Unprepared waiting lost its current source identity')
    intervals.push({ sample, exitActivityId: null })
  }
  return readSelectedWaitingAmounts(readSelectedWaitingSources(database, basis, prices, intervals))
}

/** Pure same-I evaluation shared with final decision composition; no SQL, task or auth write. */
export function evaluatePrecheckEconomics(
  source: PrecheckEconomicSources,
  reading: PrecheckEconomicReading,
): PrecheckEconomicEvaluation {
  const s = source.schedulingRoute
  if (
    s.routeId === null &&
    source.cache.routes.some(
      (route) => route.route.provider === s.provider && route.route.model === s.model,
    )
  )
    throw new Error('Unregistered scheduling route contradicts an actual registered cache route')
  return evaluateFixedEconomicSources({ ...source, schedulingRouteId: s.routeId }, reading)
}

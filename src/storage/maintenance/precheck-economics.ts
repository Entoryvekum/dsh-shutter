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
import { readAcceptedRawEnd, readSessionStatistics } from '../reads/reads.js'
import { DomainCommandRejected, integer, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, routeId } from '../primitives.js'
import type {
  CapturePrecheckEconomics,
  PrecheckEconomicSources,
  PrecheckEconomicReading,
  PrecheckEconomicEvaluation,
} from './maintenance-types.js'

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

/** Each distinct target was just proven to own its current continuous interval in
 * this SQL view. Equal counts therefore prove coverage, even for a late measurement. */
function coversCurrentWaiting(database: DatabaseSync, targetCount: number): boolean {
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
 * plus a candidate index count. Subsets use only the selected original intervals. */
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
    if (coversCurrentWaiting(database, targets.length)) {
      waiting = readCurrentWaiting(
        database,
        basis,
        shared.quality.prices,
        readSessionStatistics(database),
      )
    } else {
      waiting = readSelectedWaitingAmounts(
        readSelectedWaitingSources(
          database,
          basis,
          shared.quality.prices,
          targets.map((target) => target.interval),
        ),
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

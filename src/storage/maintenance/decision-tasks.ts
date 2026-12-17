import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { readCurrentBlockProtection } from './block-protection.js'
import { readCurrentQuality } from '../accounting/quality-period.js'
import {
  assertAvailableTargets,
  readDecisionContextSource,
  readDecisionTargetSource,
} from './decision-sources.js'
import { DomainCommandRejected, integer, transaction } from '../core/sql-domain.js'
import { activityId, blockNumber, routeId } from '../primitives.js'
import type { BeginDecisionTask, DecisionTaskStart } from './maintenance-types.js'

function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys
  )
    throw new TypeError('Invalid exact decision task input')
}
/** Pure fixed external selection. Sorting normalizes set order only; no target/sample is
 * chosen here, and equal independent selections are not a task-completion identity. */
export function prepareDecisionTask(original: BeginDecisionTask): BeginDecisionTask {
  const input = JSON.parse(canonicalJson(original)) as BeginDecisionTask
  exact(input, 'contextMeasurementActivityId,force,schedulingRoute,targets')
  activityId(input.contextMeasurementActivityId)
  exact(input.schedulingRoute, 'model,provider')
  if (
    typeof input.schedulingRoute.provider !== 'string' ||
    input.schedulingRoute.provider.length === 0 ||
    typeof input.schedulingRoute.model !== 'string' ||
    input.schedulingRoute.model.length === 0 ||
    typeof input.force !== 'boolean' ||
    !Array.isArray(input.targets) ||
    input.targets.length === 0
  )
    throw new TypeError('Decision task requires route, intent and nonempty targets')
  const seen = new Set<number>()
  for (const target of input.targets) {
    exact(target, 'blockNumber,measurementActivityId')
    blockNumber(target.blockNumber)
    activityId(target.measurementActivityId)
    if (seen.has(target.blockNumber)) throw new TypeError('Decision task repeats a target')
    seen.add(target.blockNumber)
  }
  return {
    ...input,
    targets: [...input.targets].sort((left, right) => left.blockNumber - right.blockNumber),
  }
}

/** Real task start and all original targets are the sole accepted source. The execution
 * owner invokes once before model IO; independent equal tasks are not content-deduplicated.
 * This transaction changes neither ratings/intervals nor economics/authorization/pending. */
export function beginDecisionTask(
  database: DatabaseSync,
  original: BeginDecisionTask,
): DecisionTaskStart {
  const input = prepareDecisionTask(original)
  return transaction(database, true, () => {
    const enrollment = database
      .prepare(
        'SELECT enrollment.activityId,actual.kind FROM enrollments AS enrollment ' +
          'LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1',
      )
      .get()
    if (enrollment === undefined) throw new DomainCommandRejected('Session is not managed')
    if (enrollment.kind !== 'enrollment')
      throw new Error('Decision task lost its actual enrollment')
    const context = readDecisionContextSource(database, input.contextMeasurementActivityId)
    if (readCurrentQuality(database).firstExhaustion !== null)
      throw new DomainCommandRejected('Context is exhausted; cannot start a decision task')
    assertAvailableTargets(database, input.targets)
    const protection = readCurrentBlockProtection(database)
    for (const target of input.targets)
      readDecisionTargetSource(database, target, context.basis, protection)
    const existing = database
      .prepare('SELECT routeId FROM routes WHERE provider=? AND model=?')
      .get(input.schedulingRoute.provider, input.schedulingRoute.model)
    // A new route's source is this task, not an invented price adoption or phantom call.
    const route = routeId(
      existing === undefined
        ? integer(
            BigInt(
              database
                .prepare('INSERT INTO routes(provider,model) VALUES (?,?)')
                .run(input.schedulingRoute.provider, input.schedulingRoute.model).lastInsertRowid,
            ),
          )
        : integer(existing.routeId),
    )
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('decision-task-start')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'INSERT INTO ' +
          'decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) ' +
          'VALUES (?,?,?,?,?)',
      )
      .run(id, input.contextMeasurementActivityId, context.history, route, Number(input.force))
    for (const target of input.targets)
      database
        .prepare('INSERT INTO decision_task_targets VALUES (?,?,?)')
        .run(id, target.blockNumber, target.measurementActivityId)
    return {
      taskStartActivityId: id,
      contextMeasurementActivityId: input.contextMeasurementActivityId,
      foregroundHistoryMeasurementActivityId: context.history,
      schedulingRouteId: route,
      force: input.force,
      targets: input.targets,
    }
  })
}

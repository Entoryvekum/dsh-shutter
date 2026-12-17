import { activityId } from '../storage/primitives.js'
import type { ActivityId } from '../storage/primitives.js'

/** An explicit, settled model/collection failure of this real task. Only those narrow
 * Runner branches construct it; SQL/Native/source/actual-exit errors propagate unchanged.
 * Pure transient diagnostics: no retry permission, durable state, IO or resource proof. */
export class MaintenanceTaskFailure extends Error {
  readonly taskStartActivityId: ActivityId
  readonly secondary: readonly unknown[]
  declare readonly cause: unknown

  constructor(taskStartActivityId: ActivityId, cause: unknown, secondary: readonly unknown[]) {
    super('Maintenance model task did not complete', { cause })
    this.name = 'MaintenanceTaskFailure'
    this.taskStartActivityId = activityId(taskStartActivityId)
    this.secondary = Object.freeze([...secondary])
  }
}

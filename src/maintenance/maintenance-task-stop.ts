import { activityId } from '../storage/primitives.js'
import type { ActivityId } from '../storage/primitives.js'

/** Explicit cancellation at a joined/no-IO boundary of this exact task and original actor.
 * Pure transient control flow: no retry permission, completion fact or resource ownership.
 * An arbitrary IO error equal to signal.reason is never sufficient to construct this type. */
export class MaintenanceTaskStopped extends Error {
  readonly taskStartActivityId: ActivityId
  readonly signal: AbortSignal
  declare readonly cause: unknown

  constructor(taskStartActivityId: ActivityId, signal: AbortSignal, cause: unknown) {
    super('Maintenance task stopped at a clean boundary', { cause })
    this.name = 'MaintenanceTaskStopped'
    this.taskStartActivityId = activityId(taskStartActivityId)
    if (!(signal instanceof AbortSignal) || !signal.aborted)
      throw new TypeError('Maintenance stop requires the original aborted actor signal')
    this.signal = signal
  }
}

/** Call only before new IO or after the caller has successfully joined its issued actual. */
export function throwIfMaintenanceStopped(
  taskStartActivityId: ActivityId,
  signal: AbortSignal,
): void {
  if (signal.aborted) throw new MaintenanceTaskStopped(taskStartActivityId, signal, signal.reason)
}

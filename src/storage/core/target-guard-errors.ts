/** Expected immediate contention, distinct from IO, addon, shape and resource-cleanup failures. */
export class TargetGuardBusyError extends Error {
  readonly code = 'ERR_SHUTTER_TARGET_BUSY'
  constructor(readonly path: string) {
    super(`Target guard is busy: ${path}`)
    this.name = 'TargetGuardBusyError'
  }
}

/**
 * Real cleanup failed. Carry actual resources through nested cleanup to the public Guard boundary,
 * which synchronously anchors them on the process before propagating this rejection. The Error
 * alone is not a lifetime root. This is transient responsibility, not a retry capability or durable
 * completion; its owner must not publish or hand off the protected target.
 */
export class TargetGuardReleaseError extends AggregateError {
  readonly release = 'unproven'
  private readonly resources: readonly unknown[]
  constructor(errors: readonly unknown[], resources: readonly unknown[]) {
    super(errors, 'Target guard release is unproven')
    this.name = 'TargetGuardReleaseError'
    this.resources = resources
  }
}

import { constants } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { getStorageFaultRetention } from './fault-retention.js'
import { TargetGuardBusyError, TargetGuardReleaseError } from './target-guard-errors.js'
import { tryAcquireWindowsMutex } from './target-guard-windows.js'
import type { SessionPaths, TargetGuardHandle } from './store-types.js'

export { TargetGuardBusyError } from './target-guard-errors.js'

function hasCode(cause: unknown, code: string): boolean {
  return cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === code
}

/** Actual resource cleanup only. Both resources are attempted; rejection is not evidence of release. */
async function closeOwned(file: FileHandle, releaseMutex: (() => void) | undefined): Promise<void> {
  const errors: unknown[] = []
  try {
    releaseMutex?.()
  } catch (cause: unknown) {
    errors.push(cause)
  }
  try {
    await file.close()
  } catch (cause: unknown) {
    errors.push(cause)
  }
  if (errors.length !== 0) throw new TargetGuardReleaseError(errors, [file, releaseMutex])
}

/** Pure shape validation, also used on the owned fd before issuing any kernel lock request. */
function assertEmptyFile(value: BigIntStats): void {
  if (!value.isFile() || value.size !== 0n)
    throw new Error('Target guard must remain an empty regular file')
}

/**
 * Read-only Windows entry check: Node has no public no-follow open flag on that platform.
 * lstat inspects the directory entry, so a dangling link is an alien entry rather than absence.
 * This rejects observed alien entries; it is not an atomic exclusion of every external path race
 * or a detector for arbitrary reparse tags that Node's public Stats does not expose.
 */
async function windowsGuardExists(path: string): Promise<boolean> {
  let current: BigIntStats
  try {
    current = await lstat(path, { bigint: true })
  } catch (cause: unknown) {
    if (hasCode(cause, 'ENOENT')) return false
    throw cause
  }
  assertEmptyFile(current)
  return true
}

/** Read-only post-acquire validation: a lock on an orphaned/replaced inode grants no path authority. */
async function verifyFile(file: FileHandle, path: string): Promise<void> {
  const held = await file.stat({ bigint: true })
  const current = await lstat(path, { bigint: true })
  assertEmptyFile(held)
  assertEmptyFile(current)
  if (held.dev !== current.dev || held.ino !== current.ino)
    throw new Error('Target guard inode changed during acquisition')
}

/**
 * Transient kernel ownership only; callers obtain paths from the canonical storage path boundary.
 * existingOnly never creates a file and returns undefined only when that guard path is absent.
 * All other failures propagate, including a replaced/unlinked guard or failed cleanup.
 *
 * This promise is the actual acquisition, with no abortable facade: cancelling a caller's waiter
 * does not close the fd while flock still uses it. Its execution owner must observe settlement,
 * release a late successful handle, and join cleanup before handing off any resource responsibility.
 * Neither opening the stable file nor obtaining the kernel lock is durable business completion.
 */
export async function tryAcquireTargetGuard(
  paths: SessionPaths,
  existingOnly: boolean,
): Promise<TargetGuardHandle | undefined> {
  if (typeof existingOnly !== 'boolean')
    throw new TypeError('Target guard existingOnly must be explicit')
  // Validate the process-rooted handoff before any protected IO can acquire resources.
  const faults = getStorageFaultRetention()
  const windows = process.platform === 'win32'
  if (windows && !(await windowsGuardExists(paths.guardPath)) && existingOnly) return undefined
  // Nonblocking open lets us reject an existing FIFO without waiting for a writer. The owned-fd
  // check below, not a racy path-only preflight, establishes that this descriptor is a regular file.
  const posixFlags = windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
  let file: FileHandle
  // Local POSIX flock allows an exclusive lock on a read-only descriptor. Never demand write
  // access for an existing-only read; filesystems requiring it fail explicitly, without fallback.
  const flags = existingOnly
    ? constants.O_RDONLY | posixFlags
    : constants.O_RDWR | posixFlags | constants.O_CREAT
  try {
    file = await open(paths.guardPath, flags, 0o600)
  } catch (cause: unknown) {
    if (existingOnly && hasCode(cause, 'ENOENT')) {
      // An ENOENT from a followed dangling link does not prove that the guard entry is missing.
      // Recheck only to classify the failure; never retry an open against a changed path.
      if (!windows || !(await windowsGuardExists(paths.guardPath))) return undefined
    }
    throw cause
  }
  let releaseMutex: (() => void) | undefined
  try {
    assertEmptyFile(await file.stat({ bigint: true }))
    if (windows) releaseMutex = await tryAcquireWindowsMutex(paths.guardPath)
    else {
      try {
        await tryLockExclusive(file.fd)
      } catch (cause: unknown) {
        if (hasCode(cause, 'EAGAIN') || hasCode(cause, 'EWOULDBLOCK'))
          throw new TargetGuardBusyError(paths.guardPath)
        throw cause
      }
    }
    await verifyFile(file, paths.guardPath)
  } catch (cause: unknown) {
    try {
      await closeOwned(file, releaseMutex)
    } catch (cleanup: unknown) {
      const failure = new AggregateError(
        [cause, cleanup],
        'Target guard acquisition and cleanup failed',
      )
      // This exact fd owns the failed acquisition cleanup. Anchor before rejecting, without retry,
      // so losing the caller's Promise/Error cannot let GC close an unproven resource behind us.
      faults.retain({
        identity: file,
        paths,
        source: 'guard-acquisition',
        outcome: 'unproven',
        resources: [file, releaseMutex, cause, cleanup],
        errors: [failure],
      })
      throw failure
    }
    // Windows may already have failed to close its unsuccessful mutex handle. Successful cleanup
    // of our outer file does not prove that inner resource exited; its Error holds the real refs.
    if (cause instanceof TargetGuardReleaseError)
      faults.retain({
        identity: file,
        paths,
        source: 'guard-acquisition',
        outcome: 'unproven',
        resources: [file, cause],
        errors: [cause],
      })
    throw cause
  }
  let releasing: Promise<void> | undefined
  return Object.freeze({
    paths,
    assertHeld(): void {
      if (releasing !== undefined) throw new Error('Target guard is releasing or released')
    },
    // Idempotent transient cleanup: every caller joins the exact same real close, including its failure.
    release(): Promise<void> {
      releasing ??= closeOwned(file, releaseMutex).catch((failure: unknown) => {
        // The same actual close rejects once; record its exact responsibility before propagation.
        faults.retain({
          identity: file,
          paths,
          source: 'guard-release',
          outcome: 'unproven',
          resources: [file, releaseMutex, failure],
          errors: [failure],
        })
        throw failure
      })
      return releasing
    },
  })
}

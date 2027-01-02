import { constants } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { openSessionFileInspection } from '../file-inspection.js'
import { getStorageFaultRetention } from './fault-retention.js'
import { canonicalJson } from './canonical-json.js'
import { sessionPaths } from './paths.js'
import type { FileResource } from './file-resource.js'
import type {
  HeldTargetGuard,
  SessionFileAccess,
  SessionFileContents,
  SessionFileInspection,
  SessionFileRole,
  SessionPaths,
} from './store-types.js'
import type { StoreClosure } from './file-resource.js'
import type { ConstructedTarget } from '../reconstruction/reconstruction-types.js'

type Part = 'main' | 'journal' | 'wal' | 'shm'
export interface SessionFileIdentity {
  readonly dev: bigint
  readonly ino: bigint
}
export type SessionFileEntry =
  | { readonly kind: 'absent' }
  | { readonly kind: 'regular'; readonly identity: SessionFileIdentity; readonly size: bigint }
  | {
      readonly kind: 'alien'
      readonly type: 'symlink' | 'directory' | 'fifo' | 'device' | 'socket' | 'other'
    }
export interface SessionRoleFiles {
  readonly main: SessionFileEntry
  readonly journal: SessionFileEntry
  readonly wal: SessionFileEntry
  readonly shm: SessionFileEntry
}
export interface SessionFileObservation {
  readonly database: SessionRoleFiles
  readonly recovery: SessionRoleFiles
}
type Target = Extract<SessionFileContents, { kind: 'target' }>
export interface SessionFileSource {
  readonly role: SessionFileRole
  readonly identity: SessionFileIdentity
  readonly target: Target
}
export type SessionFileClassification =
  | { readonly kind: 'absent' }
  | { readonly kind: 'empty-file' | 'empty-sqlite' | 'current-empty'; readonly role: 'database' }
  | { readonly kind: 'target'; readonly source: SessionFileSource }
  | { readonly kind: 'previous-schema'; readonly role: 'database' }
  | {
      readonly kind: 'needs-recovery'
      readonly role: SessionFileRole
      readonly reason: 'recovery-file' | 'hot-journal'
      readonly source: SessionFileSource | null
    }
export interface SessionFileOptions {
  readonly guard: HeldTargetGuard
  readonly meterSignature: string
  readonly access: SessionFileAccess
}
type WriteOptions = Omit<SessionFileOptions, 'access'>

const parts: readonly Part[] = ['main', 'journal', 'wal', 'shm']
function pathOf(paths: SessionPaths, role: SessionFileRole, part: Part): string {
  const main = role === 'database' ? paths.databasePath : paths.recoveryPath
  return main + (part === 'main' ? '' : '-' + part)
}
/** Pure authority validation. No path/root creation or resource acquisition is performed. */
function guardPaths(guard: HeldTargetGuard): SessionPaths {
  getStorageFaultRetention()
  guard.assertHeld()
  const paths = Object.freeze({ ...guard.paths })
  if (
    typeof paths.canonicalRoot !== 'string' ||
    !isAbsolute(paths.canonicalRoot) ||
    !paths.canonicalRoot.isWellFormed() ||
    paths.canonicalRoot.includes('\0')
  )
    throw new TypeError('Invalid canonical session root')
  const expected = sessionPaths(paths.canonicalRoot, paths.sessionId)
  for (const key of Object.keys(expected) as (keyof SessionPaths)[])
    if (paths[key] !== expected[key]) throw new TypeError('Inconsistent session file role mapping')
  return paths
}
function options(input: SessionFileOptions): SessionPaths {
  if (typeof input.meterSignature !== 'string' || input.meterSignature.length === 0)
    throw new TypeError('Missing file meter signature')
  if (input.access !== 'read-only' && input.access !== 'recover-in-place')
    throw new TypeError('Invalid file access')
  return guardPaths(input.guard)
}
function missing(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT'
}
function same(left: SessionFileIdentity, right: SessionFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino
}
/** Actual lstat only: ENOENT is absent, while every other IO failure remains its original error. */
async function entry(path: string): Promise<SessionFileEntry> {
  let stat
  try {
    stat = await lstat(path, { bigint: true })
  } catch (cause) {
    if (missing(cause)) return Object.freeze({ kind: 'absent' })
    throw cause
  }
  if (stat.isFile())
    return Object.freeze({
      kind: 'regular',
      identity: Object.freeze({ dev: stat.dev, ino: stat.ino }),
      size: stat.size,
    })
  const type = stat.isSymbolicLink()
    ? 'symlink'
    : stat.isDirectory()
      ? 'directory'
      : stat.isFIFO()
        ? 'fifo'
        : stat.isBlockDevice() || stat.isCharacterDevice()
          ? 'device'
          : stat.isSocket()
            ? 'socket'
            : 'other'
  return Object.freeze({ kind: 'alien', type })
}
function regular(
  value: SessionFileEntry,
  role: SessionFileRole,
  part: Part,
): asserts value is Extract<SessionFileEntry, { kind: 'regular' }> {
  if (value.kind !== 'regular')
    throw new Error(`Session ${role} ${part} is not an existing regular file`)
}
function validateRole(value: SessionRoleFiles, role: SessionFileRole): void {
  for (const part of parts)
    if (value[part].kind === 'alien') throw new Error(`Alien session ${role} ${part}`)
  if (value.wal.kind !== 'absent' || value.shm.kind !== 'absent')
    throw new Error(`Unsupported session ${role} WAL/SHM companion`)
  if (value.main.kind === 'absent' && value.journal.kind !== 'absent')
    throw new Error(`Session ${role} journal has no authoritative main file`)
}

/** One accepted operation retains only resources lacking actual exit proof. Each lexical
 * acquisition closes once in its own finally; failed objects and their actual close Promises
 * remain reachable for Owner fault retention. No durable stage or completed-resource cache. */
class FileWork<T> implements FileResource<T> {
  readonly result: Promise<T>
  readonly closed: Promise<StoreClosure>
  private readonly outcome = Promise.withResolvers<T>()
  private readonly exit = Promise.withResolvers<StoreClosure>()
  private readonly unreleased = new Map<object, Promise<unknown> | undefined>()
  private readonly cleanupErrors: unknown[] = []
  private stopping = false
  constructor(
    readonly guard: HeldTargetGuard,
    readonly paths: SessionPaths,
    operation: (work: FileWork<T>) => Promise<T>,
  ) {
    this.result = this.outcome.promise
    this.closed = this.exit.promise
    void this.result.catch(() => undefined)
    void this.run(operation)
  }
  /** Only transient admission changes. Accepted IO and necessary durability cleanup still join. */
  close(): Promise<StoreClosure> {
    this.stopping = true
    return this.closed
  }
  admit(): void {
    this.guard.assertHeld()
    if (this.stopping) throw new DOMException('Session file operation is closing', 'AbortError')
  }
  async observe(): Promise<SessionFileObservation> {
    // Every independent lstat is joined. The first failure belongs to result; additional
    // actual read failures remain independent diagnostics, not copies of the primary error.
    const results = await Promise.allSettled(
      (['database', 'recovery'] as const).flatMap((role) =>
        parts.map((part) => entry(pathOf(this.paths, role, part))),
      ),
    )
    const failures = results.filter((result) => result.status === 'rejected')
    if (failures.length !== 0) {
      for (const failure of failures.slice(1)) this.cleanupErrors.push(failure.reason)
      throw failures[0]!.reason
    }
    const values = results.map(
      (result) => (result as PromiseFulfilledResult<SessionFileEntry>).value,
    )
    return Object.freeze({
      database: Object.freeze({
        main: values[0]!,
        journal: values[1]!,
        wal: values[2]!,
        shm: values[3]!,
      }),
      recovery: Object.freeze({
        main: values[4]!,
        journal: values[5]!,
        wal: values[6]!,
        shm: values[7]!,
      }),
    })
  }
  async inspect(
    role: SessionFileRole,
    meterSignature: string,
    access: SessionFileAccess,
  ): Promise<SessionFileContents> {
    this.admit()
    let resource: SessionFileInspection
    try {
      resource = openSessionFileInspection({ guard: this.guard, role, meterSignature, access })
    } catch (cause) {
      // The known factory failed without delivering an exit owner; it cannot prove no acquisition.
      // Only our actual held guard responsibility is known. Keeping the factory function
      // would not retain or prove the exit of an inspection it never delivered.
      this.unreleased.set(this.guard, undefined)
      throw cause
    }
    this.unreleased.set(resource, undefined)
    let failure: { cause: unknown } | undefined
    try {
      return await resource.result
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      const cleanup = await this.closeInspection(resource, failure)
      if (cleanup !== undefined && failure === undefined) throw cleanup.cause
    }
  }
  private async closeInspection(
    resource: SessionFileInspection,
    failure: { cause: unknown } | undefined,
  ): Promise<{ cause: unknown } | undefined> {
    try {
      const closing = resource.close()
      this.unreleased.set(resource, closing)
      const closure = await closing
      let primary: { cause: unknown } | undefined
      for (const cause of closure.errors) {
        if (failure !== undefined && Object.is(cause, failure.cause)) continue
        if (failure === undefined && primary === undefined) primary = { cause }
        else this.cleanupErrors.push(cause)
      }
      if (closure.release !== 'released' && closure.errors.length === 0) {
        const cause = new Error('Session inspection release is unproven')
        if (failure === undefined) primary = { cause }
        else this.cleanupErrors.push(cause)
      }
      // Consume the known inspection producer's single proof before releasing the actual object.
      // Bad diagnostics cannot accidentally turn a missing/malformed exit proof into release.
      if (closure.release === 'released') this.unreleased.delete(resource)
      return primary
    } catch (cause) {
      if (failure === undefined) return { cause }
      if (!Object.is(cause, failure.cause)) this.cleanupErrors.push(cause)
      return undefined
    }
  }
  private async closeHandle(
    handle: FileHandle,
    failure: { cause: unknown } | undefined,
  ): Promise<{ cause: unknown } | undefined> {
    try {
      const closing = handle.close()
      this.unreleased.set(handle, closing)
      await closing
      this.unreleased.delete(handle)
      return undefined
    } catch (cause) {
      if (failure === undefined) return { cause }
      if (!Object.is(cause, failure.cause)) this.cleanupErrors.push(cause)
      return undefined
    }
  }
  async verify(role: SessionFileRole, part: Part, expected: SessionFileIdentity): Promise<void> {
    this.guard.assertHeld()
    const current = await entry(pathOf(this.paths, role, part))
    regular(current, role, part)
    if (!same(current.identity, expected))
      throw new Error(`Session ${role} ${part} changed file identity`)
  }
  async syncFile(role: SessionFileRole, expected: SessionFileIdentity): Promise<void> {
    const handle = await open(
      pathOf(this.paths, role, 'main'),
      constants.O_RDWR | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    )
    this.unreleased.set(handle, undefined) // Actual acquisition precedes all later awaits/closing checks.
    let failure: { cause: unknown } | undefined
    try {
      const owned = await handle.stat({ bigint: true })
      if (!owned.isFile() || !same(owned, expected))
        throw new Error('Session sync acquired a different regular file')
      await this.verify(role, 'main', expected)
      await handle.sync()
      await this.verify(role, 'main', expected)
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      const cleanup = await this.closeHandle(handle, failure)
      if (cleanup !== undefined && failure === undefined) throw cleanup.cause
    }
  }
  /** Repeating this durability barrier is safe; no namespace or completion fact is created. */
  async syncDirectory(): Promise<void> {
    // Windows FlushFileBuffers requires write access. libuv's directory open already
    // supplies backup semantics; keep its asynchronous IO and original close proof.
    const access = process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY
    const handle = await open(
      this.paths.canonicalRoot,
      access | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
    )
    this.unreleased.set(handle, undefined)
    let failure: { cause: unknown } | undefined
    try {
      if (!(await handle.stat()).isDirectory())
        throw new Error('Session storage root is not a directory')
      await handle.sync()
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      const cleanup = await this.closeHandle(handle, failure)
      if (cleanup !== undefined && failure === undefined) throw cleanup.cause
    }
  }
  /** No SQL/namespace fact changes. Repeating this same guarded inode's durability barrier
   * is safe; an issued file sync still owns its directory barrier during close. */
  async syncTarget(expected: SessionFileIdentity): Promise<void> {
    this.admit()
    await this.syncFile('database', expected)
    await this.syncDirectory()
    await this.verify('database', 'main', expected)
  }
  async remove(role: SessionFileRole, part: Part, expected: SessionFileIdentity): Promise<void> {
    if (this.unreleased.size !== 0)
      throw new Error('Unlink requires every file/SQLite connection to have exited')
    await this.verify(role, part, expected)
    this.admit() // The identity-read await may have admitted a real owner closing callback.
    await unlink(pathOf(this.paths, role, part))
    // Already issued namespace changes still owe their actual durability sync during close.
    await this.syncDirectory()
  }
  private async run(operation: (work: FileWork<T>) => Promise<T>): Promise<void> {
    try {
      this.outcome.resolve(await operation(this))
    } catch (cause) {
      this.outcome.reject(cause)
    } finally {
      // Lexical scopes have joined every issued close once. Only unproven resources remain;
      // result alone owns work failure A, while closed carries exit proof/independent diagnostics B.
      this.exit.resolve(
        Object.freeze({
          release: this.unreleased.size === 0 ? 'released' : 'unproven',
          errors: Object.freeze(this.cleanupErrors),
        }),
      )
    }
  }
}

async function classify<T>(
  work: FileWork<T>,
  input: SessionFileOptions,
): Promise<SessionFileClassification> {
  const observed = await work.observe()
  validateRole(observed.recovery, 'recovery')
  validateRole(observed.database, 'database')
  const role = observed.recovery.main.kind === 'regular' ? 'recovery' : 'database'
  const main = observed[role].main
  if (main.kind === 'absent') return Object.freeze({ kind: 'absent' })
  regular(main, role, 'main')
  if (role === 'database' && main.size === 0n && observed.database.journal.kind === 'absent')
    return Object.freeze({ kind: 'empty-file', role })
  const contents = await work.inspect(role, input.meterSignature, input.access)
  await work.verify(role, 'main', main.identity)
  if (contents.kind === 'needs-recovery')
    return Object.freeze({ kind: 'needs-recovery', role, reason: 'hot-journal', source: null })
  if (role === 'recovery' && contents.kind !== 'target')
    throw new Error('Recovery authority is not a complete initialized target')
  if (contents.kind !== 'target') return Object.freeze({ kind: contents.kind, role: 'database' })
  const source = Object.freeze({ role, identity: main.identity, target: contents })
  if (role === 'recovery' && input.access === 'read-only')
    return Object.freeze({ kind: 'needs-recovery', role, reason: 'recovery-file', source })
  return Object.freeze({ kind: 'target', source })
}
/** SQL categories do not publish a Binding or certify DSH alignment/target construction. */
export function classifySessionFiles(
  input: SessionFileOptions,
): FileResource<SessionFileClassification> {
  const fixed = Object.freeze({
    guard: input.guard,
    meterSignature: input.meterSignature,
    access: input.access,
  })
  return new FileWork(fixed.guard, options(fixed), (work) => classify(work, fixed))
}
/** A successful original-path recovery/close permits only its now-cold regular journal removal.
 * The source namespace and actual rename+directory sync are completion facts; there is no stage. */
export function moveDatabaseToRecovery(input: WriteOptions): FileResource<SessionFileSource> {
  const fixed = Object.freeze({
    guard: input.guard,
    meterSignature: input.meterSignature,
    access: 'recover-in-place' as const,
  })
  return new FileWork(fixed.guard, options(fixed), async (work) => {
    const classified = await classify(work, fixed)
    if (classified.kind !== 'target' || classified.source.role !== 'database')
      throw new Error(
        'Moving requires the authoritative initialized database and no recovery source',
      )
    work.admit()
    const source = classified.source
    const after = await work.observe()
    validateRole(after.database, 'database')
    validateRole(after.recovery, 'recovery')
    if (after.recovery.main.kind !== 'absent')
      throw new Error('Recovery destination already exists')
    work.admit()
    await work.syncFile('database', source.identity)
    work.admit()
    if (after.database.journal.kind === 'regular')
      await work.remove('database', 'journal', after.database.journal.identity)
    await work.verify('database', 'main', source.identity)
    if ((await entry(work.paths.recoveryPath)).kind !== 'absent')
      throw new Error('Recovery destination changed before rename')
    work.admit()
    // Once the real rename is issued, its necessary directory sync still runs during close.
    await rename(work.paths.databasePath, work.paths.recoveryPath)
    await work.syncDirectory()
    return Object.freeze({ ...source, role: 'recovery' })
  })
}
/** Recovery is first proved complete at its original path and all inspection resources exit.
 * The ordinary formal product can be partial/corrupt, but alien/WAL/SHM paths are never deleted. */
export function discardRecoveryProduct(input: WriteOptions): FileResource<SessionFileSource> {
  const fixed = Object.freeze({
    guard: input.guard,
    meterSignature: input.meterSignature,
    access: 'recover-in-place' as const,
  })
  return new FileWork(fixed.guard, options(fixed), async (work) => {
    const classified = await classify(work, fixed)
    if (classified.kind !== 'target' || classified.source.role !== 'recovery')
      throw new Error('Discarding a product requires the complete recovery authority')
    work.admit()
    const observed = await work.observe()
    validateRole(observed.recovery, 'recovery')
    validateRole(observed.database, 'database')
    await work.verify('recovery', 'main', classified.source.identity)
    work.admit()
    // Every path is validated before the first unlink. Closing can stop a later unissued
    // deletion; each actual unlink still finishes its directory sync. Recovery stays the
    // authority over any remaining product/journal and the next operation reobserves both.
    if (observed.database.journal.kind === 'regular')
      await work.remove('database', 'journal', observed.database.journal.identity)
    if (observed.database.main.kind === 'regular')
      await work.remove('database', 'main', observed.database.main.identity)
    await work.syncDirectory()
    return classified.source
  })
}

/** Durability barrier after this constructor's actual COMMIT and connection exit. The
 * unchanged file identity/accepted target is the retry basis: sync adds no business fact,
 * never deletes the complete target and never publishes a runtime or SDK Agent. */
export function syncConstructedSessionTarget(
  input: WriteOptions,
  outcome: ConstructedTarget,
): FileResource<SessionFileSource> {
  const fixed = Object.freeze({
    guard: input.guard,
    meterSignature: input.meterSignature,
    access: 'read-only' as const,
  })
  const paths = options(fixed)
  const constructed = structuredClone(outcome)
  canonicalJson(constructed)
  if (
    constructed.identity.sessionId !== paths.sessionId ||
    constructed.identity.meterSignature !== fixed.meterSignature ||
    constructed.rawEnd !== constructed.sourceBoundary.C
  )
    throw new TypeError('Target sync requires its actual construction result')
  return new FileWork(fixed.guard, paths, async (work) => {
    const classified = await classify(work, fixed)
    if (classified.kind !== 'target' || classified.source.role !== 'database') {
      throw new Error(
        'Target sync requires the complete formal database without recovery or a hot journal',
      )
    }
    const source = classified.source
    if (
      canonicalJson(source.target.identity) !== canonicalJson(constructed.identity) ||
      source.target.basisActivityId !== constructed.basisActivityId ||
      source.target.rawEnd !== constructed.rawEnd
    ) {
      throw new Error('Target sync disagrees with the actual construction commit')
    }
    await work.syncTarget(source.identity)
    return source
  })
}

/** A complete existing target may be the retained result of an earlier failed sync. Its
 * actual classification is the source proof, never a fabricated construction outcome.
 * Reinspection/connection exit precedes the same finite file/directory durability work. */
export function syncExistingSessionTarget(
  input: WriteOptions,
  original: SessionFileSource,
): FileResource<SessionFileSource> {
  const fixed = Object.freeze({
    guard: input.guard,
    meterSignature: input.meterSignature,
    access: 'read-only' as const,
  })
  const paths = options(fixed)
  const expected: SessionFileSource = {
    role: original.role,
    identity: { ...original.identity },
    target: structuredClone(original.target),
  }
  canonicalJson(expected.target)
  if (
    expected.role !== 'database' ||
    typeof expected.identity.dev !== 'bigint' ||
    typeof expected.identity.ino !== 'bigint' ||
    expected.target.kind !== 'target' ||
    expected.target.identity.sessionId !== paths.sessionId ||
    expected.target.identity.meterSignature !== fixed.meterSignature
  )
    throw new TypeError('Existing target sync requires its exact guarded database source')
  return new FileWork(fixed.guard, paths, async (work) => {
    const classified = await classify(work, fixed)
    if (classified.kind !== 'target' || classified.source.role !== 'database') {
      throw new Error(
        'Existing target sync requires the complete formal database without recovery or a hot journal',
      )
    }
    const source = classified.source
    if (
      !same(source.identity, expected.identity) ||
      canonicalJson(source.target) !== canonicalJson(expected.target)
    ) {
      throw new Error('Existing target changed its actual file identity or accepted source facts')
    }
    await work.syncTarget(source.identity)
    return source
  })
}

/** The sole same-session namespace handoff. The coordinator supplies its actual accepted
 * construction result after all constructor connections exited, never a ready/publish flag.
 * File identities, COMMIT result and actual unlink+directory sync are the completion facts;
 * no persistent phase/marker is allocated and a failed operation must reobserve authority. */
export function completeRecoveryHandoff(
  input: WriteOptions,
  outcome: {
    readonly recovery: SessionFileSource
    readonly constructed: ConstructedTarget
  },
): FileResource<void> {
  const fixed = Object.freeze({
    guard: input.guard,
    meterSignature: input.meterSignature,
    access: 'recover-in-place' as const,
  })
  const paths = options(fixed)
  const constructed = structuredClone(outcome.constructed)
  const recovery: SessionFileSource = {
    role: outcome.recovery.role,
    identity: { ...outcome.recovery.identity },
    target: structuredClone(outcome.recovery.target),
  }
  canonicalJson(constructed)
  canonicalJson(recovery.target)
  if (
    recovery.role !== 'recovery' ||
    typeof recovery.identity.dev !== 'bigint' ||
    typeof recovery.identity.ino !== 'bigint' ||
    recovery.target.kind !== 'target' ||
    recovery.target.identity.sessionId !== paths.sessionId ||
    constructed.identity.sessionId !== paths.sessionId ||
    constructed.identity.meterSignature !== fixed.meterSignature ||
    canonicalJson(constructed.identity) !== canonicalJson(recovery.target.identity) ||
    canonicalJson(constructed.sourceBoundary.source) !== canonicalJson(recovery.target.identity) ||
    constructed.sourceBoundary.S !== recovery.target.basisActivityId ||
    constructed.rawEnd !== constructed.sourceBoundary.C ||
    constructed.rawEnd > recovery.target.rawEnd
  )
    throw new TypeError(
      'Recovery handoff does not match its actual same-session construction source',
    )
  return new FileWork(fixed.guard, paths, async (work) => {
    work.admit()
    const observed = await work.observe()
    validateRole(observed.recovery, 'recovery')
    validateRole(observed.database, 'database')
    regular(observed.recovery.main, 'recovery', 'main')
    regular(observed.database.main, 'database', 'main')
    await work.verify('recovery', 'main', recovery.identity)
    const authority = await work.inspect('recovery', fixed.meterSignature, 'recover-in-place')
    if (canonicalJson(authority) !== canonicalJson(recovery.target))
      throw new Error('Recovery authority changed after source collection')
    await work.verify('recovery', 'main', recovery.identity)
    const target = await work.inspect('database', fixed.meterSignature, 'read-only')
    if (
      target.kind !== 'target' ||
      canonicalJson(target.identity) !== canonicalJson(constructed.identity) ||
      target.basisActivityId !== constructed.basisActivityId ||
      target.rawEnd !== constructed.rawEnd
    ) {
      throw new Error('Formal target does not match the actual construction commit')
    }
    await work.verify('database', 'main', observed.database.main.identity)
    work.admit()
    await work.syncFile('database', observed.database.main.identity)
    // The issued target sync still owes its directory barrier if closing begins here.
    await work.syncDirectory()
    await work.verify('recovery', 'main', recovery.identity)
    if (observed.recovery.journal.kind === 'regular')
      await work.remove('recovery', 'journal', observed.recovery.journal.identity)
    // remove verifies identity after the final await and checks admission before unlink.
    // Closing may stop this unissued deletion; each issued deletion always joins dirsync.
    await work.remove('recovery', 'main', recovery.identity)
  })
}

/** Called only for the confirmed members of workspace/session-deleted. Observe
 * both roles first. Each removal verifies its inode and syncs the directory.
 * A duplicate notification can safely finish an interrupted set of unlinks. */
export function removeDeletedSessionFiles(guard: HeldTargetGuard): FileResource<void> {
  return new FileWork<void>(guard, guardPaths(guard), async (work) => {
    const observed = await work.observe()
    const roles = ['database', 'recovery'] as const
    for (const role of roles)
      for (const part of parts)
        if (observed[role][part].kind === 'alien') throw new Error(`Alien session ${role} ${part}`)
    for (const role of roles) {
      for (const part of ['journal', 'wal', 'shm', 'main'] as const) {
        const file = observed[role][part]
        if (file.kind === 'regular') await work.remove(role, part, file.identity)
      }
    }
  })
}

import { lstatSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { StoreWorkerData, StoreResponse } from './command-protocol.js'
import { constructTarget } from '../reconstruction/target-reconstruction.js'
import { initializeSession } from '../reconstruction/initialize.js'
import { validateSessionSchema } from './schema.js'
import { readSessionFileContents } from './file-inspection-domain.js'
import { assertSqliteCompanions, needsSqliteRollback } from './sqlite-files.js'
import { DomainCommandRejected } from './sql-domain.js'
import { readIdentity } from './identity.js'
import { SESSION_NEEDS_RECOVERY, SESSION_READ_NOT_INITIALIZED } from './store-types.js'

/** Pure typed refusal. The original SQLite error remains a cause, never a recovery guess. */
function unavailable(code: string, message: string, cause?: unknown): Error {
  const error = new DomainCommandRejected(message, cause === undefined ? undefined : { cause })
  Object.defineProperty(error, 'code', { value: code, enumerable: true })
  return error
}

/** Pure observation: every directory entry, including a dangling link, retains authority. */
function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (cause: unknown) {
    if (cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT')
      return false
    throw cause
  }
}

/** Pure role/material check, completed before any native database acquisition. */
function checkRole(input: StoreWorkerData): void {
  if (
    input.role !== 'read-only' &&
    input.role !== 'read-write' &&
    input.role !== 'reconstruction-source' &&
    input.role !== 'construct-target'
  )
    throw new TypeError('Session database worker requires a fixed database role')
  if (
    input.role === 'reconstruction-source' &&
    input.fileRole !== 'database' &&
    input.fileRole !== 'recovery'
  )
    throw new TypeError('Reconstruction source worker requires a fixed file role')
  if (
    (input.role === 'read-only' || input.role === 'reconstruction-source') &&
    Object.hasOwn(input, 'initialization')
  )
    throw new TypeError('Read-only worker cannot initialize a target')
  if (input.role !== 'construct-target' && Object.hasOwn(input, 'construction'))
    throw new TypeError('Session role cannot construct a target')
  if (input.role === 'construct-target') {
    if (Object.hasOwn(input, 'initialization') || Object.hasOwn(input, 'fileRole'))
      throw new TypeError('Construction worker requires only its fixed target material')
    if (input.construction?.mode !== 'child' && input.construction?.mode !== 'same-session')
      throw new TypeError('Construction worker requires a fixed reconstruction mode')
  }
}

/** Pure authority checks. No recovery file is opened, followed, removed or recovered here. */
function checkAuthority(input: StoreWorkerData, readOnly: boolean): void {
  if (input.role === 'reconstruction-source' && input.fileRole === 'recovery') return
  const recovery = exists(input.paths.recoveryPath)
  if (input.role === 'construct-target') {
    if (!recovery) {
      assertSqliteCompanions(input.paths.recoveryPath)
      if (exists(input.paths.recoveryPath + '-journal'))
        throw new Error('Missing recovery database has an orphan rollback journal')
    }
    if (input.construction.mode === 'same-session') {
      if (!recovery || !lstatSync(input.paths.recoveryPath).isFile())
        throw new Error(
          'Same-session construction requires its authoritative regular recovery source',
        )
    } else if (recovery) throw new Error('Child construction cannot bypass a recovery source')
  } else if (recovery) {
    if (readOnly) {
      if (!lstatSync(input.paths.recoveryPath).isFile())
        throw new Error('Recovery source is not a regular file')
      throw unavailable(
        SESSION_NEEDS_RECOVERY,
        'Recovery source must be resolved before opening a read store',
      )
    }
    throw new Error('Recovery source must be resolved before opening a store')
  }
}

/** Pure fixed-role path/companion validation, before the worker marks acquisition started. */
export function inspectWorkerTarget(input: StoreWorkerData): {
  readonly path: string
  readonly readOnly: boolean
} {
  checkRole(input)
  const readOnly = input.role === 'read-only' || input.role === 'reconstruction-source'
  checkAuthority(input, readOnly)
  const path =
    input.role === 'reconstruction-source' && input.fileRole === 'recovery'
      ? input.paths.recoveryPath
      : input.paths.databasePath
  let stat
  try {
    stat = lstatSync(path)
  } catch (cause: unknown) {
    if (
      (input.role !== 'construct-target' &&
        (input.role !== 'read-write' || input.initialization === undefined)) ||
      cause === null ||
      typeof cause !== 'object' ||
      !('code' in cause) ||
      cause.code !== 'ENOENT'
    )
      throw cause
  }
  if (stat !== undefined && !stat.isFile())
    throw new Error('Session store requires a regular database')
  if (readOnly || input.role === 'construct-target') assertSqliteCompanions(path)
  if (input.role === 'construct-target' && stat === undefined && exists(path + '-journal'))
    throw new Error('Missing target database has an orphan rollback journal')
  if (
    stat !== undefined &&
    stat.size === 0 &&
    input.role !== 'construct-target' &&
    input.initialization === undefined
  ) {
    if (readOnly)
      throw unavailable(
        SESSION_READ_NOT_INITIALIZED,
        'Read store requires a genuinely initialized session target',
      )
    throw new Error(
      'Session store requires a regular database; ordinary open cannot initialize an empty target',
    )
  }
  return { path, readOnly }
}

/** Real read-only startup. SQLite alone diagnoses hot-journal rollback; no mutation or writable reopen occurs. */
function openReadTarget(
  database: DatabaseSync,
  input: StoreWorkerData,
): Extract<StoreResponse, { kind: 'ready' }> {
  try {
    database.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()
    const contents = readSessionFileContents(database, {
      sessionId: input.paths.sessionId,
      meterSignature: input.meterSignature,
    })
    if (contents.kind !== 'target')
      throw unavailable(
        SESSION_READ_NOT_INITIALIZED,
        'Read store requires a genuinely initialized session target',
      )
    if (database.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'delete')
      throw new Error('Nonempty session targets require DELETE journaling')
    return { kind: 'ready', identity: contents.identity }
  } catch (cause: unknown) {
    if (needsSqliteRollback(cause))
      throw unavailable(
        SESSION_NEEDS_RECOVERY,
        'Read-only session requires hot-journal rollback',
        cause,
      )
    throw cause
  }
}

/** The role's existing transaction is the only completion fact. Construction checks emptiness
 * under its own lock; initialization retains its original replay/COMMIT rule. No new phase is stored. */
export function initializeWorkerTarget(
  database: DatabaseSync,
  input: StoreWorkerData,
): Extract<StoreResponse, { kind: 'ready' | 'constructed' }> {
  if (input.role === 'construct-target')
    return {
      kind: 'constructed',
      value: constructTarget(database, input.paths, input.meterSignature, input.construction),
    }
  if (input.role === 'read-only' || input.role === 'reconstruction-source')
    return openReadTarget(database, input)
  const enrollment =
    input.initialization === undefined
      ? undefined
      : initializeSession(database, input.paths, input.meterSignature, input.initialization)
  validateSessionSchema(database)
  const identity = readIdentity(database)
  if (
    identity.sessionId !== input.paths.sessionId ||
    identity.meterSignature !== input.meterSignature
  )
    throw new Error('Foundation resource identity or meter signature mismatch')
  database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
  return {
    kind: 'ready',
    identity,
    ...(enrollment === undefined ? {} : { change: { kind: 'enrollment', activityId: enrollment } }),
  }
}

import { constants, closeSync, fstatSync, lstatSync, openSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { readSessionFileContents } from './core/file-inspection-domain.js'
import { wireError } from './core/wire-errors.js'
import { assertSqliteCompanions, needsSqliteRollback } from './core/sqlite-files.js'
import type { WireError } from './core/wire-errors.js'
import type {
  SessionFileAccess,
  SessionFileContents,
  SessionPaths,
  SessionFileRole,
} from './core/store-types.js'

export interface InspectionWorkerData {
  readonly paths: SessionPaths
  readonly role: SessionFileRole
  readonly meterSignature: string
  readonly access: SessionFileAccess
}
export type InspectionResponse =
  | { readonly kind: 'result'; readonly value: SessionFileContents }
  | { readonly kind: 'failed'; readonly error: WireError }
  | {
      readonly kind: 'closed'
      readonly proof: 'released' | 'unproven'
      readonly errors: readonly WireError[]
    }
const port = parentPort
if (port === null) throw new Error('Session file inspection requires its actual worker parent')
const input = workerData as InspectionWorkerData
const path = input.role === 'database' ? input.paths.databasePath : input.paths.recoveryPath
let database: DatabaseSync | undefined
let fd: number | undefined
let acquisitionStarted = false
let identity: BigIntStats | undefined

/** Pure path/fd identity proof. The cooperative guard is still required: this cannot detect
 * a protocol-violating external swap away and back during SQLite's private native open. */
function sameFile(): void {
  const current = lstatSync(path, { bigint: true })
  const held = fstatSync(fd!, { bigint: true })
  if (
    identity === undefined ||
    !current.isFile() ||
    !held.isFile() ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino ||
    held.dev !== identity.dev ||
    held.ino !== identity.ino
  )
    throw new Error('Inspection role changed its regular file identity')
}

try {
  identity = lstatSync(path, { bigint: true })
  if (!identity.isFile()) throw new Error('Inspection role requires an existing regular file')
  // No creation/truncation flags. O_NONBLOCK also avoids hanging on a protocol-external FIFO swap.
  fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  sameFile()
  assertSqliteCompanions(path)
  acquisitionStarted = true
  database = new DatabaseSync(path, {
    readOnly: input.access === 'read-only',
    readBigInts: true,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  })
  sameFile()
  let value: SessionFileContents
  try {
    // This genuine read triggers SQLite's journal handling before a short domain transaction.
    // A constructor returning is not evidence that hot recovery has run.
    database.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()
    value = readSessionFileContents(database, {
      sessionId: input.paths.sessionId,
      meterSignature: input.meterSignature,
    })
    if (
      (value.kind === 'target' || value.kind === 'previous-schema') &&
      database.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'delete'
    )
      throw new Error('Nonempty session targets require DELETE journaling')
  } catch (cause: unknown) {
    if (input.access !== 'read-only' || !needsSqliteRollback(cause)) throw cause
    value = { kind: 'needs-recovery', reason: 'hot-journal' }
  }
  sameFile()
  port.postMessage({ kind: 'result', value } satisfies InspectionResponse)
} catch (cause: unknown) {
  port.postMessage({ kind: 'failed', error: wireError(cause) } satisfies InspectionResponse)
} finally {
  // This one-operation resource has no future command admission. Native close and our fd
  // close are independent actual obligations; a failed first close never skips the second.
  let released = true
  const errors: WireError[] = []
  if (database === undefined) {
    if (acquisitionStarted) released = false
  } else
    try {
      database.close()
    } catch (cause: unknown) {
      released = false
      errors.push(wireError(cause))
    }
  if (fd !== undefined) {
    try {
      sameFile()
    } catch (cause: unknown) {
      errors.push(wireError(cause))
    }
    try {
      closeSync(fd)
    } catch (cause: unknown) {
      released = false
      errors.push(wireError(cause))
    }
  }
  port.postMessage({
    kind: 'closed',
    proof: released ? 'released' : 'unproven',
    errors,
  } satisfies InspectionResponse)
  port.close()
}

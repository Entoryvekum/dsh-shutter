import { executeStoreCommand } from './core/command-handlers.js'
import { STORE_COMMAND_ROLES } from './core/command-protocol.js'
import type {
  StoreWorkerData,
  StoreWorkerRole,
  StoreRequest,
  StoreResponse,
  StoreCommandResponse,
} from './core/command-protocol.js'
import { wireError } from './core/wire-errors.js'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { DomainCommandRejected } from './core/sql-domain.js'
import { inspectWorkerTarget, initializeWorkerTarget } from './core/worker-startup.js'

function mayContinue(cause: unknown): boolean {
  if (cause instanceof DomainCommandRejected) return true
  if (
    !(cause instanceof Error) ||
    !('code' in cause) ||
    cause.code !== 'ERR_SQLITE_ERROR' ||
    !('errcode' in cause) ||
    typeof cause.errcode !== 'number' ||
    !Number.isInteger(cause.errcode)
  )
    return false
  const primary = cause.errcode & 0xff
  // External lock competition can reject a complete rolled-back command without corrupting this connection.
  return primary === 5 /* SQLITE_BUSY */ || primary === 6 /* SQLITE_LOCKED */
}

const port = parentPort
if (port === null) throw new Error('Session database worker requires a parent port')
const input = workerData as StoreWorkerData
let database: DatabaseSync | undefined
let acquisitionStarted = false
let closeStarted = false

/** Actual native close is attempted once; its acknowledgement and later worker exit jointly prove release. */
function closeDatabase(): void {
  if (closeStarted) return
  closeStarted = true
  let response: StoreResponse
  try {
    if (database === undefined)
      response = {
        kind: 'database-closed',
        proof: acquisitionStarted ? 'unproven' : 'not-acquired',
      }
    else {
      database.close()
      response = { kind: 'database-closed', proof: 'closed' }
    }
  } catch (cause: unknown) {
    response = { kind: 'database-closed', proof: 'unproven', error: wireError(cause) }
  }
  port!.postMessage(response)
  port!.close()
}

/** Startup owns this worker clone only. Native acquisition is still marked immediately
 * before the real constructor; the role's domain result alone can settle opening. */
function openDatabase(): Extract<StoreResponse, { kind: 'ready' | 'constructed' }> {
  try {
    const target = inspectWorkerTarget(input)
    acquisitionStarted = true
    database = new DatabaseSync(target.path, {
      readOnly: target.readOnly,
      readBigInts: true,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    })
    return initializeWorkerTarget(database, input)
  } finally {
    // Exported workerData must drop initialization indexes and all construction material
    // on both outcomes. No caller DTO or durable fact changes; only the reply remains.
    if (!Reflect.deleteProperty(input, 'initialization'))
      throw new Error('Cannot release worker initialization material')
    if (!Reflect.deleteProperty(input, 'construction'))
      throw new Error('Cannot release worker construction material')
  }
}

try {
  const opened = openDatabase()
  port.postMessage(opened)
  port.on('message', (request: StoreRequest | { kind: 'close' }) => {
    if (request.kind === 'close') {
      closeDatabase()
      return
    }
    const db = database!
    try {
      const allowed: readonly StoreWorkerRole[] | undefined = Object.hasOwn(
        STORE_COMMAND_ROLES,
        request.kind,
      )
        ? STORE_COMMAND_ROLES[request.kind]
        : undefined
      if (input.role === 'construct-target')
        throw new DomainCommandRejected('Construction worker only accepts close')
      if (input.role === 'read-only' && allowed?.includes('read-only') !== true)
        throw new DomainCommandRejected('Read-only worker refuses this session command')
      if (
        input.role === 'reconstruction-source' &&
        allowed?.includes('reconstruction-source') !== true
      )
        throw new DomainCommandRejected('Reconstruction source worker refuses this session command')
      if (allowed === undefined) throw new Error('Unknown session database command')
      if (!allowed.includes(input.role))
        throw new DomainCommandRejected('Session worker refuses this command role')
      if (
        Object.keys(request).sort().join(',') !== 'id,input,kind' ||
        !Number.isSafeInteger(request.id) ||
        request.id < 1
      )
        throw new TypeError('Invalid current session command envelope')
      const accepted = executeStoreCommand(db, request)
      // Only a completed commit may produce a domain invalidation; a replayed completion emits none.
      port.postMessage({
        kind: 'result',
        id: request.id,
        ...accepted,
      } satisfies StoreCommandResponse)
    } catch (cause: unknown) {
      // Only explicit domain rejection or rolled-back external lock competition leaves this resource reusable.
      const fatal = db.isTransaction || !mayContinue(cause)
      port.postMessage({
        kind: 'failed',
        id: request.id,
        error: wireError(cause),
        fatal,
      } satisfies StoreResponse)
      if (fatal) closeDatabase()
    }
  })
} catch (cause: unknown) {
  port.postMessage({ kind: 'open-failed', error: wireError(cause) } satisfies StoreResponse)
  closeDatabase()
}

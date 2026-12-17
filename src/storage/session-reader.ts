import { Worker } from 'node:worker_threads'
import { isAbsolute } from 'node:path'
import { sessionPaths } from './core/paths.js'
import { errorFromWire } from './core/wire-errors.js'
import type { PreparedInitialization } from './core/store-types.js'
import type { PreparedTargetReconstruction } from './reconstruction/reconstruction-types.js'
import type {
  StoreCommandKind,
  StoreCommandRequest,
  StoreCommandOutput,
  StoreResponse,
  StoreWorkerData,
} from './core/command-protocol.js'
import type { SessionFileRole, SessionPaths, SessionStoreOptions } from './core/store-types.js'
import type { StoreClosure } from './core/file-resource.js'

type Deferred = ReturnType<typeof Promise.withResolvers<unknown>>

/** Pure reply detachment. This owns no persistent state and never substitutes for SQL commit. */
function immutable<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) immutable(child)
    Object.freeze(value)
  }
  return value
}

/** Sole worker/IPC resource owner shared by fixed database roles. Product/source
 * methods live in their stateless surfaces; this is neither a forwarding owner nor
 * a publication gate. Native close acknowledgement AND actual worker exit prove closure. */
export abstract class SessionReader<Opening, Requests extends StoreCommandRequest> {
  readonly paths: SessionPaths
  protected readonly opening: Promise<Opening>
  readonly closed: Promise<StoreClosure>
  private readonly initialized = Promise.withResolvers<Opening>()
  private readonly exited = Promise.withResolvers<StoreClosure>()
  private readonly requests = new Map<number, Deferred>()
  private readonly worker: Worker
  private readonly cleanupErrors: unknown[] = []
  private requestId = 0
  private closing = false
  private workerExited = false
  private workerWillClose = false
  private termination: Promise<void> | undefined
  private closeProof: 'closed' | 'not-acquired' | 'unproven' | undefined
  private readonly options: SessionStoreOptions
  private readonly role: StoreWorkerData['role']

  /** Pure capability/identity validation shared by acquisition paths, never a release or completion proof. */
  protected static checkedOptions(options: SessionStoreOptions): SessionStoreOptions {
    options.guard.assertHeld()
    if (typeof options.meterSignature !== 'string' || options.meterSignature.length === 0)
      throw new TypeError('Missing meter signature')
    const paths = options.guard.paths
    if (
      typeof paths.canonicalRoot !== 'string' ||
      !isAbsolute(paths.canonicalRoot) ||
      !paths.canonicalRoot.isWellFormed() ||
      paths.canonicalRoot.includes('\0')
    )
      throw new TypeError('Guard has an invalid canonical storage root')
    const expected = sessionPaths(paths.canonicalRoot, paths.sessionId)
    for (const key of Object.keys(expected) as (keyof SessionPaths)[]) {
      if (expected[key] !== paths[key]) throw new TypeError('Guard has inconsistent target paths')
    }
    return options
  }

  protected constructor(
    options: SessionStoreOptions,
    mode:
      | { readonly role: 'read-only' }
      | { readonly role: 'read-write'; readonly initialization?: PreparedInitialization }
      | { readonly role: 'reconstruction-source'; readonly fileRole: SessionFileRole }
      | { readonly role: 'construct-target'; readonly construction: PreparedTargetReconstruction },
  ) {
    this.options = Object.freeze({ ...options })
    this.paths = Object.freeze({ ...options.guard.paths })
    this.role = mode.role
    this.opening = this.initialized.promise
    this.closed = this.exited.promise
    const data: StoreWorkerData = {
      ...mode,
      paths: this.paths,
      meterSignature: options.meterSignature,
    }
    // The built sibling is also the packed production entry; no source/test loader or worker-path override exists.
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: data })
    this.worker.on('message', (response: StoreResponse) => this.receive(response))
    this.worker.on('error', (cause) => this.fail(cause, false))
    this.worker.on('messageerror', (cause) => this.fail(cause, true))
    this.worker.on('exit', (code) => this.finishExit(code))
    // Opening failures retain their original rejection while this resource still owns actual cleanup.
    void this.opening.then(
      () => undefined,
      () => {
        this.close()
      },
    )
  }

  /** Only thread correlation is allocated here. The worker allocates actual activities within domain transactions. */
  protected request<const Request extends Requests>(
    input: Request,
  ): Promise<StoreCommandOutput<Request['kind']>> {
    // Read only the resource's already held first fatal diagnostic. Old queued callers may
    // arrive before the original command's outer actual observes it; do not invent C over B.
    // An explicit healthy close has no diagnostic. A thrown undefined is still a real cause.
    if (this.closing)
      return Promise.reject(
        this.cleanupErrors.length === 0
          ? new Error('Session store is closing')
          : this.cleanupErrors[0],
      )
    this.options.guard.assertHeld()
    if (!Number.isSafeInteger(this.requestId + 1))
      throw new Error('Worker request correlation overflow')
    const id = ++this.requestId
    const deferred = Promise.withResolvers<unknown>()
    this.requests.set(id, deferred)
    const retire = (): void => {
      this.requests.delete(id)
    }
    void deferred.promise.then(retire, retire)
    void this.opening.then(() => {
      try {
        this.options.guard.assertHeld()
        if (this.workerExited || this.workerWillClose)
          throw new Error('Session database worker is no longer accepting commands')
        this.worker.postMessage({ ...input, id })
      } catch (cause: unknown) {
        deferred.reject(cause)
      }
    }, deferred.reject)
    return deferred.promise as Promise<StoreCommandOutput<Request['kind']>>
  }

  /** Thread observations settle their exact owner; a committed notification is never sent before its SQL transaction. */
  private receive(response: StoreResponse): void {
    switch (response.kind) {
      case 'ready':
        if (this.role === 'construct-target') {
          this.fail(new Error('Construction worker returned a product identity'), true)
          return
        }
        try {
          if (response.change !== undefined) this.options.onCommitted?.(immutable(response.change))
          this.initialized.resolve(immutable(response.identity) as Opening)
        } catch (cause: unknown) {
          this.initialized.reject(cause)
          this.cleanupErrors.push(cause)
          this.close()
        }
        return
      case 'constructed':
        if (this.role !== 'construct-target') {
          this.fail(new Error('Session worker returned an unexpected construction result'), true)
          return
        }
        this.initialized.resolve(immutable(response.value) as Opening)
        return
      case 'open-failed':
        this.workerWillClose = true
        this.initialized.reject(errorFromWire(response.error))
        return
      case 'database-closed':
        this.workerWillClose = true
        this.closeProof = response.proof
        if (response.error !== undefined) this.cleanupErrors.push(errorFromWire(response.error))
        return
      case 'result':
      case 'failed': {
        const deferred = this.requests.get(response.id)
        if (deferred === undefined) {
          this.fail(new Error('Unknown database worker response'), true)
          return
        }
        if (response.kind === 'failed') {
          const cause = errorFromWire(response.error)
          if (response.fatal) {
            this.cleanupErrors.push(cause)
            this.workerWillClose = true
            this.close()
          }
          deferred.reject(cause)
          return
        }
        try {
          if (response.change !== undefined) this.options.onCommitted?.(immutable(response.change))
          deferred.resolve(immutable(response.value))
        } catch (cause: unknown) {
          // Publication is outside the committed transaction. Its failure faults this resource rather than hiding a durable change.
          deferred.reject(cause)
          this.cleanupErrors.push(cause)
          this.close()
        }
        return
      }
      default:
        this.fail(new Error('Invalid database worker response'), true)
    }
  }

  /** Fatal communication failure remains diagnostic; cleanup still waits the actual worker exit. */
  private fail(cause: unknown, terminate: boolean): void {
    this.cleanupErrors.push(cause)
    this.initialized.reject(cause)
    for (const request of this.requests.values()) request.reject(cause)
    this.workerWillClose = true
    this.close()
    if (terminate && !this.workerExited && this.termination === undefined) {
      try {
        this.termination = this.worker.terminate().then(
          () => undefined,
          (error) => {
            this.cleanupErrors.push(error)
          },
        )
      } catch (error: unknown) {
        this.cleanupErrors.push(error)
      }
    }
  }

  /** A close request seals admission synchronously; it never cancels or discards an accepted request. */
  close(): Promise<StoreClosure> {
    if (!this.closing) {
      this.closing = true
      void this.drainAndClose()
    }
    return this.closed
  }

  /** Actual accepted operations are drained before the close command; no scope/factory/observer is awaited here. */
  private async drainAndClose(): Promise<void> {
    await Promise.allSettled([
      this.opening,
      ...[...this.requests.values()].map((request) => request.promise),
    ])
    if (this.workerExited || this.workerWillClose) return
    try {
      this.worker.postMessage({ kind: 'close' })
    } catch (cause: unknown) {
      this.fail(cause, true)
    }
  }

  /** Exit alone is not native release proof: only the real close acknowledgement (or no-acquisition proof) permits handoff. */
  private finishExit(code: number): void {
    this.workerExited = true
    this.closing = true
    const unfinished = new Error('Session database worker exited before completing an operation')
    this.initialized.reject(unfinished)
    for (const request of this.requests.values()) request.reject(unfinished)
    if (code !== 0)
      this.cleanupErrors.push(new Error('Session database worker exited with code ' + code))
    // A requested termination is another actual cleanup promise; retain its final diagnostics before publishing closure.
    void (this.termination ?? Promise.resolve()).then(() => {
      const released = this.closeProof === 'closed' || this.closeProof === 'not-acquired'
      if (!released && this.cleanupErrors.length === 0)
        this.cleanupErrors.push(new Error('Database resource release was not proven'))
      this.exited.resolve(
        Object.freeze({
          release: released ? 'released' : 'unproven',
          errors: Object.freeze([...this.cleanupErrors]),
        }),
      )
    })
  }
}

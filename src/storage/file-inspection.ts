import { Worker } from 'node:worker_threads'
import { isAbsolute } from 'node:path'
import { sessionPaths } from './core/paths.js'
import { errorFromWire } from './core/wire-errors.js'
import type { InspectionResponse, InspectionWorkerData } from './file-inspection-worker.js'
import type {
  SessionFileContents,
  SessionFileInspection,
  SessionFileInspectionOptions,
} from './core/store-types.js'
import type { StoreClosure } from './core/file-resource.js'

/** One short inspection owner. All IO belongs to the real worker; result is not release proof. */
class Inspection implements SessionFileInspection {
  readonly result: Promise<SessionFileContents>
  readonly closed: Promise<StoreClosure>
  private readonly operation = Promise.withResolvers<SessionFileContents>()
  private readonly exit = Promise.withResolvers<StoreClosure>()
  private readonly errors: unknown[] = []
  private proof: 'released' | 'unproven' | undefined
  private readonly worker: Worker
  private terminating: Promise<void> | undefined
  constructor(input: InspectionWorkerData) {
    this.result = this.operation.promise
    this.closed = this.exit.promise
    this.worker = new Worker(new URL('./file-inspection-worker.js', import.meta.url), {
      workerData: input,
    })
    this.worker.on('message', (response: InspectionResponse) => {
      switch (response.kind) {
        case 'result':
          if (response.value.kind === 'target') Object.freeze(response.value.identity)
          this.operation.resolve(Object.freeze(response.value))
          break
        case 'failed': {
          const cause = errorFromWire(response.error)
          this.errors.push(cause)
          this.operation.reject(cause)
          break
        }
        case 'closed':
          this.proof = response.proof
          this.errors.push(...response.errors.map(errorFromWire))
          break
        default:
          this.fail(new Error('Invalid file inspection response'), true)
      }
    })
    this.worker.on('error', (cause) => this.fail(cause, false))
    this.worker.on('messageerror', (cause) => this.fail(cause, true))
    this.worker.on('exit', (code) => {
      this.operation.reject(new Error('File inspection worker exited before its actual result'))
      if (code !== 0) this.errors.push(new Error('File inspection worker exited with code ' + code))
      // True native/fd close acknowledgement AND actual exit are both required. Termination
      // or scope disposal never upgrades missing acknowledgements into release evidence.
      void (this.terminating ?? Promise.resolve()).then(() => {
        if (this.proof === undefined)
          this.errors.push(new Error('File inspection release was not proven'))
        this.exit.resolve(
          Object.freeze({
            release: this.proof === 'released' ? 'released' : 'unproven',
            errors: Object.freeze([...this.errors]),
          }),
        )
      })
    })
    // The original rejection stays observable to its owner, even if close is joined first.
    void this.result.catch(() => undefined)
  }
  /** No repeatable IO/command exists here: the issued inspection and independent cleanup
   * always run once. Joining closure cannot cancel its check, native close or fd close. */
  close(): Promise<StoreClosure> {
    return this.closed
  }
  /** Communication faults only own transient diagnostics/termination; release still needs the actual acknowledgement. */
  private fail(cause: unknown, terminate: boolean): void {
    this.errors.push(cause)
    this.operation.reject(cause)
    if (terminate && this.terminating === undefined) {
      try {
        this.terminating = this.worker.terminate().then(
          () => undefined,
          (error) => {
            this.errors.push(error)
          },
        )
      } catch (error: unknown) {
        this.errors.push(error)
      }
    }
  }
}

/** Pure authority/shape validation precedes the first Worker/IO; synchronously transfers
 * the actual inspection resource. Neither a successful category nor close publishes a target. */
export function openSessionFileInspection(
  options: SessionFileInspectionOptions,
): SessionFileInspection {
  const { guard, role, access, meterSignature } = options
  if (role !== 'database' && role !== 'recovery') throw new TypeError('Invalid session file role')
  if (access !== 'read-only' && access !== 'recover-in-place')
    throw new TypeError('Invalid session file access')
  if (typeof meterSignature !== 'string' || meterSignature.length === 0)
    throw new TypeError('Missing meter signature')
  guard.assertHeld()
  const paths = Object.freeze({ ...guard.paths })
  if (
    typeof paths.canonicalRoot !== 'string' ||
    !isAbsolute(paths.canonicalRoot) ||
    !paths.canonicalRoot.isWellFormed() ||
    paths.canonicalRoot.includes('\0')
  )
    throw new TypeError('Guard has an invalid canonical storage root')
  const expected = sessionPaths(paths.canonicalRoot, paths.sessionId)
  for (const key of Object.keys(expected) as (keyof typeof paths)[])
    if (paths[key] !== expected[key]) throw new TypeError('Guard has inconsistent target paths')
  return new Inspection({ paths, role, access, meterSignature })
}

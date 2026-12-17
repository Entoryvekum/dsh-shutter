import type { Worker } from 'node:worker_threads'
import type { StoreRequest, StoreResponse } from '../src/storage/core/command-protocol.js'
import { join } from 'node:path'
import { encodeSessionId } from '../src/storage/core/paths.js'
import { observeLoaderSqlWorkers } from './loader-sql-workers.js'
import { hookInstanceMethod } from './storage/fixtures/real-resource-hooks.mjs'
import type { NativeInstanceHook, NativeMethodHooks } from './storage/fixtures/real-resource-hooks.mjs'
import { ownConstructionWire } from './storage/fixtures/construction-process-ownership.js'

type InstallHook = (worker: Worker, hooks: NativeMethodHooks<Worker, 'postMessage'>) => NativeInstanceHook

type CommitKind = 'complete-summary' | 'complete-decision' | 'accept-resume'
  | 'accept-precheck' | 'accept-local-call-entry'
export interface RuntimeSqlWatch {
  beforeSend?(command: StoreRequest | { readonly kind: 'close' }, worker: Worker): void | Promise<void>
  beforeMessage?(packet: StoreResponse, worker: Worker): void | Promise<void>
}

type CommandGate = {
  readonly kind: CommitKind
  readonly entered: ReturnType<typeof Promise.withResolvers<void>>
  readonly permit: ReturnType<typeof Promise.withResolvers<void>>
  issued: NativeInstanceHook | undefined
}

/** Exact production constructor URL, read-write role and this fixture's real target.
 * Other sessions, RO readers and non-SQL workers are never selected by arrival order. */
function matches(workerArgs: Readonly<ConstructorParameters<typeof Worker>>, root: string, sessionIds: readonly string[]) {
  if (sessionIds.length === 0) return false
  const data: unknown = workerArgs[1]?.workerData
  if (!(workerArgs[0] instanceof URL
    && workerArgs[0].href === new URL('../dist/storage/worker.js', import.meta.url).href
    && data !== null && typeof data === 'object' && 'role' in data && data.role === 'read-write'
    && 'paths' in data && data.paths !== null && typeof data.paths === 'object')) return false
  const paths = data.paths
  return 'sessionId' in paths && typeof paths.sessionId === 'string' && sessionIds.includes(paths.sessionId)
    && 'canonicalRoot' in paths && paths.canonicalRoot === root
    && 'databasePath' in paths && paths.databasePath === join(root, `s${encodeSessionId(paths.sessionId)}.sqlite`)
}

/** Test-only finite resources for explicitly named targets in one actual public root. No Runtime lookup,
 * business facts, shared prototypes, synthetic worker or replacement IO result exists here. */
export class RuntimeSqlWorkerFixture {
  private readonly exits = new Set<Promise<void>>()
  private readonly failures: unknown[] = []
  private readonly scope: ReturnType<typeof observeLoaderSqlWorkers>
  private gate: CommandGate | undefined
  private observer: RuntimeSqlWatch | undefined
  private closing: Promise<void> | undefined

  constructor(root: string, private readonly sessionIds: readonly string[], install: InstallHook = (worker, hooks) =>
    hookInstanceMethod(worker, 'postMessage', hooks)) {
    if (!Array.isArray(sessionIds) || Object.keys(sessionIds).length !== sessionIds.length
      || sessionIds.some(id => typeof id !== 'string' || id.length === 0)
      || new Set(sessionIds).size !== sessionIds.length) throw new TypeError('SQL fixture requires distinct explicit session identities')
    this.sessionIds = Object.freeze([...sessionIds])
    this.scope = observeLoaderSqlWorkers((worker, args) => {
      if (!matches(args, root, this.sessionIds)) return
      const exited = Promise.withResolvers<void>()
      this.exits.add(exited.promise) // Own the actual resource before installing its instance hook.
      let hook: NativeInstanceHook | undefined
      let acquisitionCleanup: Promise<void> | undefined
      // The observer can itself fail before Store construction returns. Register actual
      // exit/retirement first; no instrumentation may orphan an already constructed Worker.
      worker.once('exit', () => {
        void (async () => {
          await acquisitionCleanup
          if (hook !== undefined) await this.retire(hook)
          this.exits.delete(exited.promise)
          exited.resolve()
        })()
      })
      try {
        hook = install(worker, {
          workerMessages: {
            beforeSend: command => {
              // The sole production Reader emitted this typed protocol. The helper has
              // validated/detached its JSON, and never changes the fixed command or packet.
              const observation = this.observer?.beforeSend?.(command as StoreRequest | { kind: 'close' }, worker)
              const gate = this.gate
              if (gate === undefined || gate.issued !== undefined || command.kind !== gate.kind) return observation
              if (hook === undefined) throw new Error('Command arrived before its instance hook was installed')
              gate.issued = hook
              gate.entered.resolve()
              return observation === undefined ? gate.permit.promise
                : Promise.all([observation, gate.permit.promise]).then(() => undefined)
            },
            beforeMessage: packet => this.observer?.beforeMessage?.(packet as StoreResponse, worker),
          },
        })
      } catch (cause: unknown) {
        this.failures.push(cause)
        // No await before attaching the existing wire owner: Node cannot deliver ready/exit
        // between this synchronous installation failure and its actual close subscription.
        acquisitionCleanup = this.closeFailedAcquisition(worker)
        throw cause
      }
    })
  }

  /** Only a failed test observer owns this otherwise unreturned Worker. Normal Store/Owner
   * paths get no extra close. Wire release is not authority to change any ParentOwner proof. */
  private async closeFailedAcquisition(worker: Worker): Promise<void> {
    try {
      const proof = await ownConstructionWire(worker).close()
      for (const cause of proof.errors) if (!this.failures.includes(cause)) this.failures.push(cause)
      if (!proof.released || proof.code !== 0) {
        this.failures.push(new Error('Failed constructor observation did not prove actual SQL Worker release'))
      }
    } catch (cause: unknown) {
      if (!this.failures.includes(cause)) this.failures.push(cause)
    }
  }

  /** The existing sole hook joins deferred sends only. True native exit is separate above. */
  private async retire(hook: NativeInstanceHook): Promise<void> {
    try { await hook.join(); hook.restore() } catch (cause: unknown) { this.failures.push(cause) }
  }

  /** One lexical observation/gate on this exact target's actual protocol. It is not an
   * event bus; the sole resource helper forwards each original send/packet once in FIFO. */
  watch(observer: RuntimeSqlWatch): () => void {
    if (this.sessionIds.length === 0) throw new Error('This fixture has no configured actual session target')
    if (this.observer !== undefined) throw new Error('This fixture already has a SQL observation scope')
    this.observer = observer
    return () => { if (this.observer === observer) this.observer = undefined }
  }

  /** A single finite command reservation. No-entry failure paths release and close it
   * without ever waiting for entered; callers keep the original operation/error authority. */
  pause(kind: CommitKind) {
    if (this.gate !== undefined) throw new Error('This fixture already has a command gate')
    const gate: CommandGate = {
      kind, entered: Promise.withResolvers<void>(), permit: Promise.withResolvers<void>(), issued: undefined,
    }
    this.gate = gate
    return {
      entered: gate.entered.promise,
      release: () => gate.permit.resolve(),
      close: async () => {
        gate.permit.resolve()
        if (this.gate === gate) this.gate = undefined
        await gate.issued?.join()
      },
    }
  }

  /** Start real host close first. Then releasing this test's held send permits already
   * issued SQL to drain; it never invents cancellation, an ACK, or a completed transaction. */
  release(): void { this.gate?.permit.resolve() }

  /** Idempotent transient restoration, after the original host actual/Worker exits. */
  close(): Promise<void> {
    return this.closing ??= this.drain()
  }

  private async drain(): Promise<void> {
    await Promise.all([...this.exits])
    this.scope.restore()
    this.gate = undefined
    this.observer = undefined
    if (this.failures.length === 1) throw this.failures[0]
    if (this.failures.length !== 0) {
      throw new AggregateError(this.failures, 'Actual fixture worker hook cleanup failed', { cause: this.failures[0] })
    }
  }
}

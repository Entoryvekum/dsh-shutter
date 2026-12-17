import { AsyncLocalStorage } from 'node:async_hooks'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { getStorageFaultRetention } from './fault-retention.js'
import type { StorageFaultOutcome, StorageFaultRetention } from './fault-retention.js'
import type { FileResource } from './file-resource.js'
import type { Overview } from '../reads/overview.js'
import type { SummaryTaskPage, SummaryTaskSelection } from '../reads/summary-task-reads.js'
import type { DecisionTaskPage, DecisionTaskSelection } from '../reads/decision-task-reads.js'
import type { CallDetails, CallDetailSelection } from '../reads/call-detail-reads.js'
import type { ArchiveReader } from '../../retrieval/archive-read-types.js'
import { OrderedSession } from './ordered-session.js'
import { sessionPaths } from './paths.js'
import type { ArchiveSelection, ReadArchiveSelection } from '../reads/archive-types.js'
import type {
  BlockPage,
  BlockPageInput,
  BlockSelector,
  CurrentBlock,
} from '../maintenance/block-types.js'
import type {
  HeldTargetGuard,
  SessionIdentity,
  SessionStoreResource,
  TargetGuardHandle,
} from './store-types.js'
import type { StorageRoot } from '../primitives.js'
import type { StoreClosure } from './file-resource.js'

/** A cross-module resource contract, not a persisted format or an ownership grant. */
const OWNER_CONTRACT = Symbol.for('dsh-shutter.storage-owner.contract.10')
const BINDING_CONTRACT = Symbol.for('dsh-shutter.storage-binding.contract.9')
const SERVICE = 'shutterStorageOwner'

declare module '@deepseek-ai/cordis' {
  interface Context {
    shutterStorageOwner: OwnerCoordinator
  }
}

export interface StorageOwnerIdentity {
  readonly agent: Agent
  readonly canonicalRoot: StorageRoot
  readonly persistenceIdentity: symbol
}
export interface StorageOwnerOptions extends StorageOwnerIdentity {
  readonly guard: TargetGuardHandle
}
export type OpenBindingStore<Store extends SessionStoreResource> = (guard: HeldTargetGuard) => Store

/** Current domain reads only. A normal lookup never lends initialization, queue, SQL or release authority. */
export interface SessionRuntimeReaders extends ArchiveReader {
  readOverview(signal?: AbortSignal): Promise<Overview>
  readBlocks(input: BlockPageInput, signal?: AbortSignal): Promise<BlockPage>
  readBlock(input: BlockSelector, signal?: AbortSignal): Promise<CurrentBlock | undefined>
  readArchiveSelection(input: ReadArchiveSelection, signal?: AbortSignal): Promise<ArchiveSelection>
  readSummaryTasks(input: SummaryTaskSelection, signal?: AbortSignal): Promise<SummaryTaskPage>
  readDecisionTasks(input: DecisionTaskSelection, signal?: AbortSignal): Promise<DecisionTaskPage>
  readCallDetails(input: CallDetailSelection, signal?: AbortSignal): Promise<CallDetails>
}

/** Only current resource obligations cross module instances, never old business implementation. */
interface BindingResponsibility {
  readonly contract: symbol
  readonly coordinator: OwnerCoordinator
  readonly token: object
  readonly ready: Promise<SessionIdentity>
  readonly store: SessionStoreResource
  readonly signal: AbortSignal
  readonly readable: boolean
  readonly draining: Promise<StoreClosure> | undefined
  run<T>(issue: (signal: AbortSignal) => Promise<T>): Promise<T>
  borrowSource(): SourcePin
  readRuntime(): SessionRuntimeReaders | undefined
  drain(reason?: unknown): Promise<StoreClosure>
  readonly drainForOwner: (reason: unknown) => Promise<StoreClosure>
}

interface FileWorkResponsibility {
  readonly closed: Promise<StoreClosure>
  requestClose(): void
}

/** Pure service location before a configured root exists. Closing/occupied owners are
 * still real owners; this never turns them into an unmanaged miss or grants release. */
export function findStorageOwnerForAgent(agent: Agent): OwnerCoordinator | undefined {
  const scope = ownerScope(agent)
  const value: unknown = scope.get(SERVICE, false)
  if (value === undefined) return undefined
  if (
    value === null ||
    typeof value !== 'object' ||
    !('contract' in value) ||
    value.contract !== OWNER_CONTRACT ||
    !('assertIdentity' in value) ||
    typeof value.assertIdentity !== 'function'
  ) {
    throw new Error('Shutter storage owner contract mismatch')
  }
  const owner = value as OwnerCoordinator
  const persistence = agent.ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('DSH owner persistence is unavailable')
  owner.assertIdentity({
    agent,
    canonicalRoot: owner.canonicalRoot,
    persistenceIdentity: persistence.identity,
  })
  return owner
}

/** The caller's canonical root/backend are additional exact identity requirements. */
export function findStorageOwner(identity: StorageOwnerIdentity): OwnerCoordinator | undefined {
  const owner = findStorageOwnerForAgent(identity.agent)
  owner?.assertIdentity(identity)
  return owner
}

/**
 * Transfer one held guard to the precise live DSH owner. Provision belongs to agent.ctx's fiber,
 * never to the loading Shutter plugin. Only this scope's own resource drain may release it.
 */
export function installStorageOwner(options: StorageOwnerOptions): OwnerCoordinator {
  const faults = getStorageFaultRetention()
  if (findStorageOwner(options) !== undefined)
    throw new Error('Shutter storage owner already installed')
  const agent = options.agent
  if (
    agent.session.id !== agent.id ||
    agent.ctx.get('sessionPersistence')?.identity !== options.persistenceIdentity
  ) {
    throw new Error('DSH agent, session or persistence identity mismatch')
  }
  options.guard.assertHeld()
  const expected = sessionPaths(options.canonicalRoot, agent.id)
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    if (options.guard.paths[key] !== expected[key])
      throw new Error('Guard target does not match DSH owner')
  }
  const scope = ownerScope(agent)
  scope.fiber.assertActive()
  const owner = new OwnerCoordinator(options, faults)
  scope.provide(SERVICE, owner)
  // This effect drains and releases only Shutter resources. The original SDK closes its
  // own persistence handle after scope exit; that later exit is never a Shutter dependency.
  scope.effect(() => () => owner.drainForScope())
  return owner
}

function ownerScope(agent: Agent) {
  return agent.ctx.isolate(
    SERVICE,
    Symbol.for(JSON.stringify(['dsh-shutter.storage-owner', agent.id])),
  )
}

/** Guard and exact DSH identity survive plugin detach; SQL and business memory never live here. */
class OwnerCoordinator {
  readonly contract = OWNER_CONTRACT
  readonly agent: Agent
  readonly session: Session
  readonly canonicalRoot: StorageRoot
  readonly persistenceIdentity: symbol
  private readonly closure = Promise.withResolvers<StoreClosure>()
  readonly closed = this.closure.promise
  private readonly stopping = new AbortController()
  readonly #guard: TargetGuardHandle
  private binding: BindingResponsibility | undefined
  private files: FileWorkResponsibility | undefined

  /** Transient transfer only. The caller has validated the guard before provisioning this object. */
  constructor(
    options: StorageOwnerOptions,
    private readonly faults: StorageFaultRetention,
  ) {
    this.agent = options.agent
    this.session = options.agent.session
    this.canonicalRoot = options.canonicalRoot
    this.persistenceIdentity = options.persistenceIdentity
    this.#guard = options.guard
    // Preserve the original rejection for explicit observers without an orphan rejection
    // if the actual scope disposer is the only consumer of this responsibility.
    void this.closed.catch(() => {})
  }

  get signal(): AbortSignal {
    return this.stopping.signal
  }

  /** Pure exact public Agent/Session/backend identity validation; no SDK lifecycle token. */
  assertIdentity(identity: StorageOwnerIdentity): void {
    if (
      identity.agent !== this.agent ||
      identity.agent.session !== this.session ||
      identity.canonicalRoot !== this.canonicalRoot ||
      identity.persistenceIdentity !== this.persistenceIdentity ||
      identity.agent.ctx.get('sessionPersistence')?.identity !== this.persistenceIdentity
    ) {
      throw new Error('Shutter storage owner identity mismatch')
    }
  }

  /**
   * Claim the new module's already minted Binding before opening SQL. The factory is synchronous:
   * its returned resource owns actual worker acquisition before anyone may await ready.
   */
  claim<Store extends SessionStoreResource>(
    binding: Binding<Store>,
    open: OpenBindingStore<Store>,
  ): void {
    this.assertOpen()
    if (this.binding !== undefined)
      throw new Error('Shutter binding is occupied or has unproven resources')
    if (this.files !== undefined)
      throw new Error('Shutter files are occupied or have unproven resources')
    if (binding.contract !== BINDING_CONTRACT || binding.coordinator !== this)
      throw new Error('Shutter binding contract mismatch')
    getStorageFaultRetention()
    this.#guard.assertHeld()
    this.binding = binding
    // New module code receives use of the held target, never its final release capability.
    const held: HeldTargetGuard = Object.freeze({
      paths: this.#guard.paths,
      assertHeld: () => this.#guard.assertHeld(),
    })
    binding.open(
      held,
      open,
      () => {
        // This closure belongs only to the claimed token, never to a session-id lookup.
        if (this.binding !== binding || this.binding.token !== binding.token)
          throw new Error('Shutter binding token mismatch')
        this.binding = undefined
      },
      (outcome, errors) => {
        this.faults.retain({
          identity: binding.token,
          paths: this.#guard.paths,
          source: 'binding-drain',
          outcome,
          resources: [this, binding],
          errors,
        })
      },
    )
  }

  /** One transient exclusive file responsibility. Admission and the exact token precede acquisition;
   * neither work success nor rejection permits a successor before the resource's real close proof. */
  runExclusiveFiles<T>(open: (guard: HeldTargetGuard) => FileResource<T>): Promise<T> {
    this.assertOpen()
    if (Object.prototype.toString.call(open) === '[object AsyncFunction]')
      throw new TypeError('Shutter file resource factory must be synchronous')
    if (this.binding !== undefined)
      throw new Error('Shutter binding is occupied or has unproven resources')
    if (this.files !== undefined)
      throw new Error('Shutter files are occupied or have unproven resources')
    getStorageFaultRetention()
    this.#guard.assertHeld()
    const work = new ExclusiveFileWork<T>((closure, resources) => {
      if (closure.release === 'released') {
        try {
          if (this.files !== work) throw new Error('Shutter file token mismatch')
          this.files = undefined
        } catch (cause) {
          // Retirement belongs to the real slot/guard owner. Anchor its failure once,
          // rather than retrying a generic finalizer after the resource already exited.
          closure = Object.freeze({
            release: 'unproven',
            errors: Object.freeze([...closure.errors, cause]),
          })
        }
      }
      if (closure.release === 'unproven')
        this.faults.retain({
          identity: work.token,
          paths: this.#guard.paths,
          source: 'file-operation',
          outcome: 'unproven',
          resources: [this, work, ...resources],
          errors: closure.errors,
        })
      return closure
    })
    this.files = work
    const held: HeldTargetGuard = Object.freeze({
      paths: this.#guard.paths,
      assertHeld: () => this.#guard.assertHeld(),
    })
    work.open(open, held)
    return work.result
  }

  /** Pure lookup. Only a published runtime lends readers, never its Binding or bootstrap capability. */
  readRuntime(): SessionRuntimeReaders | undefined {
    if (this.signal.aborted) return undefined
    this.assertOpen()
    return this.binding?.readRuntime()
  }

  /** Pure barrier reference; callers wait outside the maintenance lane, then recheck before claim. */
  get bindingDrain(): Promise<StoreClosure> | undefined {
    return this.binding?.draining
  }

  /** Pure validation; no durable success or completion is inferred from kernel ownership. */
  assertOpen(): void {
    this.assertIdentity({
      agent: this.agent,
      canonicalRoot: this.canonicalRoot,
      persistenceIdentity: this.persistenceIdentity,
    })
    if (this.signal.aborted) {
      throw new Error('DSH owner is closing', {
        cause: this.signal.reason,
      })
    }
    this.agent.ctx.fiber.assertActive()
  }

  /** Pure exact-token validation; an old Binding can never acquire its successor's resources. */
  assertBinding(binding: BindingResponsibility): void {
    this.assertOpen()
    if (this.binding !== binding || this.binding.token !== binding.token)
      throw new Error('Shutter binding token mismatch')
  }

  /** Actual scope disposal is the transient ownership boundary, not a durable completion.
   * Repeated calls join the identical finalization; plugin detach never invokes this path. */
  async drainForScope(): Promise<void> {
    // Only this method owns the controller. Seal admission before synchronous abort
    // callbacks run; reentrant/parallel callers join closed without issuing another drain.
    // The aborted signal proves issuance only. Actual exit is still proved by closed.
    if (!this.signal.aborted) {
      this.stopping.abort(new Error('DSH agent scope is exiting'))
      void this.finalize().then(this.closure.resolve, this.closure.reject)
    }
    const closure = await this.closed
    if (closure.release === 'unproven' || closure.errors.length !== 0)
      throw new AggregateError(closure.errors, 'Shutter storage scope cleanup failed')
  }

  /** Own real IO/SQL/file exit precedes guard release. SDK handle/network state is neither
   * an exit proof nor a release gate; failure isolation here retains only our responsibility. */
  private async finalize(): Promise<StoreClosure> {
    try {
      const draining = this.binding?.drainForOwner(this.signal.reason)
      const files = this.files?.closed
      this.files?.requestClose()
      const results = await Promise.allSettled([draining, files])
      const rejected = results.filter((result) => result.status === 'rejected')
      if (rejected.length === 1) throw rejected[0]!.reason
      if (rejected.length !== 0)
        throw new AggregateError(
          rejected.map((result) => result.reason),
          'Shutter owner drain failed',
        )
      const closures = results.flatMap((result) =>
        result.status === 'fulfilled' && result.value !== undefined ? [result.value] : [],
      )
      const errors = closures.flatMap((result) => result.errors)
      if (closures.some((result) => result.release === 'unproven')) {
        this.retainFinalization('unproven', errors)
        return Object.freeze({ release: 'unproven', errors: Object.freeze(errors) })
      }
      try {
        await this.#guard.release()
      } catch (cause: unknown) {
        // Failed actual release has no exit proof. Retention precedes exposing the same original cause.
        errors.push(cause)
        this.retainFinalization('unproven', errors)
        return Object.freeze({ release: 'unproven', errors: Object.freeze(errors) })
      }
      return Object.freeze({ release: 'released', errors: Object.freeze(errors) })
    } catch (cause: unknown) {
      // An unexpected own drain/retirement rejection is not a successful resource exit.
      this.retainFinalization('rejected', [cause])
      throw cause
    }
  }

  /** Actual owner identity is the idempotence key. This process handoff never closes any resource. */
  private retainFinalization(outcome: StorageFaultOutcome, errors: readonly unknown[]): void {
    this.faults.retain({
      identity: this,
      paths: this.#guard.paths,
      source: 'owner-finalization',
      outcome,
      resources: [this],
      errors,
    })
  }
}

/** New plugin code mints its own queue/cleanup implementation; the stable owner only grants a slot. */
export function claimStorageBinding<Store extends SessionStoreResource>(
  owner: OwnerCoordinator,
  open: OpenBindingStore<Store>,
): Binding<Store> {
  if (Object.prototype.toString.call(open) === '[object AsyncFunction]') {
    throw new TypeError('Shutter SQL resource factory must be synchronous')
  }
  const binding = new Binding<Store>(owner)
  owner.claim(binding, open)
  return binding
}

/** One plugin generation owns its SQL, issued work, cleanup and source pins, never guard.release. */
class Binding<Store extends SessionStoreResource = SessionStoreResource> {
  readonly contract = BINDING_CONTRACT
  readonly token: object = Object.freeze({})
  readonly ready: Promise<SessionIdentity>
  readonly ordered = new OrderedSession()
  readonly signal: AbortSignal
  readonly drainForOwner: (reason: unknown) => Promise<StoreClosure>
  private drainPromise: Promise<StoreClosure> | undefined
  private readonly cancellation = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly pins = new Set<SourcePin>()
  private readonly readClosures = new Map<
    SessionHandle,
    {
      actual: Promise<void> | undefined
      failure: { readonly cause: unknown } | undefined
    }
  >()
  private readonly cleanups: (() => void | Promise<void>)[] = []
  private runtime: SessionRuntimeReaders | undefined
  private resource: Store | undefined
  private retire: (() => void) | undefined
  private retainFailure:
    ((outcome: StorageFaultOutcome, errors: readonly unknown[]) => void) | undefined
  private readonly opening = Promise.withResolvers<
    { resource: Store } | { cause: unknown; late?: Promise<unknown> }
  >()

  constructor(readonly coordinator: OwnerCoordinator) {
    // Capture before this new queue has an executing action. Real owner shutdown may be
    // signalled synchronously inside an action, but must join it from outside its dependency context.
    this.drainForOwner = AsyncLocalStorage.bind((reason: unknown) => this.drain(reason))
    this.signal = this.cancellation.signal
    this.ready = this.opening.promise.then((result) => {
      if ('cause' in result) throw result.cause
      return result.resource.ready
    })
    // The actual acquisition failure remains on ready; drain also observes its resource owner.
    void this.ready.catch(() => {})
  }

  get store(): Store {
    if (this.resource === undefined) throw new Error('Shutter SQL resource has not been returned')
    return this.resource
  }

  /** Actual acquisition owner is saved in this stack; no async factory can become a valid Binding. */
  open(
    guard: HeldTargetGuard,
    factory: OpenBindingStore<Store>,
    retire: () => void,
    retainFailure: (outcome: StorageFaultOutcome, errors: readonly unknown[]) => void,
  ): void {
    if (this.retire !== undefined) throw new Error('Shutter Binding was already claimed')
    this.retire = retire
    this.retainFailure = retainFailure
    try {
      const resource = factory(guard)
      if (resource !== null && typeof resource === 'object' && 'then' in resource) {
        const cause = new TypeError(
          'Shutter SQL resource factory must return a synchronous resource owner',
        )
        // Invalid async output is never accepted. Its actually issued acquisition still belongs here.
        this.opening.resolve({ cause, late: Promise.resolve(resource) })
        throw cause
      }
      if (resource === null || typeof resource !== 'object')
        throw new TypeError('Missing Shutter SQL resource owner')
      this.resource = resource
      this.opening.resolve({ resource })
      const unexpectedlyClosed = (cause: unknown): void => {
        if (this.draining !== undefined) return
        this.runtime = undefined
        const draining = this.drainForOwner(cause)
        // Notification owns no recovery decision. The original rejecting drain remains on bindingDrain
        // for the caller and outer finalizer; observing it here prevents a second orphan rejection.
        void draining.then(
          () => undefined,
          () => undefined,
        )
      }
      void resource.closed.then((closure) => {
        unexpectedlyClosed(
          new Error('Shutter SQL resource closed before detach', { cause: closure }),
        )
      }, unexpectedlyClosed)
    } catch (cause: unknown) {
      // A throwing factory has not delivered a release proof. Do not infer that it issued no IO.
      this.opening.resolve({ cause })
      void this.drain(cause)
      throw cause
    }
  }

  get readable(): boolean {
    return (
      this.runtime !== undefined && this.draining === undefined && !this.coordinator.signal.aborted
    )
  }
  get draining(): Promise<StoreClosure> | undefined {
    return this.drainPromise
  }

  /**
   * Pure resource readiness/identity check for the initializer holding this exact Binding.
   * Return the actual ready identity without caching it or publishing a business runtime.
   */
  async prepareResources(): Promise<SessionIdentity> {
    this.assertAccepting()
    const identity = await this.ready
    this.assertAccepting()
    if (identity.sessionId !== this.coordinator.session.id)
      throw new Error('SQL and DSH session identity mismatch')
    const expected = sessionPaths(this.coordinator.canonicalRoot, identity.sessionId)
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
      if (this.store.paths[key] !== expected[key])
        throw new Error('SQL resource and DSH owner target mismatch')
    }
    return identity
  }

  /** The initializer's real initialize/recover/source/feed success path installs its actual
   * readers synchronously. This reference is transient permission, never a completion proof. */
  publishRuntime(readers: SessionRuntimeReaders): void {
    this.assertAccepting()
    if (this.runtime !== undefined) {
      if (this.runtime !== readers)
        throw new Error('Shutter Binding already has a different runtime')
      return // The identical actual runtime object is the transient idempotence key.
    }
    this.runtime = readers
  }

  /** Pure exact-claim check used by the initializer and its source feed before public availability. */
  assertCurrent(): void {
    this.assertAccepting()
  }

  /** Pure public permission check; bootstrap availability is deliberately insufficient. */
  assertPublished(): void {
    this.assertAccepting()
    if (this.runtime === undefined) throw new Error('Shutter runtime is not published')
  }

  /** Pure lookup of this generation's actual read port, without initialization authority. */
  readRuntime(): SessionRuntimeReaders | undefined {
    if (!this.readable) return undefined
    this.assertPublished()
    return this.runtime
  }

  /** Transient ownership registration. Stop listeners/tasks at detach; keep each actual cleanup result. */
  addCleanup(cleanup: () => void | Promise<void>): void {
    this.assertAccepting()
    this.cleanups.push(cleanup)
  }

  /** Invoke and register actual IO in one synchronous turn. Caller cancellation is a separate wait. */
  run<T>(issue: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertAccepting()
    return ownIssued(this.pending, () => issue(this.signal))
  }

  /** Public source borrowing requires the actual published runtime, not resource readiness. */
  borrowSource(): SourcePin {
    this.assertPublished()
    return this.createSourcePin()
  }

  /** The initializer already owns the claimed Binding; no forwarding capability or public
   * lookup grants this authority. These reads join the same actual pin/SQL drain. */
  borrowInitializationSource(): SourcePin {
    this.assertAccepting()
    return this.createSourcePin()
  }

  /** Both private bootstrap and public borrowing join the same exact transient pin set. */
  private createSourcePin(): SourcePin {
    const pin: SourcePin = new SourcePin(
      this,
      () => {
        if (!this.pins.delete(pin)) throw new Error('Shutter source pin ownership was lost')
      },
      (handle): Promise<void> => this.closePinnedReadHandle(pin, handle),
    )
    this.pins.add(pin)
    return pin
  }

  /** This is cleanup of the exact Pin's already acquired public read handle. It is legal
   * after business admission stops. Only fulfilled public close proves release; a read
   * rejection or our knowledge of a particular backend never supplies another proof. */
  private closePinnedReadHandle(pin: SourcePin, handle: SessionHandle): Promise<void> {
    if (!this.pins.has(pin)) throw new Error('Public read handle belongs to a returned source pin')
    if (this.readClosures.has(handle))
      throw new Error('Public read handle is already closing under another source pin')
    const obligation = {
      actual: undefined as Promise<void> | undefined,
      failure: undefined as { readonly cause: unknown } | undefined,
    }
    this.readClosures.set(handle, obligation) // Exact resource registration precedes close IO.
    const failed = (cause: unknown): void => {
      obligation.failure = { cause }
      // This exact handle failed once. Its immutable immediate diagnosis is distinct from
      // the Binding token's later complete drain errors (which may also include work A).
      getStorageFaultRetention().retain({
        identity: handle,
        paths: this.store.paths,
        source: 'binding-drain',
        outcome: 'unproven',
        resources: [
          this.coordinator,
          this,
          handle,
          ...(obligation.actual === undefined ? [] : [obligation.actual]),
        ],
        errors: [cause],
      })
      // Use the existing neutral-context resource failure path. Never await this drain
      // from the close which its own borrower must finish before returning the Pin.
      if (this.draining === undefined) {
        this.runtime = undefined
        const draining = this.drainForOwner(cause)
        void draining.then(
          () => undefined,
          () => undefined,
        )
      }
    }
    try {
      const actual = handle.close()
      obligation.actual = actual
      void actual.then(() => {
        this.readClosures.delete(handle)
      }, failed)
      return actual
    } catch (cause) {
      failed(cause)
      return Promise.reject(cause)
    }
  }

  /** Stop admission synchronously; repeat/late callbacks join this generation's actual resource drain. */
  drain(reason: unknown = new Error('Shutter binding detached')): Promise<StoreClosure> {
    if (this.draining !== undefined) return this.draining
    // Reject a self-dependent queue drain before changing this Binding admission.
    this.ordered.assertOutsideExecution()
    const issued = [...this.pending]
    const result = Promise.withResolvers<StoreClosure>()
    this.drainPromise = result.promise
    this.runtime = undefined
    this.cancellation.abort(reason)
    const cleanup = this.cleanups.splice(0).map((dispose) => {
      try {
        return Promise.resolve(dispose())
      } catch (cause: unknown) {
        return Promise.reject(cause)
      }
    })
    // Admission is already stopped. No later callback can register an unowned action or pin.
    void this.finishDrain(cleanup, issued)
      .then((closure) => {
        // Retire only after actual resources have exited; no external callback runs between this and resolve.
        if (closure.release === 'unproven') this.retainDrain('unproven', closure.errors)
        else {
          if (this.retire === undefined) throw new Error('Shutter Binding has no retirement owner')
          this.retire()
        }
        return closure
      })
      .catch((cause) => {
        this.retainDrain('rejected', [cause])
        throw cause
      })
      .then(result.resolve, result.reject)
    return result.promise
  }

  /** Fault handoff must precede this exact drain's unproven result or original rejection. */
  private retainDrain(outcome: StorageFaultOutcome, errors: readonly unknown[]): void {
    if (this.retainFailure === undefined)
      throw new Error('Shutter Binding has no fault responsibility owner')
    this.retainFailure(outcome, errors)
  }

  /** Pure validation of transient admission; already issued work is never abandoned by this check. */
  private assertAccepting(): void {
    this.coordinator.assertBinding(this)
    if (this.draining !== undefined) throw new Error('Shutter binding is draining')
  }

  private async finishDrain(
    cleanup: Promise<void>[],
    issued: Promise<unknown>[],
  ): Promise<StoreClosure> {
    const cleaned = await Promise.allSettled(cleanup)
    const errors = cleaned
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason)
    // Pins are returned by their borrower only after its material is fixed, independently of any child factory.
    await Promise.all([...this.pins].map((pin) => pin.released))
    const operations = await Promise.allSettled(issued)
    // These are the exact still-issued operation failures, distinct from disposer/SQL diagnostics.
    // Earlier completed operations belong to their direct caller; no history-length error cache exists.
    errors.push(
      ...operations.filter((result) => result.status === 'rejected').map((result) => result.reason),
    )
    // Each Pin joined its actual lexical close before returning. Keep the original
    // close Promises/errors and exact failed handles; SQL release cannot override them.
    const reads = [...this.readClosures.values()]
    await Promise.allSettled(
      reads.flatMap((read) => (read.actual === undefined ? [] : [read.actual])),
    )
    const sourcesReleased = this.readClosures.size === 0
    for (const read of reads) if (read.failure !== undefined) errors.push(read.failure.cause)
    // Already registered execution owners may still reserve their genuine terminal sources after
    // cancellation. Only their actual exits (including those accepts) permit the final queue seal.
    errors.push(...(await this.ordered.close()))
    const acquisition = await this.opening.promise
    if ('cause' in acquisition) {
      errors.push(acquisition.cause)
      if (acquisition.late !== undefined) {
        // This is failure cleanup, not support for an asynchronous resource factory.
        const late = await acquisition.late.then(
          (resource) => ({ resource }),
          (cause) => ({ cause }),
        )
        if ('cause' in late) errors.push(late.cause)
        else if (
          late.resource !== null &&
          typeof late.resource === 'object' &&
          'close' in late.resource &&
          typeof late.resource.close === 'function'
        ) {
          const closure: StoreClosure = await late.resource.close()
          errors.push(...closure.errors)
          return Object.freeze({
            release: sourcesReleased ? closure.release : 'unproven',
            errors: Object.freeze([...new Set(errors)]),
          })
        }
      }
      return Object.freeze({ release: 'unproven', errors: Object.freeze([...new Set(errors)]) })
    }
    const closure = await acquisition.resource.close()
    errors.push(...closure.errors)
    return Object.freeze({
      release: sourcesReleased ? closure.release : 'unproven',
      errors: Object.freeze([...new Set(errors)]),
    })
  }
}

/** A source read keeps this Binding's SQL generation until both borrower and actual reads are done. */
class SourcePin {
  readonly released: Promise<void>
  private readonly returned = Promise.withResolvers<void>()
  private readonly pending = new Set<Promise<unknown>>()
  private releasing: Promise<void> | undefined
  private readonly readClosures = new WeakMap<SessionHandle, Promise<void>>()

  constructor(
    private readonly binding: BindingResponsibility,
    private readonly retire: () => void,
    private readonly closeHandle: (handle: SessionHandle) => Promise<void>,
  ) {
    this.released = this.returned.promise
  }

  /** Actual source IO remains owned even if a waiter stops or release is requested before it exits. */
  run<T>(issue: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.releasing !== undefined) throw new Error('Shutter source pin is returning')
    return ownIssued(this.pending, () => this.binding.run(issue))
  }

  /** Same-handle repetition joins this borrower's original close, with weak identity and
   * no released-resource history. Register before calling it, including reentrant teardown. */
  closeReadHandle(handle: SessionHandle): Promise<void> {
    const prior = this.readClosures.get(handle)
    if (prior !== undefined) return prior
    const execution = Promise.withResolvers<void>()
    this.readClosures.set(handle, execution.promise)
    this.pending.add(execution.promise)
    void execution.promise.then(
      () => this.pending.delete(execution.promise),
      () => this.pending.delete(execution.promise),
    )
    try {
      execution.resolve(this.closeHandle(handle))
    } catch (cause) {
      execution.reject(cause)
    }
    return execution.promise
  }

  /** The exact borrowed pin retires once; cancellation never shortcuts its real outstanding IO. */
  release(): Promise<void> {
    if (this.releasing !== undefined) return this.releasing
    this.releasing = Promise.allSettled([...this.pending]).then(() => {
      this.retire()
      this.returned.resolve()
    })
    return this.releasing
  }
}

export type { OwnerCoordinator, Binding, SourcePin }

type FileFailure = { readonly cause: unknown }
type FileOutcome<T> = { readonly value: T } | FileFailure
function fileOutcome<T>(promise: Promise<T>): Promise<FileOutcome<T>> {
  return promise.then(
    (value) => ({ value }),
    (cause) => ({ cause }),
  )
}

/** Pure resource-proof validation. Malformed closure data is an invariant failure, never released. */
function fileClosure(value: StoreClosure): StoreClosure {
  if (
    value === null ||
    typeof value !== 'object' ||
    !['released', 'unproven'].includes(value.release) ||
    !Array.isArray(value.errors)
  )
    throw new TypeError('Invalid Shutter file closure proof')
  return value
}

/** One exact file token joins known work and one real closed proof. Invalid factories/getters
 * use the same close-before-wait path, retain their actual objects, and can never become success. */
class ExclusiveFileWork<T> {
  readonly token = Object.freeze({})
  private readonly returned = Promise.withResolvers<T>()
  readonly result = this.returned.promise
  private readonly exited = Promise.withResolvers<StoreClosure>()
  readonly closed = this.exited.promise
  private closeRequested = false
  private closeMethod: (() => Promise<StoreClosure>) | undefined
  private closePromise: Promise<StoreClosure> | undefined
  private closing: Promise<FileOutcome<StoreClosure>> | undefined
  private releasePromise: Promise<StoreClosure> | undefined
  private releaseProof: Promise<FileOutcome<StoreClosure>> | undefined

  constructor(
    private readonly finish: (closure: StoreClosure, resources: readonly unknown[]) => StoreClosure,
  ) {
    void this.result.then(undefined, () => undefined)
    void this.closed.then(undefined, () => undefined)
  }

  /** Transfer actual acquisition responsibility before any await, including invalid late output. */
  open(factory: (guard: HeldTargetGuard) => FileResource<T>, guard: HeldTargetGuard): void {
    void this.run(factory, guard)
  }

  /** Idempotence follows the exact resource's single issued close, not a stage or a result value. */
  requestClose(): void {
    this.closeRequested = true
    if (this.closeMethod === undefined || this.closing !== undefined) return
    try {
      this.closePromise = this.closeMethod()
      if (typeof this.closePromise?.then !== 'function')
        throw new TypeError('Missing Shutter file close promise')
      this.closing =
        this.closePromise === this.releasePromise
          ? this.releaseProof!
          : fileOutcome(this.closePromise)
    } catch (cause) {
      this.closing = Promise.resolve({ cause })
    }
  }

  private async run(
    factory: (guard: HeldTargetGuard) => FileResource<T>,
    guard: HeldTargetGuard,
  ): Promise<void> {
    const resources: unknown[] = [factory]
    const invalid: unknown[] = []
    let factoryFailure: FileFailure | undefined
    let work: Promise<FileOutcome<T>> | undefined
    try {
      let resource = factory(guard)
      if (resource !== null && typeof resource === 'object' && 'then' in resource) {
        factoryFailure = {
          cause: new TypeError(
            'Shutter file resource factory must return a synchronous resource owner',
          ),
        }
        invalid.push(factoryFailure.cause)
        resources.push(resource)
        // Invalid async output still owns a real acquisition. Join its late owner solely for cleanup.
        resource = await resource
      }
      resources.push(resource)
      if (resource === null || typeof resource !== 'object')
        throw new TypeError('Missing Shutter file resource owner')
      work = this.readObligations(resource, resources, invalid)
    } catch (cause) {
      invalid.push(cause)
    }

    // Broken shape/late acquisition may need close to stop work before it can exit. No error
    // permits abandoning known work, and retaining a fault never replaces joining actual IO.
    if (invalid.length !== 0 || this.closeRequested) this.requestClose()
    const outcome = await work
    this.requestClose()
    const [cleanup, released] = await Promise.all([this.closing, this.releaseProof])
    const primary =
      factoryFailure ?? (outcome !== undefined && 'cause' in outcome ? outcome : undefined)
    const closure = this.combineClosure(primary, outcome, invalid, cleanup, released)
    this.settle(outcome, primary, closure, resources)
  }

  /** Synchronously adopt each independent getter's actual obligation. A broken getter
   * cannot hide another; this transient handover never adds an acquisition await. */
  private readObligations(
    resource: FileResource<T>,
    resources: unknown[],
    invalid: unknown[],
  ): Promise<FileOutcome<T>> | undefined {
    let work: Promise<FileOutcome<T>> | undefined
    try {
      const result = resource.result
      if (typeof result?.then !== 'function')
        throw new TypeError('Missing Shutter file work promise')
      resources.push(result)
      work = fileOutcome(result)
    } catch (cause) {
      invalid.push(cause)
    }
    try {
      const close = resource.close
      if (typeof close !== 'function') throw new TypeError('Missing Shutter file close method')
      this.closeMethod = () => Reflect.apply(close, resource, []) as Promise<StoreClosure>
    } catch (cause) {
      invalid.push(cause)
    }
    try {
      this.releasePromise = resource.closed
      if (typeof this.releasePromise?.then !== 'function')
        throw new TypeError('Missing Shutter file exit promise')
      this.releaseProof = fileOutcome(this.releasePromise)
    } catch (cause) {
      invalid.push(cause)
    }
    return work
  }

  /** Pure merge after every known IO/proof has settled. Promise identity and ordered
   * Object.is deduplication preserve the original source of release and each diagnostic. */
  private combineClosure(
    primary: FileFailure | undefined,
    outcome: FileOutcome<T> | undefined,
    invalid: readonly unknown[],
    cleanup: FileOutcome<StoreClosure> | undefined,
    released: FileOutcome<StoreClosure> | undefined,
  ): StoreClosure {
    const errors: unknown[] = []
    const add = (cause: unknown): void => {
      if (!errors.some((value) => Object.is(value, cause))) errors.push(cause)
    }
    if (primary !== undefined) add(primary.cause)
    if (outcome !== undefined && 'cause' in outcome) add(outcome.cause)
    for (const cause of invalid) add(cause)
    let proof: StoreClosure | undefined
    // Normally both references are this exact single proof. A different returned Promise is
    // an internal violation regardless of equal values; its known actual work was joined above.
    const differentClose =
      this.closePromise !== this.releasePromise &&
      this.closePromise !== undefined &&
      this.releasePromise !== undefined
    for (const result of this.closing === this.releaseProof ? [released] : [cleanup, released]) {
      if (result === undefined) continue
      if ('cause' in result) add(result.cause)
      else {
        try {
          const closure = fileClosure(result.value)
          for (const cause of closure.errors) add(cause)
          if (result === released) proof = closure
        } catch (cause) {
          add(cause)
        }
      }
    }
    if (differentClose) add(new Error('Shutter file close must return its closed promise'))
    return Object.freeze({
      release:
        invalid.length === 0 &&
        this.closePromise === this.releasePromise &&
        proof?.release === 'released'
          ? 'released'
          : 'unproven',
      errors: Object.freeze([...errors]),
    })
  }

  /** Settle this exact file token once, after its real close proof and retirement.
   * A retirement failure rejects closed separately, without replacing a primary work error. */
  private settle(
    outcome: FileOutcome<T> | undefined,
    primary: FileFailure | undefined,
    closure: StoreClosure,
    resources: readonly unknown[],
  ): void {
    try {
      closure = this.finish(closure, resources)
    } catch (retention) {
      this.exited.reject(retention)
      this.returned.reject(primary === undefined ? retention : primary.cause)
      return
    }
    this.exited.resolve(closure)
    if (primary !== undefined) this.returned.reject(primary.cause)
    else if (closure.errors.length === 1) this.returned.reject(closure.errors[0])
    else if (closure.release === 'unproven' || closure.errors.length !== 0)
      this.returned.reject(
        new AggregateError(closure.errors, 'Shutter file resource cleanup failed'),
      )
    else if (outcome !== undefined && 'value' in outcome) this.returned.resolve(outcome.value)
    else this.returned.reject(new Error('Shutter file resource has no work result'))
  }
}

/** Reserve transient responsibility before an issued operation can synchronously trigger detach/release. */
function ownIssued<T>(pending: Set<Promise<unknown>>, issue: () => Promise<T>): Promise<T> {
  const execution = Promise.withResolvers<T>()
  pending.add(execution.promise)
  void execution.promise.then(
    () => pending.delete(execution.promise),
    () => pending.delete(execution.promise),
  )
  try {
    void issue().then(execution.resolve, execution.reject)
  } catch (cause: unknown) {
    execution.reject(cause)
  }
  return execution.promise
}

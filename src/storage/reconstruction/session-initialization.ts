import type { SubagentSeed } from '../../runtime/subagent-fork.js'
import type { SessionInitializationRead } from './session-initialization-types.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'

import type {
  SessionHandle,
  SessionHandleReadResult,
  SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import { isAbsolute } from 'node:path'
import { lstat } from 'node:fs/promises'
import {
  canAwaitFirstInput,
  isAdmissionInput,
  probeSessionEventTags,
} from '../../runtime/session-admission.js'
import { mergePrefix } from '../../source/session-source-intake.js'
import type { SessionSourceEntry } from '../../source/session-source-intake.js'
import { prepareInitialization } from './initialize.js'
import {
  findStorageOwnerForAgent,
  installStorageOwner,
  claimStorageBinding,
} from '../core/owner.js'
import type { Binding, OwnerCoordinator, StorageOwnerIdentity } from '../core/owner.js'
import { SessionStore } from '../session-store.js'
import { classifySessionFiles } from '../core/files.js'
import type { SessionFileClassification, SessionFileSource } from '../core/files.js'
import { readStorageRoot, materializeStorageRoot, sessionPaths } from '../core/paths.js'
import { tryAcquireTargetGuard } from '../core/target-guard.js'
import { recoverOwnedSessionTarget } from './session-target-recovery.js'
import type { RawCut } from '../primitives.js'
import type {
  InitialRoute,
  TargetGuardHandle,
  StoreCommit,
  SessionPaths,
} from '../core/store-types.js'
import type { FileResource } from '../core/file-resource.js'
import { canonicalJson } from '../core/canonical-json.js'
import { detachReconstructionPrefix } from './reconstruction-collector.js'
import { getStorageFaultRetention } from '../core/fault-retention.js'
import type { StorageFaultRetention } from '../core/fault-retention.js'
import { rawCut } from '../primitives.js'
import type { StoreClosure } from '../core/file-resource.js'

/** The adopting operation rechecks the exact source, rather than consulting a later live
 * session by id. No creationSettled/closed wait is introduced into the creator's own scope. */
function assertCurrent(
  agent: Agent,
  session: Session,
  persistence: SessionPersistence,
  signal?: AbortSignal,
): void {
  signal?.throwIfAborted()
  if (
    agent.session !== session ||
    agent.session.id !== agent.id ||
    agent.ctx.get('sessionPersistence')?.identity !== persistence.identity
  )
    throw new Error('Session initialization source identity changed')
  agent.ctx.fiber.assertActive()
}

/** Only this finite public read/close is registered in the actual agent scope. The Runtime
 * owns its synchronous tail and later Binding separately; there is no forwarding owner. */
class InitializationRead implements FileResource<SessionInitializationRead> {
  readonly result: Promise<SessionInitializationRead>
  readonly closed: Promise<StoreClosure>
  private readonly returned = Promise.withResolvers<SessionInitializationRead>()
  private readonly exited = Promise.withResolvers<StoreClosure>()
  private readonly stopping = new AbortController()

  constructor(
    agent: Agent,
    persistence: SessionPersistence,
    faults: StorageFaultRetention,
    signal: AbortSignal | undefined,
  ) {
    this.result = this.returned.promise
    this.closed = this.exited.promise
    void this.result.catch(() => undefined)
    const session = agent.session
    const cancellation = AbortSignal.any([
      this.stopping.signal,
      ...(signal === undefined ? [] : [signal]),
    ])
    const detach = agent.ctx.effect(() => async () => {
      await this.close()
    })
    void this.read(agent, session, persistence, faults, cancellation, detach)
  }

  /** Idempotent transient admission stop. Necessary close remains in the original task;
   * this Promise is the actual exit, never an aborted caller waiter. */
  close(): Promise<StoreClosure> {
    this.stopping.abort(new DOMException('Session initialization read is closing', 'AbortError'))
    return this.closed
  }

  private async read(
    agent: Agent,
    session: Session,
    persistence: SessionPersistence,
    faults: StorageFaultRetention,
    signal: AbortSignal,
    detach: () => void | Promise<void>,
  ): Promise<void> {
    let handle: SessionHandle | undefined
    let reading: Promise<SessionHandleReadResult> | undefined
    let closing: Promise<void> | undefined
    let value: SessionInitializationRead | undefined
    let failure: { cause: unknown } | undefined
    const cleanup: unknown[] = []
    try {
      assertCurrent(agent, session, persistence, signal)
      // This actual DSH checkpoint alone materializes an empty log/constructor marker.
      // It does not create any Shutter root, guard or database.
      await agent.ctx.sessions.flush(agent.session)
      assertCurrent(agent, session, persistence, signal)
      handle = await persistence.open(agent.id, 'read')
      assertCurrent(agent, session, persistence, signal)
      const { sessionHeader, inheritedEventCount } = captureInitializationHandleMetadata(
        handle,
        agent,
      )
      reading = handle.read(0)
      const result = await reading
      assertCurrent(agent, session, persistence, signal)
      const events = detachReconstructionPrefix(result, rawCut(result.events.length))
      if (inheritedEventCount > events.length)
        throw new Error('Session initialization read lost the inherited prefix')
      value = {
        read: { eventState: 'detached', events },
        sessionHeader,
        inheritedEventCount,
        agent,
        session,
        persistenceIdentity: persistence.identity,
      }
    } catch (cause) {
      failure = { cause }
    } finally {
      if (handle !== undefined) {
        try {
          closing = handle.close()
          await closing
        } catch (cause) {
          cleanup.push(cause)
          failure ??= { cause }
        }
      }
    }
    if (failure === undefined) {
      try {
        assertCurrent(agent, session, persistence, signal)
      } catch (cause) {
        failure = { cause }
      }
    }
    const released = cleanup.length === 0
    if (!released) {
      // The public contract provides no separate close proof. Before exposing A/B,
      // retain the exact handle and issued Promises without inventing canonical paths.
      faults.retain({
        identity: handle!,
        source: 'session-read',
        outcome: 'unproven',
        sessionId: agent.id,
        agent,
        persistenceIdentity: persistence.identity,
        resources: [this, handle, reading, closing],
        errors: [
          ...(failure === undefined ? [] : [failure.cause]),
          ...cleanup.filter((cause) => !Object.is(cause, failure?.cause)),
        ],
      })
    }
    this.exited.resolve(
      Object.freeze({
        release: released ? 'released' : 'unproven',
        errors: Object.freeze(cleanup),
      }),
    )
    try {
      await detach()
    } catch (cause) {
      // Removing our finite scope registration is not a second close or exit proof;
      // an independent scope error cannot replace an already observed work A.
      failure =
        failure === undefined
          ? { cause }
          : {
              cause: new AggregateError(
                [failure.cause, cause],
                'Session read scope removal failed',
                { cause: failure.cause },
              ),
            }
    }
    if (failure === undefined) this.returned.resolve(value!)
    else this.returned.reject(failure.cause)
  }
}

/** Pure synchronous metadata fixation from this actual read handle; actual IO/close stays in read(). */
function captureInitializationHandleMetadata(
  handle: SessionHandle,
  agent: Agent,
): Pick<SessionInitializationRead, 'sessionHeader' | 'inheritedEventCount'> {
  const sessionHeader = structuredClone(handle.header)
  const inheritedEventCount = handle.inheritedEventCount
  if (
    handle.id !== agent.id ||
    handle.access !== 'read' ||
    sessionHeader.id !== agent.id ||
    canonicalJson({ ...sessionHeader, delegationDepth: sessionHeader.delegationDepth ?? 0 }) !==
      canonicalJson({
        ...agent.session.header,
        delegationDepth: agent.session.header.delegationDepth ?? 0,
      }) ||
    !Number.isSafeInteger(inheritedEventCount) ||
    inheritedEventCount < 0 ||
    inheritedEventCount !== agent.session.inheritedEventCount
  )
    throw new Error('Session initialization public metadata or lineage mismatch')
  return { sessionHeader, inheritedEventCount }
}

/** The initializer installs its synchronous feed before calling this factory. Pure entry
 * checks and fault-contract validation precede IO; only a genuinely acquired handle whose
 * close is unproven enters the process anchor. Ordinary ingress/open/read errors do not. */
export function openSessionInitializationRead(
  agent: Agent,
  signal?: AbortSignal,
): FileResource<SessionInitializationRead> {
  const persistence = agent.ctx.get('sessionPersistence')
  const session = agent.session
  const faults = getStorageFaultRetention()
  if (persistence === undefined) throw new Error('Session initialization persistence unavailable')
  assertCurrent(agent, session, persistence, signal)
  if (
    faults.read({
      source: 'session-read',
      sessionId: agent.id,
      agent,
      persistenceIdentity: persistence.identity,
    }).length !== 0
  ) {
    throw new Error('This Session public read has an unproven close')
  }
  return new InitializationRead(agent, persistence, faults, signal)
}

type InitializationInput = Parameters<typeof initializeSessionStorage>[1]
export interface InitializedStorage {
  readonly binding: Binding<SessionStore>
  readonly acceptedRawEnd: RawCut
  readonly unchangedSource: SessionFileSource | null
}

type InitializationResult = InitializedStorage | 'previous-schema' | undefined
type InitializationContext = Readonly<ReturnType<typeof prepareInitializationContext>>

/** Only the original operation's two real resources. Owner transfer clears guard once;
 * a Binding remains the exact claim this invocation must drain if it cannot deliver. */
interface InitializationOwnership {
  guard: TargetGuardHandle | undefined
  binding: Binding<SessionStore> | undefined
}

/** Same synchronous ingress/owner lookup before scope registration and any root/SQL IO.
 * The events field is the one original same-B merged prefix, never another body snapshot. */
function prepareInitializationContext(
  agent: Agent,
  input: InitializationInput,
  read: SessionInitializationRead,
  entry: SessionSourceEntry,
  signal?: AbortSignal,
  seed?: SubagentSeed,
) {
  const persistence = agent.ctx.get('sessionPersistence')
  const session = agent.session
  const faults = getStorageFaultRetention()
  if (
    persistence === undefined ||
    read.agent !== agent ||
    read.session !== session ||
    read.persistenceIdentity !== persistence.identity ||
    entry.read !== read.read
  )
    throw new Error('Initialization requires its same actual Agent/Session read')
  if (
    typeof input.storageRoot !== 'string' ||
    !isAbsolute(input.storageRoot) ||
    input.storageRoot.includes('\0') ||
    !input.storageRoot.isWellFormed() ||
    typeof input.meterSignature !== 'string' ||
    input.meterSignature.length === 0 ||
    Object.keys(input).sort().join(',') !==
      'freshRoutes,meterSignature,onCommitted,registrationRawEnd,storageRoot' ||
    typeof input.onCommitted !== 'function'
  )
    throw new TypeError('Invalid Session initialization input')
  const registration = rawCut(input.registrationRawEnd)
  const entryRawEnd = rawCut(entry.rawEnd)
  const events = mergePrefix(entry.read, entry.tail, entryRawEnd)
  const probe = probeSessionEventTags(events)
  if (registration > entry.rawEnd)
    throw new TypeError('Session registration is after the fixed entry prefix')
  const fresh =
    input.freshRoutes === null
      ? null
      : prepareInitialization({ routes: input.freshRoutes, rawEvents: events })
  if (
    fresh !== null &&
    (probe.hasShutterEvidence ||
      !canAwaitFirstInput(events, registration, seed?.kind === 'fresh' ? seed.inherited : 0) ||
      !events.some((event) => event.seq >= registration && isAdmissionInput(event)))
  )
    throw new Error('Fresh enrollment requires the actual first input of an eligible empty Session')
  const knownOwner = findStorageOwnerForAgent(agent)
  const options = {
    storageRoot: input.storageRoot,
    meterSignature: input.meterSignature,
    onCommitted: input.onCommitted,
  }
  const stopping = new AbortController()
  const cancellation = AbortSignal.any([stopping.signal, ...(signal === undefined ? [] : [signal])])
  assertCurrent(agent, session, persistence, cancellation)
  if (
    faults.read({
      source: 'session-read',
      sessionId: agent.id,
      agent,
      persistenceIdentity: persistence.identity,
    }).length !== 0
  )
    throw new Error('This Session public read has an unproven close')
  const current = () => assertCurrent(agent, session, persistence, cancellation)
  return {
    agent,
    read,
    persistence,
    faults,
    events,
    probe,
    fresh,
    knownOwner,
    seed,
    options,
    stopping,
    cancellation,
    entryRawEnd,
    current,
  }
}

/** The caller's actual first-input enrollment or existing-target attachment. This finite
 * operation owns its pre-Owner guard; after transfer only the real Owner can release it.
 * Enrollment's one SQL transaction, not these return values, is the durable ownership fact. */
export function initializeSessionStorage(
  agent: Agent,
  input: {
    readonly storageRoot: string
    readonly meterSignature: string
    readonly registrationRawEnd: RawCut
    readonly freshRoutes: readonly InitialRoute[] | null
    readonly onCommitted: (change: StoreCommit) => void
  },
  read: SessionInitializationRead,
  entry: SessionSourceEntry,
  signal?: AbortSignal,
  seed?: SubagentSeed,
): Promise<InitializationResult> {
  const context = prepareInitializationContext(agent, input, read, entry, signal, seed)
  let actual: Promise<InitializationResult>
  // Scope exit joins only the internal resource body. The outer Promise separately
  // observes unregister errors; neither waits for SDK.closed or future publication.
  const detach = agent.ctx.effect(() => async () => {
    context.stopping.abort(
      new DOMException('Session initialization scope is closing', 'AbortError'),
    )
    await actual.then(
      () => undefined,
      () => undefined,
    )
  })
  actual = runInitialization(context)
  return settleInitializationScope(actual, detach)
}

/** Inner actual includes every issued source/SQL/guard cleanup. Outer scope removal is
 * deliberately outside it, so a disposer cannot wait for its own unregister Promise. */
async function runInitialization(context: InitializationContext): Promise<InitializationResult> {
  const ownership: InitializationOwnership = { guard: undefined, binding: undefined }
  let failure: { cause: unknown } | undefined
  let value: InitializationResult
  try {
    value = await initializeStorageValue(context, ownership)
  } catch (cause) {
    failure = { cause }
  } finally {
    failure = await closeInitializationOwnership(ownership, failure)
    if (failure !== undefined) throw failure.cause
  }
  return value
}

/** Actual root lookup/materialization and Owner selection. Existing ownership is reused
 * before any new guard acquisition; a new Binding never escapes before resources prepare. */
async function initializeStorageValue(
  context: InitializationContext,
  ownership: InitializationOwnership,
): Promise<InitializationResult> {
  const { agent, persistence, options, knownOwner, probe, fresh, current } = context
  let root = await readStorageRoot(options.storageRoot)
  current()
  if (root === undefined) {
    if (knownOwner !== undefined)
      throw new Error('Existing Session Owner management root is missing or changed')
    if (probe.hasShutterEvidence) throw new Error('Managed Session has no existing management root')
    if (fresh === null) return
    root = await materializeStorageRoot(options.storageRoot)
    current()
  }
  const identity = { agent, canonicalRoot: root, persistenceIdentity: persistence.identity }
  knownOwner?.assertIdentity(identity)
  if (knownOwner === undefined) return createInitializationOwner(context, ownership, identity)
  return recoverInitializationBinding(context, ownership, knownOwner)
}

/** Same-D file recovery fully exits before the one SQL claim. This function begins
 * synchronously after Owner adoption, not after an extra owner-return Promise turn. */
async function recoverInitializationBinding(
  context: InitializationContext,
  ownership: InitializationOwnership,
  owner: OwnerCoordinator,
): Promise<InitializationResult> {
  const { options, read, cancellation, current } = context
  // Existing ownership consumes this exact checkpointed D, then leaves the file lane before claim.
  owner.assertOpen()
  const recovered = await recoverOwnedSessionTarget(
    owner,
    { meterSignature: options.meterSignature, material: read },
    cancellation,
    context.seed?.kind === 'fork' ? context.seed.collect : undefined,
  )
  current()
  ownership.binding = claimStorageBinding(owner, (held) =>
    SessionStore.open({
      guard: held,
      meterSignature: options.meterSignature,
      onCommitted: options.onCommitted,
    }),
  )
  await ownership.binding.prepareResources()
  current()
  return {
    binding: ownership.binding,
    acceptedRawEnd: recovered.acceptedRawEnd,
    unchangedSource: recovered.unchangedSource,
  }
}

/** No existing guard never authorizes creation. Only actual ENOENT is an absent file;
 * permission, format and alien entries preserve their original errors. */
async function assertUnmanagedFilesAbsent(
  context: InitializationContext,
  paths: SessionPaths,
): Promise<void> {
  const { probe, current } = context
  // No existing guard never authorizes creation through the ordinary path.
  // An entry in either role is a promised/alien source, not an unmanaged miss.
  const files = [paths.databasePath, paths.recoveryPath].flatMap((path) => [
    path,
    path + '-journal',
    path + '-wal',
    path + '-shm',
  ])
  for (const path of files) {
    try {
      await lstat(path)
    } catch (cause) {
      if (
        cause !== null &&
        typeof cause === 'object' &&
        'code' in cause &&
        cause.code === 'ENOENT'
      ) {
        current()
        continue
      }
      throw cause
    }
    throw new Error('Session management files exist without their existing guard')
  }
  if (probe.hasShutterEvidence && context.seed?.kind !== 'fork')
    throw new Error('Managed Session has no existing target guard')
}

/** One real classification resource is closed once. Only its unproven conclusion or
 * unknown acquisition retains the actual guard; a factory function is never retained. */
async function classifyInitializationTarget(
  context: InitializationContext,
  ownership: InitializationOwnership,
  paths: SessionPaths,
): Promise<SessionFileClassification> {
  const { options, faults } = context
  let classification: ReturnType<typeof classifySessionFiles>
  try {
    classification = classifySessionFiles({
      guard: ownership.guard!,
      meterSignature: options.meterSignature,
      access: 'recover-in-place',
    })
  } catch (cause) {
    // Only the acquired guard is known when no resource was delivered. Do not
    // claim that retaining a factory function proves an undisclosed worker exited.
    faults.retain({
      identity: ownership.guard!,
      paths,
      source: 'file-operation',
      outcome: 'unproven',
      resources: [ownership.guard],
      errors: [cause],
    })
    ownership.guard = undefined
    throw cause
  }
  let classified: SessionFileClassification | undefined
  let work: { cause: unknown } | undefined
  try {
    classified = await classification.result
  } catch (cause) {
    work = { cause }
  }
  let closure: StoreClosure
  try {
    closure = await classification.close()
  } catch (cause) {
    closure = { release: 'unproven', errors: [cause] }
  }
  const errors = [
    ...(work === undefined ? [] : [work.cause]),
    ...closure.errors.filter((cause) => work === undefined || !Object.is(cause, work.cause)),
  ]
  if (closure.release === 'unproven') {
    faults.retain({
      identity: classification,
      paths,
      source: 'file-operation',
      outcome: 'unproven',
      resources: [ownership.guard, classification],
      errors,
    })
    ownership.guard = undefined
  }
  if (errors.length !== 0)
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, 'Session classification failed', { cause: errors[0] })
  if (closure.release !== 'released')
    throw new Error('Session classification release was not proven')
  return classified!
}

/** A real Owner takes guard responsibility once. Only a genuine first enrollment
 * claims initialized SQL here; an existing complete target goes through same-D recovery. */
async function createInitializationOwner(
  context: InitializationContext,
  ownership: InitializationOwnership,
  identity: StorageOwnerIdentity,
): Promise<InitializationResult> {
  const { agent, options, fresh, probe, events, current, entryRawEnd } = context
  const paths = sessionPaths(identity.canonicalRoot, agent.id)
  const fork = context.seed?.kind === 'fork'
  ownership.guard = await tryAcquireTargetGuard(paths, fresh === null)
  current()
  if (ownership.guard === undefined) {
    await assertUnmanagedFilesAbsent(context, paths)
    if (!fork) return
    ownership.guard = await tryAcquireTargetGuard(paths, false)
    current()
    if (!ownership.guard) throw new Error('Missing subagent target guard')
  }
  const heldGuard = ownership.guard
  const classified = await classifyInitializationTarget(context, ownership, paths)
  current()
  if (classified.kind === 'previous-schema') {
    // Only a reopen may proceed without management. Leave the guard with the
    // initialization scope for release, never transfer it to an Owner or a writer.
    if (fresh !== null || !probe.hasShutterEvidence)
      throw new Error('Previous database has no matching managed history')
    return 'previous-schema'
  }
  if (classified.kind !== 'target' && fresh === null && !fork) {
    if (probe.hasShutterEvidence) throw new Error('Managed Session has no initialized target')
    return
  }
  const owner = installStorageOwner({ ...identity, guard: heldGuard })
  ownership.guard = undefined // One-way actual guard transfer; creator has no later release authority.
  if (classified.kind !== 'target' && !fork) {
    ownership.binding = claimStorageBinding(owner, (held) =>
      SessionStore.initialize(
        { guard: held, meterSignature: options.meterSignature, onCommitted: options.onCommitted },
        { routes: fresh!.routes, rawEvents: events },
      ),
    )
    await ownership.binding.prepareResources()
    current()
    return { binding: ownership.binding, acceptedRawEnd: entryRawEnd, unchangedSource: null }
  }
  return recoverInitializationBinding(context, ownership, owner)
}

/** Drain only this invocation's failed claim and release only a still-untransferred guard.
 * All errors remain outward evidence; real Binding/Owner code owns the release conclusion. */
async function closeInitializationOwnership(
  ownership: InitializationOwnership,
  failure: { cause: unknown } | undefined,
): Promise<{ cause: unknown } | undefined> {
  if (failure !== undefined && ownership.binding !== undefined) {
    try {
      const closure = await ownership.binding.drain()
      const independent = closure.errors.filter((cause) => !Object.is(cause, failure!.cause))
      if (independent.length !== 0)
        failure = {
          cause: new AggregateError(
            [failure.cause, ...independent],
            'Session initialization and Binding cleanup failed',
            { cause: failure.cause },
          ),
        }
    } catch (cause) {
      failure = {
        cause: new AggregateError(
          [failure.cause, cause],
          'Session initialization and Binding drain failed',
          { cause: failure.cause },
        ),
      }
    }
  }
  if (ownership.guard !== undefined) {
    try {
      await ownership.guard.release()
    } catch (cause) {
      failure =
        failure === undefined
          ? { cause }
          : {
              cause: new AggregateError(
                [failure.cause, cause],
                'Session initialization and guard release failed',
                { cause: failure.cause },
              ),
            }
    }
  }
  return failure
}

function settleInitializationScope(
  actual: Promise<InitializationResult>,
  detach: () => void | Promise<void>,
): Promise<InitializationResult> {
  // The disposer joins the settled body, so awaiting its removal cannot wait for
  // this outer Promise. Scope B must not turn successful work into publishable success
  // or replace original work A with an unobserved internal rejection.
  return actual.then(
    async (value) => {
      try {
        await detach()
      } catch (cleanup) {
        // The outer result has not delivered this exact Binding. Retire only this
        // operation's claim before exposing B; the guard still belongs to its Owner.
        if (value !== undefined && value !== 'previous-schema') {
          let closure: StoreClosure
          try {
            closure = await value.binding.drain()
          } catch (drain) {
            throw new AggregateError(
              [cleanup, drain],
              'Session scope removal and undelivered Binding drain failed',
              { cause: cleanup },
            )
          }
          const independent = closure.errors.filter((cause) => !Object.is(cause, cleanup))
          if (independent.length !== 0)
            throw new AggregateError(
              [cleanup, ...independent],
              'Session scope removal and undelivered Binding cleanup failed',
              { cause: cleanup },
            )
        }
        throw cleanup
      }
      return value
    },
    async (cause) => {
      try {
        await detach()
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          'Session initialization and scope cleanup failed',
          { cause },
        )
      }
      throw cause
    },
  )
}

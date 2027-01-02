import type {
  SessionTargetHandoff,
  ForkSessionTargetInput,
  ForkAgentOptions,
  ForkTargetSetup,
} from './session-target-contract.js'
import { symbols } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { waitForExecution } from '../../runtime/execution.js'
import * as agentModule from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import {
  buildForkSeed,
  deriveEventMessage,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ForkTargetServices } from './session-target-contract.js'
import { readRuntimePrice } from '../../runtime/runtime-prices.js'
import type { RuntimePrices } from '../../runtime/runtime-prices.js'
import { canonicalJson } from '../core/canonical-json.js'
import {
  classifySessionFiles,
  syncConstructedSessionTarget,
  syncExistingSessionTarget,
} from '../core/files.js'
import type { SessionFileSource } from '../core/files.js'
import type { FileResource } from '../core/file-resource.js'
import { getStorageFaultRetention } from '../core/fault-retention.js'
import { findStorageOwnerForAgent, installStorageOwner } from '../core/owner.js'
import type { Binding, OwnerCoordinator, SessionRuntimeReaders } from '../core/owner.js'
import type { SessionStore } from '../session-store.js'
import {
  encodeSessionId,
  materializeStorageRoot,
  readStorageRoot,
  sessionPaths,
} from '../core/paths.js'
import type { CollectedReconstructionSource } from './reconstruction-collector.js'
import { openReconstructionSource } from './reconstruction-source.js'
import { openTargetConstruction, prepareTargetConstruction } from '../target-construction.js'
import { tryAcquireTargetGuard } from '../core/target-guard.js'
import { rawCut, rawSeq } from '../primitives.js'
import type { InitialRoute, TargetGuardHandle } from '../core/store-types.js'
import type { RawRef } from '../core/source-types.js'
import type { RawCut } from '../primitives.js'
import type { StoreClosure } from '../core/file-resource.js'

import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionFileClassification } from '../core/files.js'
import type { StorageRoot } from '../primitives.js'

type Child = {
  readonly resource: Pick<FileResource<unknown>, 'close' | 'closed'>
  closing?: Promise<StoreClosure>
}
type Created =
  | { readonly agent: Agent; readonly handle: AgentHandle; readonly handoff: SessionTargetHandoff }
  | {
      readonly agent: Agent
      readonly owner: OwnerCoordinator
      readonly readers: SessionRuntimeReaders
      readonly binding?: Binding<SessionStore>
    }

/** Pure use of the SDK's own selection fold. Only a new child root needs today's actual
 * configured route; inherited roots/call prices never enter this calculation. */
function newChildRoutes(
  source: CollectedReconstructionSource,
  fallback: { provider: string | undefined; model: string | undefined },
  prices: RuntimePrices,
): readonly InitialRoute[] | null {
  if (source.input.boundary.T >= source.input.boundary.source.enrollmentActivityId) return null
  const definition = agentModule.modelSelectionProjectionDefinition
  let state = definition.init(
    source.sessionHeader,
    SessionLogOffset(Math.min(source.inheritedEventCount, source.input.boundary.C)),
  )
  for (const event of source.input.rawPrefix as readonly SessionEvent[])
    state = definition.apply(state, event)
  const recorded = state.pending ?? state.lastUsed
  const route =
    recorded ??
    (fallback.provider && fallback.model
      ? { provider: fallback.provider, model: fallback.model }
      : undefined)
  if (route === undefined)
    throw new Error('New child root has no recorded route or complete actual SDK options fallback')
  const price = readRuntimePrice(prices, route)
  if (price === undefined)
    throw new Error('New child root has no configured price for its actual route')
  return [{ provider: route.provider, model: route.model, price }]
}

/** Pure current-format fork options. Meta detaches here, while future SDK option getters
 * keep their original object and are not traversed or normalized away. */
function fixedForkOptions(original: ForkSessionTargetInput): ForkAgentOptions {
  if (
    Reflect.ownKeys(original.options).some(
      (key) => typeof key !== 'string' || !['sessionId', 'agentOptions', 'meta'].includes(key),
    )
  ) {
    throw new TypeError(
      'Fork options cannot substitute seed, lineage, setup or lifecycle ownership',
    )
  }
  const given = { ...original.options }
  const meta = given.meta
  if (meta !== undefined) {
    canonicalJson(meta)
    if (
      Object.keys(meta).some(
        (key) => !['cwd', 'origin', 'delegationDepth', 'agentPreset'].includes(key),
      )
    ) {
      throw new TypeError('Fork metadata cannot override its original parent or inherited prefix')
    }
  }
  const options: ForkAgentOptions =
    meta === undefined ? given : { ...given, meta: structuredClone(meta) }
  return options
}

/** This one invocation replaces the public function's former lexical resource scope.
 * It owns exactly the same current child/guard/SDK actuals, never another Owner or phase. */
export class ForkTargetExecution {
  private readonly runtimeCtx: Context
  private readonly storageRoot: string
  private readonly meterSignature: string
  private readonly prices: RuntimePrices
  private readonly sourceSessionId: string
  private readonly messageSeq: number
  private readonly options: ForkAgentOptions
  private readonly takeHandle: ForkSessionTargetInput['takeHandle']
  private readonly setup: ForkTargetSetup | undefined
  private readonly fallback: { provider: string | undefined; model: string | undefined }
  private readonly agents: Context['agents']
  private readonly registry: unknown
  private readonly persistence: SessionPersistence
  private readonly faults: ReturnType<typeof getStorageFaultRetention>
  private readonly stopping: AbortController
  private readonly cancellation: AbortSignal
  private readonly C: RawCut
  private readonly unproven: unknown[]
  private readonly cleanup: unknown[]
  private guard: TargetGuardHandle | undefined
  private owner: OwnerCoordinator | undefined
  private setupActual: Promise<void> | undefined
  private sdkHandle: AgentHandle | undefined
  private sdkDisposal: Promise<void> | undefined
  private child: Child | undefined
  private pendingBody: Promise<Created> | undefined
  private actual!: Promise<Agent>

  constructor(
    private readonly ownerCtx: Context,
    private readonly startup: ForkTargetServices,
    original: ForkSessionTargetInput,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted()
    const { runtimeCtx, storageRoot, meterSignature, prices, sourceSessionId, messageSeq } =
      original
    const options = fixedForkOptions(original)
    this.setup = original.setup
    this.takeHandle = original.takeHandle
    encodeSessionId(sourceSessionId)
    encodeSessionId(options.sessionId)
    if (
      !Number.isSafeInteger(messageSeq) ||
      messageSeq < 0 ||
      messageSeq === Number.MAX_SAFE_INTEGER ||
      sourceSessionId === options.sessionId
    )
      throw new TypeError('Fork requires a distinct target and an inclusive actual message seq')
    // Preserve SDK AgentOptions live getters for future calls. Only this new root's options
    // fallback is read now, before any await; it cannot drift while the parent is being copied.
    const fallback = {
      provider: options.agentOptions?.provider,
      model: options.agentOptions?.model,
    }
    const agents = ownerCtx.agents
    const expectedAgents = runtimeCtx.agents
    const registry = Reflect.get(expectedAgents, symbols.original) ?? expectedAgents
    if ((Reflect.get(agents, symbols.original) ?? agents) !== registry) {
      throw new Error('Fork caller uses a different actual Agent registry')
    }
    const backend = runtimeCtx.get('sessionPersistence')
    if (backend === undefined || ownerCtx.get('sessionPersistence')?.identity !== backend.identity)
      throw new Error('Fork caller persistence instance differs')
    const persistence = backend
    const faults = getStorageFaultRetention()
    const stopping = new AbortController()
    const cancellation =
      signal === undefined ? stopping.signal : AbortSignal.any([signal, stopping.signal])
    const C = rawCut(messageSeq + 1)
    this.runtimeCtx = runtimeCtx
    this.storageRoot = storageRoot
    this.meterSignature = meterSignature
    this.prices = prices
    this.sourceSessionId = sourceSessionId
    this.messageSeq = messageSeq
    this.options = options
    this.fallback = fallback
    this.agents = agents
    this.registry = registry
    this.persistence = persistence
    this.faults = faults
    this.stopping = stopping
    this.cancellation = cancellation
    this.C = C
    this.unproven = []
    this.cleanup = []
  }

  /** Registered before the first IO. Its disposer joins the resource/SDK body only;
   * this outer actual independently observes scope removal and final publication. */
  start(): Promise<Agent> {
    const detach = this.ownerCtx.effect(() => async () => {
      const pending = this.pendingBody
      if (pending === undefined) return
      this.stopping.abort(new DOMException('Controlled fork caller scope is closing', 'AbortError'))
      if (this.child !== undefined) {
        try {
          this.requestClose(this.child)
        } catch (cause) {
          this.cleanup.push(cause)
        }
      }
      await pending.then(
        () => undefined,
        () => undefined,
      )
    })
    const body = Promise.resolve().then(() => this.execute())
    this.pendingBody = body
    void body.then(
      () => {
        this.pendingBody = undefined
      },
      () => {
        this.pendingBody = undefined
      },
    )
    this.actual = this.deliver(body, detach)
    return this.actual
  }

  private current(): void {
    const { cancellation, ownerCtx, runtimeCtx, persistence, registry } = this
    cancellation.throwIfAborted()
    ownerCtx.fiber.assertActive()
    runtimeCtx.fiber.assertActive()
    if (
      runtimeCtx.get('sessionPersistence')?.identity !== persistence.identity ||
      ownerCtx.get('sessionPersistence')?.identity !== persistence.identity ||
      (Reflect.get(ownerCtx.agents, symbols.original) ?? ownerCtx.agents) !== registry ||
      (Reflect.get(runtimeCtx.agents, symbols.original) ?? runtimeCtx.agents) !== registry
    ) {
      throw new Error('Controlled fork source instance changed')
    }
  }

  private requestClose(value: Child): Promise<StoreClosure> {
    // Each actual child owns one closed proof. Scope cancellation and lexical cleanup join
    // the same issued close, without a second SQL/file close state machine.
    value.closing ??= (async () => value.resource.close())()
    void value.closing.catch(() => undefined)
    return value.closing
  }

  private async finish(value: Child, failure: { cause: unknown } | undefined): Promise<void> {
    const { unproven, cleanup } = this
    let closure: StoreClosure
    try {
      closure = await this.requestClose(value)
    } catch (cause) {
      unproven.push(value.resource, value.closing)
      if (failure === undefined) throw cause
      cleanup.push(cause)
      return
    }
    if (closure.release !== 'released') unproven.push(value.resource, value.closing)
    const errors = closure.errors.filter(
      (cause) => failure === undefined || !Object.is(cause, failure.cause),
    )
    if (closure.release !== 'released' && errors.length === 0)
      errors.push(new Error('Controlled fork resource has no release proof'))
    if (failure === undefined && errors.length !== 0) {
      cleanup.push(...errors.slice(1))
      throw errors[0]
    }
    cleanup.push(...errors)
  }

  private async use<T>(open: () => FileResource<T>): Promise<T> {
    this.current()
    let resource: FileResource<T>
    try {
      resource = open()
    } catch (cause) {
      this.unproven.push(this.guard)
      throw cause
    }
    const value: Child = { resource }
    this.child = value
    let failure: { cause: unknown } | undefined
    try {
      const result = await resource.result
      this.current()
      return result
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      try {
        await this.finish(value, failure)
      } finally {
        this.child = undefined
      }
    }
  }

  private async seedOfExisting(source: SessionFileSource): Promise<readonly SessionEvent[]> {
    const { meterSignature, sourceSessionId, C, startup, cancellation } = this
    this.current()
    let reader
    try {
      reader = openReconstructionSource({ guard: this.guard!, meterSignature, role: source.role })
    } catch (cause) {
      this.unproven.push(this.guard)
      throw cause
    }
    const value: Child = { resource: reader }
    this.child = value
    let failure: { cause: unknown } | undefined
    const refs: RawRef[] = []
    try {
      await reader.ready
      this.current()
      if (source.target.identity.parentSessionId !== sourceSessionId || source.target.rawEnd !== C)
        throw new Error('Complete target seed source does not match this original fork cut')
      const boundary = await reader.captureReconstructionSource({ rawEnd: C })
      this.current()
      const root = await reader.readReconstructionSourceBatch({
        kind: 'initialization-root',
        boundary,
      })
      this.current()
      if (
        root.kind !== 'initialization-root' ||
        !root.inheritanceOwners.some(
          (value) => value.ownerSessionId === sourceSessionId && value.rawEnd === C,
        )
      ) {
        throw new Error('Complete target lost its original direct parent source')
      }
      for (let from = 0; from < C; from += 128) {
        const end = Math.min(C, from + 128)
        const page = await reader.readRawRefs({ fromSeq: rawSeq(from), toSeq: rawCut(end) })
        this.current()
        if (page.length !== end - from || page.some((ref, offset) => ref.seq !== from + offset))
          throw new Error('Complete target seed has a missing accepted raw source')
        for (const ref of page) refs.push(ref)
      }
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      try {
        await this.finish(value, failure)
      } finally {
        this.child = undefined
      }
    }
    // Original target hashes determine the seed. Parent protection is still mandatory,
    // while its current S/business facts and today's source selection are irrelevant.
    return startup.readForkSeed(
      this.guard!.paths.canonicalRoot,
      sourceSessionId,
      C,
      Object.freeze(refs),
      cancellation,
    )
  }

  private async execute(): Promise<Created> {
    let failure: { cause: unknown } | undefined
    try {
      this.current()
      const live = this.agents.get(SessionId(this.options.sessionId))
      if (live !== undefined) return await this.existingTarget(live)
      return await this.createTarget()
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      if (failure !== undefined) await this.cleanupExecution(failure)
    }
  }

  private async existingTarget(live: Agent): Promise<Created> {
    const existing = findStorageOwnerForAgent(live)
    const root = await readStorageRoot(this.storageRoot)
    this.current()
    if (root === undefined) throw new Error('Live fork target lost its existing management root')
    if (existing === undefined)
      return live.runMaintenance((signal) =>
        this.attachLiveTarget(live, root, AbortSignal.any([this.cancellation, signal])),
      )
    existing.assertIdentity({
      agent: live,
      canonicalRoot: root,
      persistenceIdentity: this.persistence.identity,
    })
    const readers = existing.readRuntime()
    if (readers === undefined) throw new Error('Live target has no healthy published Binding')
    return live.runMaintenance((signal) =>
      this.borrowLiveTarget(live, existing, readers, AbortSignal.any([this.cancellation, signal])),
    )
  }

  private async attachLiveTarget(
    live: Agent,
    root: StorageRoot,
    cancellation: AbortSignal,
  ): Promise<Created> {
    const { agents, sourceSessionId, C, meterSignature, persistence } = this
    this.current()
    cancellation.throwIfAborted()
    live.ctx.fiber.assertActive()
    if (
      agents.get(live.id) !== live ||
      live.session.header.parentSession !== sourceSessionId ||
      live.session.header.isSeeded !== true ||
      Number(live.session.inheritedEventCount) !== C
    ) {
      throw new Error('Existing live target has different original ownership or fork lineage')
    }
    this.guard = await tryAcquireTargetGuard(sessionPaths(root, live.id), true)
    this.current()
    cancellation.throwIfAborted()
    if (this.guard === undefined)
      throw new Error('Existing live target has no managed guard namespace')
    const files = await this.use(() =>
      classifySessionFiles({ guard: this.guard!, meterSignature, access: 'recover-in-place' }),
    )
    if (
      files.kind !== 'target' ||
      files.source.target.identity.parentSessionId !== sourceSessionId
    ) {
      throw new Error('Existing live target has no complete matching Shutter source')
    }
    const target =
      files.source.role === 'database'
        ? await this.use(() =>
            syncExistingSessionTarget({ guard: this.guard!, meterSignature }, files.source),
          )
        : files.source
    cancellation.throwIfAborted()
    const owner = (this.owner = installStorageOwner({
      agent: live,
      canonicalRoot: root,
      persistenceIdentity: persistence.identity,
      guard: this.guard,
    }))
    this.guard = undefined // One-way ownership, as in controlled SDK setup; no new dispose right.
    const binding = await this.startup.initializeExistingTarget(live, owner, target, cancellation)
    return this.adoptAttachedBinding(live, owner, binding, cancellation)
  }

  private async adoptAttachedBinding(
    live: Agent,
    owner: OwnerCoordinator,
    binding: Binding<SessionStore>,
    signal: AbortSignal,
  ): Promise<Created> {
    try {
      this.current()
      signal.throwIfAborted()
      const readers = binding.readRuntime()
      if (readers === undefined)
        throw new Error('Existing target lost publication before factory delivery')
      return { agent: live, owner, readers, binding }
    } catch (cause) {
      // Initialization completed but this caller cannot adopt it. Retire only the
      // actual returned claim; the external Agent/Owner keeps its SDK lifetime.
      let closure: StoreClosure
      try {
        closure = await binding.drain(cause)
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          'Existing target adoption and Binding drain failed',
          { cause },
        )
      }
      const errors = closure.errors.filter((error) => !Object.is(error, cause))
      if (errors.length !== 0)
        throw new AggregateError(
          [cause, ...errors],
          'Existing target adoption and cleanup failed',
          { cause },
        )
      throw cause
    }
  }

  private async borrowLiveTarget(
    live: Agent,
    existing: OwnerCoordinator,
    readers: SessionRuntimeReaders,
    cancellation: AbortSignal,
  ): Promise<Created> {
    const { startup, options, C, sourceSessionId, messageSeq, agents } = this
    cancellation.throwIfAborted()
    const collected: CollectedReconstructionSource = await startup.collectForkSource(
      options.sessionId,
      C,
      cancellation,
    )
    this.current()
    cancellation.throwIfAborted()
    if (
      deriveEventMessage((collected.input.rawPrefix as readonly SessionEvent[])[messageSeq]!) ===
      null
    )
      throw new TypeError('Fork boundary is not an actual message')
    if (
      collected.input.boundary.source.parentSessionId !== sourceSessionId ||
      collected.sessionHeader.parentSession !== sourceSessionId ||
      !collected.sessionHeader.isSeeded ||
      Number(collected.inheritedEventCount) !== C ||
      !collected.input.inheritanceOwners.some(
        (value) => value.ownerSessionId === sourceSessionId && value.rawEnd === C,
      )
    )
      throw new Error('Live fork target has different original lineage')
    existing.assertOpen()
    if (agents.get(live.id) !== live || existing.readRuntime() !== readers)
      throw new Error('Borrowed target occurrence changed while reading its source')
    return { agent: live, owner: existing, readers }
  }

  private async createTarget(): Promise<Created> {
    const { storageRoot, options, meterSignature, persistence } = this
    const root = await materializeStorageRoot(storageRoot)
    this.current()
    this.guard = await tryAcquireTargetGuard(sessionPaths(root, options.sessionId), false)
    this.current()
    if (this.guard === undefined) throw new Error('Explicit fork target lost its guard')
    const files = await this.use(() =>
      classifySessionFiles({ guard: this.guard!, meterSignature, access: 'recover-in-place' }),
    )
    const stored = await persistence.stat(SessionId(options.sessionId))
    this.current()
    const { target, seed } = await this.targetForSeed(files, stored)
    this.current()
    return this.createOrResume(root, target, seed, stored === undefined ? 'create' : 'resume')
  }

  /** Actual file/source materials only. Complete targets reuse their old facts; a first
   * target alone selects S/C/T and pure-prepares once before acquiring its constructor. */
  private async targetForSeed(
    files: SessionFileClassification,
    stored: Awaited<ReturnType<SessionPersistence['stat']>>,
  ) {
    const {
      sourceSessionId,
      meterSignature,
      startup,
      C,
      cancellation,
      messageSeq,
      fallback,
      prices,
    } = this
    let target: SessionFileSource
    let seed: readonly SessionEvent[] | undefined
    if (files.kind === 'target') {
      target = files.source
      if (target.target.identity.parentSessionId !== sourceSessionId)
        throw new Error('Complete target belongs to a different original parent')
      // Classification proves complete SQL, not completion of a previous sync attempt.
      // Recovery authority instead owns its constructor/sync/handoff within initialization.
      if (target.role === 'database')
        target = await this.use(() =>
          syncExistingSessionTarget({ guard: this.guard!, meterSignature }, target),
        )
      if (stored === undefined) seed = await this.seedOfExisting(target)
    } else {
      if (files.kind === 'previous-schema') throw new Error('Incompatible Shutter fork target')
      if (files.kind === 'needs-recovery')
        throw new Error('Controlled fork target requires authoritative recovery')
      if (stored !== undefined)
        throw new Error('Existing DSH target has no complete original Shutter target')
      const collected: CollectedReconstructionSource = await startup.collectForkSource(
        sourceSessionId,
        C,
        cancellation,
      )
      this.current()
      const prefix = collected.input.rawPrefix as readonly SessionEvent[]
      if (deriveEventMessage(prefix[messageSeq]!) === null)
        throw new TypeError('Fork boundary is not an actual message')
      const initialRoutes = newChildRoutes(collected, fallback, prices)
      const options = { guard: this.guard!, meterSignature }
      const prepared = prepareTargetConstruction(options, { ...collected.input, initialRoutes })
      const constructed = await this.use(() => openTargetConstruction(options, prepared))
      target = await this.use(() =>
        syncConstructedSessionTarget({ guard: this.guard!, meterSignature }, constructed),
      )
      seed = prefix
    }
    return { target, seed }
  }

  private async createOrResume(
    root: StorageRoot,
    target: SessionFileSource,
    seed: readonly SessionEvent[] | undefined,
    mode: 'create' | 'resume',
  ): Promise<Created> {
    const heldGuard = this.guard!
    let handoff: SessionTargetHandoff | undefined
    const setup: NonNullable<CreateAgentOptions['setup']> = (_ctx, agent) => {
      // Establish and track the exact setup actual before any caller-supplied async work.
      // A late callback must reject before mounting a preset, reading files, installing an
      // Owner or claiming SQL after this creation has already retired.
      this.current()
      if (this.setupActual !== undefined)
        throw new Error('Controlled SDK factory repeated its exact setup invocation')
      const actual = Promise.resolve().then(async () => {
        await this.setup?.(_ctx, agent)
        this.current()
        handoff = Object.freeze({
          mode,
          guard: heldGuard,
          target,
          agent,
          signal: this.cancellation,
          actual: this.actual,
        })
        await this.initializeSetup(root, heldGuard, agent, handoff)
      })
      this.setupActual = actual
      void actual.catch(() => undefined)
      return actual
    }
    // Public SDK cancellation may outlive an unrelated announcement/persistence callback.
    // Stop waiting for THAT call here, not for our setup/SQL actuals: execute's failure exit
    // still joins setupActual and releases our guard before the outer result rejects.
    // The original factory checks its creation signal before delivery. If it already
    // delivered a handle, capture that capability before this waiter's continuation runs.
    const issued = this.invokeSdk(mode, seed, setup).then(async (handle) => {
      this.sdkHandle = handle
      // Cancellation can win before this fulfillment callback, after SDK delivery checks.
      // Take responsibility for the exact late capability without waiting for an unrelated
      // SDK announcement. Already acquired handles share cleanup's one actual dispose.
      if (this.cancellation.aborted) {
        try {
          await this.disposeSdkHandle()
        } catch (cause) {
          this.faults.retain({
            identity: handle,
            paths: heldGuard.paths,
            source: 'owner-finalization',
            outcome: 'unproven',
            resources: [this, handle, this.sdkDisposal],
            errors: [this.cancellation.reason, cause],
          })
          throw cause
        }
      }
      return handle
    })
    const handle = await waitForExecution(issued, this.cancellation)
    if (handoff === undefined || this.setupActual === undefined || handle.agent !== handoff.agent)
      throw new Error('SDK factory did not return its exact setup Agent')
    await this.setupActual
    this.current()
    return { agent: handle.agent, handle, handoff }
  }

  /** One actual public handle owns one dispose, including delivery after waiter retirement.
   * This joins SDK teardown only after acquisition; unavailable handles never gate own IO exit. */
  private disposeSdkHandle(): Promise<void> {
    const handle = this.sdkHandle
    if (handle === undefined) throw new Error('SDK disposal requires an acquired handle')
    this.sdkDisposal ??= Promise.resolve().then(() => handle.dispose())
    return this.sdkDisposal
  }

  /** This exact callback's finite Shutter actual owns initialization across SDK early abort.
   * Guard transfer is one-way; cleanup joins this actual before asking its Owner to release. */
  private async initializeSetup(
    root: StorageRoot,
    heldGuard: TargetGuardHandle,
    agent: Agent,
    handoff: SessionTargetHandoff,
  ): Promise<void> {
    if (
      agent.id !== this.options.sessionId ||
      handoff.agent !== agent ||
      agent.session.header.parentSession !== this.sourceSessionId ||
      agent.session.header.isSeeded !== true ||
      Number(agent.session.inheritedEventCount) !== this.C
    ) {
      throw new Error('Controlled SDK setup differs from its exact target/lineage/invocation')
    }
    this.owner = installStorageOwner({
      agent,
      canonicalRoot: root,
      persistenceIdentity: this.persistence.identity,
      guard: heldGuard,
    })
    this.guard = undefined // Actual one-way transfer. Only this returned Owner may now release.
    await this.startup.initializeFactoryAgent(agent, handoff)
  }

  /** The original caller-traced registry owns its real SDK handle. Only future agentOptions
   * are passed through; the seed and setup cannot be replaced by public fork options. */
  private async invokeSdk(
    mode: 'create' | 'resume',
    seed: readonly SessionEvent[] | undefined,
    setup: NonNullable<CreateAgentOptions['setup']>,
  ): Promise<AgentHandle> {
    const { agents, options, sourceSessionId, C, messageSeq, cancellation } = this
    const sessionId = SessionId(options.sessionId)
    const start = {
      ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
      setup,
      signal: cancellation,
    }
    if (mode === 'resume') return agents.resume({ resumeSessionId: sessionId, ...start })
    const data = await this.runtimeCtx.sessionData.create(
      sessionId,
      { ...options.meta, parentSession: SessionId(sourceSessionId), isSeeded: true },
      {
        inheritedEventCount: SessionLogOffset(C),
        seed: buildForkSeed(seed!, SessionSeq(messageSeq)),
        signal: cancellation,
      },
    )
    // DSH takes ownership on entry, including cancellation and rejected startup.
    return agents.createFromData(data, start)
  }

  /** Failure drains own setup/IO before exposing cancellation. Only an actually acquired
   * public AgentHandle is disposed; unavailable SDK handles remain the SDK's responsibility. */
  private async cleanupExecution(failure: { cause: unknown }): Promise<void> {
    const { cleanup, unproven } = this
    this.stopping.abort(failure.cause)
    if (this.setupActual !== undefined) {
      try {
        await this.setupActual
      } catch (cause) {
        if (!Object.is(cause, failure.cause)) cleanup.push(cause)
      }
    }
    if (this.sdkHandle !== undefined) {
      try {
        await this.disposeSdkHandle()
      } catch (cause) {
        cleanup.push(cause)
      }
    }
    if (this.owner !== undefined && this.setupActual !== undefined) {
      try {
        await this.owner.drainForScope()
      } catch (cause) {
        cleanup.push(cause)
      }
    }
    if (this.guard !== undefined) {
      if (unproven.length !== 0)
        this.faults.retain({
          identity: this.guard,
          paths: this.guard.paths,
          source: 'file-operation',
          outcome: 'unproven',
          resources: [this.guard, ...unproven],
          errors: [failure.cause, ...cleanup],
        })
      else {
        try {
          await this.guard.release()
        } catch (cause) {
          cleanup.push(cause)
        }
      }
    }
  }

  private async deliver(
    body: Promise<Created>,
    detach: () => void | Promise<void>,
  ): Promise<Agent> {
    let value: Created | undefined
    let failure: { cause: unknown } | undefined
    try {
      value = await body
    } catch (cause) {
      failure = { cause }
    }
    try {
      await detach()
    } catch (cause) {
      if (failure === undefined) failure = { cause }
      else this.cleanup.push(cause)
    }
    if (failure === undefined) {
      try {
        return this.publishOrBorrow(value)
      } catch (cause) {
        failure = { cause }
      }
    }
    await this.closeUndelivered(value, failure)
    const errors = [
      failure.cause,
      ...this.cleanup.filter((cause) => !Object.is(cause, failure.cause)),
    ]
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, 'Controlled fork and cleanup failed', { cause: failure.cause })
  }

  /** Final adoption stays synchronous and checks the exact occurrence; it cannot retarget
   * by id or give a healthy borrowed Agent a new disposer. */
  private publishOrBorrow(value: Created | undefined): Agent {
    this.current()
    if (value === undefined) throw new Error('Controlled factory lost its actual successful result')
    if ('handoff' in value) {
      this.takeHandle?.(value.handle)
      this.startup.publishFactoryAgent(value.agent, value.handoff)
    } else {
      value.owner.assertOpen()
      if (
        this.agents.get(value.agent.id) !== value.agent ||
        value.owner.readRuntime() !== value.readers
      )
        throw new Error('Borrowed target closed or changed before delivery')
    }
    return value.agent
  }

  /** Only a newly created handle or the exact returned new Binding can be retired here.
   * Existing live ownership and any later successor claim are outside this invocation. */
  private async closeUndelivered(
    value: Created | undefined,
    failure: { cause: unknown },
  ): Promise<void> {
    const { cleanup } = this
    if (value !== undefined && 'handle' in value) {
      try {
        await this.disposeSdkHandle()
      } catch (cause) {
        cleanup.push(cause)
      }
      if (this.owner !== undefined) {
        try {
          // SDK dispose may fail before it reaches scope disposal. Our idempotent drain
          // must be initiated explicitly rather than waiting for an unissued owner close.
          await this.owner.drainForScope()
        } catch (cause) {
          cleanup.push(cause)
        }
      }
    } else if (value?.binding !== undefined) {
      // This newly attached claim was not delivered. Never look up a current replacement
      // slot or acquire dispose rights over the pre-existing external Agent.
      try {
        const closure = await value.binding.drain(failure.cause)
        cleanup.push(...closure.errors)
      } catch (cause) {
        cleanup.push(cause)
      }
    }
  }
}

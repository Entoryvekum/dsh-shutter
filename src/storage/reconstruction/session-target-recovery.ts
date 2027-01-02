import type { CollectedReconstructionSource } from './reconstruction-collector.js'
import type { SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {
  SessionHandle,
  SessionHandleReadResult,
  SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import { canonicalJson } from '../core/canonical-json.js'
import type { SessionInitializationRead } from './session-initialization-types.js'
import type { FileResource } from '../core/file-resource.js'
import {
  classifySessionFiles,
  syncConstructedSessionTarget,
  completeRecoveryHandoff,
  discardRecoveryProduct,
  moveDatabaseToRecovery,
} from '../core/files.js'
import type { SessionFileSource } from '../core/files.js'
import type { OwnerCoordinator } from '../core/owner.js'
import { assertManagedOriginalHistory } from '../maintenance/original-block-position.js'
import {
  checkReconstructionRawPrefix,
  detachReconstructionPrefix,
  readFixedReconstructionMaterial,
} from './reconstruction-collector.js'
import { openReconstructionSource } from './reconstruction-source.js'
import type {
  ReconstructionSourceResource,
  TargetReconstructionInput,
} from './reconstruction-types.js'
import { prepareEvent } from '../core/source-events.js'
import { openTargetConstruction, prepareTargetConstruction } from '../target-construction.js'
import { rawCut, rawSeq } from '../primitives.js'
import { SESSION_READ_NOT_INITIALIZED } from '../core/store-types.js'
import type { ActivityId, RawCut } from '../primitives.js'
import type { HeldTargetGuard } from '../core/store-types.js'
import type { StoreClosure } from '../core/file-resource.js'

type CollectParent = (signal: AbortSignal) => Promise<CollectedReconstructionSource>

/** This operation's detached public read, not a published runtime or a live Store lease.
 * The same initializer must accept [acceptedRawEnd,D) before installing its real feed/runtime. */
export interface RecoveredSessionTarget {
  readonly read: SessionHandleReadResult
  readonly sessionHeader: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly acceptedRawEnd: RawCut
  /** Original unchanged database source only; never a proof of continuous call control. */
  readonly unchangedSource: SessionFileSource | null
}

type ChildResource = Pick<FileResource<unknown>, 'closed' | 'close'>
type ChildExit = {
  actual: Promise<StoreClosure> | undefined
  failure: { cause: unknown } | undefined
}

/** One finite file operation combines actual children; each child's worker owns its own SQL
 * closure. Only unproven children/public handles survive the lexical scopes for Owner retention. */
class RecoveryFiles implements FileResource<RecoveredSessionTarget> {
  readonly result: Promise<RecoveredSessionTarget>
  readonly closed: Promise<StoreClosure>
  private readonly returned = Promise.withResolvers<RecoveredSessionTarget>()
  private readonly exited = Promise.withResolvers<StoreClosure>()
  private readonly stopping = new AbortController()
  private readonly children = new Map<ChildResource, ChildExit>()
  private readonly cleanupErrors: unknown[] = []
  private undelivered = false
  private handle: SessionHandle | undefined
  private reading: Promise<SessionHandleReadResult> | undefined
  private handleClose: Promise<void> | undefined
  private readonly cancellation: AbortSignal

  constructor(
    private readonly owner: OwnerCoordinator,
    private readonly guard: HeldTargetGuard,
    private readonly persistence: SessionPersistence,
    private readonly meterSignature: string,
    signal: AbortSignal | undefined,
    private readonly material: SessionInitializationRead | undefined,
    private readonly collectParent: CollectParent | undefined,
  ) {
    this.result = this.returned.promise
    this.closed = this.exited.promise
    this.cancellation = AbortSignal.any([
      owner.signal,
      this.stopping.signal,
      ...(signal === undefined ? [] : [signal]),
    ])
    void this.result.catch(() => undefined)
    void this.run()
  }

  /** Stop only unissued business actions. Already issued SQLite/file work and necessary
   * close/sync remain joined through their actual child closure, never through the caller wait. */
  close(): Promise<StoreClosure> {
    this.stopping.abort(new DOMException('Session target recovery is closing', 'AbortError'))
    for (const [resource, exit] of this.children) this.requestClose(resource, exit)
    return this.closed
  }

  private admit(): void {
    this.cancellation.throwIfAborted()
    this.owner.assertOpen()
    this.guard.assertHeld()
  }

  private acquire<T extends ChildResource>(open: () => T): T {
    this.admit()
    let resource: T
    try {
      resource = open()
    } catch (cause) {
      // No owner was delivered. Only the precise held guard/operation is known; keeping
      // the factory function would not retain or prove exit of an undisclosed worker.
      this.undelivered = true
      throw cause
    }
    this.children.set(resource, { actual: undefined, failure: undefined })
    return resource
  }

  private requestClose(resource: ChildResource, exit: ChildExit): void {
    if (exit.actual !== undefined || exit.failure !== undefined) return
    try {
      exit.actual = resource.close()
    } catch (cause) {
      exit.failure = { cause }
    }
  }

  /** Each actual child is closed once. Work A belongs to result; only independent cleanup
   * B belongs to closed. No successful work can override an unproven child exit. */
  private async finish(
    resource: ChildResource,
    workFailure: { cause: unknown } | undefined,
  ): Promise<void> {
    const exit = this.children.get(resource)!
    this.requestClose(resource, exit)
    let failure = exit.failure
    let closure: StoreClosure | undefined
    if (exit.actual !== undefined) {
      try {
        closure = await exit.actual
      } catch (cause) {
        failure = { cause }
      }
    }
    const errors = failure === undefined ? [...closure!.errors] : [failure.cause]
    if (closure?.release === 'released') this.children.delete(resource)
    else if (errors.length === 0)
      errors.push(new Error('Recovery child resource release is unproven'))
    const independent = errors.filter(
      (cause) => workFailure === undefined || !Object.is(cause, workFailure.cause),
    )
    if (workFailure === undefined && independent.length !== 0) {
      this.cleanupErrors.push(...independent.slice(1))
      throw independent[0]
    }
    this.cleanupErrors.push(...independent)
  }

  private async use<T>(open: () => FileResource<T>): Promise<T> {
    const resource = this.acquire(open)
    let failure: { cause: unknown } | undefined
    try {
      const value = await resource.result
      this.admit()
      return value
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      await this.finish(resource, failure)
    }
  }

  private async readBody(): Promise<
    Omit<RecoveredSessionTarget, 'acceptedRawEnd' | 'unchangedSource'>
  > {
    this.admit()
    if (this.material !== undefined) {
      const { read, sessionHeader, inheritedEventCount, agent, session, persistenceIdentity } =
        this.material
      if (
        agent !== this.owner.agent ||
        session !== this.owner.session ||
        persistenceIdentity !== this.persistence.identity ||
        canonicalJson({ ...sessionHeader, delegationDepth: sessionHeader.delegationDepth ?? 0 }) !==
          canonicalJson({
            ...this.owner.session.header,
            delegationDepth: this.owner.session.header.delegationDepth ?? 0,
          }) ||
        inheritedEventCount !== this.owner.session.inheritedEventCount
      )
        throw new Error('Recovery initialization material identity mismatch')
      return { read, sessionHeader, inheritedEventCount }
    }
    const handle = await this.persistence.open(this.owner.agent.id, 'read')
    this.handle = handle // Actual acquisition precedes identity/closing checks and cleanup.
    let failure: { cause: unknown } | undefined
    try {
      this.admit()
      const sessionHeader = structuredClone(handle.header)
      const inheritedEventCount = handle.inheritedEventCount
      canonicalJson(sessionHeader)
      if (
        handle.id !== this.owner.agent.id ||
        handle.access !== 'read' ||
        sessionHeader.id !== handle.id ||
        canonicalJson({ ...sessionHeader, delegationDepth: sessionHeader.delegationDepth ?? 0 }) !==
          canonicalJson({
            ...this.owner.session.header,
            delegationDepth: this.owner.session.header.delegationDepth ?? 0,
          }) ||
        inheritedEventCount !== this.owner.session.inheritedEventCount ||
        !Number.isSafeInteger(inheritedEventCount) ||
        inheritedEventCount < 0 ||
        (!sessionHeader.isSeeded && inheritedEventCount !== 0)
      )
        throw new Error('Recovery public handle metadata or lineage mismatch')
      this.reading = handle.read(0)
      const actual = await this.reading
      this.admit() // Fulfilled read never authorizes adoption after a persistence replacement.
      const events = detachReconstructionPrefix(actual, rawCut(actual.events.length))
      if (inheritedEventCount > events.length)
        throw new Error('Recovery public source lost its inherited prefix')
      return { read: { eventState: 'detached', events }, sessionHeader, inheritedEventCount }
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      try {
        this.handleClose = handle.close()
        await this.handleClose
        this.handle = undefined
        this.reading = undefined
        this.handleClose = undefined
      } catch (cause) {
        if (failure === undefined) throw cause
        this.cleanupErrors.push(cause)
      }
    }
  }

  /** The public UUID-bearing carrier's full envelope AND the actual SQL receipt parent
   * establish a common anchor. The ordinary path proves only this anchor and its suffix. */
  private async anchor(
    source: ReconstructionSourceResource,
    body: SessionHandleReadResult,
    common: RawCut,
  ): Promise<number> {
    let cut = common
    while (cut > 0) {
      this.admit()
      const candidate = await source.readRecoveryAnchor({ rawEnd: cut })
      this.admit()
      if (candidate === null) return 0
      const event = body.events[candidate.seq]!
      const actual = prepareEvent(event)
      if (candidate.seq >= cut) throw new Error('Recovery anchor exceeded its fixed source cut')
      if (candidate.eventType === actual.eventType && candidate.eventHash === actual.eventHash) {
        if (readShutterReplacement(event) === undefined)
          throw new Error('Accepted recovery anchor is not its genuine replacement carrier')
        return candidate.seq + 1
      }
      cut = rawCut(candidate.seq)
    }
    return 0
  }

  /** Only requested committed metadata is certified. A body difference never hides a later
   * missing seq/bad parent in this range. True reconstruction explicitly requests all R. */
  private async compare(
    source: ReconstructionSourceResource,
    body: SessionHandleReadResult,
    from: number,
    end: number,
    enrollment: ActivityId,
  ) {
    let difference: RawCut | undefined
    let priorActivity: ActivityId | undefined
    let beforeEnrollmentRawEnd = rawCut(0)
    for (let at = from; at < end; at += 128) {
      this.admit()
      const to = Math.min(at + 128, end)
      const refs = await source.readRawRefs({ fromSeq: rawSeq(at), toSeq: rawCut(to) })
      this.admit()
      if (refs.length !== to - at)
        throw new Error('Recovery SQL raw references have a missing accepted seq')
      for (const [index, ref] of refs.entries()) {
        const seq = at + index
        if (ref.seq !== seq) throw new Error('Recovery SQL raw reference sequence is corrupt')
        if (priorActivity !== undefined && ref.activityId <= priorActivity)
          throw new Error('Recovery SQL raw source acceptance order is corrupt')
        priorActivity = ref.activityId
        if (ref.activityId < enrollment) beforeEnrollmentRawEnd = rawCut(seq + 1)
        if (seq < body.events.length) {
          const actual = prepareEvent(body.events[seq])
          if (
            difference === undefined &&
            (ref.eventType !== actual.eventType || ref.eventHash !== actual.eventHash)
          )
            difference = rawCut(seq)
        }
      }
    }
    // The boundary is a complete proof only for a caller which requested all [0,R).
    // Zero then proves no pre-enrollment raw, including an actually empty original source.
    return { difference, beforeEnrollmentRawEnd }
  }

  /** A single Fork transaction establishes the inherited prefix. A complete
   * child always takes ordinary recovery, even after interrupted setup. */
  private async initializeSubagent(collect: CollectParent): Promise<RecoveredSessionTarget> {
    const body = await this.readBody()
    const { input } = await collect(this.cancellation)
    this.admit()
    const options = { guard: this.guard, meterSignature: this.meterSignature }
    const prepared = prepareTargetConstruction(options, input)
    const constructed = await this.use(() => openTargetConstruction(options, prepared))
    await this.use(() => syncConstructedSessionTarget(options, constructed))
    return { ...body, acceptedRawEnd: input.boundary.C, unchangedSource: null }
  }

  private async recover(): Promise<RecoveredSessionTarget> {
    const options = { guard: this.guard, meterSignature: this.meterSignature }
    const classification = await this.use(() =>
      classifySessionFiles({ ...options, access: 'recover-in-place' }),
    )
    if (classification.kind !== 'target') {
      if (
        classification.kind !== 'previous-schema' &&
        classification.kind !== 'needs-recovery' &&
        this.collectParent
      )
        return this.initializeSubagent(this.collectParent)
      throw Object.assign(new Error('Recovery requires an already initialized Session target'), {
        code: SESSION_READ_NOT_INITIALIZED,
      })
    }
    const body = await this.readBody()
    const D = body.read.events.length
    let authority: SessionFileSource = classification.source
    const R = authority.target.rawEnd
    const source = this.acquire(() =>
      openReconstructionSource({ ...options, role: authority.role }),
    )
    let failure: { cause: unknown } | undefined
    let input: TargetReconstructionInput | undefined
    let C: RawCut = rawCut(Math.min(R, D))
    try {
      const identity = await source.ready
      this.admit()
      // SQL inheritance parent and SessionHeader.parentSession are distinct: an ordinary
      // seeded fork may omit the latter. Preserve the accepted SQL root independently.
      if (canonicalJson(identity) !== canonicalJson(authority.target.identity))
        throw new Error('Recovery SQL source identity changed')
      const from = R > D ? 0 : await this.anchor(source, body.read, C)
      const compared = await this.compare(
        source,
        body.read,
        from,
        R > D ? R : C,
        identity.enrollmentActivityId,
      )
      if (authority.role === 'database' && R <= D && compared.difference === undefined)
        return { ...body, acceptedRawEnd: R, unchangedSource: authority }
      // Recovery authority always reconstructs. An actual divergence also requires full
      // original metadata validation, not just the ordinary anchored suffix proof.
      const full =
        from === 0
          ? compared
          : await this.compare(source, body.read, 0, R, identity.enrollmentActivityId)
      assertManagedOriginalHistory(
        body.read.events,
        rawCut(Math.min(full.beforeEnrollmentRawEnd, D)),
      )
      C = full.difference ?? rawCut(Math.min(R, D))
      this.admit()
      const boundary = await source.captureReconstructionSource({ rawEnd: C })
      this.admit()
      if (
        canonicalJson(boundary.source) !== canonicalJson(identity) ||
        boundary.S !== authority.target.basisActivityId
      )
        throw new Error('Recovery source changed its fixed acceptance boundary')
      const material = await readFixedReconstructionMaterial(
        source,
        boundary,
        this.cancellation,
        null,
      )
      this.admit()
      input = {
        mode: 'same-session',
        boundary,
        ...material,
        rawPrefix: checkReconstructionRawPrefix(body.read.events.slice(0, C), C, material.facts),
        initialRoutes: null,
      }
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      await this.finish(source, failure)
    }

    // No source connection survives any namespace action. Each repeated call reobserves
    // the real authority; rename/unlink+sync and the target TX are their completion facts.
    if (authority.role === 'database')
      authority = await this.use(() => moveDatabaseToRecovery(options))
    const authoritative = await this.use(() => discardRecoveryProduct(options))
    if (
      canonicalJson(authoritative.target) !== canonicalJson(authority.target) ||
      authoritative.identity.dev !== authority.identity.dev ||
      authoritative.identity.ino !== authority.identity.ino
    )
      throw new Error('Recovery authority changed before target construction')
    this.admit()
    const prepared = prepareTargetConstruction(options, input!)
    const constructed = await this.use(() => openTargetConstruction(options, prepared))
    await this.use(() => completeRecoveryHandoff(options, { recovery: authority, constructed }))
    return { ...body, acceptedRawEnd: C, unchangedSource: null }
  }

  private async run(): Promise<void> {
    try {
      this.returned.resolve(await this.recover())
    } catch (cause) {
      this.returned.reject(cause)
    } finally {
      // Every acquired child closes in its lexical scope. Only failed exact resources or
      // an undelivered acquisition remain strong in this operation for the file Owner.
      this.exited.resolve(
        Object.freeze({
          release:
            this.children.size === 0 && this.handle === undefined && !this.undelivered
              ? 'released'
              : 'unproven',
          errors: Object.freeze(this.cleanupErrors),
        }),
      )
    }
  }
}

/** Already managed recovery only. The caller first drains the exact previous Binding outside
 * the file lane. One exclusive slot owns the one DSH read through target closure/handoff;
 * only detached material escapes, so a successor Binding can claim after this Promise returns. */
export function recoverOwnedSessionTarget(
  owner: OwnerCoordinator,
  input: { readonly meterSignature: string; readonly material?: SessionInitializationRead },
  signal?: AbortSignal,
  collectParent?: CollectParent,
): Promise<RecoveredSessionTarget> {
  if (
    (Object.keys(input).sort().join(',') !== 'meterSignature' &&
      Object.keys(input).sort().join(',') !== 'material,meterSignature') ||
    typeof input.meterSignature !== 'string' ||
    input.meterSignature.length === 0
  )
    throw new TypeError('Invalid Session recovery meter signature')
  owner.assertOpen()
  signal?.throwIfAborted()
  const persistence = owner.agent.ctx.get('sessionPersistence')
  if (persistence === undefined || persistence.identity !== owner.persistenceIdentity)
    throw new Error('Recovery persistence identity mismatch')
  const meterSignature = input.meterSignature
  return owner.runExclusiveFiles(
    (guard) =>
      new RecoveryFiles(
        owner,
        guard,
        persistence,
        meterSignature,
        signal,
        input.material,
        collectParent,
      ),
  )
}

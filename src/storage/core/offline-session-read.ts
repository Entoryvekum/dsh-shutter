import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { canonicalJson } from './canonical-json.js'
import { getStorageFaultRetention } from './fault-retention.js'
import { classifySessionFiles } from './files.js'
import type { FileResource } from './file-resource.js'
import type { SessionFileClassification, SessionFileSource } from './files.js'
import { readStorageRoot, sessionPaths } from './paths.js'
import { detachReconstructionPrefix } from '../reconstruction/reconstruction-collector.js'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { openReconstructionSource } from '../reconstruction/reconstruction-source.js'
import type { ReconstructionSourceResource } from '../reconstruction/reconstruction-types.js'
import { SessionReadStore } from '../session-read-store.js'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import { prepareEvent } from './source-events.js'
import { tryAcquireTargetGuard } from './target-guard.js'
import { rawCut, rawSeq } from '../primitives.js'
import { SESSION_NEEDS_RECOVERY, SESSION_READ_NOT_INITIALIZED } from './store-types.js'
import type {
  HeldTargetGuard,
  SessionPaths,
  SessionStoreResource,
  TargetGuardHandle,
} from './store-types.js'
import type { StoreClosure } from './file-resource.js'

export const SESSION_SOURCE_NOT_READY = 'SESSION_SOURCE_NOT_READY'
export interface OfflineSessionReadSpecification {
  readonly storageRoot: string
  readonly sessionId: SessionId
  readonly meterSignature: string
}
function unavailable(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** One detached public read inside its finite guard/SQL scope; never a published input or
 * business completion. The consumer must finish before the real resource closure can settle. */
export interface OfflineSessionBody {
  readonly events: readonly SessionEvent[]
  readonly sessionHeader: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
}
type SourceConsumer<T> = (
  source: ReconstructionSourceResource,
  body: OfflineSessionBody,
  acceptedRawEnd: number,
  signal: AbortSignal,
  assertCurrent: () => void,
) => Promise<T>

/** A finite source read, not another SQL owner. The actual source resource owns its worker;
 * this scope only joins that single closure with its own lexical public read/close. */
class OfflineRead<Reader extends SessionStoreResource, T> implements FileResource<T> {
  readonly result: Promise<T>
  readonly closed: Promise<StoreClosure>
  private readonly stopping = new AbortController()
  private handle: SessionHandle | undefined
  private reading: Promise<unknown> | undefined
  private handleClose: Promise<void> | undefined
  private readonly cleanupErrors: unknown[] = []

  constructor(
    private readonly source: Reader,
    private readonly ctx: Context,
    private readonly persistence: SessionPersistence,
    private readonly specification: OfflineSessionReadSpecification,
    private readonly consume: (
      source: Reader,
      body: OfflineSessionBody,
      signal: AbortSignal,
      assertCurrent: () => void,
    ) => Promise<T>,
    signal: AbortSignal,
  ) {
    const cancellation = AbortSignal.any([signal, this.stopping.signal])
    this.result = this.read(cancellation)
    // Observing work failure here neither changes the caller's result nor classifies it as
    // cleanup. Actual SQL close remains the source resource's one existing implementation.
    this.closed = this.result
      .then(
        () => undefined,
        () => undefined,
      )
      .then(async () => {
        try {
          const closure = await source.close()
          return {
            release:
              closure.release === 'released' && this.handle === undefined
                ? ('released' as const)
                : ('unproven' as const),
            errors: [...this.cleanupErrors, ...closure.errors],
          }
        } catch (cause) {
          return { release: 'unproven' as const, errors: [...this.cleanupErrors, cause] }
        }
      })
  }

  /** Only unissued business reads stop. Issued read/page and lexical cleanup still settle. */
  close(): Promise<StoreClosure> {
    this.stopping.abort(new DOMException('Offline reconstruction source is closing', 'AbortError'))
    return this.closed
  }
  /** Only exceptional retention consumes these precise objects; no public capability escapes. */
  resources(): readonly unknown[] {
    return [this, this.source, this.handle, this.reading, this.handleClose]
  }
  private assertCurrent(signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.ctx.agents.get(this.specification.sessionId) !== undefined)
      throw unavailable(SESSION_SOURCE_NOT_READY, 'Live Session requires its published Binding')
    if (this.ctx.get('sessionPersistence')?.identity !== this.persistence.identity)
      throw new Error('Offline source persistence instance changed')
  }

  private async readBody(signal: AbortSignal) {
    this.assertCurrent(signal)
    const handle = await this.persistence.open(this.specification.sessionId, 'read')
    this.handle = handle
    let failure: { cause: unknown } | undefined
    try {
      const sessionHeader = structuredClone(handle.header)
      const inheritedEventCount = handle.inheritedEventCount
      canonicalJson(sessionHeader)
      if (
        handle.id !== this.specification.sessionId ||
        handle.access !== 'read' ||
        sessionHeader.id !== handle.id ||
        !Number.isSafeInteger(inheritedEventCount) ||
        inheritedEventCount < 0 ||
        (!sessionHeader.isSeeded && inheritedEventCount !== 0)
      )
        throw new Error('Offline public source metadata or lineage mismatch')
      this.assertCurrent(signal)
      const actual = handle.read(0)
      this.reading = actual
      const body = await actual
      const events = detachReconstructionPrefix(body, rawCut(body.events.length))
      if (inheritedEventCount > events.length)
        throw new Error('Offline source lost its inherited prefix')
      return { events, sessionHeader, inheritedEventCount }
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
        this.cleanupErrors.push(cause)
        if (failure === undefined) throw cause
      }
    }
  }

  private async read(signal: AbortSignal): Promise<T> {
    await this.source.ready
    this.assertCurrent(signal)
    const body = await this.readBody(signal)
    this.assertCurrent(signal)
    return this.consume(this.source, body, signal, () => this.assertCurrent(signal))
  }
}

/** Actual finite offline execution. No live-agent failure falls back here. The returned
 * Promise owns acquisition through real cleanup/release; a caller may cancel only its wait. */
export function withOfflineReconstructionReader<T>(
  ctx: Context,
  original: OfflineSessionReadSpecification,
  consume: SourceConsumer<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withOfflineRead(
    ctx,
    original,
    (held, fixed) =>
      openReconstructionSource({
        guard: held,
        meterSignature: fixed.meterSignature,
        role: 'database',
      }),
    (source, body, target, cancellation, assertCurrent) =>
      consume(source, body, target.rawEnd, cancellation, assertCurrent),
    signal,
  )
}

/** One real offline PRODUCT query. Only an existing aligned target is read; recovery, a
 * live Agent or an incomplete/different durable prefix never falls back to writable SQL.
 * The caller's internal callback must finish its selected read here, not return the Store
 * or retain it for later use. Public Shutter methods expose only their concrete read DTOs. */
export function withOfflineSessionReader<T>(
  ctx: Context,
  original: OfflineSessionReadSpecification,
  consume: (reader: SessionReadStore) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withOfflineRead(
    ctx,
    original,
    (guard, fixed) => SessionReadStore.open({ guard, meterSignature: fixed.meterSignature }),
    async (reader, body, target, _signal, assertCurrent) => {
      const identity = await reader.ready
      assertCurrent()
      if (canonicalJson(identity) !== canonicalJson(target.identity))
        throw new Error('Offline product SQL identity changed')
      // This one existing query validates its promised receipt/parents. A changed public
      // body is needs-recovery; broken promised SQL remains its original hard error.
      const anchor = await reader.readRecoveryAnchor({ rawEnd: target.rawEnd })
      assertCurrent()
      if (body.events.length !== target.rawEnd)
        throw unavailable(
          SESSION_NEEDS_RECOVERY,
          'Offline SQL and durable Session have different raw ends',
        )
      let from = 0
      let different = false
      let priorActivity = anchor?.activityId
      if (anchor !== null) {
        const event = body.events[anchor.seq]
        const actual = prepareEvent(event)
        if (anchor.seq >= target.rawEnd || actual.seq !== anchor.seq)
          throw new Error('Offline product anchor exceeds its exact public prefix')
        different = anchor.eventType !== actual.eventType || anchor.eventHash !== actual.eventHash
        if (!different && readShutterReplacement(event!) === undefined)
          throw new Error('Accepted offline anchor is not its genuine replacement carrier')
        from = anchor.seq + 1
      }
      // A matched immutable receipt bounds the needed SQL metadata; without one this is
      // the necessary complete comparison. No all-facts/response/body page is queried.
      for (let start = from; start < target.rawEnd; start += 128) {
        assertCurrent()
        const end = Math.min(start + 128, target.rawEnd)
        const refs = await reader.readRawRefs({ fromSeq: rawSeq(start), toSeq: rawCut(end) })
        assertCurrent()
        if (refs.length !== end - start)
          throw new Error('Offline product SQL raw references have a missing accepted seq')
        for (const [offset, ref] of refs.entries()) {
          const seq = start + offset
          if (ref.seq !== seq || (priorActivity !== undefined && ref.activityId <= priorActivity))
            throw new Error('Offline product SQL raw source sequence is corrupt')
          priorActivity = ref.activityId
          const actual = prepareEvent(body.events[seq])
          if (ref.eventType !== actual.eventType || ref.eventHash !== actual.eventHash)
            different = true
        }
      }
      if (different)
        throw unavailable(
          SESSION_NEEDS_RECOVERY,
          'Offline durable Session diverged from its accepted source',
        )
      assertCurrent()
      const value = await consume(reader)
      assertCurrent()
      return value
    },
    signal,
  )
}

type OfflineOpen<Reader extends SessionStoreResource> = (
  guard: HeldTargetGuard,
  specification: OfflineSessionReadSpecification,
) => Reader

type OfflineConsume<Reader extends SessionStoreResource, T> = (
  source: Reader,
  body: OfflineSessionBody,
  target: SessionFileSource['target'],
  signal: AbortSignal,
  assertCurrent: () => void,
) => Promise<T>

/** Only this operation's former lexical references. Existing resource.closed remains the
 * sole SQL/public-read proof; this record neither owns another close protocol nor persists. */
interface OfflineAcquisition {
  readonly ctx: Context
  readonly specification: OfflineSessionReadSpecification
  readonly persistence: SessionPersistence
  readonly cancellation: AbortSignal
  readonly faults: ReturnType<typeof getStorageFaultRetention>
  guard: TargetGuardHandle | undefined
  resource: Pick<SessionStoreResource, 'close' | 'closed'> | undefined
  paths: SessionPaths | undefined
  released: boolean
  readonly cleanupErrors: unknown[]
  readonly retained: unknown[]
}

/** Pure current-format ingress; no root, lock, directory or reader is acquired here. */
function prepareOfflineSpecification(
  original: OfflineSessionReadSpecification,
): OfflineSessionReadSpecification {
  canonicalJson(original)
  const specification = structuredClone(original)
  if (
    Object.keys(specification).sort().join(',') !== 'meterSignature,sessionId,storageRoot' ||
    typeof specification.sessionId !== 'string' ||
    specification.sessionId.length === 0 ||
    !specification.sessionId.isWellFormed() ||
    typeof specification.storageRoot !== 'string' ||
    !isAbsolute(specification.storageRoot) ||
    !specification.storageRoot.isWellFormed() ||
    specification.storageRoot.includes('\0') ||
    typeof specification.meterSignature !== 'string' ||
    specification.meterSignature.length === 0
  )
    throw new TypeError('Invalid offline reconstruction source')
  return specification
}

/** The one actual offline guard/public-read/SQL-close responsibility. Only its two closed
 * domain consumers choose a real reader; this is not a task, workflow or persisted phase. */
function withOfflineRead<Reader extends SessionStoreResource, T>(
  ctx: Context,
  original: OfflineSessionReadSpecification,
  open: OfflineOpen<Reader>,
  consume: OfflineConsume<Reader, T>,
  signal?: AbortSignal,
): Promise<T> {
  const specification = prepareOfflineSpecification(original)
  signal?.throwIfAborted()
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('Offline source persistence is unavailable')
  if (ctx.agents.get(specification.sessionId) !== undefined)
    throw unavailable(SESSION_SOURCE_NOT_READY, 'Live Session requires its published Binding')
  const faults = getStorageFaultRetention()
  const stopping = new AbortController()
  const cancellation =
    signal === undefined ? stopping.signal : AbortSignal.any([signal, stopping.signal])
  const acquisition: OfflineAcquisition = {
    ctx,
    specification,
    persistence,
    cancellation,
    faults,
    guard: undefined,
    resource: undefined,
    paths: undefined,
    released: true,
    cleanupErrors: [],
    retained: [],
  }
  let actual: Promise<T>
  const removeScope = ctx.effect(() => async () => {
    stopping.abort(new DOMException('Offline source caller scope is exiting', 'AbortError'))
    // Work errors remain on the actual caller Promise; this disposer only joins its exit.
    await actual.then(
      () => undefined,
      () => undefined,
    )
  })
  actual = runOfflineRead(acquisition, open, consume)
  // The scope disposer joins the inner actual Promise, so unregistering after it settles
  // cannot wait on this outer finally or retain released history under the caller scope.
  return actual.then(
    async (value) => {
      await removeScope()
      return value
    },
    async (cause) => {
      try {
        await removeScope()
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], 'Offline source and scope cleanup failed', {
          cause,
        })
      }
      throw cause
    },
  )
}

/** One lexical body owns acquisition through real closure; only its returned actual is
 * registered by the caller. Error presence uses an object so thrown undefined is retained. */
async function runOfflineRead<Reader extends SessionStoreResource, T>(
  acquisition: OfflineAcquisition,
  open: OfflineOpen<Reader>,
  consume: OfflineConsume<Reader, T>,
): Promise<T> {
  let value: { readonly result: T } | undefined
  let failure: { cause: unknown } | undefined
  try {
    value = { result: await readOfflineValue(acquisition, open, consume) }
  } catch (cause) {
    failure = { cause }
  } finally {
    await closeOfflineResources(acquisition, failure)
  }
  return offlineOutcome(acquisition, value, failure)
}

/** Adopt a successful public stat only after fixed-backend/cancel/live checks. Its
 * original rejection bypasses these checks and keeps the actual error unchanged. */
async function rejectUnmanagedSession(
  acquisition: OfflineAcquisition,
  missing: 'root' | 'guard',
): Promise<never> {
  const { ctx, specification, persistence, cancellation } = acquisition
  const session = await persistence.stat(specification.sessionId)
  cancellation.throwIfAborted()
  if (ctx.get('sessionPersistence')?.identity !== persistence.identity)
    throw new Error('Offline source persistence instance changed')
  if (ctx.agents.get(specification.sessionId) !== undefined)
    throw unavailable(SESSION_SOURCE_NOT_READY, 'Live Session appeared during offline lookup')
  throw session === undefined
    ? unavailable('ENOENT', 'Offline Session does not exist')
    : unavailable(SESSION_READ_NOT_INITIALIZED, `Session has no existing management ${missing}`)
}

/** Existing-only acquisition never creates root/guard state for an unavailable Session. */
async function acquireOfflineGuard(acquisition: OfflineAcquisition): Promise<HeldTargetGuard> {
  const { specification, cancellation } = acquisition
  const root = await readStorageRoot(specification.storageRoot)
  cancellation.throwIfAborted()
  if (root === undefined) {
    return rejectUnmanagedSession(acquisition, 'root')
  }
  acquisition.paths = sessionPaths(root, specification.sessionId)
  acquisition.guard = await tryAcquireTargetGuard(acquisition.paths, true)
  if (acquisition.guard === undefined) {
    cancellation.throwIfAborted()
    return rejectUnmanagedSession(acquisition, 'guard')
  }
  const acquired = acquisition.guard
  const held = Object.freeze({ paths: acquired.paths, assertHeld: () => acquired.assertHeld() })
  return held
}

/** This exact inspection is closed once before its target result is adopted. Work A
 * and independent close diagnostics stay separate; unproven keeps the real resource. */
async function classifyOfflineTarget(
  acquisition: OfflineAcquisition,
  held: HeldTargetGuard,
): Promise<SessionFileSource> {
  const { specification, cleanupErrors, retained } = acquisition
  const inspection = classifySessionFiles({
    guard: held,
    meterSignature: specification.meterSignature,
    access: 'read-only',
  })
  acquisition.resource = inspection
  let classified: SessionFileClassification
  try {
    classified = await inspection.result
  } finally {
    // The real inspection closes once in its lexical scope. Work A remains owned by
    // result; cleanup B cannot replace it, and an unproven object stays strongly held.
    try {
      const closure = await inspection.close()
      if (closure.release !== 'released') acquisition.released = false
      cleanupErrors.push(...closure.errors)
    } catch (cause) {
      acquisition.released = false
      cleanupErrors.push(cause)
    }
    if (!acquisition.released) retained.push(inspection)
    acquisition.resource = undefined
  }
  if (cleanupErrors.length !== 0) throw cleanupErrors[0]
  if (!acquisition.released) throw new Error('Offline file classification release is unproven')
  if (classified.kind === 'needs-recovery')
    throw unavailable(
      SESSION_NEEDS_RECOVERY,
      'Offline source has authoritative recovery or a hot journal',
    )
  if (classified.kind !== 'target')
    throw unavailable(SESSION_READ_NOT_INITIALIZED, 'Offline source is ' + classified.kind)
  return classified.source
}

/** Transfer the actual reader before constructing its physical read scope, so any
 * constructor failure is still closed through the same resource's original proof. */
async function readOfflineValue<Reader extends SessionStoreResource, T>(
  acquisition: OfflineAcquisition,
  open: OfflineOpen<Reader>,
  consume: OfflineConsume<Reader, T>,
): Promise<T> {
  const { ctx, persistence, specification, cancellation } = acquisition
  const held = await acquireOfflineGuard(acquisition)
  // Acquisition's actual await may yield after its last native operation. Check this
  // permission at the next IO call site, with no intervening async helper adoption.
  cancellation.throwIfAborted()
  if (ctx.agents.get(specification.sessionId) !== undefined)
    throw unavailable(SESSION_SOURCE_NOT_READY, 'Live Session appeared during offline acquisition')
  const target = await classifyOfflineTarget(acquisition, held)
  cancellation.throwIfAborted()
  let source: Reader
  try {
    source = open(held, specification)
  } catch (cause) {
    // No source object was delivered. Only the actual guard is known and retained;
    // a factory function is not proof of owning or observing a hidden worker's exit.
    acquisition.released = false
    throw cause
  }
  acquisition.resource = source // Transfer the real returned resource before any later construction/await.
  const read = new OfflineRead(
    source,
    ctx,
    persistence,
    specification,
    (source, body, signal, assertCurrent) =>
      consume(source, body, target.target, signal, assertCurrent),
    cancellation,
  )
  acquisition.resource = read
  return read.result
}

/** Join the original resource before guard release. Only unproven actual responsibility
 * enters the existing process anchor; released diagnostics remain outward errors only. */
async function closeOfflineResources(
  acquisition: OfflineAcquisition,
  failure: { cause: unknown } | undefined,
): Promise<void> {
  const { resource, guard, paths, cleanupErrors, retained, faults } = acquisition
  if (resource !== undefined) {
    try {
      const closure = await resource.close()
      if (closure.release !== 'released') acquisition.released = false
      cleanupErrors.push(
        ...closure.errors.filter(
          (cause) => failure === undefined || !Object.is(cause, failure.cause),
        ),
      )
      if (resource instanceof OfflineRead) retained.push(...resource.resources())
      else retained.push(resource)
    } catch (cause) {
      acquisition.released = false
      cleanupErrors.push(cause)
      retained.push(resource)
    }
  }
  if (guard !== undefined && acquisition.released) {
    try {
      await guard.release()
    } catch (cause) {
      acquisition.released = false
      cleanupErrors.push(cause)
    }
  }
  if (!acquisition.released && guard !== undefined && paths !== undefined) {
    const errors = [...(failure === undefined ? [] : [failure.cause]), ...cleanupErrors]
    faults.retain({
      identity: guard,
      paths,
      source: 'file-operation',
      outcome: 'unproven',
      resources: [guard, ...retained],
      errors,
    })
  }
}

/** Pure outward settlement after every known IO/close actual has settled. A remains
 * primary while all independent B errors are retained without assuming A is defined. */
function offlineOutcome<T>(
  acquisition: OfflineAcquisition,
  value: { readonly result: T } | undefined,
  failure: { cause: unknown } | undefined,
): T {
  const { cleanupErrors } = acquisition
  if (failure !== undefined) {
    const secondary = cleanupErrors.filter((cause) => !Object.is(cause, failure.cause))
    if (secondary.length !== 0)
      throw new AggregateError(
        [failure.cause, ...secondary],
        'Offline source work and cleanup failed',
        { cause: failure.cause },
      )
    throw failure.cause
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0]
  if (cleanupErrors.length > 1)
    throw new AggregateError(cleanupErrors, 'Offline source cleanup failed', {
      cause: cleanupErrors[0],
    })
  if (!acquisition.released) throw new Error('Offline source resources have no release proof')
  if (value === undefined) throw new Error('Offline source returned no actual material')
  return value.result
}

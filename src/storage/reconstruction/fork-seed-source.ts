import type { Context } from '@deepseek-ai/cordis'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {
  SessionHandle,
  SessionHandleReadResult,
  SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { getStorageFaultRetention } from '../core/fault-retention.js'
import { SESSION_SOURCE_NOT_READY } from '../core/offline-session-read.js'
import type { Binding, SourcePin } from '../core/owner.js'
import { sessionPaths } from '../core/paths.js'
import { detachReconstructionPrefix } from './reconstruction-collector.js'
import type { SessionStore } from '../session-store.js'
import { tryAcquireTargetGuard } from '../core/target-guard.js'
import type { RawCut, StorageRoot } from '../primitives.js'
import type { RawRef } from '../core/source-types.js'

interface OriginalSeedSource {
  readonly canonicalRoot: StorageRoot
  readonly sessionId: string
  readonly rawEnd: RawCut
  readonly refs: readonly RawRef[]
}

/** Borrowed references for this one read; no source/owner capability or copied body. */
interface SeedReadContext {
  readonly persistence: SessionPersistence
  readonly source: OriginalSeedSource
  readonly signal: AbortSignal
  readonly current: () => void
}

function prefix(
  result: SessionHandleReadResult,
  source: OriginalSeedSource,
  header: SessionHeader,
  inherited: SessionLogOffset,
): readonly SessionEvent[] {
  if (
    !Number.isSafeInteger(inherited) ||
    inherited < 0 ||
    inherited > result.events.length ||
    (!header.isSeeded && inherited !== 0)
  ) {
    throw new Error('Original fork seed has invalid public inherited metadata')
  }
  const events = detachReconstructionPrefix(result, source.rawEnd)
  if (events.length === 0 || deriveEventMessage(events.at(-1)!) === null)
    throw new TypeError('Original fork boundary is not an actual message')
  if (source.refs.length !== source.rawEnd)
    throw new Error('Original fork seed has incomplete accepted raw references')
  for (const [seq, event] of events.entries()) {
    const ref = source.refs[seq]!
    if (
      ref.seq !== seq ||
      ref.eventType !== event.type ||
      ref.eventHash !== canonicalJsonHash(event).hash
    ) {
      throw new Error('Original fork seed differs from the complete target raw source')
    }
  }
  return events
}

/** Read only bytes already promised by the complete target. No parent's current S/business
 * facts, prices, summaries or current SQL R/D health participates in this original seed.
 * The enclosing actual factory is registered before calling; this lexical operation owns
 * each issued read/close and gives back only its own Pin/guard before child SDK acquisition. */
export function readOriginalForkSeed(
  ctx: Context,
  binding: Binding<SessionStore> | null,
  source: OriginalSeedSource,
  signal: AbortSignal,
): Promise<readonly SessionEvent[]> {
  signal.throwIfAborted()
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('Original fork seed persistence is unavailable')
  const current = () => {
    signal.throwIfAborted()
    ctx.fiber.assertActive()
    if (ctx.get('sessionPersistence')?.identity !== persistence.identity)
      throw new Error('Original fork seed persistence instance changed')
  }
  const context = { persistence, source, signal, current }
  if (binding !== null) {
    binding.assertPublished()
    const owner = binding.coordinator
    const agent = owner.agent
    if (
      agent.id !== source.sessionId ||
      ctx.agents.get(agent.id) !== agent ||
      owner.canonicalRoot !== source.canonicalRoot ||
      owner.persistenceIdentity !== persistence.identity
    )
      throw new Error('Original fork seed belongs to another live source Owner')
    const expectedHeader = structuredClone(agent.session.header)
    const expectedInherited = agent.session.inheritedEventCount
    return readLiveForkSeed(binding, context, expectedHeader, expectedInherited)
  }
  const noLiveSource = () => {
    current()
    if (
      ctx.agents.get(SessionId(source.sessionId)) !== undefined ||
      ctx.sessions.get(SessionId(source.sessionId)) !== undefined
    ) {
      throw Object.assign(
        new Error('Live original fork seed requires its healthy published Binding'),
        { code: SESSION_SOURCE_NOT_READY },
      )
    }
  }
  noLiveSource()
  return readOfflineForkSeed(context, noLiveSource)
}

/** The actual Binding execution borrows one Pin through checkpoint, read and close. */
function readLiveForkSeed(
  binding: Binding<SessionStore>,
  context: SeedReadContext,
  expectedHeader: SessionHeader,
  expectedInherited: SessionLogOffset,
): Promise<readonly SessionEvent[]> {
  const { signal, current } = context
  const agent = binding.coordinator.agent
  return binding.run(async (bindingSignal) => {
    const cancellation = AbortSignal.any([bindingSignal, signal])
    const pin = binding.borrowSource()
    let failure: { cause: unknown } | undefined
    try {
      if (!(await pin.run(() => agent.ctx.sessions.flush(agent.session))))
        throw new Error('Original live seed has no Session checkpoint owner')
      current()
      cancellation.throwIfAborted()
      return await pin.run(() =>
        readLiveSeedHandle(context, pin, agent.id, expectedHeader, expectedInherited, cancellation),
      )
    } catch (cause) {
      failure = { cause }
      throw cause
    } finally {
      try {
        await pin.release()
      } catch (cause) {
        if (failure !== undefined)
          throw new AggregateError([failure.cause, cause], 'Original seed and Pin return failed', {
            cause: failure.cause,
          })
        throw cause
      }
    }
  })
}

/** This one already registered Pin operation owns its acquired public handle lexically. */
async function readLiveSeedHandle(
  context: SeedReadContext,
  pin: SourcePin,
  sessionId: SessionHeader['id'],
  expectedHeader: SessionHeader,
  expectedInherited: SessionLogOffset,
  cancellation: AbortSignal,
): Promise<readonly SessionEvent[]> {
  const { persistence, source, current } = context
  const handle = await persistence.open(sessionId, 'read')
  let work: { cause: unknown } | undefined
  try {
    current()
    cancellation.throwIfAborted()
    const header = structuredClone(handle.header)
    const inherited = handle.inheritedEventCount
    if (
      handle.id !== sessionId ||
      handle.access !== 'read' ||
      handle.header.id !== sessionId ||
      canonicalJson({ ...handle.header, delegationDepth: handle.header.delegationDepth ?? 0 }) !==
        canonicalJson({
          ...expectedHeader,
          delegationDepth: expectedHeader.delegationDepth ?? 0,
        }) ||
      handle.inheritedEventCount !== expectedInherited
    )
      throw new Error('Original live seed read metadata changed')
    const result = await handle.read(0)
    current()
    cancellation.throwIfAborted()
    return prefix(result, source, header, inherited)
  } catch (cause) {
    work = { cause }
    throw cause
  } finally {
    try {
      await pin.closeReadHandle(handle)
    } catch (cause) {
      if (work !== undefined)
        throw new AggregateError([work.cause, cause], 'Original seed read and close failed', {
          cause: work.cause,
        })
      throw cause
    }
  }
}

/** No live source falls back here. Only this existing-only guard/read/close is owned;
 * original read A and independent cleanup B stay separate until their actual exits. */
async function readOfflineForkSeed(
  context: SeedReadContext,
  noLiveSource: () => void,
): Promise<readonly SessionEvent[]> {
  const { persistence, source } = context
  const paths = sessionPaths(source.canonicalRoot, source.sessionId)
  const faults = getStorageFaultRetention()
  let guard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
  let handle: SessionHandle | undefined
  let reading: Promise<SessionHandleReadResult> | undefined
  let closing: Promise<void> | undefined
  let value: readonly SessionEvent[] | undefined
  let failure: { cause: unknown } | undefined
  const cleanup: unknown[] = []
  try {
    guard = await tryAcquireTargetGuard(paths, true)
    noLiveSource()
    if (guard === undefined) throw new Error('Original fork seed has no existing source guard')
    handle = await persistence.open(SessionId(source.sessionId), 'read')
    noLiveSource()
    if (
      handle.id !== source.sessionId ||
      handle.access !== 'read' ||
      handle.header.id !== source.sessionId
    )
      throw new Error('Original offline seed handle belongs to another Session')
    const header = structuredClone(handle.header)
    const inherited = handle.inheritedEventCount
    reading = handle.read(0)
    const result = await reading
    noLiveSource()
    value = prefix(result, source, header, inherited)
  } catch (cause) {
    failure = { cause }
  } finally {
    let released = true
    if (handle !== undefined) {
      try {
        closing = handle.close()
        await closing
      } catch (cause) {
        released = false
        cleanup.push(cause)
      }
    }
    if (guard !== undefined) {
      if (!released)
        faults.retain({
          identity: handle!,
          paths,
          source: 'file-operation',
          outcome: 'unproven',
          resources: [guard, handle, reading, closing],
          errors: [...(failure === undefined ? [] : [failure.cause]), ...cleanup],
        })
      else {
        try {
          await guard.release()
        } catch (cause) {
          cleanup.push(cause)
        }
      }
    }
  }
  const errors = [
    ...(failure === undefined ? [] : [failure.cause]),
    ...cleanup.filter((cause) => failure === undefined || !Object.is(cause, failure.cause)),
  ]
  if (errors.length !== 0)
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, 'Original offline fork seed and cleanup failed', {
          cause: errors[0],
        })
  return value!
}

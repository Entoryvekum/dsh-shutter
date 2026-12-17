import { ForkTargetExecution } from './fork-execution.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ForkSessionTargetInput, ForkTargetServices } from './session-target-contract.js'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import type { SessionFileSource } from '../core/files.js'
import type { FileResource } from '../core/file-resource.js'
import type { SessionInitializationRead } from './session-initialization-types.js'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import { openReconstructionSource } from './reconstruction-source.js'
import { rawCut, rawSeq } from '../primitives.js'
import type { RawCut } from '../primitives.js'
import type { HeldTargetGuard } from '../core/store-types.js'
import type { RawRef } from '../core/source-types.js'

/** Pure same-D prefix authentication; a carrier retains its actual inherited owner range. */
function validateInheritedPage(
  refs: readonly RawRef[],
  from: number,
  count: number,
  events: readonly SessionEvent[],
  owners: ReadonlyMap<string, RawCut>,
): void {
  if (refs.length !== count)
    throw new Error('Controlled fork target has an incomplete inherited raw source')
  for (const [offset, ref] of refs.entries()) {
    const seq = from + offset
    const event = events[seq]!
    if (
      ref.seq !== seq ||
      event.seq !== seq ||
      ref.eventType !== event.type ||
      ref.eventHash !== canonicalJsonHash(event).hash
    ) {
      throw new Error(
        'Controlled fork inherited prefix conflicts with its original accepted target',
      )
    }
    const carrier = readShutterReplacement(event)
    if (carrier !== undefined) {
      const inheritedEnd = owners.get(carrier.marker.ownerSessionId)
      if (inheritedEnd === undefined || inheritedEnd <= seq)
        throw new Error('Controlled fork inherited carrier has no verified original ancestor range')
    }
  }
}

/** Only the original inherited prefix is immutable across controlled resume. This finite
 * source producer reuses its reader's real closed proof, with no second SQL close machine.
 * The same already closed public B read is then passed to ordinary child-tail recovery. */
export function openForkTargetValidation(
  options: { readonly guard: HeldTargetGuard; readonly meterSignature: string },
  target: SessionFileSource,
  material: SessionInitializationRead,
  C: RawCut,
  signal: AbortSignal,
): FileResource<void> {
  const source = openReconstructionSource({ ...options, role: target.role })
  const result = (async () => {
    signal.throwIfAborted()
    const identity = await source.ready
    signal.throwIfAborted()
    if (
      canonicalJson(identity) !== canonicalJson(target.target.identity) ||
      identity.sessionId !== material.sessionHeader.id ||
      identity.parentSessionId === null ||
      material.sessionHeader.parentSession !== identity.parentSessionId ||
      material.sessionHeader.isSeeded !== true ||
      Number(material.inheritedEventCount) !== C ||
      material.read.events.length < C
    )
      throw new Error('Controlled fork target or inherited metadata changed')
    if (C === 0 || deriveEventMessage(material.read.events[C - 1]!) === null)
      throw new TypeError('Fork boundary is not an actual message')
    const boundary = await source.captureReconstructionSource({ rawEnd: C })
    signal.throwIfAborted()
    const root = await source.readReconstructionSourceBatch({
      kind: 'initialization-root',
      boundary,
    })
    signal.throwIfAborted()
    if (
      root.kind !== 'initialization-root' ||
      !root.inheritanceOwners.some(
        (owner) => owner.ownerSessionId === identity.parentSessionId && owner.rawEnd === C,
      ) ||
      root.inheritanceOwners.some(
        (owner) => owner.ownerSessionId === identity.sessionId || owner.rawEnd > C,
      )
    ) {
      throw new Error('Controlled fork target lost its original inherited owners')
    }
    const owners = new Map(
      root.inheritanceOwners.map((owner) => [owner.ownerSessionId, owner.rawEnd]),
    )
    for (let from = 0; from < C; from += 128) {
      const end = Math.min(C, from + 128)
      const refs = await source.readRawRefs({ fromSeq: rawSeq(from), toSeq: rawCut(end) })
      signal.throwIfAborted()
      validateInheritedPage(refs, from, end - from, material.read.events, owners)
    }
  })()
  void result.catch(() => undefined)
  return { result, closed: source.closed, close: () => source.close() }
}

/** Explicit controlled fork. SDK caller ownership is the actual ownerCtx fiber; this function
 * retains only its current files/handle until transfer or proven exit. Cancellation of the
 * public waiter never retires issued IO or changes the accepted target/first fork facts. */
export function forkSessionTarget(
  ownerCtx: Context,
  startup: ForkTargetServices,
  original: ForkSessionTargetInput,
  signal?: AbortSignal,
): Promise<Agent> {
  return new ForkTargetExecution(ownerCtx, startup, original, signal).start()
}

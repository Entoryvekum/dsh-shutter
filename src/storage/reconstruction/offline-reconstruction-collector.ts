import type { Context } from '@deepseek-ai/cordis'
import { canonicalJson } from '../core/canonical-json.js'
import {
  checkReconstructionRawPrefix,
  prepareReconstructionCollectionRequest,
  readFixedReconstructionMaterial,
} from './reconstruction-collector.js'
import type {
  CollectedReconstructionSource,
  OnlineReconstructionRequest,
} from './reconstruction-collector.js'
import { withOfflineReconstructionReader } from '../core/offline-session-read.js'
import type { OfflineSessionReadSpecification } from '../core/offline-session-read.js'
import { prepareEvent } from '../core/source-events.js'
import { rawSeq, rawCut } from '../primitives.js'
import { SESSION_NEEDS_RECOVERY } from '../core/store-types.js'
import type { RawRef } from '../core/source-types.js'

export { SESSION_SOURCE_NOT_READY } from '../core/offline-session-read.js'
export interface OfflineReconstructionSource extends OfflineSessionReadSpecification {}
function unavailable(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Actual finite source collection. The shared physical scope joins every public read/close,
 * source worker and guard; selection remains source-only and compares the complete prefix. */
export function collectOfflineReconstructionSource(
  ctx: Context,
  original: OfflineReconstructionSource,
  originalRequest: OnlineReconstructionRequest,
  signal?: AbortSignal,
): Promise<CollectedReconstructionSource> {
  const request = prepareReconstructionCollectionRequest(originalRequest)
  return withOfflineReconstructionReader(
    ctx,
    original,
    async (source, body, acceptedRawEnd, signal, assertCurrent) => {
      const identity = await source.ready
      assertCurrent()
      let { events, sessionHeader, inheritedEventCount } = body
      const D = events.length
      const C = request.rawEnd
      if (C > D)
        throw new TypeError('Offline reconstruction cut exceeds the complete durable prefix')
      const commonEnd = Math.min(acceptedRawEnd, D)
      let difference: RawRef | undefined
      // No reliable public anchor is currently available. This necessary full raw metadata
      // comparison does not load unrelated activities, maintenance responses or payload bodies.
      for (let from = 0; from < commonEnd; from += 128) {
        assertCurrent()
        const end = Math.min(commonEnd, from + 128)
        const refs = await source.readRawRefs({ fromSeq: rawSeq(from), toSeq: rawCut(end) })
        if (refs.length !== end - from)
          throw new Error('Offline SQL raw references have a missing accepted seq')
        for (const [offset, ref] of refs.entries()) {
          const seq = from + offset
          if (ref.seq !== seq) throw new Error('Offline SQL raw reference sequence is corrupt')
          const actual = prepareEvent(events[seq])
          if (
            difference === undefined &&
            (ref.eventType !== actual.eventType || ref.eventHash !== actual.eventHash)
          )
            difference = ref
        }
      }
      // First prove the promised common metadata is structurally valid. A normal tail/body
      // difference must not mask a missing seq or corrupt actual parent later in that range.
      if (acceptedRawEnd !== D)
        throw unavailable(
          SESSION_NEEDS_RECOVERY,
          'Offline SQL and durable Session have different raw ends',
        )
      if (difference !== undefined)
        throw unavailable(
          SESSION_NEEDS_RECOVERY,
          'Offline durable Session diverged from its complete accepted source',
        )
      assertCurrent()
      const boundary = await source.captureReconstructionSource({ rawEnd: C })
      if (canonicalJson(boundary.source) !== canonicalJson(identity))
        throw new Error('Offline reconstruction source identity changed')
      const prefix = events.slice(0, C)
      events = [] // The unneeded D-later bodies do not span the remaining material/payload awaits.
      body = { events, sessionHeader, inheritedEventCount } // Release this callback's read-result container as well.
      const material = await readFixedReconstructionMaterial(source, boundary, signal, null)
      assertCurrent()
      return {
        input: {
          mode: request.mode,
          boundary,
          ...material,
          rawPrefix: checkReconstructionRawPrefix(prefix, C, material.facts),
          initialRoutes: request.initialRoutes,
        },
        sessionHeader,
        inheritedEventCount,
      }
    },
    signal,
  )
}

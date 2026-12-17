import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RawRefRange } from '../storage/core/source-types.js'
import { rawCut, rawSeq } from '../storage/primitives.js'

/** Pure validation of the SDK's current borrowed window. Coarse transport type decides
 * whether an entry is durable; an integer transient seq is never a SQL source position.
 * No history/body copy, cursor, synthetic closer acceptance or persistent state is created. */
export function readLoadedRawRange(entries: readonly SessionEventLikeEntry[]): RawRefRange | null {
  let first: number | undefined
  let previous: number | undefined
  for (const entry of entries) {
    if (entry.type === 'transient') continue
    if (entry.type !== 'event') throw new TypeError('Unknown SDK event-window entry kind')
    const seq = rawSeq(entry.event.seq)
    if (previous !== undefined && seq !== previous + 1)
      throw new Error('Loaded Session event window is not contiguous')
    first ??= seq
    previous = seq
  }
  return first === undefined
    ? null
    : Object.freeze({ fromSeq: rawSeq(first), toSeq: rawCut(previous! + 1) })
}

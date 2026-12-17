import { PREPARATION_TOKEN_THRESHOLD } from '../economics/volume.js'
import { activityBasis } from '../storage/primitives.js'
import type { BlockNumber } from '../storage/primitives.js'
import type {
  SummaryBatchTargets,
  MissingRecoveryVolume,
  SummarySelection,
} from '../storage/accounting/context-types.js'

/** Normal prechecks supply measured volumes. Recovery can fill gaps lazily between yields.
 * Only local accumulators live here. Accepted samples and results govern a later restart. */
export async function* summaryBatches(
  targets: SummaryBatchTargets,
  signal: AbortSignal,
  measure?: (missing: MissingRecoveryVolume) => Promise<number>,
): AsyncGenerator<SummarySelection> {
  signal.throwIfAborted()
  if (targets.initial !== null) yield targets.initial
  let numbers: BlockNumber[] = []
  let tokens = 0n
  for (const target of targets.pending) {
    signal.throwIfAborted()
    let volume = target.volume
    if (typeof volume !== 'number') {
      if (!measure) throw new Error('Precheck lost its first volume sample')
      volume = await measure(volume)
    }
    numbers.push(target.blockNumber)
    tokens += BigInt(volume)
    if (tokens < PREPARATION_TOKEN_THRESHOLD) continue
    yield {
      context: { basisActivityId: activityBasis(target.sealActivityId) },
      sourceEndActivityId: target.sealActivityId,
      blockNumbers: numbers,
    }
    numbers = []
    tokens = 0n
  }
}

import type { Overview } from '../storage/reads/overview.js'
import type { UIStatistics } from './protocol.js'

/** Pure formatting of one accepted same-view statistics row. No Session history, page count,
 * current price, Native measurement or display cache can establish these completions. */
export function readStatistics(overview: Overview): UIStatistics {
  const values = overview.statistics
  return {
    total: values.sealedBlocks,
    processed: values.summarizedBlocks,
    reduced: values.reducedBlocks,
    minimal: values.minimalBlocks,
    distilled: values.distilledBlocks,
    hidden: values.hiddenBlocks,
    compressions: values.completedCompressions,
  }
}

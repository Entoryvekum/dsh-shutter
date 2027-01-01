import { activityBasis, activityId, blockNumber } from '../storage/primitives.js'
import type { BlockRepresentation } from '../storage/primitives.js'
import type {
  BlockSample,
  SessionStatistics,
  VolumeSummary,
} from '../storage/accounting/economic-model.js'
import { exactInteger, integer, signedInteger } from './amount.js'

export const PREPARATION_TOKEN_THRESHOLD = 64_000

/** First batch ends at the earliest adopted context whose own estimate reaches the target. */
export function initialSummaryIndex<T>(
  contexts: readonly T[],
  estimate: (context: T) => number,
): number {
  return contexts.findIndex((context) => estimate(context) >= PREPARATION_TOKEN_THRESHOLD)
}

/** Pure validation of an accepted sample; none of its nullable components are invented here. */
export function validateBlockSample(sample: BlockSample): void {
  activityId(sample.activityId)
  blockNumber(sample.blockNumber)
  activityId(sample.contextMeasurementActivityId)
  activityBasis(sample.basisActivityId)
  if (
    sample.basisActivityId >= sample.contextMeasurementActivityId ||
    sample.contextMeasurementActivityId >= sample.activityId
  ) {
    throw new Error('Block sample has unordered context sources')
  }
  for (const name of ['rawContextTokens', 'hiddenContextTokens', 'prefixContextTokens'] as const)
    integer(sample[name], name)
  if (sample.sourceRepresentation === 'distilled')
    integer(sample.distilledContextTokens!, 'distilled context tokens')
  else if (sample.distilledContextTokens !== undefined)
    throw new Error('Unexpected distilled sample')
  const prepared = sample.ratingActivityId !== null
  if (
    prepared !== (sample.reducedContextTokens !== null) ||
    prepared !== (sample.minimalContextTokens !== null)
  ) {
    throw new Error('Block sample has incomplete representation evidence')
  }
  if (prepared) {
    activityId(sample.ratingActivityId!)
    if (sample.ratingActivityId! >= sample.activityId)
      throw new Error('Block sample rating is not an earlier fact')
    integer(sample.reducedContextTokens!, 'reduced context tokens')
    integer(sample.minimalContextTokens!, 'minimal context tokens')
  }
  if (
    !['raw', 'reduced', 'minimal', 'distilled', 'hidden'].includes(sample.sourceRepresentation) ||
    (!prepared && sample.sourceRepresentation !== 'raw')
  )
    throw new Error('Invalid block sample source representation')
}

/** Pure U1-V difference; first selection, protected membership and late acceptance belong to the writer. */
export function sampleVolumeTokens(sample: BlockSample): number {
  validateBlockSample(sample)
  return exactInteger(
    BigInt(sample.rawContextTokens) - BigInt(sample.hiddenContextTokens),
    'sample volume',
  )
}

/** Pure original next-tier difference, independent of a later, deeper model choice. */
export function nextRepresentationReduction(sample: BlockSample): number {
  validateBlockSample(sample)
  if (sample.ratingActivityId === null)
    throw new Error('Known candidate lacks a complete prepared sample')
  switch (sample.sourceRepresentation) {
    case 'raw':
      return exactInteger(
        BigInt(sample.rawContextTokens) - BigInt(sample.reducedContextTokens!),
        'raw reduction',
      )
    case 'reduced':
      return exactInteger(
        BigInt(sample.reducedContextTokens!) - BigInt(sample.minimalContextTokens!),
        'reduced reduction',
      )
    case 'minimal':
      return exactInteger(
        BigInt(sample.minimalContextTokens!) - BigInt(sample.hiddenContextTokens),
        'minimal reduction',
      )
    case 'distilled':
      return exactInteger(
        BigInt(sample.distilledContextTokens!) - BigInt(sample.hiddenContextTokens),
        'distilled reduction',
      )
    case 'hidden':
      throw new Error('Hidden sample cannot enter a downgrade interval')
  }
}

/** Pure lookup in one complete fixed sample; these are whole-context readings, not block body lengths. */
export function representationTokens(
  sample: BlockSample,
  representation: BlockRepresentation,
): number {
  validateBlockSample(sample)
  switch (representation) {
    case 'raw':
      return sample.rawContextTokens
    case 'hidden':
      return sample.hiddenContextTokens
    case 'reduced':
      if (sample.reducedContextTokens === null)
        throw new Error('Reduced representation lacks its fixed sample')
      return sample.reducedContextTokens
    case 'minimal':
      if (sample.minimalContextTokens === null)
        throw new Error('Minimal representation lacks its fixed sample')
      return sample.minimalContextTokens
    case 'distilled':
      if (sample.distilledContextTokens === undefined) throw new Error('Missing distilled source')
      return sample.distilledContextTokens
    default:
      throw new Error('Unknown sample representation')
  }
}

/** Validate the scoped aggregate before selecting individual sealed blocks.
 * An incomplete measurement is never equivalent to a zero contribution. */
export function validatePreparationVolume(stats: SessionStatistics, volume: VolumeSummary): void {
  for (const field of [
    'sealedBlocks',
    'summarizedBlocks',
    'reducedBlocks',
    'minimalBlocks',
    'distilledBlocks',
    'hiddenBlocks',
    'completedCompressions',
  ] as const)
    integer(stats[field], field)
  signedInteger(stats.compressibleTokens, 'compressible tokens')
  if (
    stats.summarizedBlocks > stats.sealedBlocks ||
    BigInt(stats.reducedBlocks) +
      BigInt(stats.minimalBlocks) +
      BigInt(stats.distilledBlocks) +
      BigInt(stats.hiddenBlocks) >
      BigInt(stats.summarizedBlocks)
  ) {
    throw new Error('Inconsistent block statistics')
  }
  signedInteger(volume.pendingTokens, 'pending volume')
  integer(volume.pendingMeasurements, 'pending volume measurements')
  const pendingCount = stats.sealedBlocks - stats.summarizedBlocks
  if (
    volume.pendingMeasurements > pendingCount ||
    (pendingCount === 0 && volume.pendingTokens !== 0)
  ) {
    throw new Error('Inconsistent pending volume')
  }
}

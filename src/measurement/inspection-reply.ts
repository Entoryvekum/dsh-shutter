import { array, fields, integer } from './values.js'
import type {
  InspectionShape,
  MeterBlockCoverage,
  MeterComparedInputs,
  MeterInspectedInput,
  MeterInspectionResult,
} from './types.js'

function blockReply(value: unknown, id: string, inputTokens: number): MeterBlockCoverage {
  const block = fields(value, ['id', 'ranges', 'start', 'end'])
  if (block.id !== id) throw new TypeError('inspection block identity differs')
  let lastEnd = -1 // Local ordered-range validation only; no source state is retained.
  const ranges = array(block.ranges).map((value) => {
    const range = fields(value, ['start', 'end'])
    const start = integer(range.start)
    const end = integer(range.end)
    if (start >= end || start <= lastEnd || end > inputTokens) {
      throw new TypeError('invalid inspection token cover')
    }
    lastEnd = end
    return Object.freeze({ start, end })
  })
  const start = ranges[0]?.start ?? null
  const end = ranges.at(-1)?.end ?? null
  if (block.start !== start || block.end !== end) {
    throw new TypeError('inspection cover bounds differ')
  }
  return Object.freeze({ id, ranges: Object.freeze(ranges), start, end })
}

function inputReply(
  value: unknown,
  wanted: InspectionShape['inputs'][number],
): MeterInspectedInput {
  const input = fields(value, ['id', 'inputHash', 'inputTokens', 'blocks'])
  if (
    input.id !== wanted.id ||
    typeof input.inputHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(input.inputHash)
  ) {
    throw new TypeError('inspection input identity/hash differs')
  }
  const inputTokens = integer(input.inputTokens)
  const wireBlocks = array(input.blocks)
  if (wireBlocks.length !== wanted.blocks.length) {
    throw new TypeError('inspection block cardinality differs')
  }
  const blocks = wireBlocks.map((value, index) =>
    blockReply(value, wanted.blocks[index]!, inputTokens),
  )
  return Object.freeze({
    id: wanted.id,
    inputHash: Buffer.from(input.inputHash, 'hex').toString('base64url'),
    inputTokens,
    blocks: Object.freeze(blocks),
  })
}

function comparisonReply(
  value: unknown,
  wanted: InspectionShape['comparisons'][number],
  byId: ReadonlyMap<string, MeterInspectedInput>,
): MeterComparedInputs {
  const comparison = fields(value, [
    'id',
    'sharedPrefixTokens',
    'leftIsPrefix',
    'rightIsPrefix',
    'firstDifferenceTokens',
  ])
  const left = byId.get(wanted.left)!
  const right = byId.get(wanted.right)!
  const sharedPrefixTokens = integer(comparison.sharedPrefixTokens)
  const firstDifferenceTokens = integer(comparison.firstDifferenceTokens)
  if (
    comparison.id !== wanted.id ||
    sharedPrefixTokens > Math.min(left.inputTokens, right.inputTokens) ||
    comparison.leftIsPrefix !== (sharedPrefixTokens === left.inputTokens) ||
    comparison.rightIsPrefix !== (sharedPrefixTokens === right.inputTokens) ||
    firstDifferenceTokens !== sharedPrefixTokens
  ) {
    throw new TypeError('inspection comparison differs from its full inputs')
  }
  return Object.freeze({
    id: wanted.id,
    sharedPrefixTokens,
    firstDifferenceTokens,
    leftIsPrefix: comparison.leftIsPrefix,
    rightIsPrefix: comparison.rightIsPrefix,
  })
}

/** Validate and detach the entire reply before publishing any result. Missing coverage
 * remains null, not zero; different blocks may legitimately overlap. Pure decoding only. */
export function inspectionReply(value: unknown, expected: InspectionShape): MeterInspectionResult {
  const reply = fields(value, ['inputs', 'comparisons'])
  const wireInputs = array(reply.inputs)
  const wireComparisons = array(reply.comparisons)
  if (
    wireInputs.length !== expected.inputs.length ||
    wireComparisons.length !== expected.comparisons.length
  ) {
    throw new TypeError('inspection result cardinality differs')
  }
  const inputs = wireInputs.map((value, index) => inputReply(value, expected.inputs[index]!))
  const byId = new Map(inputs.map((input) => [input.id, input]))
  const comparisons = wireComparisons.map((value, index) =>
    comparisonReply(value, expected.comparisons[index]!, byId),
  )
  return Object.freeze({ inputs: Object.freeze(inputs), comparisons: Object.freeze(comparisons) })
}

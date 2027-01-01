import { z } from 'zod'
import { canonicalJson } from '../core/canonical-json.js'
import {
  assertUniqueReconstructionIds,
  validateReconstructionFactSources,
} from './fact-ingress-validation.js'
import type {
  ReadReconstructionSourceBatch,
  ReconstructionBoundary,
  ReconstructionFact,
} from './reconstruction-types.js'

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const id = count.min(1)
const nullableId = id.nullable()
const nullableCount = count.nullable()
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const encoded = z
  .string()
  .refine(
    (value) =>
      /^[A-Za-z0-9_-]{43}$/.test(value) &&
      Buffer.from(value, 'base64url').toString('base64url') === value,
  )
const status = z.enum(['known', 'not-applicable', 'unknown', 'approximate', 'omitted-positive'])
const representation = z.enum(['raw', 'reduced', 'minimal', 'distilled', 'hidden'])
const raw = z.strictObject({
  activityId: id,
  seq: count.max(Number.MAX_SAFE_INTEGER - 1),
  eventType: z.string().min(1),
  eventHash: digest,
})
const rating = z.strictObject({
  blockNumber: id,
  retentionLevel: count.max(4),
  foregroundHistoryMeasurementActivityId: id,
})
const cache = z.strictObject({
  referenceStatus: z.enum(['none', 'observed', 'intent-assumed']),
  referenceInputHash: encoded.nullable(),
  sharedPrefixTokens: nullableCount,
  estimationRule: z.literal('ideal-prefix-v1'),
})
const hot = z.strictObject({
  status: z.enum(['no-prior', 'known', 'unsupported-prefix', 'unknown']),
  referenceInputHash: encoded.nullable(),
  referenceInputTokens: nullableCount,
  normalMissTokens: nullableCount,
})
const foregroundEnd = z.strictObject({
  startActivityId: id,
  endKind: z.enum(['committed', 'abandoned']),
  pullObserved: z.boolean().nullable(),
  endPayloadId: digest.nullable(),
})
const sample = z.strictObject({
  activityId: id,
  blockNumber: id,
  contextMeasurementActivityId: id,
  basisActivityId: count,
  ratingActivityId: nullableId,
  sourceRepresentation: representation,
  rawContextTokens: count,
  reducedContextTokens: nullableCount,
  minimalContextTokens: nullableCount,
  distilledContextTokens: count.optional(),
  hiddenContextTokens: count,
  prefixContextTokens: count,
})
const boundary = z.strictObject({
  source: z.strictObject({
    sessionId: z.string().min(1),
    meterSignature: z.string().min(1),
    parentSessionId: z.string().min(1).nullable(),
    enrollmentActivityId: id,
  }),
  S: count,
  C: count,
  T: count,
  allocationFloor: count,
})
const price = z.strictObject({
  activityId: id,
  routeId: id,
  tokenCorrection: z.number().finite().positive().optional(),
  fixedCost: z.number().finite().nonnegative(),
  tiers: z
    .array(
      z.strictObject({
        tierOrdinal: count,
        lowerBoundTokens: count,
        hitPrice: z.number().finite().nonnegative(),
        missPrice: z.number().finite().nonnegative(),
        outputPrice: z.number().finite().nonnegative(),
      }),
    )
    .min(1),
})
const tierBoundary = z.strictObject({
  routeId: id,
  priceActivityId: id,
  resetActivityId: id,
  tierOrdinal: id,
  crossingSettlementActivityId: id,
  inputTokens: count,
  normalMissTokens: nullableCount,
  hotReferenceInputHash: encoded.nullable(),
  supportStatus: z.enum(['hot-append', 'unsupported-prefix', 'unknown']),
})
const part = z.union([
  z.strictObject({ ordinal: count, sourceEventActivityId: id }),
  z.strictObject({ ordinal: count, payloadId: digest }),
  z.strictObject({ ordinal: count, responseEndActivityId: id }),
])
const choice = z.union([
  z.strictObject({
    blockNumber: id,
    hash: encoded,
    targetRepresentation: z.literal('distilled'),
    retentionLevel: z.literal(4),
    distillation: z
      .strictObject({ payloadId: digest, contextTokens: count, hiddenTokens: count })
      .optional(),
  }),
  z.strictObject({
    blockNumber: id,
    hash: encoded,
    targetRepresentation: z.literal('hidden'),
    retentionLevel: z.null(),
  }),
  z.strictObject({
    blockNumber: id,
    hash: encoded,
    targetRepresentation: z.enum(['raw', 'reduced', 'minimal']),
    retentionLevel: id.max(4),
  }),
])
const amount = z.number().finite().nullable()
const frozenDecision = z.strictObject({
  decisionKey: z.string().min(1),
  Hkv: amount,
  Hquality: amount,
  J: amount,
  Bnow: amount,
  Kcache: amount,
  HStatus: status,
  qualityStatus: status,
  JStatus: status,
  BStatus: status,
  KStatus: status,
  modelRule: z.string().min(1),
  netMeasurementActivityId: nullableId,
})
const cacheEvidence = z.strictObject({
  routeId: id,
  priceActivityId: nullableId,
  postTierOrdinal: nullableCount,
  referenceStatus: z.enum(['none', 'observed', 'uncertain']),
  referenceInputHash: encoded.nullable(),
  sharedPrefixTokens: nullableCount,
  rewritePosition: count,
  rebuildTokens: nullableCount,
  intersectionStatus: z.enum(['none', 'known', 'unknown']),
  referenceAlternativesJson: z.string().nullable(),
})
const term = z.strictObject({
  tierOrdinal: id,
  boundarySettlementActivityId: nullableId,
  previewMeasurementActivityId: nullableId,
  supportStartActivityId: count,
  priorEvidenceCalls: count,
  inputTokens: count,
  normalMissTokens: nullableCount,
  hotReferenceInputHash: encoded.nullable(),
  outputMeasurementActivityId: nullableId,
  termStatus: z.enum([
    'known',
    'not-applicable',
    'unknown',
    'approximate',
    'omitted-positive',
    'unsupported-prefix',
  ]),
})
const measurement = z.strictObject({
  kind: z.enum(['call', 'context', 'plan', 'after']),
  dependsOnActivityId: id,
  basisActivityId: count,
  controlOverrides: z.string().nullable(),
  inputTokens: count,
  reasoningTokens: nullableCount,
  visibleOutputTokens: nullableCount,
  cacheRead: nullableCount,
  cacheWrite: nullableCount,
  priceActivityId: nullableId,
  tierOrdinal: nullableCount,
  foregroundHistoryMeasurementActivityId: nullableId,
  baselineMeasurementActivityId: nullableId,
  decisionTaskStartActivityId: nullableId,
})
const instruction = z.union([
  z.strictObject({
    activityId: id,
    kind: z.literal('silence'),
    resumesActivityId: z.null(),
    referenceTaskStartActivityId: nullableId,
    reasonJson: z.string().nullable(),
  }),
  z.strictObject({
    activityId: id,
    kind: z.literal('resume'),
    resumesActivityId: id,
    referenceTaskStartActivityId: z.null(),
    reasonJson: z.string().nullable(),
  }),
])
function activity<K extends string, S extends z.ZodRawShape>(kind: K, fields: S) {
  return z.strictObject({
    kind: z.literal(kind),
    activityId: id,
    resultOfActivityId: nullableId,
    ...fields,
  })
}
// The union is closed on actual activity kinds, not table names or caller-selected columns.
const fact = z.discriminatedUnion('kind', [
  activity('raw-event', {
    raw,
    original: z.strictObject({ blockNumber: id }).nullable(),
    userInput: z.strictObject({ eventActivityId: id }).nullable(),
    openedTools: z.array(z.strictObject({ toolCallId: z.string().min(1) })),
    closedTools: z.array(z.strictObject({ eventActivityId: id, toolCallId: z.string().min(1) })),
    foregroundEnd: foregroundEnd.nullable(),
    settlement: z
      .strictObject({
        routeId: id,
        hasBillingEvidence: z.boolean(),
        priceActivityId: nullableId,
        tierOrdinal: nullableCount,
      })
      .nullable(),
    receipt: z.strictObject({ decisionActivityId: id, blockNumber: id }).nullable(),
    ratings: z.array(rating),
    tierBoundaries: z.array(tierBoundary),
  }),
  activity('enrollment', {}),
  activity('block-seal', {
    blockNumber: id,
    endRaw: raw,
    foregroundHistoryMeasurementActivityId: id,
  }),
  activity('foreground-request-start', {
    routeId: id,
    inputBasisActivityId: count,
    generationOptions: z.json(),
    inputOverridePayloadId: digest.nullable(),
    cache,
    hot,
  }),
  activity('foreground-request-end', { end: foregroundEnd }),
  activity('summary-batch-start', {
    sourceEndActivityId: id,
    basisActivityId: count,
    instructionPayloadId: digest,
    blockNumbers: z.array(id).min(1),
  }),
  activity('summary-batch-end', {
    batchStartActivityId: id,
    results: z
      .array(
        z.strictObject({
          blockNumber: id,
          reducedPayloadId: digest,
          minimalPayloadId: digest,
          auditPayloadId: digest,
          acceptedAtValidationActivityId: id,
        }),
      )
      .min(1),
    ratings: z.array(rating),
  }),
  activity('maintenance-call-start', {
    taskStartActivityId: id,
    routeId: id,
    generationOptions: z.json(),
    baseCallStartActivityId: nullableId,
    parts: z.array(part),
    cache,
  }),
  activity('maintenance-call-end', {
    startActivityId: id,
    endKind: z.enum(['complete', 'error', 'cancelled']),
    pullObserved: z.boolean().nullable(),
    response: z.json(),
  }),
  activity('summary-validation', {
    callEndActivityId: id,
    diagnostic: z.json(),
    targets: z
      .array(
        z.strictObject({
          blockNumber: id,
          status: z.enum(['accepted', 'partial', 'rejected', 'retry-batch']),
          reason: z.json(),
        }),
      )
      .min(1),
  }),
  activity('decision-task-start', {
    contextMeasurementActivityId: id,
    foregroundHistoryMeasurementActivityId: id,
    schedulingRouteId: id,
    force: z.boolean(),
    targets: z.array(z.strictObject({ blockNumber: id, measurementActivityId: id })).min(1),
  }),
  activity('decision', {
    taskStartActivityId: id,
    record: frozenDecision,
    choices: z.array(choice).min(1),
    authorizedBlockNumbers: z.array(id),
    cacheEvidence: z.array(cacheEvidence),
    tierTerms: z.array(term),
    uncachedTargets: z.array(
      z.strictObject({
        blockNumber: id,
        classification: z.enum(['uncached', 'cached', 'excluded-boundary', 'unknown']),
        rangeStart: count,
        rangeEnd: count,
      }),
    ),
    ratings: z.array(rating),
  }),
  activity('local-measurement', {
    measurement,
    completion: z.strictObject({ receiptActivityId: id, decisionActivityId: id }).nullable(),
  }),
  activity('foreground-history-measurement', {
    dependsOnActivityId: id,
    tokens: count,
    anchorStartSeq: count,
    conversionBoundarySeq: count,
    anchorOffset: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  }),
  activity('block-measurement', {
    sample,
    interval: z.strictObject({ measurementActivityId: id, exitActivityId: nullableId }).nullable(),
  }),
  activity('provider-measurement', {
    dependsOnActivityId: id,
    priceActivityId: nullableId,
    tierOrdinal: nullableCount,
    uncachedInput: nullableCount,
    cacheRead: nullableCount,
    cacheWrite: nullableCount,
    output: nullableCount,
  }),
  activity('block-expiry', {
    blockNumber: id,
    ratingActivityId: id,
    foregroundHistoryMeasurementActivityId: id,
  }),
  activity('price-adoption', { rule: price }),
  activity('maintenance-instruction', { instruction }),
  activity('before-adoption', { decisionActivityId: id, measurementActivityId: id }),
])

/** Pure strict source material ingress. It allocates no activity or completed-source shell. */
export function prepareReconstructionFact(original: ReconstructionFact): ReconstructionFact {
  const value = fact.parse(JSON.parse(canonicalJson(original))) as ReconstructionFact
  const id = value.activityId
  const completing = [
    'foreground-request-end',
    'summary-batch-end',
    'maintenance-call-end',
    'decision',
  ].includes(value.kind)
  if (value.resultOfActivityId !== null && value.resultOfActivityId >= id)
    throw new TypeError('Source result must follow its actual start')
  if (
    completing
      ? value.resultOfActivityId === null
      : value.kind !== 'raw-event' && value.resultOfActivityId !== null
  )
    throw new TypeError('Source kind has the wrong result type')
  validateReconstructionFactSources(value)
  return value
}

/** Pure fixed-boundary ingress. A basis/floor is not required to name a surviving row. */
export function prepareReconstructionBoundary(
  original: ReconstructionBoundary,
): ReconstructionBoundary {
  const value = boundary.parse(JSON.parse(canonicalJson(original))) as ReconstructionBoundary
  if (
    value.T > value.S ||
    value.allocationFloor < value.S ||
    value.source.enrollmentActivityId > value.S
  )
    throw new TypeError('Invalid fixed reconstruction range')
  return value
}
/** Pure exact request selection, detached before a worker can issue its first SQL read. */
export function prepareReconstructionSourceBatch(
  original: ReadReconstructionSourceBatch,
): ReadReconstructionSourceBatch {
  const request = z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('prefix'), boundary, afterActivityId: count, limit: id }),
      z.strictObject({
        kind: z.literal('summary-continuation'),
        boundary,
        batchStartActivityIds: z.array(id).min(1),
      }),
      z.strictObject({
        kind: z.literal('original-prices'),
        boundary,
        callStartActivityIds: z.array(id).min(1),
      }),
      z.strictObject({ kind: z.literal('initialization-root'), boundary }),
    ])
    .parse(JSON.parse(canonicalJson(original))) as ReadReconstructionSourceBatch
  prepareReconstructionBoundary(request.boundary)
  if (request.kind === 'prefix' && request.afterActivityId > request.boundary.T)
    throw new TypeError('Prefix cursor passed its fixed end')
  if (request.kind === 'summary-continuation')
    assertUniqueReconstructionIds(request.batchStartActivityIds, 'summary roots')
  if (request.kind === 'original-prices')
    assertUniqueReconstructionIds(request.callStartActivityIds, 'call starts')
  return request
}

import { z } from 'zod'
import {
  activityBasis,
  activityId,
  blockNumber,
  rawCut,
  rawSeq,
  routeId,
} from '../storage/primitives.js'
import type { BlockPage } from '../storage/maintenance/block-types.js'
import type { MaintenanceStreamOutcome } from '../storage/accounting/call-types.js'
import type { JsonValue } from '../storage/primitives.js'
import type { Overview } from '../storage/reads/overview.js'
import type { SummaryTaskPage, SummaryTaskSelection } from '../storage/reads/summary-task-reads.js'
import type {
  DecisionTaskPage,
  DecisionTaskSelection,
} from '../storage/reads/decision-task-reads.js'
import type { CallDetails, CallDetailSelection } from '../storage/reads/call-detail-reads.js'
import { validateAmount } from '../economics/amount.js'
import { PreparationAuditSchema } from '../maintenance/preparation-records.js'

/** Browser-safe wire validation of the sole read DTOs. This validates structure, never
 * source authority, current eligibility, a SQL transaction, fees or a new completion. */
const unsigned = z.number().int().nonnegative().safe()
const signed = z.number().int().safe()
const finite = z.number().finite()
const A = z.number().int().positive().safe().transform(activityId)
const basis = unsigned.transform(activityBasis)
const number = z.number().int().positive().safe().transform(blockNumber)
const route = z.number().int().positive().safe().transform(routeId)
const seq = unsigned.transform(rawSeq)
const cut = unsigned.transform(rawCut)
const payload = z.string().regex(/^[0-9a-f]{64}$/)
const encoding = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    finite,
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
)
export const RawRangeSchema = z
  .strictObject({ fromSeq: seq, toSeq: cut })
  .refine((value) => value.fromSeq <= value.toSeq, 'Loaded raw range is reversed')
const raw = z.strictObject({ activityId: A, seq, eventType: z.string().min(1), eventHash: payload })
const representation = z.enum(['raw', 'reduced', 'minimal', 'distilled', 'hidden'])
const purpose = z.enum(['foreground', 'summary', 'decision'])
const quantities = z.strictObject({
  uncachedInput: unsigned,
  cacheRead: unsigned,
  cacheWrite: unsigned,
  output: unsigned,
})
const status = z.enum(['known', 'unknown', 'not-applicable', 'approximate', 'omitted-positive'])
export const EconomicAmountSchema = z
  .strictObject({ status, amount: finite.nullable(), knownSubtotal: finite })
  .transform((value) => {
    validateAmount(value)
    return value
  })
const quality = z
  .strictObject({
    tokenCorrection: z.number().finite().positive().optional(),
    activityId: A,
    kind: z.enum(['context', 'after']),
    basisActivityId: basis,
    dependsOnActivityId: A,
    inputTokens: unsigned,
    foregroundHistoryMeasurementActivityId: A,
    baselineMeasurementActivityId: A,
  })
  .transform(({ tokenCorrection, ...measurement }) => ({
    ...measurement,
    ...(tokenCorrection === undefined ? {} : { tokenCorrection }),
  }))
const history = z.strictObject({
  activityId: A,
  dependsOnActivityId: A,
  sourceRawEnd: cut,
  reading: z.strictObject({
    tokens: unsigned,
    anchorStartSeq: seq,
    conversionBoundarySeq: cut,
    anchorOffset: signed,
  }),
})
const sample = z.strictObject({
  activityId: A,
  blockNumber: number,
  contextMeasurementActivityId: A,
  basisActivityId: basis,
  ratingActivityId: A.nullable(),
  sourceRepresentation: representation,
  rawContextTokens: unsigned,
  reducedContextTokens: unsigned.nullable(),
  minimalContextTokens: unsigned.nullable(),
  distilledContextTokens: unsigned.optional(),
  hiddenContextTokens: unsigned,
  prefixContextTokens: unsigned,
})
const price = z
  .strictObject({
    activityId: A,
    routeId: route,
    tokenCorrection: z.number().finite().positive().optional(),
    fixedCost: finite.nonnegative(),
    tiers: z.array(
      z.strictObject({
        tierOrdinal: unsigned,
        lowerBoundTokens: unsigned,
        hitPrice: finite.nonnegative(),
        missPrice: finite.nonnegative(),
        outputPrice: finite.nonnegative(),
      }),
    ),
  })
  .transform(({ tokenCorrection, ...rule }) => ({
    ...rule,
    ...(tokenCorrection === undefined ? {} : { tokenCorrection }),
  }))
const totals = z.strictObject({
  foreground: EconomicAmountSchema,
  summary: EconomicAmountSchema,
  decision: EconomicAmountSchema,
})
const calculator = z.strictObject({
  modelRule: z.literal('ideal-prefix-v1').nullable(),
  total: EconomicAmountSchema,
  purposes: totals,
  groups: z.array(
    z.strictObject({
      priceActivityId: A,
      tierOrdinal: unsigned,
      routeId: route,
      entryActivityId: A.nullable(),
      quantities: z.strictObject({
        foreground: quantities,
        summary: quantities,
        decision: quantities,
      }),
    }),
  ),
})
const instruction = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('silence'),
    activityId: A,
    resumesActivityId: z.null(),
    referenceTaskStartActivityId: A.nullable(),
  }),
  z.strictObject({
    kind: z.literal('resume'),
    activityId: A,
    resumesActivityId: A,
    referenceTaskStartActivityId: z.null(),
  }),
])
export const OverviewSchema: z.ZodType<Overview> = z.strictObject({
  sessionId: z.string().min(1),
  enrollmentActivityId: A,
  basisActivityId: basis,
  acceptedRawEnd: cut,
  foregroundHistory: history.nullable(),
  waiting: z.strictObject({ Hkv: EconomicAmountSchema }),
  statistics: z.strictObject({
    sealedBlocks: unsigned,
    summarizedBlocks: unsigned,
    reducedBlocks: unsigned,
    minimalBlocks: unsigned,
    distilledBlocks: unsigned,
    hiddenBlocks: unsigned,
    completedCompressions: unsigned,
    compressibleTokens: signed,
  }),
  rawBlocks: unsigned,
  volume: z.strictObject({ pendingTokens: signed, pendingMeasurements: unsigned }),
  maintenance: z.strictObject({
    mode: z.enum(['normal', 'silenced']),
    instruction: instruction.nullable(),
  }),
  quality: z.strictObject({
    current: quality.nullable(),
    baseline: quality.nullable(),
    firstExhaustion: quality.nullable(),
  }),
  routes: z.array(
    z.strictObject({ routeId: route, provider: z.string().min(1), model: z.string().min(1) }),
  ),
  prices: z.array(price),
  counts: z.array(
    z.strictObject({
      routeId: route,
      purpose,
      calls: unsigned,
      openCalls: unsigned,
      localIncompleteCalls: unsigned,
      providerIncompleteCalls: unsigned,
      unassociatedSettlements: unsigned,
      lastUnassociatedSettlementActivityId: A.nullable(),
    }),
  ),
  local: calculator,
  provider: calculator,
  summaryCostRatio: z.strictObject({
    status: z.enum(['known', 'unknown', 'not-applicable']),
    value: finite.nonnegative().max(1).nullable(),
  }),
})

const block = z.strictObject({
  blockNumber: number,
  hash: encoding,
  startTagSeq: seq,
  endTagSeq: seq.nullable(),
  sealActivityId: A.nullable(),
  foregroundHistoryMeasurementActivityId: A.nullable(),
  representation,
  distillation: z
    .strictObject({
      taskStartActivityId: A,
      payloadId: payload,
      contextTokens: unsigned,
      hiddenTokens: unsigned,
    })
    .optional(),
  summary: z
    .strictObject({
      completionActivityId: A,
      reducedPayloadId: payload,
      minimalPayloadId: payload,
      auditPayloadId: payload,
    })
    .nullable(),
  rating: z
    .strictObject({
      activityId: A,
      retentionLevel: z.union([
        z.literal(0),
        z.literal(1),
        z.literal(2),
        z.literal(3),
        z.literal(4),
      ]),
      foregroundHistoryMeasurementActivityId: A,
      ratedAtTokens: unsigned,
    })
    .nullable(),
  expiryActivityId: A.nullable(),
  protection: z.strictObject({
    latestUserInputActivityId: A.nullable(),
    openToolCallIds: z.array(z.string().min(1)),
  }),
  candidateMeasurementActivityId: A.nullable(),
  volumeMeasurementActivityId: A.nullable(),
  sample: sample.nullable(),
})
export const BlockPageInputSchema = z.strictObject({
  afterNumber: number.nullable(),
  limit: unsigned.min(1).max(1000),
})
export const BlockPageSchema: z.ZodType<BlockPage> = z
  .strictObject({
    tokenCorrection: z.number().finite().positive().optional(),
    basisActivityId: basis,
    foregroundHistory: history.nullable(),
    blocks: z.array(block),
    nextAfterNumber: number.nullable(),
  })
  .transform(({ tokenCorrection, ...page }) => ({
    ...page,
    ...(tokenCorrection === undefined ? {} : { tokenCorrection }),
  }))
export const LoadedTaskSelectionSchema = z.strictObject({
  rawRange: RawRangeSchema,
  afterStartActivityId: A.nullable(),
  limit: unsigned.min(1).max(1000),
  openTaskStartActivityIds: z
    .array(A)
    .max(1000)
    .refine((values) => new Set(values).size === values.length, 'Task refresh repeats an ID'),
}) satisfies z.ZodType<SummaryTaskSelection | DecisionTaskSelection>
const summary = z.strictObject({
  startActivityId: A,
  endActivityId: A.nullable(),
  sourceEndActivityId: A,
  basisActivityId: basis,
  anchor: raw,
  displayAnchor: raw,
  awaitingForeground: z.boolean(),
  blockNumbers: z.array(number),
})
const decision = z.strictObject({
  startActivityId: A,
  endActivityId: A.nullable(),
  contextMeasurementActivityId: A,
  anchor: raw,
  compression: z
    .strictObject({
      decisionActivityId: A,
      authorizedTargets: unsigned,
      receivedTargets: unsigned,
      before: z
        .strictObject({ measurementActivityId: A, adoptionActivityId: A, inputTokens: unsigned })
        .nullable(),
      completion: z
        .strictObject({ receipt: raw, afterMeasurementActivityId: A, inputTokens: unsigned })
        .nullable(),
    })
    .nullable(),
})
const taskRange = {
  basisActivityId: basis,
  requestedRawRange: RawRangeSchema,
  rawRange: RawRangeSchema,
  acceptedRawEnd: cut,
  nextCursor: A.nullable(),
  hasMore: z.boolean(),
}
export const SummaryTaskPageSchema: z.ZodType<SummaryTaskPage> = z.strictObject({
  ...taskRange,
  items: z.array(summary),
  refreshed: z.array(summary),
})
export const DecisionTaskPageSchema: z.ZodType<DecisionTaskPage> = z.strictObject({
  ...taskRange,
  items: z.array(decision),
  refreshed: z.array(decision),
})
export const CallDetailSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('call'), startActivityId: A }),
  z.strictObject({ kind: z.literal('summary-task'), taskStartActivityId: A }),
  z.strictObject({ kind: z.literal('decision-task'), taskStartActivityId: A }),
]) satisfies z.ZodType<CallDetailSelection>
const response = z.strictObject({
  streamOutcome: z
    .strictObject({
      finish: JsonValueSchema.optional(),
      usage: JsonValueSchema.optional(),
      error: JsonValueSchema.optional(),
    })
    .refine(
      (value) => Object.values(value).every((field) => field !== undefined),
      'Optional outcome fields must be absent or actual JSON',
    )
    .transform((value) => value as MaintenanceStreamOutcome),
  assembledResponse: JsonValueSchema.nullable(),
  replayMessage: JsonValueSchema.nullable(),
  retainedToolCalls: JsonValueSchema.nullable(),
})
const detail = z.strictObject({
  startActivityId: A,
  basisActivityId: basis,
  purpose,
  taskStartActivityId: A.nullable(),
  route: z.strictObject({ routeId: route, provider: z.string().min(1), model: z.string().min(1) }),
  originalPrice: price,
  generationOptions: JsonValueSchema,
  inputOverridePayloadId: payload.nullable(),
  baseCallStartActivityId: A.nullable(),
  parts: z.array(
    z.union([
      z.strictObject({ raw }),
      z.strictObject({ payloadId: payload }),
      z.strictObject({ replayEndActivityId: A }),
    ]),
  ),
  cacheInput: z.strictObject({
    referenceStatus: z.enum(['none', 'observed', 'intent-assumed']),
    referenceInputHash: encoding.nullable(),
    sharedPrefixTokens: unsigned.nullable(),
    estimationRule: z.literal('ideal-prefix-v1'),
  }),
  end: z
    .strictObject({
      activityId: A,
      kind: z.enum(['committed', 'abandoned', 'complete', 'error', 'cancelled']),
      pullObserved: z.boolean().nullable(),
      raw: raw.nullable(),
    })
    .nullable(),
  local: z
    .strictObject({
      activityId: A,
      basisActivityId: basis,
      priceActivityId: A,
      tierOrdinal: unsigned.nullable(),
      inputTokens: unsigned,
      reasoningTokens: unsigned.nullable(),
      visibleOutputTokens: unsigned.nullable(),
      cacheRead: unsigned.nullable(),
      cacheWrite: unsigned.nullable(),
    })
    .nullable(),
  provider: z
    .strictObject({
      activityId: A,
      priceActivityId: A,
      tierOrdinal: unsigned.nullable(),
      quantities: quantities.nullable(),
    })
    .nullable(),
  localBill: EconomicAmountSchema,
  providerBill: EconomicAmountSchema,
  pendingCalculations: z.array(z.enum(['local', 'provider'])),
  response: response.nullable(),
  terminal: z.strictObject({ payloadId: payload, value: JsonValueSchema }).nullable(),
  validations: z.array(
    z.strictObject({
      activityId: A,
      diagnostic: JsonValueSchema,
      targets: z.array(
        z.strictObject({
          blockNumber: number,
          status: z.enum(['accepted', 'partial', 'rejected', 'retry-batch']),
          reason: JsonValueSchema.nullable(),
        }),
      ),
    }),
  ),
})
const storedAmount = z
  .strictObject({ status, amount: finite.nullable() })
  .refine(
    (value) =>
      (value.status === 'known' || value.status === 'approximate') === (value.amount !== null),
    'Accepted amount differs from its persisted status',
  )
const choice = z.discriminatedUnion('targetRepresentation', [
  z.strictObject({
    blockNumber: number,
    hash: encoding,
    targetRepresentation: z.literal('distilled'),
    retentionLevel: z.literal(4),
    distillation: z
      .strictObject({
        text: z.string().refine((value) => value.trim().length > 0 && value.isWellFormed()),
        contextTokens: unsigned,
        hiddenTokens: unsigned,
      })
      .optional(),
  }),
  z.strictObject({
    blockNumber: number,
    hash: encoding,
    targetRepresentation: z.literal('hidden'),
    retentionLevel: z.null(),
  }),
  ...(['raw', 'reduced', 'minimal'] as const).map((target) =>
    z.strictObject({
      blockNumber: number,
      hash: encoding,
      targetRepresentation: z.literal(target),
      retentionLevel: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    }),
  ),
])
/** Exact persisted vectors from foundation's sole addressed cold DTO. Wire validation
 * supplies no current eligibility, amount recomputation, subtotal or replacement proof. */
const acceptedDecision = z.strictObject({
  activityId: A,
  decisionKey: z.string().min(1),
  force: z.boolean(),
  modelRule: z.string().min(1),
  choices: z.array(choice),
  amounts: z.strictObject({
    Hkv: storedAmount,
    Hquality: storedAmount,
    J: storedAmount,
    Bnow: storedAmount,
    Kcache: storedAmount,
  }),
  plan: z
    .strictObject({
      activityId: A,
      dependsOnActivityId: A,
      basisActivityId: basis,
      inputTokens: unsigned,
    })
    .nullable(),
  authorizedBlockNumbers: z.array(number),
  cacheEvidence: z.array(
    z.strictObject({
      routeId: route,
      priceActivityId: A.nullable(),
      postTierOrdinal: unsigned.nullable(),
      referenceStatus: z.enum(['none', 'observed', 'uncertain']),
      referenceInputHash: encoding.nullable(),
      sharedPrefixTokens: unsigned.nullable(),
      rewritePosition: unsigned,
      rebuildTokens: unsigned.nullable(),
      intersectionStatus: z.enum(['none', 'known', 'unknown']),
      alternatives: z.array(
        z.strictObject({
          qualification: z.enum(['none', 'observed', 'uncertain']),
          referenceInputHash: encoding.nullable(),
          sharedPrefixTokens: unsigned.nullable(),
        }),
      ),
    }),
  ),
  tierTerms: z.array(
    z.strictObject({
      tierOrdinal: unsigned,
      boundarySettlementActivityId: A.nullable(),
      previewMeasurementActivityId: A.nullable(),
      supportStartActivityId: basis,
      priorEvidenceCalls: unsigned,
      inputTokens: unsigned,
      normalMissTokens: unsigned.nullable(),
      hotReferenceInputHash: encoding.nullable(),
      outputMeasurementActivityId: A.nullable(),
      termStatus: z.enum([
        'known',
        'unknown',
        'not-applicable',
        'approximate',
        'omitted-positive',
        'unsupported-prefix',
      ]),
    }),
  ),
  uncachedTargets: z.array(
    z.strictObject({
      blockNumber: number,
      classification: z.enum(['uncached', 'cached', 'excluded-boundary', 'unknown']),
      rangeStart: unsigned,
      rangeEnd: unsigned,
    }),
  ),
  receipts: z.array(z.strictObject({ blockNumber: number, raw })),
})
/** JSON columns remain JSON; their semantic source proof belongs to the sole SQL/response
 * decoder. A selected call carries parent addresses without implicitly expanding its task. */
export const CallDetailsSchema: z.ZodType<CallDetails> = z.strictObject({
  basisActivityId: basis,
  task: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('summary'), source: summary }),
      z.strictObject({ kind: z.literal('decision'), source: decision }),
    ])
    .nullable(),
  calls: z.array(detail),
  summaryResults: z.array(
    z.strictObject({
      blockNumber: number,
      acceptedAtValidationActivityId: A,
      reduced: z.string(),
      minimal: z.string(),
      retentionLevel: z.union([
        z.literal(0),
        z.literal(1),
        z.literal(2),
        z.literal(3),
        z.literal(4),
      ]),
      audit: PreparationAuditSchema,
    }),
  ),
  decision: acceptedDecision.nullable(),
})

export const UIWatchSelectionSchema = z.strictObject({ rawRange: RawRangeSchema.nullable() })
const blockNumbers = z.array(number).readonly()
const commit = z.union([
  z.strictObject({
    kind: z.enum([
      'maintenance-instruction',
      'enrollment',
      'foreground-request-start',
      'foreground-request-end',
      'maintenance-call-end',
      'local-measurement',
      'provider-measurement',
      'foreground-history-measurement',
      'block-measurement',
      'block-expiry',
    ]),
    activityId: A,
  }),
  z.strictObject({
    kind: z.enum(['summary-batch-start', 'summary-batch-end', 'decision-task-start', 'decision']),
    activityId: A,
    blockNumbers,
  }),
  z.strictObject({
    kind: z.literal('before-adoption'),
    activityId: A,
    decisionActivityId: A,
    blockNumbers,
  }),
  z.strictObject({
    kind: z.literal('replacement-receipt'),
    activityId: A,
    decisionActivityId: A,
    blockNumber: number,
    afterMeasurementActivityId: A.nullable(),
  }),
  z.strictObject({
    kind: z.literal('summary-validation'),
    activityId: A,
    taskStartActivityId: A,
    blockNumbers,
  }),
  z.strictObject({
    kind: z.literal('maintenance-call-start'),
    activityId: A,
    taskStartActivityId: A,
  }),
  z.strictObject({ kind: z.literal('raw-event'), activityId: A, blockNumber: number.nullable() }),
  z.strictObject({ kind: z.literal('block-seal'), activityId: A, blockNumber: number }),
])
export const UIReadNoticeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ready') }),
  z.strictObject({ kind: z.literal('invalidated'), change: commit }),
])
export type UIWatchSelection = z.infer<typeof UIWatchSelectionSchema>
export type UIReadNotice = z.infer<typeof UIReadNoticeSchema>

import { readReconstructionPayloadIds } from './reconstruction-material.js'
import type { PriceTier } from '../accounting/economic-model.js'
import type { ReconstructionFact } from './reconstruction-types.js'
import type { Fact, SelectionMaterial } from './selection-material.js'
import { assertManagedOriginalHistory } from '../maintenance/original-block-position.js'
import { rawCut } from '../primitives.js'

/** Operation-local indexes of retained immutable facts; no SQL, IO or completion state. */
function createIndex(
  material: SelectionMaterial,
  facts: Map<number, ReconstructionFact>,
  originalPrices: ReadonlyMap<number, Fact<'price-adoption'>>,
) {
  const ordered = [...facts.values()].sort((left, right) => left.activityId - right.activityId)
  const neededRoutes = new Set<number>()
  const neededPayloads = new Set(readReconstructionPayloadIds(ordered))
  const blocks = new Set<number>()
  const rawBySeq = new Map<number, Fact<'raw-event'>>()
  const seals = new Map<number, Fact<'block-seal'>>()
  const summaries = new Map<number, Fact<'summary-batch-end'>>()
  const adoptions = new Map<number, Fact<'before-adoption'>>()
  const receipts = new Map<number, Fact<'raw-event'>[]>()
  const receivedKeys = new Set<string>()
  const receiptsByDecision = new Map<number, Map<number, Fact<'raw-event'>>>()
  const starts = new Map<number, { readonly hash: string; readonly activityId: number }>()
  const ratingGroups = new Map<number, Map<number, Fact<'decision'>['ratings'][number]>>()
  const taskTargets = new Map<number, Map<number, Fact<'decision-task-start'>['targets'][number]>>()
  const choiceGroups = new Map<number, Map<number, Fact<'decision'>['choices'][number]>>()
  const summaryResults = new Map<
    number,
    Map<number, Fact<'summary-batch-end'>['results'][number]>
  >()
  const summaryTargets = new Map<number, Set<number>>()
  const validationTargets = new Map<
    number,
    Map<number, Fact<'summary-validation'>['targets'][number]>
  >()
  const completions = new Map<number, Fact<'local-measurement'>>()
  const toolOpens = new Map<number, Set<string>>()
  const closedTools = new Set<string>()
  const authorizations = new Map<number, Set<number>>()
  const realBoundaries = new Map<number, Map<number, Fact<'raw-event'>['tierBoundaries'][number]>>()
  const priceTiers = new Map<number, Map<number, PriceTier>>(
    [...originalPrices.values()].map((price) => [
      price.activityId,
      new Map(price.rule.tiers.map((tier) => [tier.tierOrdinal, tier])),
    ]),
  )
  const boundaryKeys = new Set<string>()
  const taskInputs = new Map<number, { readonly basis: number; readonly rawEnd: number }>()
  return {
    ...material,
    facts,
    ordered,
    neededRoutes,
    neededPayloads,
    blocks,
    rawBySeq,
    seals,
    summaries,
    adoptions,
    receipts,
    receivedKeys,
    receiptsByDecision,
    starts,
    ratingGroups,
    taskTargets,
    choiceGroups,
    summaryResults,
    summaryTargets,
    validationTargets,
    completions,
    toolOpens,
    closedTools,
    authorizations,
    realBoundaries,
    priceTiers,
    boundaryKeys,
    taskInputs,
  }
}

export type SelectionIndex = ReturnType<typeof createIndex>

/** Establish exact complete raw coverage and immutable same-source group lookup. */
export function indexSelectedFacts(
  material: SelectionMaterial,
  facts: Map<number, ReconstructionFact>,
  originalPrices: ReadonlyMap<number, Fact<'price-adoption'>>,
): SelectionIndex {
  const index = createIndex(material, facts, originalPrices)
  const { boundary, ordered, rawBySeq, seals, summaries, adoptions } = index
  for (const fact of ordered) {
    if (fact.activityId > boundary.S)
      throw new Error('Selected reconstruction source exceeds fixed S')
    indexTaskFact(index, fact)
    if (fact.kind === 'raw-event') indexRawFact(index, fact)
    else if (fact.kind === 'block-seal') {
      if (seals.has(fact.blockNumber)) throw new Error('Block has two actual seals')
      seals.set(fact.blockNumber, fact)
    } else if (fact.kind === 'summary-batch-end')
      for (const result of fact.results) {
        if (summaries.has(result.blockNumber)) throw new Error('Block has two complete summaries')
        summaries.set(result.blockNumber, fact)
      }
    else if (fact.kind === 'before-adoption') {
      if (adoptions.has(fact.decisionActivityId))
        throw new Error('Decision has two actual before adoptions')
      adoptions.set(fact.decisionActivityId, fact)
    }
  }
  if (rawBySeq.size !== boundary.C)
    throw new Error('Selected raw facts do not cover the fixed complete public prefix')
  let previousRaw = 0
  let beforeEnrollmentRawEnd = 0
  for (let seq = 0; seq < boundary.C; seq++) {
    const raw = rawBySeq.get(seq)!
    if (raw.activityId <= previousRaw)
      throw new Error('Raw activity identities do not preserve original seq order')
    previousRaw = raw.activityId
    if (raw.activityId < boundary.source.enrollmentActivityId) beforeEnrollmentRawEnd = seq + 1
  }
  // Raw IDs in this selected, complete C prove the actual enrollment boundary. Neither
  // closure selection nor target construction may repair a body preceding its real start.
  assertManagedOriginalHistory(
    material.publicEvents.map((event) => event.event),
    rawCut(beforeEnrollmentRawEnd),
  )
  return index
}

/** Same-operation group indexes only. Repeated original identities remain invariant failures. */
function indexTaskFact(index: SelectionIndex, fact: ReconstructionFact): void {
  const {
    ratingGroups,
    taskTargets,
    summaryTargets,
    validationTargets,
    choiceGroups,
    authorizations,
    summaryResults,
    completions,
  } = index
  if ('ratings' in fact) {
    const group = new Map(fact.ratings.map((rating) => [rating.blockNumber, rating]))
    if (group.size !== fact.ratings.length) throw new Error('Repeated same-source block rating')
    ratingGroups.set(fact.activityId, group)
  }
  if (fact.kind === 'decision-task-start')
    taskTargets.set(
      fact.activityId,
      new Map(fact.targets.map((target) => [target.blockNumber, target])),
    )
  if (fact.kind === 'summary-batch-start')
    summaryTargets.set(fact.activityId, new Set(fact.blockNumbers))
  if (fact.kind === 'summary-validation')
    validationTargets.set(
      fact.activityId,
      new Map(fact.targets.map((target) => [target.blockNumber, target])),
    )
  if (fact.kind === 'decision') {
    choiceGroups.set(
      fact.activityId,
      new Map(fact.choices.map((choice) => [choice.blockNumber, choice])),
    )
    authorizations.set(fact.activityId, new Set(fact.authorizedBlockNumbers))
  }
  if (fact.kind === 'summary-batch-end')
    summaryResults.set(
      fact.activityId,
      new Map(fact.results.map((result) => [result.blockNumber, result])),
    )
  if (fact.kind === 'local-measurement' && fact.completion !== null) {
    if (completions.has(fact.completion.decisionActivityId))
      throw new Error('Decision has two final compression completions')
    completions.set(fact.completion.decisionActivityId, fact)
  }
}

/** Same unique raw/receipt indexes, after this fact's S and group checks at its original position. */
function indexRawFact(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  const {
    boundary,
    rawBySeq,
    publicEvents,
    toolOpens,
    realBoundaries,
    blocks,
    starts,
    receivedKeys,
    receipts,
    receiptsByDecision,
  } = index
  if (fact.raw.seq >= boundary.C || rawBySeq.has(fact.raw.seq))
    throw new Error('Selected raw escaped its fixed unique prefix')
  const event = publicEvents[fact.raw.seq]!
  if (event.eventType !== fact.raw.eventType || event.eventHash !== fact.raw.eventHash)
    throw new Error('Public prefix disagrees with its accepted complete raw identity')
  rawBySeq.set(fact.raw.seq, fact)
  toolOpens.set(fact.activityId, new Set(fact.openedTools.map((tool) => tool.toolCallId)))
  const boundaries = new Map(
    fact.tierBoundaries.map((boundary) => [boundary.tierOrdinal, boundary]),
  )
  if (boundaries.size !== fact.tierBoundaries.length)
    throw new Error('Repeated crossing settlement/tier identity')
  realBoundaries.set(fact.activityId, boundaries)
  if (fact.original !== null) {
    blocks.add(fact.original.blockNumber)
    if (event.tag !== undefined && event.tag.number !== fact.original.blockNumber)
      throw new Error('Original tag belongs to another source block')
    if (event.tag?.kind === 'shutter-block-start') {
      if (starts.has(event.tag.number)) throw new Error('Block has two real start identities')
      starts.set(event.tag.number, { hash: event.tag.hash, activityId: fact.activityId })
    }
  }
  if (fact.receipt !== null) {
    const key = fact.receipt.decisionActivityId + ':' + fact.receipt.blockNumber
    if (receivedKeys.has(key))
      throw new Error('Permanent authorization has two replacement receipts')
    receivedKeys.add(key)
    const list = receipts.get(fact.receipt.blockNumber) ?? []
    list.push(fact)
    receipts.set(fact.receipt.blockNumber, list)
    const group =
      receiptsByDecision.get(fact.receipt.decisionActivityId) ??
      new Map<number, Fact<'raw-event'>>()
    group.set(fact.receipt.blockNumber, fact)
    receiptsByDecision.set(fact.receipt.decisionActivityId, group)
  }
}

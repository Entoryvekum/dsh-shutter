import { prepareLocalCallEntry, prepareProviderCallEntry } from '../accounting/call-entries.js'
import { validateCallCacheInput } from '../accounting/call-starts.js'
import type { Fact } from './selection-material.js'
import type { SelectionIndex } from './selection-index.js'
import {
  selectedParent,
  selectedBlock,
  selectedRating,
  selectedRepresentation,
  selectedEntry,
} from './selection-sources.js'

/** Authenticate this retained foreground-history-measurement group against the same immutable selected set. */
export function validateForegroundHistoryMeasurement(
  index: SelectionIndex,
  fact: Fact<'foreground-history-measurement'>,
): void {
  const id = fact.activityId
  const { boundary } = index
  selectedParent(index, fact.dependsOnActivityId, ['raw-event'], id)
  if (fact.conversionBoundarySeq > boundary.C)
    throw new Error('Historical reading escaped its retained raw prefix')
}

/** Authenticate this retained local-measurement group against the same immutable selected set. */
export function validateLocalMeasurement(
  index: SelectionIndex,
  fact: Fact<'local-measurement'>,
): void {
  validateLocalSource(index, fact)
  validateLocalCall(index, fact)
  validateLocalPlan(index, fact)
  validateLocalCompletion(index, fact)
}

/** Authenticate this retained block-measurement group against the same immutable selected set. */
export function validateBlockMeasurement(
  index: SelectionIndex,
  fact: Fact<'block-measurement'>,
): void {
  const id = fact.activityId
  const sample = fact.sample
  const context = selectedParent(
    index,
    sample.contextMeasurementActivityId,
    ['local-measurement'],
    id,
  )
  selectedBlock(index, sample.blockNumber)
  if (
    context.measurement.kind === 'call' ||
    context.measurement.basisActivityId !== sample.basisActivityId ||
    sample.distilledContextTokens !==
      (sample.sourceRepresentation === 'distilled' ? context.measurement.inputTokens : undefined) ||
    selectedRepresentation(index, sample.blockNumber, sample.basisActivityId) !==
      sample.sourceRepresentation
  )
    throw new Error('Block sample changed its original context/representation')
  if (sample.ratingActivityId !== null)
    selectedRating(index, sample.ratingActivityId, sample.blockNumber)
  if (sample.ratingActivityId !== null && sample.ratingActivityId >= id)
    throw new Error('Block sample precedes its actual original rating')
}

/** Authenticate this retained provider-measurement group against the same immutable selected set. */
export function validateProviderMeasurement(
  index: SelectionIndex,
  fact: Fact<'provider-measurement'>,
): void {
  selectedEntry(index, fact.dependsOnActivityId, fact.priceActivityId, fact.tierOrdinal, false)
  const values = [fact.uncachedInput, fact.cacheRead, fact.cacheWrite, fact.output]
  if (values.some((value) => value === null) && !values.every((value) => value === null))
    throw new Error('Provider source has partial absolute quantities')
  prepareProviderCallEntry({
    dependsOnActivityId: fact.dependsOnActivityId,
    quantities:
      fact.uncachedInput === null
        ? null
        : {
            uncachedInput: fact.uncachedInput,
            cacheRead: fact.cacheRead!,
            cacheWrite: fact.cacheWrite!,
            output: fact.output!,
          },
  })
}

/** Authenticate this retained block-expiry group against the same immutable selected set. */
export function validateBlockExpiry(index: SelectionIndex, fact: Fact<'block-expiry'>): void {
  const id = fact.activityId
  selectedBlock(index, fact.blockNumber)
  selectedRating(index, fact.ratingActivityId, fact.blockNumber)
  selectedParent(
    index,
    fact.foregroundHistoryMeasurementActivityId,
    ['foreground-history-measurement'],
    id,
  )
}

function validateLocalSource(index: SelectionIndex, fact: Fact<'local-measurement'>): void {
  const id = fact.activityId
  const m = fact.measurement
  // Ingress checks paired history/baseline fields and the mandatory self-baseline
  // for after. A late context can legitimately have neither adoption reference.
  if (
    (m.kind === 'call' || m.kind === 'plan') &&
    (m.controlOverrides !== null ||
      m.foregroundHistoryMeasurementActivityId !== null ||
      m.baselineMeasurementActivityId !== null)
  )
    throw new Error('Local reading changed its actual call/context/plan/after source union')
  selectedParent(
    index,
    m.dependsOnActivityId,
    m.kind === 'call'
      ? ['raw-event', 'foreground-request-end', 'maintenance-call-end']
      : m.kind === 'plan'
        ? ['maintenance-call-end']
        : ['raw-event'],
    id,
  )
  if (m.foregroundHistoryMeasurementActivityId !== null)
    selectedParent(
      index,
      m.foregroundHistoryMeasurementActivityId,
      ['foreground-history-measurement'],
      id,
    )
  if (m.baselineMeasurementActivityId !== null && m.baselineMeasurementActivityId !== id) {
    const baseline = selectedParent(
      index,
      m.baselineMeasurementActivityId,
      ['local-measurement'],
      id,
    )
    if (
      (baseline.measurement.kind !== 'context' && baseline.measurement.kind !== 'after') ||
      baseline.measurement.baselineMeasurementActivityId !== baseline.activityId
    )
      throw new Error('Local reading lost its actual self-baseline parent')
  }
}

function validateLocalCall(index: SelectionIndex, fact: Fact<'local-measurement'>): void {
  const m = fact.measurement
  if (m.kind === 'call') {
    selectedEntry(index, m.dependsOnActivityId, m.priceActivityId, m.tierOrdinal, true)
    const end = selectedParent(index, m.dependsOnActivityId, [
      'raw-event',
      'foreground-request-end',
      'maintenance-call-end',
    ])
    const start = selectedParent(index, end.resultOfActivityId!, [
      'foreground-request-start',
      'maintenance-call-start',
    ])
    const task =
      start.kind === 'maintenance-call-start'
        ? selectedParent(index, start.taskStartActivityId, [
            'summary-batch-start',
            'decision-task-start',
          ])
        : null
    const basis =
      start.kind === 'foreground-request-start'
        ? start.inputBasisActivityId
        : task!.kind === 'summary-batch-start'
          ? task!.basisActivityId
          : selectedParent(
              index,
              (task as Fact<'decision-task-start'>).contextMeasurementActivityId,
              ['local-measurement'],
            ).measurement.basisActivityId
    if (
      m.basisActivityId !== basis ||
      m.cacheRead !== start.cache.sharedPrefixTokens ||
      m.cacheWrite !== (m.cacheRead === null ? null : m.inputTokens - m.cacheRead)
    )
      throw new Error('Local entry changed its fixed call basis/cache evidence')
    validateCallCacheInput(start.cache, m.inputTokens)
    prepareLocalCallEntry({
      dependsOnActivityId: m.dependsOnActivityId,
      inputTokens: m.inputTokens,
      reasoningTokens: m.reasoningTokens,
      visibleOutputTokens: m.visibleOutputTokens,
      cacheRead: m.cacheRead,
      cacheWrite: m.cacheWrite,
    })
  }
}

function validateLocalPlan(index: SelectionIndex, fact: Fact<'local-measurement'>): void {
  const id = fact.activityId
  const m = fact.measurement
  if (m.decisionTaskStartActivityId !== null) {
    selectedParent(index, m.decisionTaskStartActivityId, ['decision-task-start'], id)
    if (
      selectedParent(
        index,
        selectedParent(index, m.dependsOnActivityId, ['maintenance-call-end']).startActivityId,
        ['maintenance-call-start'],
      ).taskStartActivityId !== m.decisionTaskStartActivityId
    )
      throw new Error('Plan belongs to another actual task')
  }
}

function validateLocalCompletion(index: SelectionIndex, fact: Fact<'local-measurement'>): void {
  const id = fact.activityId
  const m = fact.measurement
  const { receiptsByDecision } = index
  if (fact.completion !== null) {
    const received = selectedParent(index, fact.completion.receiptActivityId, ['raw-event'], id)
    if (
      received.receipt?.decisionActivityId !== fact.completion.decisionActivityId ||
      m.dependsOnActivityId !== received.activityId ||
      Number(m.basisActivityId) !== received.activityId
    )
      throw new Error('Final after lost its actual receipt/completion')
    const decision = selectedParent(index, fact.completion.decisionActivityId, ['decision'])
    if (
      decision.authorizedBlockNumbers.some((number) => {
        const source = receiptsByDecision.get(decision.activityId)?.get(number)
        return source === undefined || source.activityId > received.activityId
      })
    )
      throw new Error('Final after precedes complete permanent receipt coverage')
  }
}

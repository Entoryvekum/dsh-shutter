import { isSuccessfulMaintenanceTermination } from '../../maintenance/maintenance-response.js'
import type { ReadMaintenanceResponse } from '../../maintenance/maintenance-response.js'
import { equal } from './selection-material.js'
import type { Fact } from './selection-material.js'
import type { SelectionIndex } from './selection-index.js'
import { validRecordedChoice } from '../../maintenance/block.js'
import {
  selectedPayload,
  selectedParent,
  selectedRoute,
  selectedPrice,
} from './selection-sources.js'

/** Authenticate this retained decision-task-start group against the same immutable selected set. */
export function validateDecisionTaskStart(
  index: SelectionIndex,
  fact: Fact<'decision-task-start'>,
): void {
  const id = fact.activityId
  const context = selectedParent(
    index,
    fact.contextMeasurementActivityId,
    ['local-measurement'],
    id,
  )
  if (
    context.measurement.kind !== 'context' ||
    context.measurement.foregroundHistoryMeasurementActivityId !==
      fact.foregroundHistoryMeasurementActivityId
  )
    throw new Error('Decision task lost its original context/common history')
  selectedParent(
    index,
    fact.foregroundHistoryMeasurementActivityId,
    ['foreground-history-measurement'],
    id,
  )
  selectedRoute(index, fact.schedulingRouteId)
  for (const target of fact.targets) {
    const sample = selectedParent(
      index,
      target.measurementActivityId,
      ['block-measurement'],
      id,
    ).sample
    if (
      sample.blockNumber !== target.blockNumber ||
      sample.ratingActivityId === null ||
      sample.basisActivityId > context.measurement.basisActivityId
    )
      throw new Error('Decision task borrowed another/unprepared/future block sample')
  }
}

/** Authenticate this retained decision group against the same immutable selected set. */
export function validateDecision(index: SelectionIndex, fact: Fact<'decision'>): void {
  const { task, D } = validateDecisionChoices(index, fact)
  validateDecisionPlan(index, fact, task, D)
  for (const evidence of fact.cacheEvidence) {
    selectedRoute(index, evidence.routeId)
    if (evidence.priceActivityId !== null)
      selectedPrice(index, evidence.priceActivityId, evidence.routeId, evidence.postTierOrdinal)
  }
  validateDecisionTerms(index, fact, task)
}

/** Authenticate this retained before-adoption group against the same immutable selected set. */
export function validateBeforeAdoption(index: SelectionIndex, fact: Fact<'before-adoption'>): void {
  const id = fact.activityId
  const decision = selectedParent(
    index,
    fact.decisionActivityId,
    ['decision'],
    fact.measurementActivityId,
  )
  const m = selectedParent(index, fact.measurementActivityId, ['local-measurement'], id)
  if (
    decision.authorizedBlockNumbers.length === 0 ||
    m.measurement.kind !== 'context' ||
    m.measurement.basisActivityId < decision.activityId
  )
    throw new Error('Before lost its real post-authorization context')
}

function validateDecisionChoices(index: SelectionIndex, fact: Fact<'decision'>) {
  const id = fact.activityId
  const { taskTargets, starts, ratingGroups } = index
  const task = selectedParent(index, fact.taskStartActivityId, ['decision-task-start'], id)
  const D = new Set<number>()
  const renewed = new Set<number>()
  if (
    !equal(
      task.targets.map((target) => target.blockNumber).sort((a, b) => a - b),
      fact.choices.map((choice) => choice.blockNumber).sort((a, b) => a - b),
    )
  )
    throw new Error('Decision lost its complete original choices')
  for (const choice of fact.choices) {
    const target = taskTargets.get(task.activityId)!.get(choice.blockNumber)!
    const sample = selectedParent(index, target.measurementActivityId, ['block-measurement']).sample
    if (
      starts.get(choice.blockNumber)?.hash !== choice.hash ||
      !validRecordedChoice(
        sample.sourceRepresentation,
        choice.targetRepresentation,
        choice.distillation !== undefined,
      )
    )
      throw new Error('Decision changed its original block identity/downgrade direction')
    if (choice.distillation) {
      if (
        sample.contextMeasurementActivityId === task.contextMeasurementActivityId &&
        choice.distillation.hiddenTokens !== sample.hiddenContextTokens
      )
        throw new Error('Distillation changed its same-context hidden measurement')
      const body = selectedPayload(index, choice.distillation.payloadId)
      if (typeof body !== 'string' || !body.trim() || !body.isWellFormed())
        throw new Error('Decision lost its distilled text')
    }
    if (choice.targetRepresentation !== sample.sourceRepresentation) D.add(choice.blockNumber)
    else {
      renewed.add(choice.blockNumber)
      const rating = ratingGroups.get(id)?.get(choice.blockNumber)
      if (
        rating?.retentionLevel !== choice.retentionLevel ||
        rating.foregroundHistoryMeasurementActivityId !==
          task.foregroundHistoryMeasurementActivityId
      )
        throw new Error('Renewal lost its accepted original rating/history')
    }
  }
  if (
    fact.ratings.length !== renewed.size ||
    fact.ratings.some((rating) => !renewed.has(rating.blockNumber))
  )
    throw new Error('Decision ratings do not match its actual renewals')
  if (
    fact.authorizedBlockNumbers.length !== 0 &&
    (fact.authorizedBlockNumbers.length !== D.size ||
      fact.authorizedBlockNumbers.some((number) => !D.has(number)))
  )
    throw new Error('Permanent authorization is not its original complete D')
  return { task, D }
}

function validateDecisionPlan(
  index: SelectionIndex,
  fact: Fact<'decision'>,
  task: Fact<'decision-task-start'>,
  D: ReadonlySet<number>,
): void {
  const id = fact.activityId
  if (D.size === 0) {
    if (
      fact.record.netMeasurementActivityId !== null ||
      fact.cacheEvidence.length !== 0 ||
      fact.tierTerms.length !== 0 ||
      fact.uncachedTargets.length !== 0 ||
      [
        fact.record.HStatus,
        fact.record.qualityStatus,
        fact.record.JStatus,
        fact.record.BStatus,
        fact.record.KStatus,
      ].some((status) => status !== 'not-applicable')
    )
      throw new Error('All-renewal decision invented economic facts')
  } else {
    if (fact.record.netMeasurementActivityId === null)
      throw new Error('Decision lost its distinct original plan')
    const plan = selectedParent(
      index,
      fact.record.netMeasurementActivityId,
      ['local-measurement'],
      id,
    ).measurement
    const proposal =
      D.size === 1 ? fact.choices.find((choice) => choice.distillation)?.distillation : undefined
    if (proposal && proposal.contextTokens !== plan.inputTokens)
      throw new Error('Single distillation disagrees with its whole plan')
    if (
      plan.decisionTaskStartActivityId !== task.activityId ||
      plan.basisActivityId !==
        selectedParent(index, task.contextMeasurementActivityId, ['local-measurement']).measurement
          .basisActivityId
    )
      throw new Error('Decision lost its distinct original plan')
    const end = selectedParent(
      index,
      plan.dependsOnActivityId,
      ['maintenance-call-end'],
      fact.record.netMeasurementActivityId,
    )
    const outcome = end.response
      .streamOutcome as unknown as ReadMaintenanceResponse['streamOutcome']
    if (
      !isSuccessfulMaintenanceTermination(
        end.endKind,
        end.pullObserved === false,
        outcome.finish?.kind ?? null,
        outcome.error !== undefined && outcome.error !== null,
      )
    )
      throw new Error('Invalid original decision response')
  }
}

function validateDecisionTerms(
  index: SelectionIndex,
  fact: Fact<'decision'>,
  task: Fact<'decision-task-start'>,
): void {
  const id = fact.activityId
  const { realBoundaries } = index
  for (const term of fact.tierTerms) {
    if (term.previewMeasurementActivityId !== null) {
      if (
        term.previewMeasurementActivityId !== task.contextMeasurementActivityId ||
        term.outputMeasurementActivityId !== null ||
        term.inputTokens !==
          selectedParent(index, task.contextMeasurementActivityId, ['local-measurement'])
            .measurement.inputTokens
      )
        throw new Error('Preview lost its original task context')
    } else {
      const source = selectedParent(index, term.boundarySettlementActivityId!, ['raw-event'], id)
      const boundary = realBoundaries.get(source.activityId)?.get(term.tierOrdinal)
      if (
        boundary === undefined ||
        boundary.routeId !== task.schedulingRouteId ||
        boundary.inputTokens !== term.inputTokens ||
        boundary.normalMissTokens !== term.normalMissTokens ||
        boundary.hotReferenceInputHash !== term.hotReferenceInputHash
      )
        throw new Error('Adopted term lost its permanent real boundary vector')
      if (term.outputMeasurementActivityId !== null) {
        const output = selectedParent(
          index,
          term.outputMeasurementActivityId,
          ['local-measurement'],
          id,
        )
        if (
          output.measurement.kind !== 'call' ||
          output.measurement.dependsOnActivityId !== source.activityId ||
          output.measurement.reasoningTokens === null ||
          output.measurement.visibleOutputTokens === null
        )
          throw new Error('Adopted term lost its actual local output')
      }
    }
  }
}

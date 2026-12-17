import { fixLocalRequestPart } from '../../call/request-message.js'
import { isSuccessfulMaintenanceTermination } from '../../maintenance/maintenance-response.js'
import type { ReadMaintenanceResponse } from '../../maintenance/maintenance-response.js'
import { prepareSummaryCompletion } from '../maintenance/summary.js'
import { equal } from './selection-material.js'
import type { Fact } from './selection-material.js'
import type { SelectionIndex } from './selection-index.js'
import {
  selectedParent,
  selectedPayload,
  selectedRoute,
  selectedBlock,
  selectedTaskInput,
} from './selection-sources.js'

/** Authenticate this retained summary-batch-start group against the same immutable selected set. */
export function validateSummaryBatchStart(
  index: SelectionIndex,
  fact: Fact<'summary-batch-start'>,
): void {
  const id = fact.activityId
  const { seals } = index
  selectedParent(index, fact.sourceEndActivityId, ['block-seal'], id)
  selectedPayload(index, fact.instructionPayloadId)
  for (const number of fact.blockNumbers) {
    selectedBlock(index, number)
    if (seals.get(number) === undefined || seals.get(number)!.activityId > fact.sourceEndActivityId)
      throw new Error('Summary target lost its original covered seal')
  }
}

/** Authenticate this retained maintenance-call-start group against the same immutable selected set. */
export function validateMaintenanceCallStart(
  index: SelectionIndex,
  fact: Fact<'maintenance-call-start'>,
): void {
  const id = fact.activityId
  const task = selectedParent(
    index,
    fact.taskStartActivityId,
    ['summary-batch-start', 'decision-task-start'],
    id,
  )
  selectedRoute(index, fact.routeId)
  if (
    fact.baseCallStartActivityId !== null &&
    selectedParent(index, fact.baseCallStartActivityId, ['maintenance-call-start'], id)
      .taskStartActivityId !== task.activityId
  )
    throw new Error('Repair base belongs to another task')
  for (const part of fact.parts) {
    if ('payloadId' in part) fixLocalRequestPart(selectedPayload(index, part.payloadId))
    else if ('sourceEventActivityId' in part) {
      const raw = selectedParent(index, part.sourceEventActivityId, ['raw-event'], id)
      const input = selectedTaskInput(index, task)
      if (
        raw.activityId > input.basis ||
        raw.raw.seq >= input.rawEnd ||
        ![
          'system/message',
          'developer/message',
          'user/message',
          'assistant/message',
          'tool/result',
        ].includes(raw.raw.eventType)
      )
        throw new Error('Maintenance raw part escaped its fixed original task input')
    } else {
      const end = selectedParent(index, part.responseEndActivityId, ['maintenance-call-end'], id)
      const start = selectedParent(index, end.startActivityId, ['maintenance-call-start'])
      if (start.taskStartActivityId !== task.activityId || end.response.replayMessage === null)
        throw new Error('Repair replay lost its earlier same-task actual response')
    }
  }
}

/** Authenticate this retained summary-validation group against the same immutable selected set. */
export function validateSummaryValidation(
  index: SelectionIndex,
  fact: Fact<'summary-validation'>,
): void {
  const id = fact.activityId
  const { summaryTargets } = index
  const end = selectedParent(index, fact.callEndActivityId, ['maintenance-call-end'], id)
  const call = selectedParent(index, end.startActivityId, ['maintenance-call-start'])
  const task = selectedParent(index, call.taskStartActivityId, ['summary-batch-start'])
  if (fact.targets.some((target) => !summaryTargets.get(task.activityId)!.has(target.blockNumber)))
    throw new Error('Validation target is outside its frozen summary task')
  // Sole fact admission already decoded this body. The stored DTO's JSON-facing type
  // is broader; no per-validation reparsing of the same potentially large body occurs.
  const outcome = end.response.streamOutcome as unknown as ReadMaintenanceResponse['streamOutcome']
  if (
    fact.targets.some((target) => target.status === 'accepted') &&
    !isSuccessfulMaintenanceTermination(
      end.endKind,
      end.pullObserved === false,
      outcome.finish?.kind ?? null,
      outcome.error !== undefined && outcome.error !== null,
    )
  )
    throw new Error('Invalid accepted summary response')
}

/** Authenticate this retained summary-batch-end group against the same immutable selected set. */
export function validateSummaryBatchEnd(
  index: SelectionIndex,
  fact: Fact<'summary-batch-end'>,
): void {
  const id = fact.activityId
  const { validationTargets, ratingGroups, starts } = index
  const task = selectedParent(index, fact.batchStartActivityId, ['summary-batch-start'], id)
  const seal = selectedParent(index, task.sourceEndActivityId, ['block-seal'])
  if (
    !equal(
      [...task.blockNumbers].sort((a, b) => a - b),
      fact.results.map((result) => result.blockNumber).sort((a, b) => a - b),
    ) ||
    fact.ratings.length !== fact.results.length
  )
    throw new Error('Complete summary lost its atomic full result/rating group')
  const completed = prepareSummaryCompletion({
    batchStartActivityId: task.activityId,
    results: fact.results
      .map((result) => {
        const validation = selectedParent(
          index,
          result.acceptedAtValidationActivityId,
          ['summary-validation'],
          id,
        )
        const end = selectedParent(index, validation.callEndActivityId, ['maintenance-call-end'])
        const call = selectedParent(index, end.startActivityId, ['maintenance-call-start'])
        const accepted = validationTargets.get(validation.activityId)?.get(result.blockNumber)
        const rating = ratingGroups.get(id)?.get(result.blockNumber)
        if (
          call.taskStartActivityId !== task.activityId ||
          accepted?.status !== 'accepted' ||
          rating === undefined ||
          rating.foregroundHistoryMeasurementActivityId !==
            seal.foregroundHistoryMeasurementActivityId
        )
          throw new Error('Complete summary lost its original accepted validation/common history')
        return {
          ...result,
          reduced: selectedPayload(index, result.reducedPayloadId) as string,
          minimal: selectedPayload(index, result.minimalPayloadId) as string,
          audit: selectedPayload(index, result.auditPayloadId) as never,
          retentionLevel: rating.retentionLevel,
        }
      })
      .map(
        ({ reducedPayloadId: _r, minimalPayloadId: _m, auditPayloadId: _a, ...result }) => result,
      ),
  })
  for (const result of completed.results)
    if (result.audit[0].hash !== starts.get(result.blockNumber)?.hash.slice(0, 8))
      throw new Error('Complete summary changed its original block identity')
}

/** Authenticate this retained maintenance-instruction group against the same immutable selected set. */
export function validateMaintenanceInstruction(
  index: SelectionIndex,
  fact: Fact<'maintenance-instruction'>,
): void {
  const id = fact.activityId
  if (
    fact.instruction.resumesActivityId !== null &&
    selectedParent(index, fact.instruction.resumesActivityId, ['maintenance-instruction'], id)
      .instruction.kind !== 'silence'
  )
    throw new Error('Resume lost its actual silence')
  if (fact.instruction.referenceTaskStartActivityId !== null)
    selectedParent(
      index,
      fact.instruction.referenceTaskStartActivityId,
      ['summary-batch-start', 'decision-task-start'],
      id,
    )
}

import { canonicalJson } from '../core/canonical-json.js'
import {
  parseRequestControlOverrides,
  readCallRequestControlOverrides,
} from '../../call/request-controls.js'
import {
  prepareMaintenanceResponse,
  validateMaintenanceTermination,
} from '../../maintenance/maintenance-response.js'
import { validateCallCacheInput } from '../accounting/call-starts.js'
import { validateBlockSample } from '../../economics/volume.js'
import { validatePriceRuleInput } from '../accounting/price-rule.js'
import type { ReconstructionFact } from './reconstruction-types.js'
/** Pure ID-set validation; no allocation, material mutation or persistent completion. */
export function assertUniqueReconstructionIds(values: readonly number[], label: string): void {
  if (new Set(values).size !== values.length) throw new TypeError('Repeated ' + label)
}
function jsonText(value: string | null): void {
  if (value !== null && canonicalJson(JSON.parse(value)) !== value)
    throw new TypeError('Noncanonical source JSON text')
}
/** Borrow only the one schema-parsed fact. Each kind retains its original validation
 * and codec order; these pure checks neither query SQL nor reevaluate old authorization. */
export function validateReconstructionFactSources(value: ReconstructionFact): void {
  const id = value.activityId
  switch (value.kind) {
    case 'raw-event':
      return validateRawSource(value)
    case 'foreground-request-start':
    case 'maintenance-call-start':
    case 'foreground-request-end':
    case 'maintenance-call-end':
      return validateCallSource(value)
    case 'summary-batch-start':
    case 'summary-batch-end':
    case 'summary-validation':
    case 'decision-task-start':
    case 'decision':
      return validateTaskSource(value)
    case 'local-measurement':
    case 'foreground-history-measurement':
    case 'block-measurement':
    case 'provider-measurement':
      return validateMeasurementSource(value)
    case 'price-adoption':
      validatePriceRuleInput(value.rule)
      if (value.rule.activityId !== id) throw new TypeError('Price source has another activity')
      break
    case 'maintenance-instruction':
      if (value.instruction.activityId !== id)
        throw new TypeError('Instruction source has another activity')
      jsonText(value.instruction.reasonJson)
      break
    case 'before-adoption':
      if (
        value.decisionActivityId >= value.measurementActivityId ||
        value.measurementActivityId >= id
      )
        throw new TypeError('Source before violates d<m<a')
      break
  }
}
function validateRawSource(
  value: Extract<
    ReconstructionFact,
    {
      kind: 'raw-event'
    }
  >,
): void {
  const id = value.activityId
  if (
    value.raw.activityId !== id ||
    (value.userInput !== null && value.userInput.eventActivityId !== id) ||
    (value.receipt !== null && value.resultOfActivityId !== null) ||
    (value.resultOfActivityId !== null) !== (value.foregroundEnd !== null)
  )
    throw new TypeError('Raw source has conflicting actual ownership')
  if (
    value.foregroundEnd !== null &&
    (value.foregroundEnd.startActivityId !== value.resultOfActivityId ||
      value.foregroundEnd.endKind !== 'committed')
  )
    throw new TypeError('Committed source end has the wrong actual raw')
  // Even a nonbilling committed end installs its real settlement in the same source transaction.
  if (value.foregroundEnd !== null && value.settlement === null)
    throw new TypeError('Committed foreground source lost its actual settlement')
  if (
    (value.settlement !== null &&
      !['assistant/message', 'assistant/attempt'].includes(value.raw.eventType)) ||
    (value.receipt !== null && !['user/message', 'system/message'].includes(value.raw.eventType)) ||
    (value.userInput !== null && value.raw.eventType !== 'user/message') ||
    (value.original !== null &&
      ![
        'user/message',
        'system/message',
        'developer/message',
        'assistant/message',
        'tool/result',
      ].includes(value.raw.eventType))
  )
    throw new TypeError('Raw source role disagrees with its actual event type')
  for (const boundary of value.tierBoundaries) {
    const invalidSupport =
      boundary.supportStatus === 'hot-append'
        ? boundary.normalMissTokens === null ||
          boundary.hotReferenceInputHash === null ||
          boundary.normalMissTokens > boundary.inputTokens
        : boundary.normalMissTokens !== null
    if (boundary.crossingSettlementActivityId !== id || invalidSupport)
      throw new TypeError('Actual tier boundary lost its original support status/evidence')
  }
  if (new Set(value.openedTools.map((tool) => tool.toolCallId)).size !== value.openedTools.length)
    throw new TypeError('Repeated actual tool ID')
}
function validateCallSource(
  value: Extract<
    ReconstructionFact,
    {
      kind:
        | 'foreground-request-start'
        | 'maintenance-call-start'
        | 'foreground-request-end'
        | 'maintenance-call-end'
    }
  >,
): void {
  const id = value.activityId
  switch (value.kind) {
    case 'foreground-request-start':
      if (value.inputBasisActivityId >= id)
        throw new TypeError('Foreground input basis follows its start')
      readCallRequestControlOverrides({
        kind: 'foreground',
        generationOptions: value.generationOptions,
        inputOverride: null,
      })
      validateCallCacheInput(value.cache)
      if (
        value.hot.status === 'no-prior'
          ? value.hot.referenceInputHash !== null ||
            value.hot.referenceInputTokens !== null ||
            value.hot.normalMissTokens !== null
          : value.hot.status === 'known'
            ? value.hot.referenceInputHash === null ||
              value.hot.referenceInputTokens === null ||
              value.hot.normalMissTokens === null
            : value.hot.status === 'unsupported-prefix'
              ? value.hot.referenceInputHash === null ||
                value.hot.referenceInputTokens === null ||
                value.hot.normalMissTokens !== null
              : value.hot.normalMissTokens !== null
      )
        throw new TypeError('Source hot status lost its original evidence shape')
      break
    case 'maintenance-call-start':
      if (
        value.taskStartActivityId >= id ||
        (value.baseCallStartActivityId !== null && value.baseCallStartActivityId >= id)
      )
        throw new TypeError('Maintenance input source follows its start')
      readCallRequestControlOverrides({
        kind: 'maintenance',
        generationOptions: value.generationOptions,
      })
      validateCallCacheInput(value.cache)
      if (value.parts.some((part, index) => part.ordinal !== index))
        throw new TypeError('Source input parts must be ordered and complete')
      break
    case 'foreground-request-end':
      if (
        value.end.startActivityId !== value.resultOfActivityId ||
        value.end.endKind !== 'abandoned' ||
        value.end.endPayloadId === null
      )
        throw new TypeError('Abandoned source has no exact terminal')
      break
    case 'maintenance-call-end': {
      if (value.startActivityId !== value.resultOfActivityId)
        throw new TypeError('Maintenance source has another start')
      const response = prepareMaintenanceResponse(value.response)
      // A historical end is validated, never passed through new-Finish participation upgrade.
      validateMaintenanceTermination(response, value.endKind, value.pullObserved)
      break
    }
  }
}
function validateTaskSource(
  value: Extract<
    ReconstructionFact,
    {
      kind:
        | 'summary-batch-start'
        | 'summary-batch-end'
        | 'summary-validation'
        | 'decision-task-start'
        | 'decision'
    }
  >,
): void {
  const id = value.activityId
  switch (value.kind) {
    case 'summary-batch-start':
      assertUniqueReconstructionIds(value.blockNumbers, 'summary targets')
      if (value.sourceEndActivityId > value.basisActivityId || value.basisActivityId >= id)
        throw new TypeError('Summary source has an invalid fixed basis')
      break
    case 'summary-batch-end':
      if (value.batchStartActivityId !== value.resultOfActivityId)
        throw new TypeError('Summary end has another batch')
      assertUniqueReconstructionIds(
        value.results.map((result) => result.blockNumber),
        'summary results',
      )
      break
    case 'summary-validation':
      assertUniqueReconstructionIds(
        value.targets.map((target) => target.blockNumber),
        'validation targets',
      )
      break
    case 'decision-task-start':
      assertUniqueReconstructionIds(
        value.targets.map((target) => target.blockNumber),
        'decision targets',
      )
      break
    case 'decision':
      if (value.taskStartActivityId !== value.resultOfActivityId)
        throw new TypeError('Decision source has another task')
      assertUniqueReconstructionIds(
        value.choices.map((choice) => choice.blockNumber),
        'decision choices',
      )
      assertUniqueReconstructionIds(value.authorizedBlockNumbers, 'permanent authorizations')
      for (const entry of value.cacheEvidence) jsonText(entry.referenceAlternativesJson)
      for (const entry of value.tierTerms)
        if (
          (entry.boundarySettlementActivityId === null) ===
          (entry.previewMeasurementActivityId === null)
        )
          throw new TypeError('Source tier term requires one actual or preview parent')
      for (const target of value.uncachedTargets)
        if (target.rangeEnd < target.rangeStart)
          throw new TypeError('Source D range has reversed encoding positions')
      for (const [state, n] of [
        [value.record.HStatus, value.record.Hkv],
        [value.record.qualityStatus, value.record.Hquality],
        [value.record.JStatus, value.record.J],
        [value.record.BStatus, value.record.Bnow],
        [value.record.KStatus, value.record.Kcache],
      ] as const)
        if ((state === 'known' || state === 'approximate') !== (n !== null))
          throw new TypeError('Source decision amount and status disagree')
      break
  }
}
function validateMeasurementSource(
  value: Extract<
    ReconstructionFact,
    {
      kind:
        | 'local-measurement'
        | 'foreground-history-measurement'
        | 'block-measurement'
        | 'provider-measurement'
    }
  >,
): void {
  const id = value.activityId
  switch (value.kind) {
    case 'local-measurement':
      parseRequestControlOverrides(value.measurement.controlOverrides)
      if (
        value.measurement.dependsOnActivityId >= id ||
        value.measurement.basisActivityId >= id ||
        (value.measurement.kind === 'after') !== (value.completion !== null)
      )
        throw new TypeError('Local source has invalid dependency or final completion')
      if (
        (value.measurement.foregroundHistoryMeasurementActivityId === null) !==
          (value.measurement.baselineMeasurementActivityId === null) ||
        (value.measurement.kind === 'plan') !==
          (value.measurement.decisionTaskStartActivityId !== null)
      )
        throw new TypeError('Local source lost its original history/baseline/task union')
      if (
        value.measurement.kind !== 'call' &&
        [
          value.measurement.reasoningTokens,
          value.measurement.visibleOutputTokens,
          value.measurement.cacheRead,
          value.measurement.cacheWrite,
          value.measurement.priceActivityId,
          value.measurement.tierOrdinal,
        ].some((field) => field !== null)
      )
        throw new TypeError('Ordinary local reading acquired billing fields')
      if (
        value.measurement.kind === 'after' &&
        (value.measurement.baselineMeasurementActivityId !== id ||
          value.measurement.foregroundHistoryMeasurementActivityId === null ||
          value.measurement.controlOverrides !== null)
      )
        throw new TypeError('Actual after lost its unique original baseline/control source')
      break
    case 'foreground-history-measurement':
      if (value.dependsOnActivityId >= id || value.anchorStartSeq > value.conversionBoundarySeq)
        throw new TypeError('History source has invalid raw dependency')
      break
    case 'block-measurement':
      validateBlockSample(value.sample)
      if (
        value.sample.activityId !== id ||
        (value.interval !== null &&
          (value.sample.ratingActivityId === null ||
            value.interval.measurementActivityId !== id ||
            (value.interval.exitActivityId !== null && value.interval.exitActivityId < id)))
      )
        throw new TypeError('Interval source does not own its actual sample')
      break
    case 'provider-measurement':
      if (value.dependsOnActivityId >= id)
        throw new TypeError('Provider source precedes its dependency')
      break
  }
}

import type { SelectionIndex } from './selection-index.js'
import { selectedParent, selectedRoute } from './selection-sources.js'
import {
  validateRawEvent,
  validateBlockSeal,
  validateForegroundRequestStart,
  validateForegroundRequestEnd,
} from './validate-raw.js'
import {
  validateSummaryBatchStart,
  validateMaintenanceCallStart,
  validateSummaryValidation,
  validateSummaryBatchEnd,
  validateMaintenanceInstruction,
} from './validate-tasks.js'
import {
  validateForegroundHistoryMeasurement,
  validateLocalMeasurement,
  validateBlockMeasurement,
  validateProviderMeasurement,
  validateBlockExpiry,
} from './validate-measurements.js'
import {
  validateDecisionTaskStart,
  validateDecision,
  validateBeforeAdoption,
} from './validate-decisions.js'

/** Validate complete source relationships; no query, activity allocation or reauthorization. */
export function validateSelectedFacts(index: SelectionIndex): void {
  const { ordered, boundary } = index
  for (const fact of ordered) {
    const id = fact.activityId
    if (fact.resultOfActivityId !== null)
      selectedParent(
        index,
        fact.resultOfActivityId,
        fact.kind === 'raw-event' || fact.kind === 'foreground-request-end'
          ? ['foreground-request-start']
          : fact.kind === 'maintenance-call-end'
            ? ['maintenance-call-start']
            : fact.kind === 'decision'
              ? ['decision-task-start']
              : ['summary-batch-start'],
        id,
      )
    switch (fact.kind) {
      case 'enrollment':
        if (id !== boundary.source.enrollmentActivityId)
          throw new Error('Selected prefix has another enrollment')
        break
      case 'price-adoption':
        selectedRoute(index, fact.rule.routeId)
        break
      case 'raw-event':
        validateRawEvent(index, fact)
        break
      case 'block-seal':
        validateBlockSeal(index, fact)
        break
      case 'foreground-request-start':
        validateForegroundRequestStart(index, fact)
        break
      case 'foreground-request-end':
        validateForegroundRequestEnd(index, fact)
        break
      case 'summary-batch-start':
        validateSummaryBatchStart(index, fact)
        break
      case 'maintenance-call-start':
        validateMaintenanceCallStart(index, fact)
        break
      case 'maintenance-call-end':
        break // Sole admission already validated response and NULL participation.
      case 'summary-validation':
        validateSummaryValidation(index, fact)
        break
      case 'summary-batch-end':
        validateSummaryBatchEnd(index, fact)
        break
      case 'foreground-history-measurement':
        validateForegroundHistoryMeasurement(index, fact)
        break
      case 'local-measurement':
        validateLocalMeasurement(index, fact)
        break
      case 'block-measurement':
        validateBlockMeasurement(index, fact)
        break
      case 'provider-measurement':
        validateProviderMeasurement(index, fact)
        break
      case 'block-expiry':
        validateBlockExpiry(index, fact)
        break
      case 'decision-task-start':
        validateDecisionTaskStart(index, fact)
        break
      case 'decision':
        validateDecision(index, fact)
        break
      case 'maintenance-instruction':
        validateMaintenanceInstruction(index, fact)
        break
      case 'before-adoption':
        validateBeforeAdoption(index, fact)
        break
    }
  }
}

/** Lastness follows original authorization and receipts, never current pending state.
 * A complete receipt and after share a source transaction; S/T cannot keep complete
 * receipt coverage while legitimately discarding that same final completion. */
export function validateReceiptCoverage(index: SelectionIndex): void {
  const { receiptsByDecision, authorizations, completions } = index
  for (const [decision, received] of receiptsByDecision) {
    const authorized = authorizations.get(decision)!
    const complete = completions.get(decision)
    let covered = true
    let last = 0
    for (const number of authorized) {
      const source = received.get(number)
      if (source === undefined) covered = false
      else last = Math.max(last, source.activityId)
    }
    if (covered && complete?.completion?.receiptActivityId !== last)
      throw new Error('Final selected receipt lost its actual after/completion')
  }
}

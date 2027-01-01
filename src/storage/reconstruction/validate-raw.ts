import { correctedTokens } from '../../economics/token-correction.js'
import {
  readActualForegroundResponse,
  validateForegroundTermination,
} from '../../call/foreground-response.js'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import { readCallRequestControlOverrides } from '../../call/request-controls.js'
import { readForegroundInputOverride } from '../../call/request-message-overrides.js'
import { equal } from './selection-material.js'
import type { Fact } from './selection-material.js'
import type { SelectionIndex } from './selection-index.js'
import {
  selectedParent,
  selectedPayload,
  selectedRoute,
  selectedBlock,
  selectedPrice,
} from './selection-sources.js'

/** Authenticate this retained raw-event group against the same immutable selected set. */
export function validateRawEvent(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  validateOriginalAndTools(index, fact)
  validateRawSettlement(index, fact)
  validateRawTierBoundaries(index, fact)
  validateRawReceipt(index, fact)
  validateRawRatings(index, fact)
}

/** Authenticate this retained block-seal group against the same immutable selected set. */
export function validateBlockSeal(index: SelectionIndex, fact: Fact<'block-seal'>): void {
  const id = fact.activityId
  const { publicEvents, starts } = index
  selectedBlock(index, fact.blockNumber)
  const end = selectedParent(index, fact.endRaw.activityId, ['raw-event'], id)
  const history = selectedParent(
    index,
    fact.foregroundHistoryMeasurementActivityId,
    ['foreground-history-measurement'],
    id,
  )
  const tag = publicEvents[end.raw.seq]!.tag
  const start = starts.get(fact.blockNumber)
  if (
    !equal(end.raw, fact.endRaw) ||
    end.original?.blockNumber !== fact.blockNumber ||
    history.dependsOnActivityId !== end.activityId ||
    tag?.kind !== 'shutter-block-end' ||
    tag.number !== fact.blockNumber ||
    start === undefined ||
    start.activityId >= end.activityId ||
    tag.hash !== start.hash
  )
    throw new Error('Seal lost its actual start/end tag/history source')
}

/** Authenticate this retained foreground-request-start group against the same immutable selected set. */
export function validateForegroundRequestStart(
  index: SelectionIndex,
  fact: Fact<'foreground-request-start'>,
): void {
  selectedRoute(index, fact.routeId)
  const override =
    fact.inputOverridePayloadId === null
      ? null
      : selectedPayload(index, fact.inputOverridePayloadId)
  readCallRequestControlOverrides({
    kind: 'foreground',
    generationOptions: fact.generationOptions,
    inputOverride: override,
  })
  readForegroundInputOverride(override)
}

/** Authenticate this retained foreground-request-end group against the same immutable selected set. */
export function validateForegroundRequestEnd(
  index: SelectionIndex,
  fact: Fact<'foreground-request-end'>,
): void {
  validateForegroundTermination(
    readActualForegroundResponse(null, selectedPayload(index, fact.end.endPayloadId!)),
    fact.end.pullObserved,
  )
}

function validateOriginalAndTools(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  const id = fact.activityId
  const { boundary, publicEvents, toolOpens, closedTools } = index
  if (
    id < boundary.source.enrollmentActivityId &&
    (fact.original !== null ||
      fact.userInput !== null ||
      fact.openedTools.length !== 0 ||
      fact.closedTools.length !== 0 ||
      fact.foregroundEnd !== null ||
      fact.settlement !== null ||
      fact.receipt !== null ||
      fact.ratings.length !== 0 ||
      fact.tierBoundaries.length !== 0 ||
      publicEvents[fact.raw.seq]!.tag !== undefined)
  )
    throw new Error('Pre-enrollment raw acquired managed facts')
  if (fact.original !== null) selectedBlock(index, fact.original.blockNumber)
  for (const tool of fact.closedTools) {
    const opened = selectedParent(index, tool.eventActivityId, ['raw-event'], id)
    const key = tool.eventActivityId + ':' + tool.toolCallId
    if (!toolOpens.get(opened.activityId)?.has(tool.toolCallId) || closedTools.has(key))
      throw new Error('Tool result lost its unique original call identity')
    closedTools.add(key)
  }
}

function validateRawSettlement(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  const { publicEvents, bindings } = index
  if (fact.foregroundEnd !== null || fact.settlement !== null) {
    const actual = readActualForegroundResponse(
      publicEvents[fact.raw.seq]!.event,
      fact.foregroundEnd?.endPayloadId
        ? selectedPayload(index, fact.foregroundEnd.endPayloadId)
        : null,
    )
    if (fact.foregroundEnd !== null)
      validateForegroundTermination(actual, fact.foregroundEnd.pullObserved)
    if (
      fact.settlement !== null &&
      fact.settlement.hasBillingEvidence !== actual.hasBillingEvidence
    )
      throw new Error('Settlement billing evidence differs from its actual response')
  }
  if (fact.settlement !== null) {
    selectedRoute(index, fact.settlement.routeId)
    if (
      fact.foregroundEnd === null
        ? fact.settlement.priceActivityId !== null || fact.settlement.tierOrdinal !== null
        : fact.settlement.priceActivityId !==
          bindings.get(fact.foregroundEnd.startActivityId)?.priceActivityId
    )
      throw new Error('Settlement changed its original linked/unassociated price source')
    if (fact.settlement.priceActivityId !== null)
      selectedPrice(
        index,
        fact.settlement.priceActivityId,
        fact.settlement.routeId,
        fact.settlement.tierOrdinal,
      )
  }
}

function validateRawTierBoundaries(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  const id = fact.activityId
  const { boundaryKeys, priceTiers } = index
  for (const boundary of fact.tierBoundaries) {
    if (
      fact.settlement === null ||
      !fact.settlement.hasBillingEvidence ||
      fact.foregroundEnd === null ||
      fact.settlement.tierOrdinal === null ||
      fact.settlement.tierOrdinal < boundary.tierOrdinal ||
      fact.settlement.routeId !== boundary.routeId ||
      fact.settlement.priceActivityId !== boundary.priceActivityId
    )
      throw new Error('Real tier boundary lost its actual billing settlement')
    selectedPrice(index, boundary.priceActivityId, boundary.routeId, boundary.tierOrdinal)
    const key = [
      boundary.routeId,
      boundary.priceActivityId,
      boundary.resetActivityId,
      boundary.tierOrdinal,
    ].join(':')
    if (boundaryKeys.has(key)) throw new Error('A real first tier boundary key occurs twice')
    boundaryKeys.add(key)
    const correction = selectedParent(index, boundary.priceActivityId, ['price-adoption']).rule
      .tokenCorrection
    const threshold = priceTiers
      .get(boundary.priceActivityId)!
      .get(boundary.tierOrdinal)!.lowerBoundTokens
    const start = selectedParent(
      index,
      fact.foregroundEnd.startActivityId,
      ['foreground-request-start'],
      id,
    )
    const hot = start.hot
    const status = hot.status === 'known' ? 'hot-append' : hot.status
    if (
      correctedTokens(boundary.inputTokens, correction) < threshold ||
      status !== boundary.supportStatus ||
      hot.normalMissTokens !== boundary.normalMissTokens ||
      hot.referenceInputHash !== boundary.hotReferenceInputHash ||
      fact.tierBoundaries[0]!.inputTokens !== boundary.inputTokens ||
      (hot.status === 'known' &&
        boundary.inputTokens - hot.normalMissTokens! !== hot.referenceInputTokens) ||
      (boundary.normalMissTokens !== null &&
        correctedTokens(boundary.inputTokens - boundary.normalMissTokens, correction) >= threshold)
    )
      throw new Error('Real tier boundary contradicts its original start hot evidence')
    const reset = selectedParent(index, boundary.resetActivityId, ['enrollment', 'raw-event'], id)
    if (reset.kind === 'raw-event' && reset.receipt === null)
      throw new Error('Real tier boundary has a nonreceipt reset')
  }
}

function validateRawReceipt(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  const id = fact.activityId
  const {
    adoptions,
    authorizations,
    choiceGroups,
    publicEvents,
    boundary,
    owners,
    summaries,
    summaryResults,
    rawBySeq,
    ratingGroups,
  } = index
  if (fact.receipt !== null) {
    const decision = selectedParent(index, fact.receipt.decisionActivityId, ['decision'], id)
    const adopted = adoptions.get(decision.activityId)
    if (
      adopted === undefined ||
      adopted.activityId >= id ||
      !authorizations.get(decision.activityId)!.has(fact.receipt.blockNumber)
    )
      throw new Error('Receipt lost its selected permanent authorization/adopted before')
    const choice = choiceGroups.get(decision.activityId)?.get(fact.receipt.blockNumber)
    const carrier = readShutterReplacement(publicEvents[fact.raw.seq]!.event)
    if (
      choice === undefined ||
      carrier === undefined ||
      carrier.marker.decisionKey !== decision.record.decisionKey ||
      carrier.marker.number !== choice.blockNumber ||
      carrier.marker.hash !== choice.hash ||
      carrier.marker.representation !== choice.targetRepresentation
    )
      throw new Error('Receipt raw disagrees with its immutable authorization')
    if (carrier.marker.ownerSessionId !== boundary.source.sessionId) {
      const end = owners.get(carrier.marker.ownerSessionId)
      if (end === undefined || fact.raw.seq >= end)
        throw new Error('Receipt owner is outside its verified inherited range')
    }
    const summary = summaries.get(choice.blockNumber)
    const result =
      summary === undefined
        ? undefined
        : summaryResults.get(summary.activityId)?.get(choice.blockNumber)
    if (summary === undefined || summary.activityId >= id || result === undefined)
      throw new Error('Receipt lost its immutable prepared summary')
    if (
      choice.targetRepresentation !== 'hidden' &&
      selectedPayload(
        index,
        choice.targetRepresentation === 'distilled'
          ? choice.distillation!.payloadId
          : choice.targetRepresentation === 'reduced'
            ? result.reducedPayloadId
            : result.minimalPayloadId,
      ) !== carrier.text
    )
      throw new Error('Receipt changed its immutable summary body')
    for (const seq of carrier.sourceEventSeqs) {
      const original = rawBySeq.get(seq)
      if (
        original === undefined ||
        original.activityId >= id ||
        ![
          'system/message',
          'developer/message',
          'user/message',
          'assistant/message',
          'tool/result',
        ].includes(original.raw.eventType)
      )
        throw new Error('Receipt lost its retained actual source members')
    }
    const ratings = ratingGroups.get(id)!
    if (
      choice.targetRepresentation === 'hidden'
        ? ratings.size !== 0
        : ratings.size !== 1 ||
          ratings.get(choice.blockNumber)?.retentionLevel !== choice.retentionLevel ||
          ratings.get(choice.blockNumber)?.foregroundHistoryMeasurementActivityId !==
            selectedParent(index, decision.taskStartActivityId, ['decision-task-start'])
              .foregroundHistoryMeasurementActivityId
    )
      throw new Error('Receipt lost its original final visible/hidden rating semantics')
  } else if (fact.ratings.length !== 0) {
    throw new Error('A nonreceipt raw cannot own application ratings')
  }
}

function validateRawRatings(index: SelectionIndex, fact: Fact<'raw-event'>): void {
  const id = fact.activityId
  for (const value of fact.ratings) {
    selectedBlock(index, value.blockNumber)
    selectedParent(
      index,
      value.foregroundHistoryMeasurementActivityId,
      ['foreground-history-measurement'],
      id,
    )
  }
}

import { canonicalJson } from '../core/canonical-json.js'
import { prepareReconstructionFact } from './reconstruction-ingress.js'
import type { ReconstructionFact } from './reconstruction-types.js'

/** Pure admission shared by selection and addressed-payload collection. The activity ID is
 * the source identity: equal content never merges two real calls, and a repeated actual ID
 * must carry its whole identical source. No IO, selection or persistent state is involved. */
export function readReconstructionFactsByIdentity(
  original: readonly ReconstructionFact[],
): Map<number, ReconstructionFact> {
  canonicalJson(original)
  if (!Array.isArray(original))
    throw new TypeError('Reconstruction facts must be an explicit array')
  const facts = new Map<number, ReconstructionFact>()
  for (const value of original) {
    const fact = prepareReconstructionFact(value)
    const previous = facts.get(fact.activityId)
    if (previous !== undefined && canonicalJson(previous) !== canonicalJson(fact))
      throw new Error('Conflicting repeated reconstruction source identity')
    if (previous === undefined) facts.set(fact.activityId, fact)
  }
  return facts
}

/** Pure six-kind dictionary FK enumeration before payload IO. This does NOT choose facts,
 * declare a summary complete, or parse inline response/diagnostic/attachment strings for
 * addresses. Full selection and promised-body proof occur after the actual payload read. */
export function readReconstructionPayloadIds(
  original: readonly ReconstructionFact[],
): readonly string[] {
  const addresses = new Set<string>()
  for (const fact of readReconstructionFactsByIdentity(original).values())
    switch (fact.kind) {
      case 'raw-event':
        if (fact.foregroundEnd?.endPayloadId) addresses.add(fact.foregroundEnd.endPayloadId)
        break
      case 'foreground-request-end':
        addresses.add(fact.end.endPayloadId!)
        break
      case 'foreground-request-start':
        if (fact.inputOverridePayloadId !== null) addresses.add(fact.inputOverridePayloadId)
        break
      case 'decision':
        for (const choice of fact.choices)
          if (choice.distillation) addresses.add(choice.distillation.payloadId)
        break
      case 'summary-batch-start':
        addresses.add(fact.instructionPayloadId)
        break
      case 'summary-batch-end':
        for (const result of fact.results)
          for (const id of [
            result.reducedPayloadId,
            result.minimalPayloadId,
            result.auditPayloadId,
          ])
            addresses.add(id)
        break
      case 'maintenance-call-start':
        for (const part of fact.parts) if ('payloadId' in part) addresses.add(part.payloadId)
        break
    }
  return [...addresses].sort()
}

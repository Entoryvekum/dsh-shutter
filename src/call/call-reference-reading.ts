import type { SessionStore } from '../storage/session-store.js'
import type { RouteIdentity, PriceRuleInput } from '../storage/accounting/economic-model.js'
import type { ActualReferenceOwner } from '../measurement/actual-call-input-reading.js'
import {
  readActualReferenceOwners,
  sameActualCallReferences,
} from '../measurement/actual-call-input-reading.js'

/** Short consistent SQL/owner read only. Callers hold their Ordered action; immutable
 * payloads, original source IO and Native calculations are deliberately outside this helper.
 * Qualification can change during IPC, so only a stable real-owner sample is returned. */
export async function readCallComparisonSources(options: {
  readonly store: Pick<SessionStore, 'captureCallReferences'>
  readonly liveOwners: () => readonly ActualReferenceOwner[]
  readonly route: RouteIdentity
  readonly price: PriceRuleInput
  readonly signal: AbortSignal
}) {
  for (;;) {
    options.signal.throwIfAborted()
    const owners = readActualReferenceOwners(options.liveOwners())
    if (owners.length > 2)
      throw new Error('Actual comparison has more than two live execution owners')
    const references = await options.store.captureCallReferences({
      route: options.route,
      price: options.price,
      excludedUnpulledStartActivityIds: owners
        .filter((owner) => owner.participation !== 'observed-pull')
        .map((owner) => owner.startActivityId),
    })
    const current = readActualReferenceOwners(options.liveOwners())
    if (sameActualCallReferences(references, references, owners, current))
      return { references, owners }
  }
}

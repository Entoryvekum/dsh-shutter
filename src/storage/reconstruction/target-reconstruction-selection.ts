import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { prepareInitialization } from './initialize.js'
import { rawCut } from '../primitives.js'
import type {
  PreparedTargetReconstruction,
  SelectedReconstructionFacts,
  TargetReconstructionInput,
} from './reconstruction-types.js'
import { inputSource, indexSelectionMaterial } from './selection-material.js'
import { selectFactClosure } from './fact-closure.js'
import { indexSelectedFacts } from './selection-index.js'
import { validateSelectedFacts, validateReceiptCoverage } from './selection-validation.js'

/** Select and verify this complete detached operation material. Maps are operation-local;
 * neither selection nor clipping writes state, allocates identities, borrows IO ownership or
 * certifies the collector's hasMore/exit discipline. Cost is source facts/child rows/payload
 * bytes plus sorting and original-prefix JSON key validation, never a future history query. */
function selected(input: TargetReconstructionInput): SelectedReconstructionFacts {
  const material = indexSelectionMaterial(input)
  const { boundary, routes, payloads, owners } = material
  const { facts, originalPrices, inherited, selectedBindings } = selectFactClosure(input, material)
  const index = indexSelectedFacts(material, facts, originalPrices)
  const { ordered, neededRoutes, neededPayloads } = index
  validateSelectedFacts(index)
  validateReceiptCoverage(index)
  const inheritedOwners = [...owners].map(([ownerSessionId, end]) => ({
    ownerSessionId,
    rawEnd: rawCut(Math.min(end, boundary.C)),
  }))
  if (input.mode === 'child')
    inheritedOwners.push({ ownerSessionId: boundary.source.sessionId, rawEnd: boundary.C })
  return {
    facts: ordered,
    routes: [...neededRoutes].sort((a, b) => a - b).map((id) => routes.get(id)!),
    payloads: [...neededPayloads].sort().map((id) => payloads.get(id)!),
    callPrices: selectedBindings.sort((a, b) => a.callStartActivityId - b.callStartActivityId),
    inheritanceOwners: inheritedOwners.sort((left, right) =>
      left.ownerSessionId < right.ownerSessionId
        ? -1
        : left.ownerSessionId > right.ownerSessionId
          ? 1
          : 0,
    ),
    enrollment:
      inherited || input.mode === 'same-session'
        ? { kind: 'inherited', activityId: input.initializationRoot.enrollment.activityId }
        : {
            kind: 'new-child',
            routes: prepareInitialization({ rawEvents: [], routes: input.initialRoutes! }).routes,
          },
  }
}

/** Pure pre-IO command admission. This is operation material, not a snapshot/completion
 * identity; the future constructor still owns one actual target transaction and publication. */
export function prepareTargetReconstruction(
  input: TargetReconstructionInput,
): PreparedTargetReconstruction {
  const fixed = inputSource(input)
  return {
    ...selected(fixed),
    mode: fixed.mode,
    boundary: fixed.boundary,
    initializationRoot: fixed.initializationRoot,
    rawPrefix: fixed.rawPrefix as readonly SessionEvent[],
  }
}

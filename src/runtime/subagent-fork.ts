import type {} from '@deepseek-ai/dsh-subagent'
import { buildForkSeed, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionInitializationRead } from '../storage/reconstruction/session-initialization-types.js'
import type { CollectedReconstructionSource } from '../storage/reconstruction/reconstruction-collector.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import { SESSION_READ_NOT_INITIALIZED } from '../storage/core/store-types.js'
import { rawCut } from '../storage/primitives.js'
import type { RawCut } from '../storage/primitives.js'
import { canAwaitFirstInput, probeSessionEventTags } from './session-admission.js'

export type SubagentSeed =
  | { kind: 'fresh'; inherited: RawCut }
  | { kind: 'fork'; collect: (signal: AbortSignal) => Promise<CollectedReconstructionSource> }

// Only the setup suffix belongs to this child. An ancestor's descriptor or a
// task already delivered to this child never authorizes recreating a lost DB.
function onlySetup(events: readonly SessionEvent[], inherited: number): boolean {
  if (events[inherited]?.type !== 'session/end-seed') return false
  // DSH may balance an open parent step or turn after the inherited marker.
  // Match precisely its generated suffix, never arbitrary child activity.
  const seed = buildForkSeed(events, SessionSeq(inherited - 1))
  for (let i = inherited; i < seed.length; i++) {
    if (!events[i] || canonicalJson(events[i]) !== canonicalJson(seed[i])) return false
  }
  let descriptor = false
  let model = false
  for (const event of events.slice(seed.length)) {
    switch (event.type) {
      case 'subagent/descriptor':
        if (
          descriptor ||
          event.data.version !== 3 ||
          event.data.mode !== 'continuable' ||
          typeof event.data.label !== 'string' ||
          typeof event.data.provider !== 'string' ||
          !event.data.provider
        )
          return false
        descriptor = true
        break
      case 'agent/inbox/spliced':
        if (event.data.inserted.length) return false
        break
      case 'session/end-seed':
        // DSH appends a non-inheriting marker on every resume.
        if (event.data.inherited || !model) return false
        break
      case 'model/selection':
        if (
          !descriptor ||
          model ||
          typeof event.data.provider !== 'string' ||
          typeof event.data.model !== 'string'
        )
          return false
        model = true
        break
      case 'workspace-root/change':
      case 'agent-preset/selected':
        break
      default:
        // Optional policy plugins extend the session event union at runtime.
        if (
          ![
            'sandbox/mode',
            'approval/policy',
            'permission/preset',
            'plugin:exec-host-policy/allowed-hosts',
          ].includes(event.type)
        )
          return false
    }
  }
  return model
}

/** Read-only qualification of a checkpointed DSH creation or interrupted startup.
 * Capture the parent's committed facts lazily, only for a missing child target. */
export async function subagentSeed(
  read: SessionInitializationRead,
  signal: AbortSignal,
  parentAdmission: (id: string) => string | undefined,
  collect: (id: string, end: RawCut, signal: AbortSignal) => Promise<CollectedReconstructionSource>,
): Promise<SubagentSeed | undefined> {
  const {
    sessionHeader: header,
    inheritedEventCount,
    read: { events },
  } = read
  const parent = header.parentSession
  if (
    header.origin !== 'subagent' ||
    !header.isSeeded ||
    !parent ||
    parent === header.id ||
    !inheritedEventCount ||
    !onlySetup(events, inheritedEventCount)
  )
    return
  const C = rawCut(inheritedEventCount)
  const prefix = events.slice(0, C)
  const verified = async (stop: AbortSignal) => {
    const source = await collect(parent, C, stop)
    if (
      source.sessionHeader.id !== parent ||
      source.input.boundary.C !== C ||
      source.input.rawPrefix.length !== C ||
      prefix.some((event, i) => canonicalJson(event) !== canonicalJson(source.input.rawPrefix[i]))
    )
      throw new Error('Subagent inherited prefix does not match its parent')
    return source
  }
  if (probeSessionEventTags(prefix).hasShutterEvidence) return { kind: 'fork', collect: verified }
  // A first-step fork only inherited inbox bookkeeping. Verify the parent
  // before ignoring those old inbox insertions for the child's own admission.
  if (!canAwaitFirstInput(prefix, 0)) return
  const admission = parentAdmission(parent)
  if (admission === 'ordinary') return
  try {
    await verified(signal)
  } catch (error) {
    // Cold open of a descriptor-only child can legitimately find an ordinary
    // offline parent. Never swallow storage failure or a divergent prefix.
    if (
      admission === undefined &&
      error instanceof Error &&
      'code' in error &&
      error.code === SESSION_READ_NOT_INITIALIZED
    )
      return
    throw error
  }
  return { kind: 'fresh', inherited: C }
}

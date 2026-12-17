import type { Message } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { readBlockTag } from '../../source/block-tag.js'
import type { BlockTagSource } from '../../source/block-tag.js'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import { DomainCommandRejected } from '../core/sql-domain.js'
import type { RawCut } from '../primitives.js'

/** The actual original append geometry, not current surface representation or a persisted phase. */
export interface OriginalBlockPosition {
  readonly number: number
  readonly hash: string
  readonly startTagSeq: number
  readonly endTagSeq: number | null
}
export interface OriginalBlockTransition {
  readonly position: OriginalBlockPosition
  /** SQL mutation intent only; this carries no acceptance, seal or checkpoint proof. */
  readonly change: 'insert' | 'end' | 'retain'
}

/** Pure geometry shared by actual SQL admission and the original-history recovery check.
 * SQL alone still proves the predecessor's real seal before accepting a successor start. */
export function nextOriginalBlock(
  current: OriginalBlockPosition | undefined,
  tag: BlockTagSource | undefined,
  seq: number,
): OriginalBlockTransition | undefined {
  if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0))
    throw new TypeError('Invalid original append sequence')
  if (current !== undefined) {
    const { number, hash, startTagSeq: start, endTagSeq: end } = current
    const earlier = (value: number) =>
      Number.isSafeInteger(value) && value >= 0 && value < seq && !Object.is(value, -0)
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      !earlier(start) ||
      typeof hash !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(hash) ||
      Buffer.from(hash, 'base64url').toString('base64url') !== hash ||
      (end !== null && (!earlier(end) || end <= start))
    ) {
      throw new Error('Corrupt current original block position')
    }
  }
  if (tag?.kind === 'shutter-block-start') {
    if (current === undefined) {
      if (tag.number !== 1)
        throw new DomainCommandRejected('First real managed start must be block one')
    } else if (current.endTagSeq === null) {
      throw new DomainCommandRejected('Real start conflicts with the current open block')
    } else if (tag.number !== current.number + 1)
      throw new DomainCommandRejected(
        'Real successor start requires the next number and complete seal',
      )
    return {
      change: 'insert',
      position: { number: tag.number, hash: tag.hash, startTagSeq: seq, endTagSeq: null },
    }
  }
  if (tag?.kind === 'shutter-block-end') {
    if (
      current === undefined ||
      current.number !== tag.number ||
      current.hash !== tag.hash ||
      current.endTagSeq !== null
    ) {
      throw new DomainCommandRejected('Real end has no matching open start')
    }
    return { change: 'end', position: { ...current, endTagSeq: seq } }
  }
  if (current === undefined) return undefined
  if (current.endTagSeq !== null)
    throw new DomainCommandRejected(
      'Managed original message follows an end before its successor start',
    )
  return { change: 'retain', position: current }
}

/** The existing managed-history initial-user rule, without Session/private reads or Native.
 * SQL raw ingress is intentionally not strengthened by this history-only requirement. */
export function assertManagedUserHasStart(message: Message | null, hasStarted: boolean): void {
  if (
    !hasStarted &&
    message?.role === 'user' &&
    message.source.kind === 'user' &&
    message.content.length !== 0
  ) {
    throw new Error('Managed session is missing its initial Shutter block tag')
  }
}

/** Pure validation of one fixed original prefix and its real pre-enrollment boundary.
 * This proves tag geometry only: an end-only tail is legal, and no seal,
 * checkpoint, token threshold or current-surface replacement is inferred or mutated. */
export function assertManagedOriginalHistory(
  events: readonly SessionEvent[],
  beforeEnrollmentRawEnd: RawCut,
): void {
  if (beforeEnrollmentRawEnd > events.length)
    throw new Error('Managed original boundary exceeds its fixed prefix')
  let current: OriginalBlockPosition | undefined
  let hasStarted = false
  for (const event of events) {
    readShutterReplacement(event)
    if (event.seq < beforeEnrollmentRawEnd || !isAppendSurfaceEvent(event)) continue
    const message = deriveEventMessage(event)
    const tag = message === null ? undefined : readBlockTag(message)
    current = nextOriginalBlock(current, tag, event.seq)?.position
    if (tag?.kind === 'shutter-block-start') hasStarted = true
    assertManagedUserHasStart(message, hasStarted)
  }
}

import { hasOwnFieldsWithEnumerableCount, isBase64url43, isSafeInteger } from '../validation.js'
import type { RebuiltCallInput } from '../call/call-input-reconstruction.js'
import type { DecisionReferenceSource } from '../storage/maintenance/maintenance-types.js'
import type { RawRef } from '../storage/core/source-types.js'
import type { MeterContext } from './types.js'
import { fixRequestMessages } from '../call/request-message.js'
import { nativeRequestControls } from '../call/request-controls.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import { activityId, rawSeq } from '../storage/primitives.js'

export function count(value: unknown): number {
  if (!isSafeInteger(value, 0, 'reject')) {
    throw new TypeError('Invalid decision Native token count')
  }
  return value as number
}

export function fields(value: object, names: readonly string[]): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    !hasOwnFieldsWithEnumerableCount(value, names)
  ) {
    throw new TypeError('Invalid decision Native evidence fields')
  }
}

export function hash(value: unknown): void {
  if (!isBase64url43(value)) {
    throw new TypeError('Decision Native hash must be a full base64url digest')
  }
}

export function raw(ref: RawRef, basis: number): void {
  fields(ref, ['activityId', 'seq', 'eventType', 'eventHash'])
  activityId(ref.activityId)
  rawSeq(ref.seq)
  if (
    ref.activityId > basis ||
    !['assistant/message', 'assistant/attempt'].includes(ref.eventType) ||
    !/^[0-9a-f]{64}$/.test(ref.eventHash)
  ) {
    throw new Error('Invalid decision reference settlement source')
  }
}

export function key(source: DecisionReferenceSource, basis: number): string {
  if (source.kind === 'none') fields(source, ['kind'])
  else if (source.kind === 'call') {
    fields(source, ['kind', 'callStartActivityId'])
    activityId(source.callStartActivityId)
  } else if (source.kind === 'unassociated') {
    fields(source, ['kind', 'raw'])
    raw(source.raw, basis)
  } else throw new TypeError('Unknown decision reference source')
  return canonicalJson(source)
}

export function meterInput(value: RebuiltCallInput): MeterContext {
  return Object.freeze({
    messages: fixRequestMessages(value.messages),
    ...nativeRequestControls(value.controls),
  })
}

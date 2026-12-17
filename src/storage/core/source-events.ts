import {
  adoptSessionEvent,
  deriveEventMessage,
  isAppendSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Message } from '@deepseek-ai/dsh-llm'
import { readBlockTag } from '../../source/block-tag.js'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import type { BlockTagSource } from '../../source/block-tag.js'
import { readActualForegroundResponse } from '../../call/foreground-response.js'
import { providerQuantities } from '../../call/provider-usage.js'
import { canonicalJson, canonicalJsonHash } from './canonical-json.js'
import { rawSeq } from '../primitives.js'
import type { AcceptRaw } from './source-types.js'
import type { ProviderQuantities, RouteIdentity } from '../accounting/economic-model.js'
import type { RawSeq } from '../primitives.js'

export interface PreparedEvent {
  readonly event: SessionEvent
  readonly seq: RawSeq
  readonly eventType: string
  readonly eventHash: string
  readonly message: Message | null
  readonly tag: BlockTagSource | undefined
}
export interface PreparedRaw {
  readonly input: AcceptRaw
  readonly event: PreparedEvent
  readonly settlement: null | {
    readonly header: PreparedEvent
    readonly route: RouteIdentity
    readonly hasBillingEvidence: boolean
    readonly quantities: ProviderQuantities | null
  }
}

/** Pure lossless complete-event ingress. Public single-event projection reads original content,
 * never a future surface projection or a cold/refolded log. No persistent body copy is produced. */
export function prepareEvent(original: unknown): PreparedEvent {
  const content = canonicalJsonHash(original)
  const value = JSON.parse(content.json) as Record<string, unknown>
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof value.type !== 'string' ||
    value.type.length === 0 ||
    typeof value.time !== 'number' ||
    !Number.isFinite(value.time) ||
    !Object.hasOwn(value, 'data')
  )
    throw new TypeError('Invalid complete persisted event envelope')
  const seq = rawSeq(value.seq as number)
  if (seq === Number.MAX_SAFE_INTEGER) throw new TypeError('Raw event has no safe exclusive end')
  const event = adoptSessionEvent(value as unknown as SessionEvent)
  const message = isAppendSurfaceEvent(event) ? deriveEventMessage(event) : null
  return {
    event,
    seq,
    eventType: event.type,
    eventHash: content.hash,
    message,
    tag: message === null ? undefined : readBlockTag(message),
  }
}

/** Pure exact union boundary. Route authority is the supplied real historical header, not a
 * current model, provider usage or the assistant stream's attempted tool-call fragments. */
export function prepareRaw(original: AcceptRaw): PreparedRaw {
  const input = JSON.parse(canonicalJson(original)) as AcceptRaw
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new TypeError('Invalid raw acceptance')
  const keys = Object.keys(input).sort().join(',')
  if (input.kind === 'ordinary') {
    if (keys !== 'event,kind')
      throw new TypeError('Ordinary raw acceptance has competing settlement sources')
    const event = prepareEvent(input.event)
    if (readShutterReplacement(event.event) !== undefined)
      throw new TypeError('Shutter replacement requires its authorized receipt command')
    return { input: { kind: 'ordinary', event: event.event }, event, settlement: null }
  }
  if (input.kind !== 'unassociated-settlement' || keys !== 'event,kind,requestHeader')
    throw new TypeError('Invalid raw source union')
  const event = prepareEvent(input.event)
  const header = prepareEvent(input.requestHeader)
  if (readShutterReplacement(event.event) !== undefined)
    throw new TypeError('Shutter replacement requires its authorized receipt command')
  if (event.event.type !== 'assistant/message' && event.event.type !== 'assistant/attempt')
    throw new TypeError('Unassociated acceptance requires a real assistant settlement')
  if (event.event.type === 'assistant/message' && !isAppendSurfaceEvent(event.event))
    throw new TypeError('Assistant rewrite is not an actual append-origin settlement')
  if (header.event.type !== 'request/header' || header.seq >= event.seq)
    throw new TypeError('Settlement requires its earlier complete request header')
  const config = header.event.data.header.config
  if (
    typeof config.provider !== 'string' ||
    config.provider.length === 0 ||
    typeof config.model !== 'string' ||
    config.model.length === 0
  )
    throw new TypeError('Historical request header has no actual route')
  if (event.event.type === 'assistant/message') {
    const source = event.event.data.message.source as { provider?: unknown; model?: unknown }
    if (
      (source.provider !== undefined || source.model !== undefined) &&
      (source.provider !== config.provider || source.model !== config.model)
    )
      throw new TypeError('Assistant route contradicts its real historical request header')
  }
  // Validate even zero usage before the command can issue worker IO; billing evidence and
  // provider completeness are separate and the entry will keep its missing original price.
  const response = readActualForegroundResponse(event.event, null)
  return {
    input: { kind: 'unassociated-settlement', event: event.event, requestHeader: header.event },
    event,
    settlement: {
      header,
      route: { provider: config.provider, model: config.model },
      hasBillingEvidence: response.hasBillingEvidence,
      quantities: providerQuantities(response.usage),
    },
  }
}

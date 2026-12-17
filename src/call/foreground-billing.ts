import { expandAssistantStream } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { parseTokenUsage } from './provider-usage.js'

export interface ForegroundBillingRoute {
  readonly provider: string
  readonly model: string
}

/** Resolve the actual call route, never a header proposal appended after request assembly. */
export function readBillingRoute(
  event: SessionEvent,
  requestRoute: ForegroundBillingRoute | undefined,
): ForegroundBillingRoute {
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') {
    throw new TypeError('Billing model requires an assistant settlement')
  }
  const route = event.type === 'assistant/message' ? event.data.message.source : requestRoute
  if (
    route === undefined ||
    typeof route.provider !== 'string' ||
    route.provider.length === 0 ||
    typeof route.model !== 'string' ||
    route.model.length === 0
  )
    throw new TypeError('Billing settlement has no actual model route')
  return Object.freeze({ provider: route.provider, model: route.model })
}

/** Pure read: the final DSH snapshot has disjoint uncached, cache-read and cache-write counts. */
export function readForegroundUsage(event: SessionEvent): TokenUsage | undefined {
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')
    throw new TypeError('Usage requires an assistant settlement')
  let usage = event.type === 'assistant/message' ? event.data.usage : undefined
  if (usage === undefined)
    for (const { chunk } of expandAssistantStream(event.data.stream)) {
      if (chunk.type === 'usage') usage = chunk.usage
    }
  if (usage === undefined) return undefined
  return parseTokenUsage(usage)
}

/** Pure observed response qualification. The caller supplies actual chunks and only a legal
 * independent/final usage witness; synthetic failure alone proves neither billing nor pull. */
export function hasForegroundResponseEvidence(
  chunks: readonly StreamChunk[],
  usage: TokenUsage | undefined,
): boolean {
  let evidence =
    usage !== undefined &&
    Object.values(parseTokenUsage(usage)).some((value) => value !== undefined && value > 0)
  for (const chunk of chunks) {
    const delivered = (() => {
      switch (chunk.type) {
        case 'usage':
          return Object.values(parseTokenUsage(chunk.usage)).some(
            (value) => value !== undefined && value > 0,
          )
        case 'finish':
          return chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted'
        case 'text-delta':
        case 'reasoning-delta':
          return chunk.text.length !== 0
        case 'tool-call-delta':
          return chunk.name !== undefined || chunk.argumentsDelta.length !== 0
        case 'block-end':
          return (
            (chunk.block.type !== 'text' && chunk.block.type !== 'reasoning') ||
            chunk.block.text.length !== 0
          )
        case 'block-start':
          return false
      }
    })()
    evidence = evidence || delivered
  }
  return evidence
}

/** Raw-only source qualification; response-difference consumers use the actual-response reader. */
export function hasForegroundBillingEvidence(event: SessionEvent): boolean {
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')
    throw new TypeError('Billing evidence requires an assistant settlement')
  return hasForegroundResponseEvidence(
    expandAssistantStream(event.data.stream).map((value) => value.chunk),
    readForegroundUsage(event),
  )
}

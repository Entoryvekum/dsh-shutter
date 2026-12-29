import { correctedTokens } from '../economics/token-correction.js'
import type { Message } from '@deepseek-ai/dsh-llm'

/** Existing strict original-content threshold, shared by live admission and history proof. */
export const BLOCK_SEAL_THRESHOLD_TOKENS = 6_000

/** Pure threshold check, also used when validating a historical open suffix. */
export function exceedsSealThreshold(raw: number, correction?: number): boolean {
  return correctedTokens(raw, correction) > BLOCK_SEAL_THRESHOLD_TOKENS
}

/** Pure existing tool-boundary rule. The caller supplies genuine original messages and the
 * necessary earlier real tool-call closure, in source order; a model surface/K1 window alone
 * cannot prove an unmatched result. No SQL, Native IO, activity or completion is changed. */
export function canSealMessages(messages: readonly Message[]): boolean {
  const calls = new Map<string, { answered: boolean }>()
  const pending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      const reasoning = message.content.some(
        (block) => block.type === 'reasoning' && block.text.length > 0,
      )
      for (const block of message.content)
        if (block.type === 'tool-call') {
          if (calls.has(block.id)) throw new Error('Duplicate original tool call in block source')
          calls.set(block.id, { answered: false })
          if (!reasoning) pending.add(block.id)
        }
    } else if (message.role === 'tool') {
      const call = calls.get(message.toolCallId)
      if (call === undefined || call.answered)
        throw new Error('Unmatched or repeated original tool result in block source')
      call.answered = true
      pending.delete(message.toolCallId)
    }
  }
  return pending.size === 0
}

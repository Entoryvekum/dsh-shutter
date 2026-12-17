import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { ProviderQuantities } from '../storage/accounting/economic-model.js'

const tokenCount = z.number().int().nonnegative()
const usageSchema = z.strictObject({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  totalTokens: tokenCount.optional(),
  cacheReadTokens: tokenCount.optional(),
  cacheWriteTokens: tokenCount.optional(),
  reasoningTokens: tokenCount.optional(),
})

/** Pure validation shared by foreground, maintenance and cold readers. Missing optional
 * fields stay missing in the source evidence; this accepts no price or measurement fact. */
export function parseTokenUsage(value: unknown): TokenUsage {
  const parsed = usageSchema.parse(value)
  return Object.freeze({
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    ...(parsed.totalTokens === undefined ? {} : { totalTokens: parsed.totalTokens }),
    ...(parsed.cacheReadTokens === undefined ? {} : { cacheReadTokens: parsed.cacheReadTokens }),
    ...(parsed.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: parsed.cacheWriteTokens }),
    ...(parsed.reasoningTokens === undefined ? {} : { reasoningTokens: parsed.reasoningTokens }),
  })
}

/** Pure DSH bucket interpretation, not a replacement usage witness. Only absent whole usage
 * is unknown; optional cache fields in valid usage mean zero. Output already includes reasoning. */
export function providerQuantities(
  value: TokenUsage | null | undefined,
): ProviderQuantities | null {
  if (value === undefined || value === null) return null
  const usage = parseTokenUsage(value)
  return {
    uncachedInput: usage.inputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    output: usage.outputTokens,
  }
}

import { z } from 'zod'
import { correctedTokens } from './token-correction.js'

/** Context lengths use decimal tokens, independently of the foreground age clock. */
export const ContextQualityPolicySchema = z
  .strictObject({
    platformTokens: z.number().int().nonnegative(),
    limitTokens: z.number().int().positive(),
  })
  .refine(
    (value) => value.limitTokens > value.platformTokens,
    'Context limit must exceed the platform',
  )
  .readonly()
export type ContextQualityPolicy = z.infer<typeof ContextQualityPolicySchema>

/** Immutable model parameters; no session state or lifecycle mutation. */
export const DEFAULT_CONTEXT_QUALITY_POLICY = ContextQualityPolicySchema.parse({
  platformTokens: 256_000,
  limitTokens: 896_000,
})

export type ContextQuality =
  | { readonly kind: 'finite'; readonly relativeSuccess: number; readonly logDecayPerToken: number }
  | { readonly kind: 'exhausted'; readonly relativeSuccess: 0 }

export type QualityCorrection =
  | { readonly kind: 'finite'; readonly relativeSuccess: number; readonly HQuality: number }
  | { readonly kind: 'exhausted'; readonly relativeSuccess: 0 }

const tokensSchema = z.number().int().nonnegative()
const correctionInputSchema = z
  .strictObject({
    contextTokens: tokensSchema,
    contextGrowthTokens: tokensSchema,
    cycleCost: z.number().finite().nonnegative(),
  })
  .refine(
    (value) => value.contextGrowthTokens <= value.contextTokens,
    'Context growth requires a nonnegative starting length',
  )

/** Pure curve evaluation; the hard endpoint is a result, never an infinite numeric cost. */
export function readContextQuality(
  contextTokens: number,
  policy: ContextQualityPolicy = DEFAULT_CONTEXT_QUALITY_POLICY,
): ContextQuality {
  const length = tokensSchema.parse(contextTokens)
  const { platformTokens, limitTokens } = ContextQualityPolicySchema.parse(policy)
  if (length >= limitTokens) return Object.freeze({ kind: 'exhausted', relativeSuccess: 0 })
  if (length <= platformTokens)
    return Object.freeze({ kind: 'finite', relativeSuccess: 1, logDecayPerToken: 0 })
  const width = limitTokens - platformTokens
  const u = (length - platformTokens) / width
  // Factor 1-u² as (1-u)(1+u), using the integer distance to the limit
  // instead of subtracting rounded ratios near the hard endpoint.
  const remaining = limitTokens - length
  const relativeSuccess = ((remaining / width) * (1 + u)) ** 2
  const logDecayPerToken = (4 * u) / (remaining * (1 + u))
  return Object.freeze({ kind: 'finite', relativeSuccess, logDecayPerToken })
}

/**
 * Pure linear-growth approximation: H_quality = cycleCost × contextGrowth × g(L).
 * cycleCost already includes waiting input fees and the fixed replacement cost;
 * the caller supplies one consistent period, not a per-block share of this result.
 */
export function readQualityCorrection(
  input: {
    readonly contextTokens: number
    readonly contextGrowthTokens: number
    readonly cycleCost: number
  },
  policy: ContextQualityPolicy = DEFAULT_CONTEXT_QUALITY_POLICY,
): QualityCorrection {
  const { contextTokens, contextGrowthTokens, cycleCost } = correctionInputSchema.parse(input)
  const quality = readContextQuality(contextTokens, policy)
  if (quality.kind === 'exhausted') return quality
  const HQuality = cycleCost * (contextGrowthTokens * quality.logDecayPerToken)
  if (!Number.isFinite(HQuality))
    throw new RangeError('Context quality correction exceeds the finite cost range')
  return Object.freeze({ kind: 'finite', relativeSuccess: quality.relativeSuccess, HQuality })
}

/** Pure business endpoint test; raw local quantities remain immutable. */
export function isContextExhausted(tokens: number, tokenCorrection?: number): boolean {
  return readContextQuality(correctedTokens(tokens, tokenCorrection)).kind === 'exhausted'
}

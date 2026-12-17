import type { MeterBlockCoverage } from './types.js'

/** Complete actual I/plan reading shared by its producer and domain consumers. No IO. */
export interface FixedContextPlanReading {
  readonly inputTokens: number
  readonly planTokens: number
  readonly inputHash: string
  readonly planHash: string
  readonly rewritePosition: number
  readonly coverage: readonly MeterBlockCoverage[]
}

import { effortMappingSchema, type EffortMapping } from './call/reasoning-effort.js'
import { z } from 'zod'
import type { ContextMeterOptions } from './measurement/types.js'
import type { SearchIndexOptions } from './retrieval/search-index.js'
import type { RuntimePrices } from './runtime/runtime-prices.js'
import type { RolloverTolerance } from './maintenance/preparation-schedule.js'

/** Plugin behavior and optional local artifacts; the host owns the data directory. */
export interface Config {
  /** UI observation adapter only; disabling it leaves maintenance and scheduling intact. */
  ui?: boolean
  /** Optional package-relative defaults; explicit paths remain supported for deployments. */
  meter?: ContextMeterOptions
  search?: SearchIndexOptions
  reasoningEffortMapping?: EffortMapping
  rolloverPrices: RuntimePrices
  rolloverTolerance?: RolloverTolerance
}

const path = z
  .string()
  .min(1)
  .refine((value) => value.isWellFormed() && !value.includes('\0'))
/** Validate the installation boundary. Pricing and tolerance have their own domain validators. */
export const PluginConfigSchema = z.strictObject({
  ui: z.boolean({ error: 'ui must be a boolean' }).optional(),
  meter: z.strictObject({ executablePath: path, tokenizerPath: path }).optional(),
  search: z.strictObject({ executablePath: path }).optional(),
  reasoningEffortMapping: effortMappingSchema.optional(),
  rolloverPrices: z.unknown(),
  rolloverTolerance: z.unknown().optional(),
} satisfies Record<keyof Config, z.ZodType>)

export type InstallationOptions = Pick<
  z.infer<typeof PluginConfigSchema>,
  'ui' | 'meter' | 'search' | 'reasoningEffortMapping'
>

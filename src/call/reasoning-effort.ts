import { z } from 'zod'
import type { MeterContext } from '../measurement/types.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

export type MeterEffort = NonNullable<MeterContext['reasoningEffort']>
export const meterEffortSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
const name = z
  .string()
  .min(1)
  .refine((value) => value.isWellFormed())
const models = z.record(name, z.record(name, meterEffortSchema).readonly()).readonly()
export const effortMappingSchema = z
  .strictObject({
    models: models.optional(),
    providers: z.record(name, models).readonly().optional(),
  })
  .readonly()
export type EffortMapping = z.infer<typeof effortMappingSchema>

/** A scalar difference from the original request. The absence of a difference preserves both
 * identity and omission. Never spread this local evidence into SDK generation options. */
export interface MeterSelection {
  readonly meterEffort?: MeterEffort
}

function lookup<T>(
  dictionary: Readonly<Record<string, T>> | undefined,
  key: string | undefined,
): T | undefined {
  return dictionary && key !== undefined && Object.hasOwn(dictionary, key)
    ? dictionary[key]
    : undefined
}

/** Pure selection for one new input. Only the actual route and original name participate.
 * An explicitly selected target is terminal, even if its name also appears in the map. */
export function meterSelection(
  request: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'>,
  mapping?: EffortMapping,
): MeterSelection {
  const { provider, model, reasoningEffort: effort } = request
  if (effort === undefined) return {}
  const custom =
    lookup(lookup(lookup(mapping?.providers, provider), model), effort) ??
    lookup(lookup(mapping?.models, model), effort)
  if (custom !== undefined) return custom === effort ? {} : { meterEffort: custom }
  return meterEffortSchema.safeParse(effort).success ? {} : { meterEffort: 'high' }
}

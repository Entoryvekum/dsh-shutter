import { z } from 'zod'

/** Product policy defaults; independent, explicitly validated installation options. */
export const RolloverToleranceSchema = z
  .strictObject({
    upper: z.number().finite().nonnegative(),
    lower: z.number().finite().min(0).lt(1),
  })
  .readonly()
export type RolloverTolerance = z.infer<typeof RolloverToleranceSchema>
export const DEFAULT_ROLLOVER_TOLERANCE: RolloverTolerance = Object.freeze({
  upper: 0.1,
  lower: 0.1,
})

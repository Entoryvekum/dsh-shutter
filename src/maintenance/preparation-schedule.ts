import { z } from 'zod'

/** Product policy defaults; independent, explicitly validated installation options. */
export const RolloverToleranceSchema = z
  .strictObject({
    upper: z.number().finite().nonnegative(),
  })
  .readonly()
export type RolloverTolerance = z.infer<typeof RolloverToleranceSchema>
export const DEFAULT_ROLLOVER_TOLERANCE: RolloverTolerance = Object.freeze({
  upper: 0.1,
})

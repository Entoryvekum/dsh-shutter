import { z } from 'zod'
import { activityId } from '../storage/primitives.js'

/** Browser-safe observation identity; not a task state, authority or completion record. */
export const MaintenanceReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('summary'),
    taskStartActivityId: z.number().int().positive().safe().transform(activityId),
  }),
  z.strictObject({
    kind: z.literal('decision'),
    taskStartActivityId: z.number().int().positive().safe().transform(activityId),
  }),
  z.strictObject({
    kind: z.literal('compression'),
    taskStartActivityId: z.number().int().positive().safe().transform(activityId),
    decisionActivityId: z.number().int().positive().safe().transform(activityId),
  }),
])
export type MaintenanceReference = z.infer<typeof MaintenanceReferenceSchema>

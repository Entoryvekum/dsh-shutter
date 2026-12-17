import { z } from 'zod'
import { MaintenanceReferenceSchema } from '../maintenance/maintenance-reference.js'
import type { MaintenanceReference } from '../maintenance/maintenance-reference.js'

/** Rebuilt display rows. No row is an authority or a recovery record. */
export const ActivitySchema = z.strictObject({
  id: z.string().min(1),
  owner: z.string().min(1),
  reference: MaintenanceReferenceSchema,
  status: z.enum(['running', 'completed', 'incomplete']),
})
export type Activity = z.infer<typeof ActivitySchema>

export const activityCopy = {
  summary: { running: '正在异步撰写摘要', completed: '异步摘要已完成', incomplete: '摘要尚未完成' },
  decision: { running: '正在决策', completed: '决策完成', incomplete: '决定尚未完成' },
  compression: { running: '正在压缩上下文', completed: '上下文已压缩', incomplete: '压缩尚未完成' },
} as const

/** Pure exact identity for a logical operation in one session. */
export function activityId(owner: string, reference: MaintenanceReference): string {
  if (owner.length === 0) throw new TypeError('Activity owner cannot be empty')
  return `shutter:${JSON.stringify([owner, reference])}`
}

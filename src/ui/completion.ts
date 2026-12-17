import type { SummaryTaskReference } from '../storage/reads/summary-task-reads.js'
import type { DecisionTaskReference } from '../storage/reads/decision-task-reads.js'

/** Pure UI open-ID membership. A missing end is not running. Authorized partial application
 * remains open after d, until its actual final receipt/completion/after has been proved. */
export function isSummaryTaskOpen(task: SummaryTaskReference): boolean {
  return task.endActivityId === null || task.awaitingForeground
}
export function isDecisionTaskOpen(task: DecisionTaskReference): boolean {
  return (
    task.endActivityId === null ||
    (task.compression !== null && task.compression.completion === null)
  )
}

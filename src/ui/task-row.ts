import { createElement as h, useCallback } from 'react'
import type { Activity } from './activity.js'
import type { SessionReadView } from './session-read.js'
import { ShutterActivityRow } from './rows.js'
import { formatCallDetailsMarkdown } from './status.js'

/** The selected task/status owns this callback. Ordinary range notifications do not change
 * it; a real task status transition refreshes details while preserving the expanded row. */
export function TaskRow({
  activity,
  expandedTasks,
  view,
}: {
  activity: Activity
  expandedTasks: Set<number>
  view: Pick<SessionReadView, 'readDetails'>
}) {
  const details = useCallback(
    async (waiting: AbortSignal) =>
      formatCallDetailsMarkdown(
        await view.readDetails(
          activity.reference.kind === 'summary'
            ? { kind: 'summary-task', taskStartActivityId: activity.reference.taskStartActivityId }
            : {
                kind: 'decision-task',
                taskStartActivityId: activity.reference.taskStartActivityId,
              },
          waiting,
        ),
      ),
    [view, activity.reference.kind, activity.reference.taskStartActivityId, activity.status],
  )
  return h(ShutterActivityRow, { activity, readDetails: details, expandedTasks })
}

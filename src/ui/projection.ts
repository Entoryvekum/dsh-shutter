import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SummaryTaskReference } from '../storage/reads/summary-task-reads.js'
import type { DecisionTaskReference } from '../storage/reads/decision-task-reads.js'
import type { MaintenanceReference } from '../maintenance/maintenance-reference.js'
import { activityId } from './activity.js'
import type { Activity } from './activity.js'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'shutter-maintenance': { owner: string; seq: number }
  }
}

interface Placement {
  readonly anchor: SummaryTaskReference['anchor']
  readonly order: number
  readonly activity: Activity
}

/** Pure display projection. Only a complete batch or the final receipt proves
 * completion. A live observation only animates the matching persisted task. */
export function projectActivities(
  owner: string,
  summaries: readonly SummaryTaskReference[],
  decisions: readonly DecisionTaskReference[],
  live: readonly Activity[],
): Placement[] {
  const running = new Set(live.filter((value) => value.owner === owner).map((value) => value.id))
  const rows: Placement[] = []
  const add = (
    reference: MaintenanceReference,
    anchor: Placement['anchor'],
    completion: number | null,
  ) => {
    const id = activityId(owner, reference)
    rows.push({
      anchor,
      order: completion ?? reference.taskStartActivityId,
      activity: {
        id,
        owner,
        reference,
        status: completion !== null ? 'completed' : running.has(id) ? 'running' : 'incomplete',
      },
    })
  }
  for (const task of summaries) {
    if (task.endActivityId !== null && !task.awaitingForeground)
      add(
        { kind: 'summary', taskStartActivityId: task.startActivityId },
        task.displayAnchor,
        task.endActivityId,
      )
  }
  for (const task of decisions) {
    const taskStartActivityId = task.startActivityId
    const application = task.compression
    if (application === null) {
      add({ kind: 'decision', taskStartActivityId }, task.anchor, task.endActivityId)
    } else {
      const receipt = application.completion?.receipt
      add(
        {
          kind: 'compression',
          taskStartActivityId,
          decisionActivityId: application.decisionActivityId,
        },
        receipt ?? task.anchor,
        receipt?.activityId ?? null,
      )
    }
  }
  return rows.sort((a, b) => a.order - b.order)
}

/** Match only durable events borrowed from this Binding's loaded window. Even an
 * identical seq in another Session, or a transient chunk, cannot supply a seat. */
export function timelineEvents(
  entries: readonly SessionEventLikeEntry[],
  rows: readonly Placement[],
) {
  const events = new Map<number, { event: object; after: number }>()
  if (!rows.length) return events
  const wanted = new Map(rows.map(({ anchor }) => [Number(anchor.seq), anchor.eventType]))
  // DSH can append the step's human input after request preparation (including
  // replacement). Keep the actual receipt as identity but order its row after
  // that input, never after the response or input of a subsequent step.
  let input: number | undefined
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!
    if (entry.type !== 'event') continue
    const { event } = entry
    if (
      event.type === 'step/end' ||
      event.type === 'turn/start' ||
      event.type === 'turn/end' ||
      event.type === 'assistant/message' ||
      event.type === 'assistant/attempt'
    )
      input = undefined
    if (
      event.type === 'user/message' &&
      event.surfaceOp === 'append' &&
      event.data.source.kind === 'user'
    )
      input ??= event.seq
    const type = wanted.get(event.seq)
    if (type !== undefined) {
      if (event.type !== type)
        throw new Error('Loaded task anchor differs from its actual event type')
      events.set(event.seq, { event, after: input ?? event.seq })
    }
    if (event.type === 'step/start') input = undefined
  }
  return events
}

/** One chat node per distinct insertion point. The renderer owns the list of
 * rows at that point, so concurrent completions cannot cover each other. */
export function timelineDefinition(
  owner: string,
  events: ReturnType<typeof timelineEvents>,
): ConversationNodeDefinition<null> {
  return {
    kind: 'shutter-maintenance:' + owner,
    target: 'chat',
    match: (event) =>
      events.get(event.seq)?.event === event ? { id: String(event.seq), role: 'start' } : null,
    start: () => null,
    update: () => null,
    buildViewNode(context) {
      if (!context.start) return null
      const { event, location } = context.start
      return {
        key: context.key,
        id: context.id,
        kind: 'shutter-maintenance',
        target: 'chat',
        data: { owner, seq: event.seq },
        anchorSeq: events.get(event.seq)!.after + 0.2,
        location,
        visibility: 'visible',
        groupTree: 'turn',
      } satisfies ChatNode<'shutter-maintenance'>
    },
  }
}

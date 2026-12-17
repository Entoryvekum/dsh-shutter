import type { SessionEvent } from '@deepseek-ai/dsh-session'

export interface ChatRow {
  kind: string
  visibleInChat: boolean
  data: { seq: number; content: unknown; source: unknown }
}

/** Pure observation of installed DSH classification and final row visibility; engine lookups follow recorded inbox splices. */
export async function loadChatClassifier(): Promise<
  (events: readonly SessionEvent[]) => ChatRow[]
> {
  // Import the installed SDK sources through its exported src/* subpaths. Vitest
  // transpiles these modules with their real imports, independent of bundle layout.
  const load = (name: string) => import(`@deepseek-ai/dsh-client-ui-chat/src/client/${name}.ts`)
  const { nextTurnInboxDefinition, nextStepInboxDefinition } = await load(
    'conversation-nodes/inbox',
  )
  const { messageDefinition } = await load('conversation-nodes/message')
  const { isVisibleChatNode } = await load('contract/chat-visibility')
  return (events) => {
    const previous = new Map(),
      rows: ChatRow[] = []
    const reader = { previous: (kind: string) => previous.get(kind) }
    const location = { kind: 'step', turn: { turn: 1, start: { seq: 0 } }, step: { step: 1 } }
    for (const event of events) {
      for (const definition of [nextTurnInboxDefinition, nextStepInboxDefinition]) {
        if (definition.match(event) !== null)
          previous.set(definition.kind, {
            state: definition.start(undefined, { event, location }, reader),
          })
      }
      const match = messageDefinition.match(event)
      if (match === null) continue
      const start = { ...match, event, location }
      const state = messageDefinition.start(undefined, start, reader)
      rows.push(
        messageDefinition.buildViewNode(
          { key: String(event.seq), id: match.id, start, matches: [], state },
          reader,
        ),
      )
    }
    return rows.map((row) => ({ ...row, visibleInChat: isVisibleChatNode(row) }))
  }
}

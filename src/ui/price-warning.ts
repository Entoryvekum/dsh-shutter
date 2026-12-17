import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { UIPriceWarning } from './protocol.js'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'shutter-price-warning': UIPriceWarning
  }
}

/** Pure display projection: bind one transient warning to its accepted input, including window replay. */
export function priceWarningDefinition(warning: UIPriceWarning): ConversationNodeDefinition<null> {
  return {
    kind: `shutter-price-warning:${warning.id}`,
    target: 'chat',
    match: (event) =>
      event.type === 'user/message' &&
      event.surfaceOp === 'append' &&
      event.data.id === warning.messageId
        ? { id: warning.id, role: 'start' }
        : null,
    start: () => null,
    update: () => null,
    buildViewNode: (context) => {
      if (context.start === undefined) return null
      return {
        key: context.key,
        id: context.id,
        kind: 'shutter-price-warning',
        target: 'chat',
        data: warning,
        // Display order only: immediately after this input and before the next log event.
        anchorSeq: context.start.event.seq + 0.1,
        location: context.start.location,
        visibility: 'visible',
        groupTree: 'input',
      } satisfies ChatNode<'shutter-price-warning'>
    },
  }
}

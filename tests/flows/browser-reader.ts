import { SessionReadView } from '../../src/ui/session-read.js'
import { readFooter } from '../../src/ui/view.js'
import { sessionEventSource } from '../ui-client-event-fixture.js'
import type { MountReader } from './reader-contract.js'

export const mountReader: MountReader = async (client, sessionId) => {
  const source = await sessionEventSource()
  const binding = Object.freeze({
    sessionId,
    eventSource: source,
  })
  client.provide('sessions', { binding: () => binding })
  const view = new SessionReadView(client, binding)
  return {
    view,
    update: (events) =>
      source.replace(
        events.map((event) => ({ type: 'event' as const, event })),
        false,
      ),
    footer: (frame) => readFooter(frame, { state: 'ready' }, sessionId, view.getSnapshot()),
  }
}

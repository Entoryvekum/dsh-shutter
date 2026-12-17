import { Context } from '@deepseek-ai/cordis'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
  SessionMessageProjection,
} from '@deepseek-ai/dsh-session'
import { bindReplayData } from '../src/source/session-source-material.js'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'

// The real Store registers header and tool reducers. No persistence plugin or live agents
// are needed for these isolated array-backed session fixtures.
const ctx = new Context()
await ctx.plugin(PersistedSessionDataService)
await ctx.plugin(SessionStore)
export const testReplayData = bindReplayData(ctx.sessionData)

export function testSession(
  id: SessionId,
  events?: readonly SessionEvent[],
  header?: SessionHeader,
  inherited?: SessionLogOffset,
  projections: readonly SessionMessageProjection[] = [],
) {
  const log = checkSessionLog(id, header, events, inherited, 'snapshot')
  return Session.fromData(testReplayData(log), {
    mode: 'create',
    projections,
  })
}

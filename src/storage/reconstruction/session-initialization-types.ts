import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'

/** Actual detached read material; no publication, resource-ready or enrollment permission. */
export interface SessionInitializationRead {
  readonly read: SessionHandleReadResult
  readonly sessionHeader: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly agent: Agent
  readonly session: Session
  readonly persistenceIdentity: symbol
}

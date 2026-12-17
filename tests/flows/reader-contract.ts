import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import type { UISnapshot } from '../../src/ui/protocol.js'
import type { SessionReadSnapshot, UIFooterView } from '../../src/ui/view.js'
import type { CallDetails, CallDetailSelection } from '../../src/storage/reads/call-detail-reads.js'
import type { ShutterStatus } from '../../src/ui/host-status.js'

// Host and browser augment Context.sessions with incompatible services.
export type MountReader = (
  client: Context,
  id: SessionId,
) => Promise<{
  update(events: readonly SessionEvent[]): void
  footer(frame: UISnapshot): UIFooterView
  view: {
    getSnapshot(): SessionReadSnapshot
    subscribe(notify: () => void): () => void
    observe(frame: UISnapshot, ready: boolean): void
    readDetails(input: CallDetailSelection, signal: AbortSignal): Promise<CallDetails>
    readStatus(signal: AbortSignal): Promise<ShutterStatus>
    close(): Promise<void>
  }
}>

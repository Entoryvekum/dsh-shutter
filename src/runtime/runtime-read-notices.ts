import type { SessionRuntimeReaders } from '../storage/core/owner.js'
import type { StoreCommit } from '../storage/core/store-types.js'

/** Internal live object occurrences only. Never serialize these capabilities into a Remote
 * or persist them as a completion/version. Product consumers still read the actual SQL DTO. */
export type RuntimeReadChange =
  | {
      readonly kind: 'published' | 'withdrawn'
      readonly sessionId: string
      readonly readers: SessionRuntimeReaders
    }
  | {
      readonly kind: 'committed'
      readonly sessionId: string
      readonly readers: SessionRuntimeReaders
      readonly change: StoreCommit
    }

declare module '@deepseek-ai/cordis' {
  interface Events {
    'shutter/runtime-read-change'(notice: RuntimeReadChange): void
  }
}

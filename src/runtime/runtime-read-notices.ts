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

export interface DecisionThresholdReading {
  readonly contextMeasurementActivityId: number
  readonly benefit: number | null
  readonly threshold: number | null
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'shutter/decision-threshold'(
      readers: SessionRuntimeReaders,
      reading: DecisionThresholdReading | null,
    ): void
    'shutter/runtime-read-change'(notice: RuntimeReadChange): void
  }
}

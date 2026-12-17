import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import type { ModelSurface } from './model-context.js'
import type { FixedSourceControls } from '../call/request-controls.js'
import type { Message } from '@deepseek-ai/dsh-llm'
import type {
  CheckSessionLogResult,
  SessionEvent,
  SessionHeader,
  SessionLogOffset,
  SessionMessageProjection,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { PreparedBlockText } from '../measurement/fixed-context-readings.js'
import type { ArchiveSelection } from '../storage/reads/archive-types.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'

/** This operation's archive selection and, only when requested, its one complete public
 * prefix. Undefined means no original body was requested; it is never missing evidence. */
export interface ArchiveMaterial {
  readonly selection: ArchiveSelection
  readonly rawPrefix: readonly SessionEvent[] | undefined
}

/** The identity is the block object in this capture. Text comes from precisely its accepted
 * content-addressed reduced/minimal references; ordinary measurement does not read audit text. */
export interface FixedSourceSummary {
  readonly captured: CapturedBlock
  readonly prepared: PreparedBlockText
}

/** Short-lived IO material for one existing task's pure calculations. There is no new activity,
 * measured-input wrapper, completion, publication marker or cross-operation history cache here.
 * The task owns its SourcePin, public IO and MeterOperation.actual separately from caller waits. */
export interface FixedSessionSource {
  readonly capture: ContextCapture
  /** Public replay of the same captured source, including ordinary nulls and real source positions. */
  readonly surface: ModelSurface
  /** Complete [0, rawEnd) source, from ONE public read plus the same entry's frozen live tail.
   * A full-prefix read costs its returned event/body bytes; this array lives only for the task. */
  readonly rawPrefix: readonly SessionEvent[]
  /** Immutable metadata from the SAME public read handle, not the later live Session. Historical
   * control replay uses min(inheritedEventCount, cut); header.id also supplies the real identity. */
  readonly sessionHeader: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  /** Isolated replay constructor bound to this source’s host state definitions. */
  readonly replayData: ReturnType<typeof bindReplayData>
  /** Same-entry dispatch types and callable identities for replay at this or an earlier cut.
   * Each method keeps its original receiver. The public pure-projection contract, rather than
   * a deep snapshot, governs receiver/closure state; user definitions themselves stay mutable. */
  readonly projectionDefinitions: readonly SessionMessageProjection[]
  /** Public foldSurface(rawPrefix, fixedDefinitions).projectedMessages. Cold original-node
   * derivation must use this map rather than the live Session after an asynchronous read. */
  readonly projectedMessages: ReadonlyMap<SessionSeq, Message>
  readonly controls: FixedSourceControls
  readonly summaries: readonly FixedSourceSummary[]
}

/** Only create detached, in-memory data. Keep the live Cordis service outside source snapshots. */
export function bindReplayData(service: SessionDataService) {
  return (log: CheckSessionLogResult) => new ArraySessionData(log, service)
}

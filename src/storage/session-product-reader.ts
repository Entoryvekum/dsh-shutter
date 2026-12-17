import type { StoreCommandRequest, ProductCommandKind } from './core/command-protocol.js'
import { SessionReader } from './session-reader.js'
import { prepareArchiveSelection } from './reads/archive.js'
import { preparePayloadRead } from './accounting/payloads.js'
import {
  prepareBlockPage,
  prepareBlockSelector,
  prepareSourceReferences,
  prepareRawRefRange,
} from './reads/reads.js'
import { prepareSummaryTaskSelection } from './reads/summary-task-reads.js'
import { prepareDecisionTaskSelection } from './reads/decision-task-reads.js'
import { prepareCallDetailSelection } from './reads/call-detail-reads.js'
import { prepareRawRefsBySeqs } from './maintenance/task-sources.js'
import { prepareReconstructionCapture } from './reconstruction/target-reconstruction-sources.js'
import type { Overview } from './reads/overview.js'
import type { SummaryTaskSelection, SummaryTaskPage } from './reads/summary-task-reads.js'
import type { DecisionTaskSelection, DecisionTaskPage } from './reads/decision-task-reads.js'
import type { CallDetailSelection, CallDetails } from './reads/call-detail-reads.js'
import type {
  BlockPage,
  BlockPageInput,
  BlockSelector,
  CurrentBlock,
  SourceReferencesInput,
  SourceReferences,
} from './maintenance/block-types.js'
import type { MaintenanceMode } from './maintenance/maintenance-types.js'
import type { ReadArchiveSelection, ArchiveSelection } from './reads/archive-types.js'
import type {
  RawRef,
  RawRefRange,
  ReadRawRefsBySeqs,
  ReadPayloads,
  PayloadValue,
} from './core/source-types.js'
import type { SessionIdentity, SessionStoreResource } from './core/store-types.js'
import type { RawCut } from './primitives.js'

/** Stateless product read surface over the sole actual IPC/resource owner. Source-only
 * resources inherit SessionReader directly and never acquire these product methods. */
export abstract class SessionProductReader<ExtraRequests extends StoreCommandRequest = never>
  extends SessionReader<SessionIdentity, StoreCommandRequest<ProductCommandKind> | ExtraRequests>
  implements SessionStoreResource
{
  readonly ready = this.opening
  /** Pure short consistent identity read; it does not publish the resource as a managed target. */
  async readIdentity(): Promise<SessionIdentity> {
    return this.request({ kind: 'read-identity', input: null })
  }
  /** Pure current-tail query, independent of later quality/exhaustion state. */
  async readMaintenanceMode(): Promise<MaintenanceMode> {
    return this.request({ kind: 'read-maintenance-mode', input: null })
  }
  /** Pure same-view scalar/original-group overview; no fact, notification or body reconstruction. */
  async readOverview(): Promise<Overview> {
    return this.request({ kind: 'read-overview', input: null })
  }
  /** Pure loaded-range page and explicit old-open refresh; the selection detaches before IO. */
  async readSummaryTasks(input: SummaryTaskSelection): Promise<SummaryTaskPage> {
    return this.request({ kind: 'read-summary-tasks', input: prepareSummaryTaskSelection(input) })
  }
  /** Pure loaded original-I page; authorization remains open until real receipt/after completion. */
  async readDecisionTasks(input: DecisionTaskSelection): Promise<DecisionTaskPage> {
    return this.request({ kind: 'read-decision-tasks', input: prepareDecisionTaskSelection(input) })
  }
  /** Pure addressed cold expansion. Only the selected call/task material crosses the worker. */
  async readCallDetails(input: CallDetailSelection): Promise<CallDetails> {
    return this.request({ kind: 'read-call-details', input: prepareCallDetailSelection(input) })
  }
  /** Pure same-cut archive selection. Cold material/Native corpus work starts after this short read. */
  async readArchiveSelection(input: ReadArchiveSelection): Promise<ArchiveSelection> {
    return this.request({ kind: 'read-archive-selection', input: prepareArchiveSelection(input) })
  }
  /** Pure explicit-range lookup; the SQLite seq index bounds work by the requested range. */
  async readRawRefs(range: RawRefRange): Promise<readonly RawRef[]> {
    const { fromSeq, toSeq } = prepareRawRefRange(range)
    return this.request({ kind: 'read-raw-refs', input: { fromSeq, toSeq } })
  }
  /** Pure fixed-cut internal alignment candidate. Public-body equality still belongs to
   * the actual source owner; this method neither recovers nor publishes a product target. */
  async readRecoveryAnchor(input: { readonly rawEnd: RawCut }): Promise<RawRef | null> {
    return this.request({
      kind: 'read-recovery-anchor',
      input: prepareReconstructionCapture(input),
    })
  }
  /** Pure explicit model-order seq lookup; identity comes only from accepted raw facts. */
  async readRawRefsBySeqs(input: ReadRawRefsBySeqs): Promise<readonly RawRef[]> {
    return this.request({ kind: 'read-raw-refs-by-seqs', input: prepareRawRefsBySeqs(input) })
  }
  /** Pure explicit page of current narrow block metadata, with cold content addresses only. */
  async readBlocks(input: BlockPageInput): Promise<BlockPage> {
    return this.request({ kind: 'read-blocks', input: prepareBlockPage(input) })
  }
  /** Pure number/full-digest/short-prefix read; unknown and ambiguous are separate outcomes. */
  async readBlock(input: BlockSelector): Promise<CurrentBlock | undefined> {
    return this.request({ kind: 'read-block', input: prepareBlockSelector(input) })
  }
  /** Pure fixed-prefix original/last Shutter receipt references; actual source IO remains with its pin/owner. */
  async readSourceRefs(input: SourceReferencesInput): Promise<SourceReferences> {
    return this.request({ kind: 'read-source-refs', input: prepareSourceReferences(input) })
  }

  /** Pure addressed cold-body read; the caller retains its source owner/pin through actual exit. */
  async readPayloads(input: ReadPayloads): Promise<readonly PayloadValue[]> {
    return this.request({ kind: 'read-payloads', input: preparePayloadRead(input) })
  }
}

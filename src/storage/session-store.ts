import type { WritableCommandKind, StoreCommandRequest } from './core/command-protocol.js'
import { prepareSilence, prepareResume } from './maintenance/maintenance-mode.js'
import { prepareCapturePrecheckEconomics } from './maintenance/precheck-economics.js'
import type {
  CapturePrecheckEconomics,
  PrecheckEconomicSources,
} from './maintenance/maintenance-types.js'
import { SessionProductReader } from './session-product-reader.js'
import { preparePendingCallCalculations } from './reads/pending-call-reads.js'
import type {
  ReadPendingCallCalculations,
  PendingCallCalculations,
  ForegroundRecoveryReference,
} from './reads/pending-call-reads.js'
import { prepareUnassociatedProviderEntry } from './reads/unassociated-provider-read.js'
import type {
  ReadUnassociatedProviderEntry,
  UnassociatedProviderEntry,
} from './reads/unassociated-provider-read.js'
import { prepareReconstructionCapture } from './reconstruction/target-reconstruction-sources.js'
import { prepareReconstructionSourceBatch } from './reconstruction/reconstruction-ingress.js'
import type {
  ReconstructionBoundary,
  ReadReconstructionSourceBatch,
  ReconstructionSourceBatch,
} from './reconstruction/reconstruction-types.js'
import {
  prepareReadPendingApplications,
  prepareAdoptBefore,
  prepareAcceptReplacement,
} from './maintenance/applications.js'
import type {
  ReadPendingApplications,
  PendingApplications,
  AdoptBefore,
  BeforeAdoption,
  AcceptReplacement,
  ReplacementAcceptance,
} from './maintenance/maintenance-types.js'
import type { RawCut } from './primitives.js'
import { prepareInitialization } from './reconstruction/initialize.js'
import type { PreparedInitialization } from './core/store-types.js'
import { prepareForegroundCall, prepareMaintenanceCall } from './accounting/call-starts.js'
import { prepareForegroundEnd, prepareMaintenanceEnd } from './accounting/call-ends.js'
import { prepareLocalCallEntry, prepareProviderCallEntry } from './accounting/call-entries.js'
import {
  prepareCallReferences,
  prepareMaintenanceReplays,
  prepareReadCallInputSources,
} from './accounting/call-references.js'
import type { ReadCallInputSources, CallInputSource } from './accounting/call-types.js'
import { prepareContextCapture } from './reads/reads.js'
import { preparePrecheckTargets } from './maintenance/precheck-targets.js'
import type { ReadPrecheckTargets, PrecheckTargets } from './accounting/context-types.js'
import { prepareRaw } from './core/source-events.js'
import { prepareSeal } from './maintenance/seal.js'
import { preparePrecheck } from './maintenance/precheck.js'
import {
  prepareSummaryBatch,
  prepareSummaryValidation,
  prepareSummaryCompletion,
} from './maintenance/summary.js'
import { prepareDecisionTask } from './maintenance/decision-tasks.js'
import {
  prepareCaptureDecisionEconomics,
  prepareCompleteDecision,
} from './maintenance/decisions.js'
import type {
  CaptureDecisionEconomics,
  DecisionEconomicSources,
  CompleteDecision,
  DecisionCompletion,
} from './maintenance/maintenance-types.js'
import { prepareMaintenanceTaskPreparation } from './maintenance/maintenance-task-preparation.js'
import type {
  ReadMaintenanceTaskPreparation,
  MaintenanceTaskPreparation,
} from './maintenance/maintenance-types.js'
import type { BeginDecisionTask, DecisionTaskStart } from './maintenance/maintenance-types.js'
import type {
  AcceptPrecheck,
  CaptureContextInput,
  ContextCapture,
  PrecheckAcceptance,
} from './accounting/context-types.js'
import type { AcceptRaw, RawAcceptance } from './core/source-types.js'
import type {
  AcceptResume,
  AcceptSilence,
  MaintenanceInstruction,
} from './maintenance/maintenance-types.js'
import type {
  BeginForegroundCall,
  BeginMaintenanceCall,
  CallStart,
  CaptureCallReferences,
  CallReferenceCapture,
  ReadMaintenanceReplays,
  MaintenanceReplay,
  AcceptLocalCallEntry,
  AcceptProviderCallEntry,
  MeasurementAcceptance,
  CallEnd,
  FinishForegroundCall,
  FinishMaintenanceCall,
} from './accounting/call-types.js'
import type { BlockSeal, SealBlock } from './maintenance/block-types.js'
import type { InitializeSession, SessionStoreOptions } from './core/store-types.js'
import type {
  BeginSummaryBatch,
  SummaryBatchStart,
  RecordSummaryValidation,
  SummaryValidation,
  CompleteSummary,
  SummaryCompletion,
} from './maintenance/maintenance-types.js'

/** Actual writable session resource; all writes retain their sole domain transaction. */
export class SessionStore extends SessionProductReader<StoreCommandRequest<WritableCommandKind>> {
  /** Pure actual pending identities, grouped by call before paging. This never sends a
   * model, accepts a result or interprets missing obligations as completed calculations. */
  async readPendingCallCalculations(
    input: ReadPendingCallCalculations,
  ): Promise<PendingCallCalculations> {
    return this.request({
      kind: 'read-pending-call-calculations',
      input: preparePendingCallCalculations(input),
    })
  }
  /** Pure last foreground identity/source address. Its caller must independently prove
   * lawful continuous recovery; an old open intent is never a reusable execution owner. */
  async readForegroundRecoveryReference(): Promise<ForegroundRecoveryReference> {
    return this.request({ kind: 'read-foreground-recovery-reference', input: null })
  }
  /** Pure actual R02 point read. Accepted unknown quantities remain final, and this
   * method creates no start/pending/price or authority to rebind the raw settlement. */
  async readUnassociatedProviderEntry(
    input: ReadUnassociatedProviderEntry,
  ): Promise<UnassociatedProviderEntry> {
    return this.request({
      kind: 'read-unassociated-provider-entry',
      input: prepareUnassociatedProviderEntry(input),
    })
  }
  /** Pure explicitly addressed local-pending input graph. No model execution, current
   * comparison selection or measurement fact is authorized by this cold source read. */
  async readCallInputSources(input: ReadCallInputSources): Promise<readonly CallInputSource[]> {
    return this.request({
      kind: 'read-call-input-sources',
      input: prepareReadCallInputSources(input),
    })
  }
  /** Pure source capture at an actual reserved position; no file Pin or snapshot fact is allocated. */
  async captureReconstructionSource(input: {
    readonly rawEnd: RawCut
  }): Promise<ReconstructionBoundary> {
    return this.request({
      kind: 'capture-reconstruction-source',
      input: prepareReconstructionCapture(input),
    })
  }
  /** Pure fixed-boundary page. Its actual SQL exit precedes any caller's external material IO. */
  async readReconstructionSourceBatch(
    input: ReadReconstructionSourceBatch,
  ): Promise<ReconstructionSourceBatch> {
    return this.request({
      kind: 'read-reconstruction-source-batch',
      input: prepareReconstructionSourceBatch(input),
    })
  }
  /** Synchronously transfers this actual resource owner before the caller can await opening IO. */
  static open(options: SessionStoreOptions): SessionStore {
    return new SessionStore(SessionStore.checkedOptions(options))
  }

  /** Explicit genuine enrollment; resource ownership transfers synchronously before its actual worker IO.
   * The schema/data transaction is the completion fact. Existing accepted data is never overwritten. */
  static initialize(options: SessionStoreOptions, input: InitializeSession): SessionStore {
    const checked = SessionStore.checkedOptions(options)
    const prepared = prepareInitialization(input)
    return new SessionStore(checked, prepared)
  }

  private constructor(options: SessionStoreOptions, initialization?: PreparedInitialization) {
    super(options, {
      role: 'read-write',
      ...(initialization === undefined ? {} : { initialization }),
    })
  }

  /** Pure original task source. The instruction body stays at its addressed cold reader. */
  async readMaintenanceTaskPreparation(
    input: ReadMaintenanceTaskPreparation,
  ): Promise<MaintenanceTaskPreparation> {
    return this.request({
      kind: 'read-maintenance-task-preparation',
      input: prepareMaintenanceTaskPreparation(input),
    })
  }

  /** Each real choice is accepted once by its response owner; its activity and instruction commit atomically. */
  async acceptSilence(input: AcceptSilence): Promise<MaintenanceInstruction> {
    return this.request({ kind: 'accept-silence', input: prepareSilence(input) })
  }

  /** The actual silence reference plus unique successful result prove idempotence, never equal input alone. */
  async acceptResume(input: AcceptResume): Promise<MaintenanceInstruction> {
    return this.request({ kind: 'accept-resume', input: prepareResume(input) })
  }

  /** One actual execution owner invokes once; original-price/start/evidence/counts commit atomically. */
  async beginForegroundCall(input: BeginForegroundCall): Promise<CallStart> {
    return this.request({ kind: 'begin-foreground-call', input: prepareForegroundCall(input) })
  }
  /** Distinct real maintenance invocation; root/base/parts and accounting share its start transaction. */
  async beginMaintenanceCall(input: BeginMaintenanceCall): Promise<CallStart> {
    return this.request({ kind: 'begin-maintenance-call', input: prepareMaintenanceCall(input) })
  }

  /** Pure consistent SQL capture; the coordinator reserves its exact predecessor position. */
  async captureContext(input: CaptureContextInput): Promise<ContextCapture> {
    return this.request({ kind: 'capture-context', input: prepareContextCapture(input) })
  }
  /** Complete raw identity and all source-owned membership/protection/settlement share one commit. */
  async acceptRaw(input: AcceptRaw): Promise<RawAcceptance> {
    return this.request({ kind: 'accept-raw', input: prepareRaw(input).input })
  }
  /** Actual checkpoint precedes this command; matching raw end, history and projections commit together. */
  async sealBlock(input: SealBlock): Promise<BlockSeal> {
    return this.request({ kind: 'seal-block', input: prepareSeal(input) })
  }
  /** Actual context/history/block facts, expiry, membership and first volume commit atomically. */
  async acceptPrecheck(input: AcceptPrecheck): Promise<PrecheckAcceptance> {
    return this.request({ kind: 'accept-precheck', input: preparePrecheck(input) })
  }
  /** Pure fixed-precheck domain selection; no task, measurement or notification is created. */
  async readPrecheckTargets(input: ReadPrecheckTargets): Promise<PrecheckTargets> {
    return this.request({ kind: 'read-precheck-targets', input: preparePrecheckTargets(input) })
  }

  /** Pure ordered precheck economic sources; no task, route adoption, activity or notification. */
  async capturePrecheckEconomics(
    input: CapturePrecheckEconomics,
  ): Promise<PrecheckEconomicSources> {
    return this.request({
      kind: 'capture-precheck-economics',
      input: prepareCapturePrecheckEconomics(input),
    })
  }

  /** One real owner fixes a fresh task or retries immutable old sources, not a persistent stage. */
  async beginSummaryBatch(input: BeginSummaryBatch): Promise<SummaryBatchStart | null> {
    return this.request({ kind: 'begin-summary-batch', input: prepareSummaryBatch(input) })
  }
  /** One real task fixes an adopted context and original continuous samples before model IO. */
  async beginDecisionTask(input: BeginDecisionTask): Promise<DecisionTaskStart> {
    return this.request({ kind: 'begin-decision-task', input: prepareDecisionTask(input) })
  }
  /** Pure final economic-source read. The caller's one ordered action owns capture, its
   * Native IO and complete; this facade never allocates a capture fact or a notification. */
  async captureDecisionEconomics(
    input: CaptureDecisionEconomics,
  ): Promise<DecisionEconomicSources> {
    return this.request({
      kind: 'capture-decision-economics',
      input: prepareCaptureDecisionEconomics(input),
    })
  }
  /** The actual task.end/decision fact proves idempotence. Plan, choices, adopted evidence,
   * renewal and permanent auth/pending commit together; adoption/replacement are later facts. */
  async completeDecision(input: CompleteDecision): Promise<DecisionCompletion> {
    return this.request({ kind: 'complete-decision', input: prepareCompleteDecision(input) })
  }
  /** Pure explicit pending source view; actual IO ends at this worker reply, with no new facts. */
  async readPendingApplications(input: ReadPendingApplications): Promise<PendingApplications> {
    return this.request({
      kind: 'read-pending-applications',
      input: prepareReadPendingApplications(input),
    })
  }
  /** The decision's real a/m pair proves replay. Any new m/history and distinct a commit
   * together in the domain transaction; this is still earlier than external replacement. */
  async adoptBefore(input: AdoptBefore): Promise<BeforeAdoption> {
    return this.request({ kind: 'adopt-before', input: prepareAdoptBefore(input) })
  }
  /** The actual (d,block) receipt proves replay. New raw/current projections and the last
   * after/completion share the sole domain transaction; checkpoint remains the IO owner's job. */
  async acceptReplacement(input: AcceptReplacement): Promise<ReplacementAcceptance> {
    return this.request({ kind: 'accept-replacement', input: prepareAcceptReplacement(input) })
  }
  /** Each actual validation is its own fact; sharing a call end does not merge independent checks. */
  async recordSummaryValidation(input: RecordSummaryValidation): Promise<SummaryValidation> {
    return this.request({
      kind: 'record-summary-validation',
      input: prepareSummaryValidation(input),
    })
  }
  /** Whole-target results and all current references/aggregates share the real batch-end commit. */
  async completeSummary(input: CompleteSummary): Promise<SummaryCompletion> {
    return this.request({ kind: 'complete-summary', input: prepareSummaryCompletion(input) })
  }

  /** Actual terminal/raw source and all source-owned projections commit once by real end identity. */
  async finishForegroundCall(input: FinishForegroundCall): Promise<CallEnd> {
    return this.request({ kind: 'finish-foreground-call', input: prepareForegroundEnd(input) })
  }
  /** Actual response/end identity completes only this invocation, independently of task acceptance. */
  async finishMaintenanceCall(input: FinishMaintenanceCall): Promise<CallEnd> {
    return this.request({ kind: 'finish-maintenance-call', input: prepareMaintenanceEnd(input) })
  }

  /** Real end plus unique call measurement proves acceptance; own prefix/counts commit together. */
  async acceptLocalCallEntry(input: AcceptLocalCallEntry): Promise<MeasurementAcceptance> {
    return this.request({ kind: 'accept-local-call-entry', input: prepareLocalCallEntry(input) })
  }
  /** Independent provider observation, original-rule prefix and quality conversion share one commit. */
  async acceptProviderCallEntry(input: AcceptProviderCallEntry): Promise<MeasurementAcceptance> {
    return this.request({
      kind: 'accept-provider-call-entry',
      input: prepareProviderCallEntry(input),
    })
  }

  /** Pure actual-call comparison references fixed in one SQL view, without adopting price. */
  async captureCallReferences(input: CaptureCallReferences): Promise<CallReferenceCapture> {
    return this.request({ kind: 'capture-call-references', input: prepareCallReferences(input) })
  }
  /** Pure explicit cold replay read; no assembled response/outcome or task history is loaded. */
  async readMaintenanceReplays(
    input: ReadMaintenanceReplays,
  ): Promise<readonly MaintenanceReplay[]> {
    return this.request({
      kind: 'read-maintenance-replays',
      input: prepareMaintenanceReplays(input),
    })
  }
}

import type {
  SessionPaths,
  SessionIdentity,
  SessionFileRole,
  PreparedInitialization,
  StoreCommit,
} from './store-types.js'
import type {
  MaintenanceMode,
  MaintenanceInstruction,
  AcceptSilence,
  AcceptResume,
  ReadPendingApplications,
  PendingApplications,
  AdoptBefore,
  BeforeAdoption,
  AcceptReplacement,
  ReplacementAcceptance,
  ReadMaintenanceTaskPreparation,
  MaintenanceTaskPreparation,
  BeginSummaryBatch,
  SummaryBatchStart,
  RecordSummaryValidation,
  SummaryValidation,
  CompleteSummary,
  SummaryCompletion,
  BeginDecisionTask,
  DecisionTaskStart,
  CaptureDecisionEconomics,
  DecisionEconomicSources,
  CompleteDecision,
  DecisionCompletion,
  CapturePrecheckEconomics,
  PrecheckEconomicSources,
} from '../maintenance/maintenance-types.js'
import type {
  BeginForegroundCall,
  BeginMaintenanceCall,
  CallStart,
  FinishForegroundCall,
  FinishMaintenanceCall,
  CallEnd,
  AcceptLocalCallEntry,
  AcceptProviderCallEntry,
  MeasurementAcceptance,
  CaptureCallReferences,
  CallReferenceCapture,
  ReadMaintenanceReplays,
  MaintenanceReplay,
  ReadCallInputSources,
  CallInputSource,
} from '../accounting/call-types.js'
import type {
  CaptureContextInput,
  ContextCapture,
  AcceptPrecheck,
  PrecheckAcceptance,
  ReadPrecheckTargets,
  PrecheckTargets,
  PrecheckChange,
} from '../accounting/context-types.js'
import type {
  BlockPageInput,
  BlockPage,
  BlockSelector,
  CurrentBlock,
  SourceReferencesInput,
  SourceReferences,
  SealBlock,
  BlockSeal,
} from '../maintenance/block-types.js'
import type {
  RawRefRange,
  RawRef,
  ReadRawRefsBySeqs,
  ReadPayloads,
  PayloadValue,
  AcceptRaw,
  RawAcceptance,
} from './source-types.js'
import type { ReadArchiveSelection, ArchiveSelection } from '../reads/archive-types.js'
import type {
  ReconstructionBoundary,
  ReconstructionSourceResource,
  ReadReconstructionSourceBatch,
  ReconstructionSourceBatch,
  PreparedTargetReconstruction,
  ConstructedTarget,
} from '../reconstruction/reconstruction-types.js'
import type { Overview } from '../reads/overview.js'
import type { SummaryTaskSelection, SummaryTaskPage } from '../reads/summary-task-reads.js'
import type { DecisionTaskSelection, DecisionTaskPage } from '../reads/decision-task-reads.js'
import type { CallDetailSelection, CallDetails } from '../reads/call-detail-reads.js'
import type {
  ReadPendingCallCalculations,
  PendingCallCalculations,
  ForegroundRecoveryReference,
} from '../reads/pending-call-reads.js'
import type {
  ReadUnassociatedProviderEntry,
  UnassociatedProviderEntry,
} from '../reads/unassociated-provider-read.js'
import type { WireError } from './wire-errors.js'

type Command<Input, Output, Change extends StoreCommit['kind'] = never> = {
  readonly input: Input
  readonly output: Output
  readonly change: Change
}
/** The finite current protocol. A command's kind owns its input, result and possible
 * post-COMMIT notification; SELECT alone never grants execution/source authority. */
export interface StoreCommandMap {
  'read-identity': Command<null, SessionIdentity>
  'read-maintenance-mode': Command<null, MaintenanceMode>
  'read-overview': Command<null, Overview>
  'read-raw-refs': Command<RawRefRange, readonly RawRef[]>
  'read-raw-refs-by-seqs': Command<ReadRawRefsBySeqs, readonly RawRef[]>
  'read-maintenance-task-preparation': Command<
    ReadMaintenanceTaskPreparation,
    MaintenanceTaskPreparation
  >
  'read-archive-selection': Command<ReadArchiveSelection, ArchiveSelection>
  'read-pending-applications': Command<ReadPendingApplications, PendingApplications>
  'read-pending-call-calculations': Command<ReadPendingCallCalculations, PendingCallCalculations>
  'read-foreground-recovery-reference': Command<null, ForegroundRecoveryReference>
  'read-unassociated-provider-entry': Command<
    ReadUnassociatedProviderEntry,
    UnassociatedProviderEntry
  >
  'read-call-input-sources': Command<ReadCallInputSources, readonly CallInputSource[]>
  'adopt-before': Command<AdoptBefore, BeforeAdoption, 'before-adoption'>
  'accept-replacement': Command<AcceptReplacement, ReplacementAcceptance, 'replacement-receipt'>
  'capture-reconstruction-source': Command<
    Parameters<ReconstructionSourceResource['captureReconstructionSource']>[0],
    ReconstructionBoundary
  >
  'read-recovery-anchor': Command<
    Parameters<ReconstructionSourceResource['readRecoveryAnchor']>[0],
    RawRef | null
  >
  'read-reconstruction-source-batch': Command<
    ReadReconstructionSourceBatch,
    ReconstructionSourceBatch
  >
  'accept-silence': Command<AcceptSilence, MaintenanceInstruction, 'maintenance-instruction'>
  'accept-resume': Command<AcceptResume, MaintenanceInstruction, 'maintenance-instruction'>
  'begin-foreground-call': Command<BeginForegroundCall, CallStart, 'foreground-request-start'>
  'begin-maintenance-call': Command<BeginMaintenanceCall, CallStart, 'maintenance-call-start'>
  'finish-foreground-call': Command<
    FinishForegroundCall,
    CallEnd,
    'foreground-request-end' | 'raw-event'
  >
  'finish-maintenance-call': Command<FinishMaintenanceCall, CallEnd, 'maintenance-call-end'>
  'accept-local-call-entry': Command<
    AcceptLocalCallEntry,
    MeasurementAcceptance,
    'local-measurement'
  >
  'accept-provider-call-entry': Command<
    AcceptProviderCallEntry,
    MeasurementAcceptance,
    'provider-measurement'
  >
  'read-payloads': Command<ReadPayloads, readonly PayloadValue[]>
  'capture-call-references': Command<CaptureCallReferences, CallReferenceCapture>
  'read-maintenance-replays': Command<ReadMaintenanceReplays, readonly MaintenanceReplay[]>
  'capture-context': Command<CaptureContextInput, ContextCapture>
  'read-blocks': Command<BlockPageInput, BlockPage>
  'read-block': Command<BlockSelector, CurrentBlock | undefined>
  'read-source-refs': Command<SourceReferencesInput, SourceReferences>
  'accept-raw': Command<AcceptRaw, RawAcceptance, 'raw-event'>
  'seal-block': Command<SealBlock, BlockSeal, 'block-seal'>
  'accept-precheck': Command<AcceptPrecheck, PrecheckAcceptance, PrecheckChange['kind']>
  'read-precheck-targets': Command<ReadPrecheckTargets, PrecheckTargets>
  'capture-precheck-economics': Command<CapturePrecheckEconomics, PrecheckEconomicSources>
  'begin-summary-batch': Command<BeginSummaryBatch, SummaryBatchStart | null, 'summary-batch-start'>
  'record-summary-validation': Command<
    RecordSummaryValidation,
    SummaryValidation,
    'summary-validation'
  >
  'complete-summary': Command<CompleteSummary, SummaryCompletion, 'summary-batch-end'>
  'read-summary-tasks': Command<SummaryTaskSelection, SummaryTaskPage>
  'read-decision-tasks': Command<DecisionTaskSelection, DecisionTaskPage>
  'read-call-details': Command<CallDetailSelection, CallDetails>
  'begin-decision-task': Command<BeginDecisionTask, DecisionTaskStart, 'decision-task-start'>
  'capture-decision-economics': Command<CaptureDecisionEconomics, DecisionEconomicSources>
  'complete-decision': Command<CompleteDecision, DecisionCompletion, 'decision'>
}
export type StoreCommandKind = keyof StoreCommandMap
export type StoreCommandInput<K extends StoreCommandKind> = StoreCommandMap[K]['input']
export type StoreCommandOutput<K extends StoreCommandKind> = StoreCommandMap[K]['output']
export type StoreCommandChange<K extends StoreCommandKind> = StoreCommit & {
  readonly kind: StoreCommandMap[K]['change']
}
export type StoreCommandRequest<K extends StoreCommandKind = StoreCommandKind> = {
  [P in K]: { readonly kind: P; readonly input: StoreCommandInput<P> }
}[K]
export type StoreRequest<K extends StoreCommandKind = StoreCommandKind> = {
  readonly id: number
} & StoreCommandRequest<K>
export interface StoreCommandResult<K extends StoreCommandKind> {
  readonly value: StoreCommandOutput<K>
  readonly change?: StoreCommandChange<K>
}

/** Startup is one closed actual role. Construction returns its real committed result,
 * never a product identity followed by a second completion command. */
export type StoreWorkerData = { readonly paths: SessionPaths; readonly meterSignature: string } & (
  | { readonly role: 'read-only'; readonly initialization?: never }
  | { readonly role: 'read-write'; readonly initialization?: PreparedInitialization }
  | {
      readonly role: 'reconstruction-source'
      readonly fileRole: SessionFileRole
      readonly initialization?: never
    }
  | {
      readonly role: 'construct-target'
      readonly construction: PreparedTargetReconstruction
      readonly initialization?: never
    }
)
export type StoreWorkerRole = StoreWorkerData['role']
/** Sole role policy. Both allowed-kind types and the worker's actual gate derive from it;
 * the parent reader imports its types only, never the worker's full execution table. */
export const STORE_COMMAND_ROLES = {
  'read-identity': ['read-write', 'read-only'],
  'read-maintenance-mode': ['read-write', 'read-only'],
  'read-overview': ['read-write', 'read-only'],
  'read-raw-refs': ['read-write', 'read-only', 'reconstruction-source'],
  'read-raw-refs-by-seqs': ['read-write', 'read-only'],
  'read-maintenance-task-preparation': ['read-write'],
  'read-archive-selection': ['read-write', 'read-only'],
  'read-pending-applications': ['read-write'],
  'read-pending-call-calculations': ['read-write'],
  'read-foreground-recovery-reference': ['read-write'],
  'read-unassociated-provider-entry': ['read-write'],
  'read-call-input-sources': ['read-write'],
  'adopt-before': ['read-write'],
  'accept-replacement': ['read-write'],
  'capture-reconstruction-source': ['read-write', 'reconstruction-source'],
  'read-recovery-anchor': ['read-write', 'read-only', 'reconstruction-source'],
  'read-reconstruction-source-batch': ['read-write', 'reconstruction-source'],
  'accept-silence': ['read-write'],
  'accept-resume': ['read-write'],
  'begin-foreground-call': ['read-write'],
  'begin-maintenance-call': ['read-write'],
  'finish-foreground-call': ['read-write'],
  'finish-maintenance-call': ['read-write'],
  'accept-local-call-entry': ['read-write'],
  'accept-provider-call-entry': ['read-write'],
  'read-payloads': ['read-write', 'read-only', 'reconstruction-source'],
  'capture-call-references': ['read-write'],
  'read-maintenance-replays': ['read-write'],
  'capture-context': ['read-write'],
  'read-blocks': ['read-write', 'read-only'],
  'read-block': ['read-write', 'read-only'],
  'read-source-refs': ['read-write', 'read-only'],
  'accept-raw': ['read-write'],
  'seal-block': ['read-write'],
  'accept-precheck': ['read-write'],
  'read-precheck-targets': ['read-write'],
  'capture-precheck-economics': ['read-write'],
  'begin-summary-batch': ['read-write'],
  'record-summary-validation': ['read-write'],
  'complete-summary': ['read-write'],
  'read-summary-tasks': ['read-write', 'read-only'],
  'read-decision-tasks': ['read-write', 'read-only'],
  'read-call-details': ['read-write', 'read-only'],
  'begin-decision-task': ['read-write'],
  'capture-decision-economics': ['read-write'],
  'complete-decision': ['read-write'],
} as const satisfies Readonly<Record<StoreCommandKind, readonly StoreWorkerRole[]>>
export type StoreCommandsFor<Role extends StoreWorkerRole> = {
  [K in StoreCommandKind]: Role extends (typeof STORE_COMMAND_ROLES)[K][number] ? K : never
}[StoreCommandKind]
export type ProductCommandKind = StoreCommandsFor<'read-only'>
export type WritableCommandKind = StoreCommandsFor<'read-write'>
export type SourceCommandKind = StoreCommandsFor<'reconstruction-source'>
export type StoreCommandResponse<K extends StoreCommandKind = StoreCommandKind> = {
  readonly kind: 'result'
  readonly id: number
} & StoreCommandResult<K>
export type StoreResponse =
  | {
      readonly kind: 'ready'
      readonly identity: SessionIdentity
      readonly change?: StoreCommit & { readonly kind: 'enrollment' }
    }
  | { readonly kind: 'constructed'; readonly value: ConstructedTarget }
  | { readonly kind: 'open-failed'; readonly error: WireError }
  | StoreCommandResponse
  | {
      readonly kind: 'failed'
      readonly id: number
      readonly error: WireError
      readonly fatal: boolean
    }
  | {
      readonly kind: 'database-closed'
      readonly proof: 'closed' | 'not-acquired' | 'unproven'
      readonly error?: WireError
    }

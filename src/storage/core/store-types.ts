import type { RawSeq } from '../primitives.js'
import type { PriceRuleInput } from '../accounting/economic-model.js'
import type { StorageRoot, ActivityId, ActivityBasis, RawCut, BlockNumber } from '../primitives.js'
import type { FileResource, StoreClosure } from './file-resource.js'

/** Database identity, closed file roles and transient resource/commit contracts. No ownership transition here. */
export interface InitialRoute {
  readonly provider: string
  readonly model: string
  readonly price: PriceRuleInput
}

/** Genuine new-session initialization, after the caller has fixed and verified its DSH prefix.
 * Worker acquisition accepts absent, zero-length, SQLite with no user schema, or the complete
 * current schema with every business table empty. Any partial/foreign/populated target rejects.
 * No published format fragment, repair, old-format migration or generic fact import is allowed. */
export interface InitializeSession {
  readonly routes: readonly InitialRoute[]
  /** Complete persisted event envelopes, not message projections or fabricated end markers.
   * These cross the ingress validation boundary but are never copied into a SQL event-body table. */
  readonly rawEvents: readonly unknown[]
}

export interface SessionPaths {
  readonly canonicalRoot: StorageRoot
  readonly sessionId: string
  readonly encodedSessionId: string
  readonly databasePath: string
  readonly recoveryPath: string
  readonly guardPath: string
}

/** Read-only held capability. It never authorizes a Binding or Store to release its owner's guard. */
export interface HeldTargetGuard {
  readonly paths: SessionPaths
  assertHeld(): void
}

export type SessionFileRole = 'database' | 'recovery'

export type SessionFileAccess = 'read-only' | 'recover-in-place'

export interface SessionFileInspectionOptions {
  readonly guard: HeldTargetGuard
  readonly role: SessionFileRole
  readonly meterSignature: string
  readonly access: SessionFileAccess
}

/** A file category and, for a current target, necessary current-source proof, not DSH alignment or
 * complete historical/fork validation, and never a permission to publish a Binding. */
export type SessionFileContents =
  | { readonly kind: 'empty-sqlite' }
  | { readonly kind: 'current-empty' }
  | { readonly kind: 'previous-schema' }
  | {
      readonly kind: 'target'
      readonly identity: SessionIdentity & { readonly enrollmentActivityId: ActivityId }
      readonly basisActivityId: ActivityBasis
      readonly rawEnd: RawCut
    }
  | { readonly kind: 'needs-recovery'; readonly reason: 'hot-journal' }

export type SessionFileInspection = FileResource<SessionFileContents>

/** Transient kernel ownership only. Neither this value nor assertHeld is a durable completion fact. */
export interface TargetGuardHandle extends HeldTargetGuard {
  /** Joins the same actual release; a cancelled waiter must not make release finish early. */
  release(): Promise<void>
}

/** Identity of an A database resource only. It is never proof of a complete, publishable target. */
export interface SessionIdentity {
  readonly sessionId: string
  readonly meterSignature: string
  readonly parentSessionId: string | null
  readonly enrollmentActivityId: ActivityId | null
}

export type StoreCommit =
  | {
      readonly kind:
        | 'maintenance-instruction'
        | 'enrollment'
        | 'foreground-request-start'
        | 'foreground-request-end'
        | 'maintenance-call-end'
      readonly activityId: ActivityId
    }
  | {
      readonly kind: 'summary-batch-start' | 'summary-batch-end'
      readonly activityId: ActivityId
      readonly blockNumbers: readonly BlockNumber[]
    }
  | {
      readonly kind: 'decision-task-start' | 'decision'
      readonly activityId: ActivityId
      readonly blockNumbers: readonly BlockNumber[]
    }
  | {
      readonly kind: 'before-adoption'
      readonly activityId: ActivityId
      readonly decisionActivityId: ActivityId
      readonly blockNumbers: readonly BlockNumber[]
    }
  | {
      readonly kind: 'replacement-receipt'
      readonly activityId: ActivityId
      readonly decisionActivityId: ActivityId
      readonly blockNumber: BlockNumber
      readonly afterMeasurementActivityId: ActivityId | null
    }
  | {
      readonly kind: 'summary-validation'
      readonly activityId: ActivityId
      readonly taskStartActivityId: ActivityId
      readonly blockNumbers: readonly BlockNumber[]
    }
  | {
      readonly kind: 'maintenance-call-start'
      readonly activityId: ActivityId
      readonly taskStartActivityId: ActivityId
    }
  | {
      readonly kind: 'raw-event'
      readonly activityId: ActivityId
      readonly blockNumber: BlockNumber | null
    }
  | {
      readonly kind: 'block-seal'
      readonly activityId: ActivityId
      readonly blockNumber: BlockNumber
    }
  | {
      readonly kind:
        | 'local-measurement'
        | 'provider-measurement'
        | 'foreground-history-measurement'
        | 'block-measurement'
        | 'block-expiry'
      readonly activityId: ActivityId
    }

/** Binding owns this resource before awaiting ready. Only actual close proof permits ownership handoff. */
export interface SessionStoreResource {
  readonly paths: SessionPaths
  readonly ready: Promise<SessionIdentity>
  readonly closed: Promise<StoreClosure>
  close(): Promise<StoreClosure>
}

export interface SessionStoreOptions {
  readonly guard: HeldTargetGuard
  readonly meterSignature: string
  readonly onCommitted?: (change: StoreCommit) => void
}

/** Fixed read-resource errors; neither is a stored business stage or health flag. */
export const SESSION_NEEDS_RECOVERY = 'SESSION_NEEDS_RECOVERY'

export const SESSION_READ_NOT_INITIALIZED = 'SESSION_READ_NOT_INITIALIZED'

export interface SessionReadStoreOptions {
  readonly guard: HeldTargetGuard
  readonly meterSignature: string
}

export interface PreparedInitialization {
  readonly routes: readonly InitialRoute[]
  readonly raw: readonly {
    readonly seq: RawSeq
    readonly eventType: string
    readonly eventHash: string
  }[]
}

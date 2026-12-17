import type { RequestControlOverrides } from '../../call/request-controls.js'
import type {
  RouteIdentity,
  PriceRuleInput,
  NormalHotEvidence,
  ProviderQuantities,
  PriceRule,
} from './economic-model.js'
import type { ActivityBasis, JsonValue, ActivityId, RouteId, RawCut } from '../primitives.js'
import type { LocalRequestPart } from '../../call/request-message.js'
import type { RawRef } from '../core/source-types.js'

/** Actual call commands, accepted accounting and addressed input graphs. Domain writers own their transactions. */
export interface CallCacheInput {
  readonly referenceStatus: 'none' | 'observed' | 'intent-assumed'
  readonly referenceInputHash: string | null
  readonly sharedPrefixTokens: number | null
  readonly estimationRule: 'ideal-prefix-v1'
}

/** Present values are nonempty text from the unique control codec, never defaults/null slots. */
export interface ForegroundGenerationOptions {
  readonly scalarOverrides?: NonNullable<RequestControlOverrides>
}

export interface MaintenanceGenerationOptions extends ForegroundGenerationOptions {
  readonly controlOverrides?: NonNullable<RequestControlOverrides>
}

export interface BeginForegroundCall {
  readonly route: RouteIdentity
  readonly price: PriceRuleInput
  readonly inputBasisActivityId: ActivityBasis
  readonly generationOptions: ForegroundGenerationOptions
  readonly inputOverride: JsonValue | null
  /** Same actual complete encoding used for narrow proof validation, not a persisted input wrapper. */
  readonly actualInputTokens: number
  readonly cacheInput: CallCacheInput
  readonly normalHot: NormalHotEvidence
}

export type MaintenanceInputPart =
  | { readonly sourceEventActivityId: ActivityId }
  | { readonly payload: LocalRequestPart }
  | { readonly responseEndActivityId: ActivityId }

export interface BeginMaintenanceCall {
  readonly taskStartActivityId: ActivityId
  readonly route: RouteIdentity
  readonly price: PriceRuleInput
  readonly generationOptions: MaintenanceGenerationOptions
  readonly baseCallStartActivityId: ActivityId | null
  readonly parts: readonly MaintenanceInputPart[]
  readonly cacheInput: CallCacheInput
}

export interface CallStart {
  readonly startActivityId: ActivityId
  readonly routeId: RouteId
  /** Derived from the last same-route adoption preceding start, never duplicated in the start row. */
  readonly originalPriceActivityId: ActivityId
}

export type ForegroundEnd =
  | { readonly kind: 'committed'; readonly event: unknown; readonly endPayload: JsonValue | null }
  | { readonly kind: 'abandoned'; readonly terminal: JsonValue }

export type FinishForegroundCall = {
  readonly startActivityId: ActivityId
  readonly end: ForegroundEnd
  readonly pullObserved: boolean | null
} & (
  | { readonly source: 'live'; readonly inputTokens: number }
  | {
      readonly source: 'continuous-recovery'
      /** Real linked input remains unavailable after necessary recovery: keep original price but unknown tier/E. */
      readonly inputTokens: number | null
    }
)

/** Only material observed from this actual invocation. Synthetic local termination belongs
 * to error; it cannot masquerade as an observed provider finish or provider usage. */
export interface MaintenanceStreamOutcome {
  readonly finish?: JsonValue
  readonly usage?: JsonValue
  readonly error?: JsonValue
}

export interface MaintenanceResponse {
  readonly streamOutcome: MaintenanceStreamOutcome
  readonly assembledResponse: JsonValue | null
  readonly replayMessage: JsonValue | null
  readonly retainedToolCalls: JsonValue | null
}

export interface FinishMaintenanceCall {
  readonly startActivityId: ActivityId
  readonly endKind: 'complete' | 'error' | 'cancelled'
  readonly pullObserved: boolean | null
  readonly response: MaintenanceResponse
}

export interface CallEnd {
  readonly endActivityId: ActivityId
  readonly raw: RawRef | null
}

export interface AcceptLocalCallEntry {
  readonly dependsOnActivityId: ActivityId
  readonly inputTokens: number
  readonly reasoningTokens: number | null
  readonly visibleOutputTokens: number | null
  readonly cacheRead: number | null
  readonly cacheWrite: number | null
}

export interface AcceptProviderCallEntry {
  readonly dependsOnActivityId: ActivityId
  readonly quantities: ProviderQuantities | null
}

export interface MeasurementAcceptance {
  readonly measurementActivityId: ActivityId
}

export interface CaptureCallReferences {
  readonly route: RouteIdentity
  /** Frozen rule for this actual upcoming start; this pure read never adopts it. */
  readonly price: PriceRuleInput
  /** Caller proves these at most two identities from current actual execution owners. */
  readonly excludedUnpulledStartActivityIds: readonly ActivityId[]
}

interface CallInputSourceBase {
  readonly startActivityId: ActivityId
  readonly routeId: RouteId
  readonly originalPriceActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  /** Actual original branch/control prefix: foreground/decision derive it at their fixed
   * basis; summary derives it from the original sourceEnd seal's real endTagSeq+1. Explicit
   * maintenance root parts describe the COMPLETE actual message list; only a nonnull base
   * appends incremental parts. Neither branch implicitly prepends historical messages. */
  readonly rawEnd: RawCut
  readonly generationOptions: JsonValue
  readonly end: null | {
    readonly activityId: ActivityId
    readonly kind: 'committed' | 'abandoned' | 'complete' | 'error' | 'cancelled'
    readonly pullObserved: boolean | null
  }
}

export type CallInputSource =
  | (CallInputSourceBase & {
      readonly purpose: 'foreground'
      readonly inputOverridePayloadId: string | null
    })
  | (CallInputSourceBase & {
      readonly purpose: 'summary' | 'decision'
      readonly taskStartActivityId: ActivityId
      readonly baseCallStartActivityId: ActivityId | null
      readonly parts: readonly CallInputSourcePart[]
    })

export type CallInputSourcePart =
  | { readonly raw: RawRef }
  | { readonly payloadId: string }
  | { readonly replayEndActivityId: ActivityId }

/** Explicit RW recovery roots under the pending page's actual read bound. Individual
 * sources retain their original input basis/cut; this is not an input observation fact. */
export interface ReadCallInputSources {
  readonly startActivityIds: readonly ActivityId[]
  readonly basisActivityId: ActivityBasis
}

export type ActualCacheReference =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'call'
      readonly callStartActivityId: ActivityId
      readonly qualification: 'observed' | 'uncertain'
    }
  | { readonly kind: 'unassociated'; readonly raw: RawRef; readonly qualification: 'uncertain' }

export type ActualHotReference =
  | { readonly kind: 'no-prior' }
  | {
      readonly kind: 'call'
      readonly callStartActivityId: ActivityId
      readonly settlement: RawRef
      readonly inputTokens: number | null
    }
  | { readonly kind: 'unknown'; readonly settlement: RawRef }

/** One actual local comparison capture. This is not the complete economic K alternatives set. */
export interface CallReferenceCapture {
  readonly basisActivityId: ActivityBasis
  readonly routeId: RouteId | null
  readonly adoptedPrice: PriceRule | null
  readonly resetActivityId: ActivityId
  readonly cache: ActualCacheReference
  readonly hot: ActualHotReference
  /** Unique selected inputs and their exact maintenance base-chain sources, no full requests. */
  readonly inputs: readonly CallInputSource[]
}

export interface ReadMaintenanceReplays {
  readonly endActivityIds: readonly ActivityId[]
}

export interface MaintenanceReplay {
  readonly endActivityId: ActivityId
  readonly replayMessage: JsonValue | null
}

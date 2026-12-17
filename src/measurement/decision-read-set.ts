import type {
  DecisionEconomicSources,
  PrecheckEconomicSources,
} from '../storage/maintenance/maintenance-types.js'

/** Compile-time read-set of the existing SQL source, not a new capture/provenance protocol.
 * A full DecisionEconomicSources passes directly. Unread H/quality/price bodies need not be
 * copied or manufactured by a pure Native caller. All field types come from the sole DTO. */
export type DecisionInputSources = Pick<DecisionEconomicSources, 'basisActivityId' | 'inputs'> & {
  readonly task: Pick<
    DecisionEconomicSources['task'],
    | 'taskStartActivityId'
    | 'callEndActivityId'
    | 'contextMeasurementActivityId'
    | 'context'
    | 'rawEnd'
    | 'schedulingRouteId'
    | 'targets'
  >
  readonly tier: {
    readonly input: Pick<DecisionEconomicSources['tier']['input'], 'beforeTokens' | 'afterTokens'>
    readonly previewSource: DecisionEconomicSources['tier']['previewSource']
  }
  readonly cache: {
    readonly routes: readonly Pick<
      DecisionEconomicSources['cache']['routes'][number],
      'routeId' | 'route' | 'referenceStatus' | 'alternatives'
    >[]
  }
}

/** The ordinary precheck has a real context and selected intervals, not a task/call end.
 * These are read-sets of the two existing SQL DTOs; neither branch manufactures the other. */
export type PrecheckInputSources = Pick<
  PrecheckEconomicSources,
  'basisActivityId' | 'inputs' | 'context' | 'rawEnd' | 'schedulingRoute' | 'targets'
> & {
  readonly tier: DecisionInputSources['tier']
  readonly cache: DecisionInputSources['cache']
}

export type DecisionReadSources = DecisionInputSources | PrecheckInputSources

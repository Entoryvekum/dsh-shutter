import type { Config } from './plugin-config.js'
import { PluginConfigSchema } from './plugin-config.js'
import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute } from 'node:path'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { ContextMeter } from './measurement/context-meter.js'
import type { ContextMeterOptions } from './measurement/types.js'
import { validateRuntimePrices } from './runtime/runtime-prices.js'
import type { RuntimePrices } from './runtime/runtime-prices.js'

import {
  RolloverToleranceSchema,
  DEFAULT_ROLLOVER_TOLERANCE,
} from './maintenance/preparation-schedule.js'
import type { RolloverTolerance } from './maintenance/preparation-schedule.js'
import { installShutter } from './runtime/plugin-runtime.js'
export type { ShutterStatus, StatusBlock, StatusLifecycle } from './ui/host-status.js'

export type { ShutterService, AdmissionStatus } from './runtime/startup.js'
export { ContextMeter, toMeterInput } from './measurement/context-meter.js'
export type { ContextMeterOptions, MeterContext } from './measurement/types.js'
export type {
  MeterBlockSelection,
  MeterInspectionInput,
  MeterComparison,
  MeterInspection,
  MeterTokenRange,
  MeterBlockCoverage,
  MeterInspectedInput,
  MeterComparedInputs,
  MeterInspectionResult,
} from './measurement/types.js'
export type { BlockTagSource } from './source/block-tag.js'
export type { BlockRating, PreparedKind, RepresentationChoice } from './maintenance/block.js'
export type { BlockRepresentation } from './storage/primitives.js'
export type {
  BlockPageInput,
  BlockPage,
  BlockSelector,
  CurrentBlock,
} from './storage/maintenance/block-types.js'
export type { ReadArchiveSelection, ArchiveSelection } from './storage/reads/archive-types.js'
export type { HistoryAnchorReference } from './storage/core/source-types.js'
export type {
  BlockSample,
  SessionStatistics,
  VolumeSummary,
} from './storage/accounting/economic-model.js'
export type { Overview } from './storage/reads/overview.js'
export type {
  SummaryTaskSelection,
  SummaryTaskPage,
  SummaryTaskReference,
} from './storage/reads/summary-task-reads.js'
export type {
  DecisionTaskSelection,
  DecisionTaskPage,
  DecisionTaskReference,
} from './storage/reads/decision-task-reads.js'
export type {
  CallDetailSelection,
  CallDetails,
  CallDetail,
  AcceptedDecisionDetails,
} from './storage/reads/call-detail-reads.js'
export type { TagSelector } from './retrieval/context-retrieval.js'
export type { FetchBlockResult, SearchBlockResult } from './retrieval/archive-read-types.js'
export type { ArchiveIdentity, ArchiveMessage } from './retrieval/archive-content.js'
export {
  hasForegroundBillingEvidence,
  readBillingRoute,
  readForegroundUsage,
} from './call/foreground-billing.js'
export type { MaintenanceRetryResult } from './maintenance/maintenance-events.js'
export type { MaintenanceReference } from './maintenance/maintenance-reference.js'
export type { RolloverTolerance } from './maintenance/preparation-schedule.js'
export type { RuntimePrices } from './runtime/runtime-prices.js'

/** Cordis plugin identity used by Loader diagnostics. */
export const name = 'shutter'

/** DSH services needed before startup barriers can be installed. */
export const inject = [
  'agents',
  'sessions',
  'sessionData',
  'sessionPersistence',
  'tools',
  'llm',
  'systemPrompt',
  'dshHomePath',
]

/**
 * Install startup barriers before publishing the driver dependency.
 * @param ctx - global plugin context with the required DSH services.
 * Existing agents are recovered under DSH maintenance; ordinary sessions bypass.
 * Awaits seal storage; each session also awaits raw-history and block recovery.
 */
// Cordis constructs ordinary functions; an arrow preserves and awaits the
// returned startup promise while registering observation synchronously.
export const apply = (ctx: Context, config: Config): Promise<void> => {
  // Pure host-path resolution: no root probing, normalization or creation.
  const homePath: unknown = ctx.get('dshHomePath')
  if (typeof homePath !== 'function')
    throw new TypeError('Shutter requires the host dshHomePath service')
  const storageRoot: unknown = homePath('shutter')
  if (
    typeof storageRoot !== 'string' ||
    storageRoot.length === 0 ||
    !storageRoot.isWellFormed() ||
    storageRoot.includes('\0') ||
    !isAbsolute(storageRoot)
  ) {
    throw new TypeError(
      "dshHomePath('shutter') must return a well-formed absolute path without NUL",
    )
  }
  const parsed = PluginConfigSchema.parse(config)
  const prices = validateRuntimePrices(parsed.rolloverPrices)
  const tolerance = RolloverToleranceSchema.parse(
    parsed.rolloverTolerance === undefined ? DEFAULT_ROLLOVER_TOLERANCE : parsed.rolloverTolerance,
  )
  // This host-owned scalar is fixed before asynchronous installation; later
  // resolver or config edits cannot select a different storage namespace.
  return installShutter(ctx, parsed, storageRoot, prices, tolerance)
}

export type { Config } from './plugin-config.js'

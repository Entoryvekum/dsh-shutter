import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApplicationDriver } from './application-driver.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import type { RolloverTolerance } from '../maintenance/preparation-schedule.js'
import type { RuntimePrices } from './runtime-prices.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import type { Binding } from '../storage/core/owner.js'
import type { RawCut } from '../storage/primitives.js'
import type { SessionStore } from '../storage/session-store.js'
import type { RuntimeBlockBoundary } from './block-boundary.js'
import type { RuntimeCallAccounting } from './call-accounting.js'
import type { RuntimeExecutionSlots } from './execution-slots.js'
import { RuntimeForcedDecision } from './forced-decision.js'
import { MaintenanceExecution } from './maintenance-execution.js'
import { RuntimeOrdinaryReadings } from './ordinary-readings.js'
import { PrecheckCoordinator } from './precheck-coordinator.js'
import { RuntimePrecheckEvidence } from './precheck-evidence.js'
import { RuntimeRequestControls } from './request-controls.js'
import type { RuntimeSourceWindow } from './source-window.js'

interface MaintenanceComposition {
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly meter: ContextMeter
  readonly prices: RuntimePrices
  readonly tolerance: RolloverTolerance
  readonly intake: SessionSourceIntake
  readonly application: ApplicationDriver
  readonly sourceWindow: RuntimeSourceWindow
  readonly boundary: RuntimeBlockBoundary
  readonly accounting: RuntimeCallAccounting
  readonly slots: RuntimeExecutionSlots
  readonly firstManaged: RawCut
  readonly onFailure: (cause: unknown) => void
}

/** Synchronous dependency composition only. These are actual collaborators, not another
 * state owner, service registry, input snapshot or business-completion wrapper. No IO runs. */
export function composeMaintenanceRuntime(options: MaintenanceComposition) {
  const { agent, binding, meter, intake, prices, tolerance, slots } = options
  const ordinary = new RuntimeOrdinaryReadings(binding, meter, options.sourceWindow)
  const controls = new RuntimeRequestControls(agent, prices)
  const maintenance = new MaintenanceExecution({
    agent,
    binding,
    meter,
    intake,
    application: options.application,
    slots,
    controls,
    prices,
    tolerance,
    firstManaged: options.firstManaged,
    onFailure: options.onFailure,
  })
  const evidence = new RuntimePrecheckEvidence(binding, meter, slots, options.accounting)
  const forced = new RuntimeForcedDecision(binding, meter, slots, maintenance, evidence)
  const precheck = new PrecheckCoordinator({
    agent,
    binding,
    meter,
    prices,
    tolerance,
    intake,
    boundary: options.boundary,
    sourceWindow: options.sourceWindow,
    slots,
    maintenance,
    ordinary,
    evidence,
    forced,
    requestControls: controls,
    firstManaged: options.firstManaged,
    onFailure: options.onFailure,
  })
  return { ordinary, controls, maintenance, precheck }
}

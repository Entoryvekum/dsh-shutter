import type { ActualReferenceOwner } from '../measurement/actual-call-input-reading.js'
import type { MaintenanceRunner } from '../maintenance/maintenance-runner.js'
import type { ActivityId } from '../storage/primitives.js'

/** A real background execution, including its own cancellation and current Sender owner. */
export interface BackgroundPreparation {
  readonly actual: Promise<void>
  readonly cancellation: AbortController
  owner: MaintenanceRunner | undefined
}

/** A recovery may issue one batch at a time under this exact committed silence. */
export interface MaintenanceRecoveryOwner {
  readonly resumesActivityId: ActivityId
  readonly signal: AbortSignal
}

/** Only this occurrence's finite live references. Call/task/end/fees stay in SQL; callers
 * own the actual promises and may retire a slot only after that same execution settled. */
export class RuntimeExecutionSlots {
  private foregroundExecution:
    { readonly owner: ActualReferenceOwner; readonly actual: Promise<unknown> } | undefined
  private backgroundOwner: BackgroundPreparation | undefined
  private checkActual: Promise<unknown> | undefined
  private interactionActual: Promise<void> | undefined

  get foreground() {
    return this.foregroundExecution?.owner
  }
  get foregroundActual() {
    return this.foregroundExecution?.actual
  }
  get background() {
    return this.backgroundOwner
  }
  get check() {
    return this.checkActual
  }
  get interaction() {
    return this.interactionActual
  }

  /** Transient exclusivity only; no call/task identity is allocated. */
  claimForeground(owner: ActualReferenceOwner, actual: Promise<unknown>): void {
    if (this.foregroundExecution !== undefined) {
      throw new Error('Foreground request has no exclusive real admitted step')
    }
    this.foregroundExecution = { owner, actual }
  }

  /** Late callbacks cannot retire a newer actual's owner. */
  retireForeground(owner: ActualReferenceOwner): void {
    if (this.foregroundExecution?.owner === owner) this.foregroundExecution = undefined
  }

  /** Registration precedes the first source/model IO. */
  claimBackground(owner: BackgroundPreparation): void {
    if (this.backgroundOwner !== undefined) {
      throw new Error('A second background preparation cannot be admitted')
    }
    this.backgroundOwner = owner
  }

  /** Only the matching actual settlement retires this live slot. Recovery awaits that same promise directly. */
  retireBackground(actual: Promise<void>): void {
    if (this.backgroundOwner?.actual === actual) this.backgroundOwner = undefined
  }

  /** Retire the original UI gate after its actual result/failure has been reported. */
  retireBackgroundInteraction(actual: Promise<void>): void {
    if (this.interactionActual === actual) this.interactionActual = undefined
  }

  /** The same background actual owns its complete interaction and retry, never a waiter. */
  enterBackgroundInteraction(actual: Promise<void>): void {
    this.interactionActual = actual
  }

  /** A check actual is registered before its first awaited SQL/Native/source operation. */
  claimCheck(actual: Promise<unknown>): void {
    if (this.checkActual !== undefined) {
      throw new Error('A foreground precheck still owns its issued work')
    }
    this.checkActual = actual
  }

  /** The check's actual finally has exited. Its caller retains the original failure. */
  retireCheck(actual: Promise<unknown>): void {
    if (this.checkActual === actual) this.checkActual = undefined
  }

  /** Borrow only the two real owner views; no copied call/pull state or completed history. */
  liveReferences(): readonly ActualReferenceOwner[] {
    return Object.freeze([
      ...(this.foregroundExecution === undefined ? [] : [this.foregroundExecution.owner]),
      ...(this.backgroundOwner?.owner === undefined ? [] : [this.backgroundOwner.owner]),
    ])
  }
}

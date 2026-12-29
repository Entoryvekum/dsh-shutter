import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { MaintenanceReference } from './maintenance-reference.js'
export type { MaintenanceReference } from './maintenance-reference.js'

/** Core observations only. Consumers must never use these notifications as completion facts. */
export interface MaintenanceOperation {
  readonly session: Session
  readonly reference: MaintenanceReference
}

/** Transient pricing observation; it never authorizes work or becomes a completion fact. */
export interface PriceFallbackNotice {
  readonly session: Session
  readonly messageId: string
  readonly provider: string
  readonly model: string
  readonly reason?: string
}

/** A displayed error is not a business completion; only the returned explicit choice permits recovery. */
export type MaintenanceErrorRequest = {
  readonly session: Session
  readonly cause: unknown
  readonly signal: AbortSignal
} & (
  | { readonly reference: Extract<MaintenanceReference, { kind: 'summary' | 'decision' }> }
  | { readonly reference: null; readonly stage: 'summary' | 'decision' }
)
export type MaintenanceErrorChoice = 'retry' | 'silence'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'shutter/maintenance-started'(operation: MaintenanceOperation): void
    'shutter/maintenance-settled'(operation: MaintenanceOperation, completed: boolean): void
    'shutter/maintenance-error'(
      request: MaintenanceErrorRequest,
      next: () => Promise<MaintenanceErrorChoice>,
    ): Promise<MaintenanceErrorChoice>
    'shutter/maintenance-state-changed'(session: Session): void
    'shutter/price-fallback'(notice: PriceFallbackNotice): void
  }
}

/** Transient observation bracket. Every attempted start is retired, including a partial
 * listener dispatch or failed completion projection. Work still owns all durable facts. */
export async function observeMaintenance<T>(
  ctx: Context,
  operation: MaintenanceOperation,
  work: () => Promise<T>,
  completed: (result: T) => boolean = () => true,
): Promise<T> {
  let result: T
  let complete: boolean
  try {
    await ctx.parallel('shutter/maintenance-started', operation)
    result = await work()
    complete = completed(result)
  } catch (cause: unknown) {
    // Cordis owns joining every listener. Keep its actual rejection intact alongside
    // the original work error; observation cannot erase a failure or create completion.
    try {
      await ctx.parallel('shutter/maintenance-settled', operation, false)
    } catch (notification: unknown) {
      if (notification !== cause)
        throw new AggregateError(
          [cause, notification],
          'Maintenance work and settlement notification failed',
          { cause },
        )
    }
    throw cause
  }
  await ctx.parallel('shutter/maintenance-settled', operation, complete)
  return result
}

export type MaintenanceRetryResult =
  | { readonly status: 'resumed' }
  | { readonly status: 'failed'; readonly message: string }
  | { readonly status: 'exhausted' }

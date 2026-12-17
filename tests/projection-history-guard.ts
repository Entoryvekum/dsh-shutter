import type { Session } from '@deepseek-ai/dsh-session'
import { vi } from 'vitest'

/** Test only: reject legacy reads during the exact synchronous Shutter operation. SDK
 * preparation outside this scope keeps its real methods; a returned Promise is never replaced.
 * Nested scopes borrow the same installed spies. There is no IO or lasting session registry. */
export function projectionHistoryGuard(session: Session, attempts: string[]) {
  let active = false
  return function <T>(operation: () => T): T {
    if (active) return operation()
    active = true
    const restore: (() => void)[] = []
    try {
      for (const method of ['eventAt', 'snapshotEvents', 'ownEvents'] as const) {
        const spy = vi.spyOn(session, method).mockImplementation(() => {
          attempts.push(method)
          throw new Error(`Deprecated Session.${method} read inside Shutter projection/measurement`)
        })
        restore.push(() => spy.mockRestore())
      }
      return operation()
    } finally {
      for (const release of restore.reverse()) release()
      active = false
    }
  }
}

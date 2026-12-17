import type { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import { vi } from 'vitest'

/** Installed controller event source. As in the previous fixture, use the SDK page
 * notifier for this no-argument event feed. The real browser loads the full store. */
export async function sessionEventSource(): Promise<MutableSessionEventSource> {
  const entry = '@deepseek-ai/dsh-api-session-controller/src/client/contract/events.ts'
  const notifier = '@deepseek-ai/dsh-client-modules/src/client/notify.ts'
  vi.doMock('@deepseek-ai/dsh-client-store', () => import(notifier))
  try {
    const { MutableSessionEventSource } = await import(entry)
    return new MutableSessionEventSource()
  } finally {
    vi.doUnmock('@deepseek-ai/dsh-client-store')
  }
}

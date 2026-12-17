import type { Context } from '@deepseek-ai/cordis'
import { waitForExecution } from '../src/runtime/execution.js'

/** Await a specified public committed view, not SDK idle or arbitrary elapsed time.
 * Subscribe before the first actual read so no notification can be missed during IPC.
 * Failed reads propagate; only real commit notifications permit another successful read. */
export async function readCommittedView<T>(
  ctx: Context,
  sessionId: string,
  read: () => Promise<T>,
  complete: (value: T) => boolean,
  signal?: AbortSignal,
): Promise<T> {
  let changed = Promise.withResolvers<void>()
  const stop = ctx.on('shutter/runtime-read-change', notice => {
    if (notice.kind !== 'committed' || notice.sessionId !== sessionId) return
    const previous = changed; changed = Promise.withResolvers<void>(); previous.resolve()
  })
  try {
    for (;;) {
      signal?.throwIfAborted()
      const next = changed.promise
      const value = await read()
      if (complete(value)) return value
      await (signal === undefined ? next : waitForExecution(next, signal))
    }
  } finally { stop() }
}

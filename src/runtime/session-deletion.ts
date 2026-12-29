import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { encodeSessionId, readStorageRoot, sessionPaths } from '../storage/core/paths.js'
import { tryAcquireTargetGuard } from '../storage/core/target-guard.js'
import { removeDeletedSessionFiles } from '../storage/core/files.js'
import { getStorageFaultRetention } from '../storage/core/fault-retention.js'
import type { ExecutionOwner } from './execution.js'

/** A deletion notice can arrive after reuse of the ID. Take only an existing
 * guard and recheck both DSH sources while no new managed target can be built.
 * Never unlink the lock inode or infer deletion by scanning for missing logs. */
async function removeSession(ctx: Context, storageRoot: string, id: SessionId) {
  const root = await readStorageRoot(storageRoot)
  if (root === undefined) return
  const paths = sessionPaths(root, id)
  const guard = await tryAcquireTargetGuard(paths, true)
  if (!guard) return
  const errors: unknown[] = []
  let release = true
  try {
    const stored = await ctx.sessionPersistence.stat(id)
    if (
      stored === undefined &&
      ctx.sessions.get(id) === undefined &&
      ctx.agents.get(id) === undefined
    ) {
      const work = removeDeletedSessionFiles(guard)
      await work.result.catch((error) => errors.push(error))
      const exit = await work.close()
      errors.push(...exit.errors)
      if (exit.release !== 'released') {
        release = false
        errors.push(new Error('Session deletion resource release was not proven'))
        getStorageFaultRetention().retain({
          identity: work,
          paths,
          source: 'file-operation',
          outcome: 'unproven',
          resources: [guard, work],
          errors,
        })
      }
    }
  } catch (error) {
    errors.push(error)
  } finally {
    if (release) await guard.release().catch((error) => errors.push(error))
  }
  if (errors.length)
    throw new AggregateError(errors, `Shutter failed to clean deleted session ${id}`)
}

/** DSH waits for stop on both archive and deletion. Only the later notification
 * authorizes removal. The plugin owns all cleanup through actual exit, even
 * though the workspace does not await the second event. */
export function observeDeletions(
  ctx: Context,
  storageRoot: string,
  executions: ExecutionOwner,
  signal: AbortSignal,
  retire: (id: SessionId) => Promise<void>,
) {
  const pending = new Map<SessionId, Promise<void>>()
  function handle(ids: readonly SessionId[], remove: boolean) {
    if (signal.aborted) return
    if (!Array.isArray(ids)) throw new TypeError('Invalid workspace session list')
    for (const id of ids) encodeSessionId(id)
    const work = [...new Set(ids)].map((id) => {
      const previous = pending.get(id)
      const next = (async () => {
        if (previous) await Promise.allSettled([previous])
        await retire(id)
        if (remove) await removeSession(ctx, storageRoot, id)
      })()
      pending.set(id, next)
      return next.finally(() => {
        if (pending.get(id) === next) pending.delete(id)
      })
    })
    return executions.track(
      Promise.allSettled(work).then((results) => {
        const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
        if (errors.length) throw new AggregateError(errors, 'Shutter workspace cleanup failed')
      }),
    )
  }
  return [
    ctx.on('workspace/session-stop', ({ sessionIds }) => handle(sessionIds, false)),
    ctx.on('workspace/session-deleted', ({ sessionIds }) => handle(sessionIds, true)),
  ]
}

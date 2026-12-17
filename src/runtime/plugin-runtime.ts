import type { Context } from '@deepseek-ai/cordis'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { InstallationOptions } from '../plugin-config.js'
import { ContextMeter } from '../measurement/context-meter.js'
import { SearchIndex } from '../retrieval/search-index.js'
import { ShutterStartup } from './startup.js'
import { MaintenanceUI } from '../ui/recording.js'
import { defaultArtifactPaths } from '../artifacts.js'
import type { RuntimePrices } from './runtime-prices.js'
import type { RolloverTolerance } from '../maintenance/preparation-schedule.js'
import { filterNativeAutoCompaction } from '../measurement/native-compaction.js'

/** Synchronous hooks/service installation, then actual per-session initialization. Providing the
 * service never certifies a Session: only its actual Binding can publish its nine-method reader.
 * One composite effect preserves source/SDK/Native/SQL exit order during hot unload. */
export function installShutter(
  ctx: Context,
  config: InstallationOptions,
  storageRoot: string,
  prices: RuntimePrices,
  tolerance: RolloverTolerance,
): Promise<void> {
  const artifacts = defaultArtifactPaths()
  let ready: Promise<void> | undefined
  let stopping = false
  ctx.effect(function* () {
    const releases: (() => unknown)[] = []
    const meter = new ContextMeter(
      config.meter ?? artifacts.meter,
      (ref) => ctx.llm.fileRequestText(ref),
      (ref) => {
        const attachments = ctx.get('attachments')
        const fs = ctx.get('fs')
        return attachments === undefined || fs === undefined
          ? undefined
          : resolveImageAttachmentAccess(
              attachments,
              (path) => fs.processPathFromHostPath(path),
              ref,
            )
      },
    )
    const releaseMeter = ctx.effect(() => () => meter.dispose(), 'shutter.meter()')
    releases.unshift(releaseMeter)
    yield releaseMeter
    const search = new SearchIndex(config.search ?? artifacts.search)
    const releaseSearch = ctx.effect(() => () => search.dispose(), 'shutter.search()')
    releases.unshift(releaseSearch)
    yield releaseSearch
    const startup = new ShutterStartup(
      ctx,
      meter,
      search,
      storageRoot,
      prices,
      tolerance,
      config.reasoningEffortMapping,
    )
    // Only a confirmed ordinary occurrence can let DSH rewrite its history.
    // Silence, failure and exhaustion do not surrender managed block boundaries.
    const nativeCompaction = filterNativeAutoCompaction(
      ctx,
      (agent) => startup.readAdmissionStatus(agent.session)?.kind === 'ordinary',
    )
    releases.unshift(nativeCompaction.release)
    yield nativeCompaction.release
    releases.unshift(startup.release)
    yield startup.release
    // This is the real service, not a per-session ready marker or another forwarding port.
    ctx.provide('shutter', startup)
    const ui = config.ui === false ? undefined : new MaintenanceUI(ctx, startup)
    if (ui !== undefined) {
      releases.unshift(ui.release)
      yield ui.release
    }
    yield async () => {
      stopping = true // Transient admission closes before either actual drain is awaited.
      const results = await Promise.allSettled([ui?.close(), startup.dispose()])
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason as unknown)
      for (const release of releases) {
        try {
          await release()
        } catch (cause: unknown) {
          errors.push(cause)
        }
      }
      if (errors.length !== 0) throw new AggregateError(errors, 'Shutter shutdown failed')
    }
    ready = Promise.all([nativeCompaction.ready, startup.attachExisting()]).then(async () => {
      if (stopping) throw new Error('Shutter was disposed during actual attachment')
      await ui?.snapshot()
    })
  }, 'shutter.runtime()')
  if (ready === undefined) throw new Error('Shutter runtime effect did not initialize')
  return ready
}

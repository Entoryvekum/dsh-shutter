import type {} from '@deepseek-ai/dsh-hmr'
import type { NativeOwnerConstruction } from './fixtures/loader-native-owners.mjs'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import { lifecycleFixture } from './lifecycle-fixture.js'

/** A real lifecycle host with the plugin's actual acquired Native owners exposed to this
 * test scope. Original dispose methods are retained before any caller installs own hooks. */
export async function nativeLifecycleFixture(
  name: string,
  withShutter = true,
  options: Parameters<typeof lifecycleFixture>[2] = {},
) {
  const nativeOwners: NativeOwnerConstruction[] = []
  const disposers: (() => Promise<void>)[] = []
  const scope = observeLoaderNativeOwners(event => {
    disposers.push(event.owner.dispose.bind(event.owner)) // Own acquisition before caller instrumentation.
    nativeOwners.push(event)
  })
  let f: Awaited<ReturnType<typeof lifecycleFixture>> | undefined
  let closing: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
  const close = () => closing ??= (async () => {
    const errors: unknown[] = []
    try {
      // Actual host closing stops future business work before original Native disposal.
      try { await f?.dispose() } catch (cause: unknown) { errors.push(cause) }
      const native = await Promise.allSettled(disposers.map(dispose => {
        try { return dispose() } catch (cause: unknown) { return Promise.reject(cause) }
      }))
      errors.push(...native.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
    } finally {
      // Restore observation after all original obligations settled, even when they failed.
      // This grants no release proof or authority to clear a retained production fault.
      try { scope.restore() } catch (cause: unknown) { errors.push(cause) }
      finally { nativeOwners.length = 0; disposers.length = 0 }
    }
    if (errors.length !== 0) throw new AggregateError(
      [...(primary === undefined ? [] : [primary.cause]), ...errors],
      'Lifecycle host and acquired Native owners failed to close',
      primary === undefined ? undefined : { cause: primary.cause })
  })()
  try {
    f = await lifecycleFixture(name, withShutter, options)
    return { ...f, nativeOwners, dispose: close }
  } catch (cause: unknown) {
    primary = { cause }
    await close()
    throw cause
  }
}

/** Real Loader unload/load is serialized; it never disposes the DSH Agent. */
export async function toggleShutter(f: Awaited<ReturnType<typeof nativeLifecycleFixture>>, enabled: boolean): Promise<void> {
  await f.ctx.hmr.runExclusive(async () => {
    const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'shutter')
    if (entry === undefined) throw new Error('Test Shutter entry is missing')
    await entry.update({ disabled: !enabled }); await f.ctx.loader.await()
  })
}

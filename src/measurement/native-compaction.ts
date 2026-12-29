import type { Context, Fiber, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'

// Cordis exposes FiberState only as an ambient const enum, with no runtime export.
// Check each public lifecycle code against the pinned interface at compile time.
const states = { loading: 1, active: 2, failed: 3, unloading: 5 } as const satisfies {
  loading: FiberState.LOADING
  active: FiberState.ACTIVE
  failed: FiberState.FAILED
  unloading: FiberState.UNLOADING
}

/** Identify Loader's actual native backend export, independent of entry ids and isolation scopes. */
function isNativeCompaction(fiber: Fiber): boolean {
  const namespace = fiber.entry?.moduleNamespace
  return (
    typeof namespace === 'object' &&
    namespace !== null &&
    'BasicCompactionEngine' in namespace &&
    namespace.BasicCompactionEngine === fiber.runtime?.callback
  )
}

/** Pure lifetime check: never restart a backend whose owning composition is shutting down. */
function isRunning(fiber: Fiber): boolean {
  if (fiber.state !== states.active && fiber.state !== states.loading) return false
  for (let owner = fiber; ; owner = owner.parent.fiber) {
    if (owner.uid === null || owner.state === states.unloading || owner.state === states.failed)
      return false
    if (owner === owner.parent.fiber) return true
  }
}

/** Pure selection from current raw configuration; no snapshot can overwrite later user edits. */
function automaticBackends(ctx: Context): readonly Fiber[] {
  return [...ctx.registry.values()]
    .flatMap((runtime) => [...runtime.fibers])
    .filter((fiber) => {
      if (!isNativeCompaction(fiber) || !isRunning(fiber)) return false
      const config = fiber.resolveConfig(fiber.config) as { readonly auto?: boolean }
      return config.auto !== false
    })
}

/** Transient lifecycle changes only: restart each live owner once and report every failure. */
async function restartBackends(fibers: readonly Fiber[]): Promise<void> {
  const results = await Promise.allSettled(fibers.filter(isRunning).map((fiber) => fiber.restart()))
  const errors = results
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason as unknown)
  if (errors.length !== 0)
    throw new AggregateError(errors, 'Failed to reconfigure native automatic compaction')
}

const automaticEvents = new Set(['agent/pre-step', 'agent/request-finish'])

/** Cordis 4.3 allows internal/listener to replace a registration by returning its disposer.
 * Register on the original backend context so its preset, order and lifetime remain intact.
 * The synchronous inner on() re-enters this hook once for the wrapping listener itself. */
function filterAutomaticListeners(ctx: Context, allow: (agent: Agent) => boolean) {
  let registering: Fiber | undefined
  return ctx.on(
    'internal/listener',
    function (name, listener, options: unknown) {
      if (
        !automaticEvents.has(name) ||
        registering === this.fiber ||
        !isNativeCompaction(this.fiber)
      )
        return
      // Cordis 4.3 passes registration options here despite declaring a boolean.
      if (typeof options !== 'object' || !options) throw new Error('Unexpected listener options')
      const previous = registering
      registering = this.fiber
      try {
        return this.events.on(
          name,
          function (this: unknown, input: { agent: Agent }, next: () => unknown) {
            return allow(input.agent) ? listener.call(this, input, next) : next()
          },
          options,
        )
      } finally {
        registering = previous
      }
    },
    { global: true, prepend: true },
  )
}

/** Restart existing automatic backends once to bind their listeners, then on release to
 * drop the filter. Future backends register through the same hook. No config is changed. */
export function filterNativeAutoCompaction(
  ctx: Context,
  allow: (agent: Agent) => boolean,
): {
  readonly ready: Promise<void>
  readonly release: () => Promise<void>
} {
  let ready = Promise.resolve()
  const release = ctx.effect(function* () {
    const existing = automaticBackends(ctx)
    const removeFilter = filterAutomaticListeners(ctx, allow)
    yield removeFilter
    yield async () => {
      // IDEMPOTENT effect disposal removes the filter before re-reading raw
      // config. Drain issued restarts even if startup failed; its error belongs
      // to ready, while restoration failures belong to this release.
      removeFilter()
      await Promise.allSettled([ready])
      await restartBackends(automaticBackends(ctx))
    }
    ready = restartBackends(existing)
    // Publication owns startup failures; observe them until it attaches its wait.
    void ready.catch(() => undefined)
  }, 'shutter.native-auto-compaction()')
  return { ready, release }
}

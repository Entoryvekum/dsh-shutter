import { once } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defaultArtifactPaths } from '../src/artifacts.js'
import type { ContextMeter } from '../src/measurement/context-meter.js'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import { lifecycleFixture } from './lifecycle-fixture.js'
import { maintenanceInput } from './maintenance-public-fixture.js'

it.each(['initial import', 'cached live bindings'])(
  'observes actual Loader Native owners and restores them after real exit: %s', async () => {
  const resources: { readonly dispose: () => Promise<void> }[] = []
  const events: Parameters<Parameters<typeof observeLoaderNativeOwners>[0]>[0][] = []
  const scope = observeLoaderNativeOwners(event => {
    resources.push({ dispose: event.owner.dispose.bind(event.owner) }) // First own the real acquired resource.
    events.push(event)
  })
  let f: Awaited<ReturnType<typeof lifecycleFixture>> | undefined
  let primary: { readonly cause: unknown } | undefined
  try {
    f = await lifecycleFixture('native-owner-boundary')
    expect(events.map(event => event.kind)).toEqual(['meter', 'search'])
    const meter = events[0]!, search = events[1]!
    expect(meter.owner).toBeInstanceOf(scope.boundary.NativeContextMeter)
    expect(search.owner).toBeInstanceOf(scope.boundary.NativeSearchIndex)
    expect(meter.args[0]).toEqual(defaultArtifactPaths().meter)
    expect(search.args[0]).toEqual(defaultArtifactPaths().search)
    const child: ChildProcessWithoutNullStreams = Reflect.get(meter.owner, 'child')
    const closed = once(child, 'close')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('native-owner-boundary'),
      agentOptions: { provider: 'startup-test', model: 'fixed' } })
    handle.agent.followup(maintenanceInput('Actual constructor boundary and Native measurement.'))
    await handle.agent.whenIdle()
    expect(f.adapter.requests).toHaveLength(1)
    expect((await f.ctx.shutter.readOverview(handle.agent.id)).foregroundHistory).not.toBeNull()
    await f.dispose()
    const exit = await closed
    expect(exit).toEqual([child.exitCode, child.signalCode])
    if (process.platform === 'linux') expect(exit).toEqual([null, 'SIGTERM'])
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
  } catch (cause: unknown) { primary = { cause }; throw cause } finally {
    const results = await Promise.allSettled([f?.dispose(), ...resources.map(resource => resource.dispose())])
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length !== 0) throw new AggregateError(
      [...(primary === undefined ? [] : [primary.cause]), ...errors],
      'Loader Native owners did not actually exit', primary === undefined ? undefined : { cause: primary.cause })
    scope.restore()
    expect(scope.boundary.ContextMeter).toBe(scope.boundary.NativeContextMeter)
    expect(scope.boundary.SearchIndex).toBe(scope.boundary.NativeSearchIndex)
  }
})

it('owns and closes a real acquired Meter when hook installation throws before activation registers it', async () => {
  const A = new Error('Actual instance hook installation failed')
  const resources: { readonly owner: ContextMeter;
    readonly dispose: () => Promise<void>; readonly closed: Promise<unknown[]> }[] = []
  const scope = observeLoaderNativeOwners(event => {
    if (event.kind !== 'meter') throw new Error('This failed acquisition only constructs its real Meter')
    const child: ChildProcessWithoutNullStreams = Reflect.get(event.owner, 'child')
    resources.push({ owner: event.owner, dispose: event.owner.dispose.bind(event.owner), closed: once(child, 'close') })
    throw A // Test-only observer installation fault; production has no injection option.
  })
  try {
    expect(() => new scope.boundary.ContextMeter(defaultArtifactPaths().meter)).toThrow(A)
    expect(resources).toHaveLength(1)
    expect(resources[0]!.owner).toBeInstanceOf(scope.boundary.NativeContextMeter)
  } finally {
    const results = await Promise.allSettled(resources.map(resource => resource.dispose()))
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length !== 0) throw new AggregateError([A, ...errors], 'Observer and actual Native cleanup failed', { cause: A })
    const child: ChildProcessWithoutNullStreams = Reflect.get(resources[0]!.owner, 'child')
    const exit = await resources[0]!.closed
    expect(exit).toEqual([child.exitCode, child.signalCode])
    if (process.platform === 'linux') expect(exit).toEqual([null, 'SIGTERM'])
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
    scope.restore()
    expect(scope.boundary.ContextMeter).toBe(scope.boundary.NativeContextMeter)
    expect(scope.boundary.SearchIndex).toBe(scope.boundary.NativeSearchIndex)
  }
})

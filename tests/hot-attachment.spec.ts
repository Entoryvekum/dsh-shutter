import { fixtureDirectory } from './fixture-directory.js'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { readCommittedView } from './runtime-read-change-fixture.js'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-hmr'
import { lifecyclePrefix } from './lifecycle-fixture.js'
import { nativeLifecycleFixture, toggleShutter as toggle } from './native-lifecycle-fixture.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import type { StoreClosure } from '../src/storage/core/file-resource.js'
import type { UIReadNotice } from '../src/ui/protocol.js'
import { shutterSystemPrompt } from '../src/authored-prompts.js'
import { readBlockTag } from '../src/source/block-tag.js'
import { executeTool, defineContentToolFixture } from './tool-fixture.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text = 'hello') => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const plugin = new URL('../dist/index.js', import.meta.url).href
const management = ['fetch_block', 'search_block']
type Fixture = Awaited<ReturnType<typeof nativeLifecycleFixture>>
const managedTools = (f: Fixture, id: string) => f.ctx.tools.getAll(f.ctx.agents.get(SessionId(id))!).filter(tool => management.includes(tool.name)).map(tool => tool.name).sort()
const fixture = (withShutter = true, options: Parameters<typeof nativeLifecycleFixture>[2] = {}) =>
  nativeLifecycleFixture('hot-attachment', withShutter, { hmr: true, ...options })
const sqlRoot = join(await mkdtemp(join(fixtureDirectory, 'hot-attachment-sql-')), 'shutter')
const sql = new RuntimeSqlWorkerFixture(sqlRoot, ['ui-drain', 'native-drain'])
afterAll(async () => { await sql.close() })
const stores = createRequire(import.meta.url)(fileURLToPath(new URL('./fixtures/session-store-observer.mjs', import.meta.url))) as
  typeof import('./fixtures/session-store-observer.mjs')
const storeBoundary = stores.installSessionStoreObservationBoundary()
afterAll(() => { storeBoundary.close() })

/** Pure lookups on the actual Startup; these never synthesize old records or health. */
function status(f: Fixture, agent: Agent) {
  const lookup: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
  const value: ReturnType<typeof lookup> = Reflect.apply(lookup, f.ctx.shutter, [agent.session])
  return value
}
function readers(f: Fixture, id: string) {
  const lookup: import('../src/runtime/startup.js').ShutterStartup['readRuntime'] = Reflect.get(f.ctx.shutter, 'readRuntime')
  const value: ReturnType<typeof lookup> = Reflect.apply(lookup, f.ctx.shutter, [id])
  if (value === undefined) throw new Error('Actual Session has no published reader')
  return value
}
async function mount(f: Fixture): Promise<void> {
  await f.ctx.hmr.runExclusive(async () => {
    await f.ctx.loader.root.update([...f.ctx.loader.root.data, { id: 'shutter', name: plugin,
      config: { rolloverPrices: f.options.rolloverPrices, ui: f.options.ui } }])
    await f.ctx.loader.await()
  })
  if (f.ctx.get('shutter') === undefined) throw new Error('Test Shutter did not activate')
}
/** One real read result gate. The actual public handle/close and original initialization
 * remain the owners; before/after positions do not invent a source completion. */
function holdRead(f: Fixture, position: 'before-cut' | 'after-cut' = 'after-cut') {
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
  const spy = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args), read = handle.read.bind(handle)
    handle.read = async (...range) => {
      if (position === 'before-cut') { entered.resolve(); await permit.promise }
      const value = await read(...range)
      if (position === 'after-cut') { entered.resolve(); await permit.promise }
      return value
    }
    return handle
  })
  return { entered: entered.promise, release: () => permit.resolve(), spy }
}
describe('Shutter hot installation and replacement', () => {
  it('preserves ordinary history and offers admission to existing empty agents on installation', async () => {
    const f = await fixture(false)
    try {
      const first = await f.ctx.agents.create({ sessionId: SessionId('ordinary'), agentOptions: route })
      first.agent.followup(input()); await first.agent.whenIdle()
      const empty = await f.ctx.agents.create({ sessionId: SessionId('ordinary-empty'), agentOptions: route })
      const histories = await Promise.all([first, empty].map(handle => lifecyclePrefix(f, handle.agent)))
      await mount(f)
      for (const [index, handle] of [first, empty].entries()) {
        expect(f.ctx.agents.get(handle.agent.id) === handle.agent).toBe(true)
        expect(f.ctx.shutter.readAdmissionStatus(handle.agent.session)).toEqual(index === 0
          ? { kind: 'ordinary' } : { kind: 'pending', enabled: true })
        expect(managedTools(f, handle.agent.id)).toEqual([])
        expect(await lifecyclePrefix(f, handle.agent)).toEqual(histories[index])
      }
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      for (const handle of [first, empty]) {
        handle.agent.followup(input('continue')); await handle.agent.whenIdle()
      }
      expect(f.ctx.shutter.readAdmissionStatus(first.agent.session)).toEqual({ kind: 'ordinary' })
      expect(f.ctx.shutter.readAdmissionStatus(empty.agent.session)).toEqual({ kind: 'managed' })
      const fresh = await f.ctx.agents.create({ sessionId: SessionId('after-install'), agentOptions: route })
      expect(f.ctx.shutter.readAdmissionStatus(fresh.agent.session)).toEqual({ kind: 'pending', enabled: true })
      fresh.agent.followup(input()); await fresh.agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(fresh.agent.session)).toEqual({ kind: 'managed' })
      expect(managedTools(f, fresh.agent.id)).toEqual([...management].sort())
    } finally { await f.dispose() }
  })

  it('unloads its actual SQL before an external tool exits and catches up the real tail on public reattachment', async test => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    const observed: { readonly closed: Promise<StoreClosure> }[] = []
    const sessionId = SessionId('hot-external-tool')
    const stopObservation = storeBoundary.observe(({ store, options }) => {
      if (options.guard.paths.sessionId === sessionId) observed.push(store)
    })
    let handle: Awaited<ReturnType<typeof f.ctx.agents.create>> | undefined
    let generation: Promise<void> | undefined, unloading: Promise<void> | undefined
    let toolFinished = false
    try {
      f.ctx.tools.register(defineContentToolFixture({ name: 'external_wait', description: 'real external tool', parameters: {},
        async execute(_args, execution) {
          entered.resolve(); await finish.promise; toolFinished = true
          execution.concludeTurn(); return [{ type: 'text', text: 'actual late external tool result' }]
        },
      }))
      f.adapter.stream = async function* (request): AsyncIterable<StreamChunk> {
        f.adapter.requests.push(request)
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('external-wait'), name: 'external_wait', arguments: '{}' } }
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
      handle = await f.ctx.agents.create({ sessionId, agentOptions: route })
      handle.agent.followup(input('real foreground produces an external tool'))
      generation = handle.agent.whenIdle()
      await waitForExecution(entered.promise, test.signal)
      const before = await readCommittedView(f.ctx, sessionId, () => f.ctx.shutter.readOverview(sessionId),
        view => view.counts.some(count => count.purpose === 'foreground' && count.calls === 1
          && count.openCalls === 0 && count.localIncompleteCalls === 0 && count.providerIncompleteCalls === 0), test.signal)
      expect(before.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      const owner = findStorageOwnerForAgent(handle.agent)
      if (owner === undefined) throw new Error('Actual managed tool call lost its Owner')
      expect(observed).toHaveLength(1)
      unloading = toggle(f, false)
      await waitForExecution(unloading, test.signal)
      expect(await observed[0]!.closed).toEqual({ release: 'released', errors: [] })
      expect(toolFinished).toBe(false)
      expect(f.ctx.get('shutter')).toBeUndefined()
      expect(f.ctx.agents.get(sessionId)).toBe(handle.agent)
      expect(() => handle!.agent.ctx.fiber.assertActive()).not.toThrow()
      const paths = sessionPaths(owner.canonicalRoot, sessionId)
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      finish.resolve(); await generation
      expect(toolFinished).toBe(true)
      const persisted = await lifecyclePrefix(f, handle.agent)
      expect(persisted.some(event => event.type === 'tool/result')).toBe(true)
      expect(persisted.some(event => event.type === 'step/end')).toBe(true)
      await toggle(f, true)
      const after = await f.ctx.shutter.readOverview(sessionId)
      expect(observed).toHaveLength(2)
      expect(after.enrollmentActivityId).toBe(before.enrollmentActivityId)
      expect(after.counts).toEqual(before.counts)
      expect(after.local).toEqual(before.local); expect(after.provider).toEqual(before.provider)
      expect(await lifecyclePrefix(f, handle.agent)).toEqual(persisted)
      expect(f.adapter.requests).toHaveLength(1)
      await handle.dispose()
      expect((await owner.closed).release).toBe('released')
      const successor = await tryAcquireTargetGuard(paths, true)
      expect(successor).toBeDefined(); await successor!.release()
    } finally {
      finish.resolve()
      await Promise.allSettled([generation, unloading])
      await handle?.dispose(); await f.dispose(); stopObservation()
    }
  })

  it('replaces repeatedly without replacing agents, duplicating tools/prompts, or changing raw history', async () => {
    const f = await fixture()
    try {
      const { agent, dispose } = await f.ctx.agents.create({ sessionId: SessionId('managed'), agentOptions: route })
      const scope=agent.ctx
      let closed=false
      scope.effect(()=>()=>{closed=true})
      agent.followup(input()); await agent.whenIdle()
      const history = (await lifecyclePrefix(f, agent))
      for (let pass = 0; pass < 2; pass++) {
        await toggle(f, false)
        expect(()=>scope.fiber.assertActive()).not.toThrow();expect(closed).toBe(false)
        expect(f.ctx.get('shutter')).toBeUndefined()
        expect(f.ctx.agents.get(agent.id) === agent).toBe(true)
        expect(managedTools(f, agent.id)).toEqual([])
        await toggle(f, true)
        expect(agent.ctx).toBe(scope)
        expect(()=>scope.fiber.assertActive()).not.toThrow();expect(closed).toBe(false)
        expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
        expect(managedTools(f, agent.id)).toEqual([...management].sort())
        expect((await lifecyclePrefix(f, agent))).toEqual(history)
      }
      agent.followup(input('after replacement')); await agent.whenIdle()
      const prompt = f.adapter.requests.at(-1)!.messages.filter(message => message.role === 'system').map(message => JSON.stringify(message.content)).join('\n')
      expect(prompt.match(/# dsh-shutter/g)?.length).toBe(1)
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
      await dispose()
      expect(closed).toBe(true);expect(f.ctx.agents.get(agent.id)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('replaces the loaded module namespace while retaining an existing managed agent', async () => {
    const f = await fixture()
    try {
      const { agent, dispose } = await f.ctx.agents.create({ sessionId: SessionId('module-replacement'), agentOptions: route })
      const scope=agent.ctx
      let closed=false
      scope.effect(()=>()=>{closed=true})
      agent.followup(input()); await agent.whenIdle()
      const previous = f.ctx.shutter
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'shutter')!
      const previousModule = entry.moduleNamespace
      await f.ctx.hmr.runExclusive(async () => {
        await entry.update({ disabled: true })
        await entry.update({ name: `${plugin}?replacement-test`, disabled: false })
        await f.ctx.loader.await()
        expect(entry.moduleNamespace === previousModule).toBe(false)
      })
      expect(f.ctx.shutter === previous).toBe(false)
      expect(f.ctx.agents.get(agent.id) === agent).toBe(true)
      expect(agent.ctx).toBe(scope)
      expect(()=>scope.fiber.assertActive()).not.toThrow()
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
      expect(managedTools(f, agent.id)).toEqual([...management].sort())
      agent.followup(input('new module')); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(2)
      await dispose()
      expect(closed).toBe(true);expect(f.ctx.agents.get(agent.id)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('accepts a short completed turn during the replacement gap', async () => {
    const f = await fixture()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('short-gap'), agentOptions: route })
      agent.followup(input()); await agent.whenIdle()
      await toggle(f, false)
      agent.followup(input('while absent')); await agent.whenIdle()
      const history = (await lifecyclePrefix(f, agent))
      await toggle(f, true)
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
      expect((await lifecyclePrefix(f, agent))).toEqual(history)
      agent.followup(input('after')); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(3)
    } finally { await f.dispose() }
  })

  it('fails only the session missing a required tag and never manufactures a repair', async () => {
    const f = await fixture()
    try {
      const damaged = (await f.ctx.agents.create({ sessionId: SessionId('damaged'), agentOptions: route })).agent
      const healthy = (await f.ctx.agents.create({ sessionId: SessionId('healthy'), agentOptions: route })).agent
      for (const agent of [damaged, healthy]) { agent.followup(input()); await agent.whenIdle() }
      await toggle(f, false)
      damaged.followup(input('a long gap message '.repeat(1800))); await damaged.whenIdle()
      // The next request must close the oversized previous span; Shutter is absent.
      damaged.followup(input('cross the missed boundary')); await damaged.whenIdle()
      const history = (await lifecyclePrefix(f, damaged))
      await toggle(f, true)
      await writeFile(join(f.directory, 'missing-seal-attachment.json'), JSON.stringify({ before: history,
        after: await lifecyclePrefix(f, damaged), status: status(f, damaged), ui: f.ctx.shutterUI.snapshot(),
        overview: f.ctx.shutterUI.snapshot().publishedSessionIds.includes(damaged.id) ? await f.ctx.shutter.readOverview(damaged.id) : null }, null, 2))
      expect(status(f, damaged)?.failure?.cause).toBeInstanceOf(Error)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(damaged.id)
      await expect(f.ctx.shutter.readOverview(damaged.id)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      expect((await lifecyclePrefix(f, damaged))).toEqual(history)
      await toggle(f, false); await toggle(f, true)
      expect(status(f, damaged)?.failure?.cause).toBeInstanceOf(Error)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(damaged.id)
      expect(await lifecyclePrefix(f, damaged)).toEqual(history)
      expect((await f.ctx.shutter.readOverview(healthy.id)).maintenance.mode).toBe('normal')
      const before = f.adapter.requests.length, errors: unknown[] = []
      f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      damaged.followup(input('must fail')); await damaged.whenIdle()
      expect(f.adapter.requests).toHaveLength(before)
      expect(errors).toHaveLength(1)
      healthy.followup(input('continues')); await healthy.whenIdle()
      expect(f.adapter.requests).toHaveLength(before + 1)
      const footer = f.ctx.shutterUI.snapshot().footers.find(value => value.owner === damaged.id)!
      expect(footer.state).toBe('disabled')
    } finally { await f.dispose() }
  })

  it('defaults still-empty sessions to enabled after plugin replacement without persisting the previous choice', async () => {
    const f = await fixture()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-gap'), agentOptions: route })
      f.ctx.shutter.setAdmissionEnabled(agent.session, false)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: false })
      await toggle(f, false); await toggle(f, true)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: true })
      expect(f.ctx.shutterUI.snapshot().admissions).toEqual([{ owner: agent.id, enabled: true }])
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      agent.followup(input()); await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
    } finally { await f.dispose() }
  })

  it.each(['before-cut', 'after-cut'])('admits first input queued %s during attachment of an empty agent', async arrival => {
    const f = await fixture(false)
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let mounting: Promise<void> | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId(`empty-${arrival}`), agentOptions: route })
      const gate = holdRead(f, arrival as 'before-cut' | 'after-cut')
      void gate.entered.then(entered.resolve); void release.promise.then(gate.release)
      mounting = mount(f)
      await entered.promise
      agent.followup(input('first input during attachment'))
      expect(f.adapter.requests).toEqual([])
      release.resolve(); await mounting; await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
      const messages = (await lifecyclePrefix(f, agent)).filter(event => event.type === 'user/message')
      expect(messages.map(event => event.data.source.kind)).toEqual(['shutter-block-start', 'user'])
      expect(managedTools(f, agent.id)).toEqual([...management].sort())
    } finally { release.resolve(); await mounting; await f.dispose() }
  })

  it('reports a busy attachment explicitly while restoring other idle agents', async () => {
    const f = await fixture(), release = Promise.withResolvers<void>()
    let maintenance: Promise<void> | undefined
    const failures: unknown[] = []
    let stop: (() => void) | undefined
    try {
      const busy = (await f.ctx.agents.create({ sessionId: SessionId('busy-attachment'), agentOptions: route })).agent
      const idle = (await f.ctx.agents.create({ sessionId: SessionId('idle-attachment'), agentOptions: route })).agent
      for (const agent of [busy, idle]) { agent.followup(input()); await agent.whenIdle() }
      await toggle(f, false)
      maintenance = busy.runMaintenance(() => release.promise)
      stop = f.ctx.on('shutter/maintenance-state-changed', session => {
        if (session === busy.session && status(f, busy)?.failure !== null)
          failures.push(status(f, busy)?.failure?.cause)
      })
      await toggle(f, true)
      expect(status(f, busy)?.failure?.cause).toMatchObject({ message: expect.stringContaining('already has active work') })
      expect(failures).toEqual([status(f, busy)?.failure?.cause])
      stop(); stop = undefined
      expect((await f.ctx.shutter.readOverview(idle.id)).maintenance.mode).toBe('normal')
      release.resolve(); await maintenance
      idle.followup(input('continues')); await idle.whenIdle()
      expect(f.adapter.requests).toHaveLength(3)
      // A later replacement can acquire the now-idle agent; no history was repaired.
      await toggle(f, false); await toggle(f, true)
      expect((await f.ctx.shutter.readOverview(busy.id)).maintenance.mode).toBe('normal')
    } finally { stop?.(); release.resolve(); await maintenance; await f.dispose() }
  })

  it('isolates an empty-agent public read failure without injecting into that failed occurrence', async () => {
    const f = await fixture(false)
    try {
      const ordinary = (await f.ctx.agents.create({ sessionId: SessionId('ordinary-beside-failure'), agentOptions: route })).agent
      ordinary.followup(input()); await ordinary.whenIdle()
      const empty = (await f.ctx.agents.create({ sessionId: SessionId('empty-attachment-failure'), agentOptions: route })).agent
      const cause = new Error('Actual empty attachment public read failed'), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation((...args) => args[0] === empty.id ? Promise.reject(cause) : open(...args))
      await mount(f); vi.restoreAllMocks()
      expect(status(f, empty)?.failure?.cause).toBe(cause)
      expect(() => f.ctx.shutterUI.setEnabled(empty.id, false)).toThrow('Only an empty pending occurrence')
      expect(f.ctx.shutterUI.snapshot().admissions).toEqual([])
      expect(f.ctx.shutterUI.snapshot().footers.find(value => value.owner === empty.id)).toMatchObject({ state: 'disabled', statistics: null, message: cause.message })
      const calls = f.adapter.requests.length
      empty.followup(input()); await empty.whenIdle()
      expect(f.adapter.requests).toHaveLength(calls); expect(managedTools(f, empty.id)).toEqual([])
      expect((await lifecyclePrefix(f, empty)).some(event => event.type === 'user/message')).toBe(false)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      ordinary.followup(input('ordinary continues')); await ordinary.whenIdle()
      expect(f.adapter.requests).toHaveLength(calls + 1)
      expect(f.ctx.shutter.readAdmissionStatus(ordinary.session)).toEqual({ kind: 'ordinary' })
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('queues input appended during recovery and releases it only after service publication', async (test) => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('queued-attach'), agentOptions: route })
      agent.followup(input()); await agent.whenIdle()
      await toggle(f, false)
      const gate = holdRead(f)
      void gate.entered.then(entered.resolve); void release.promise.then(gate.release)
      const mounting = toggle(f, true)
      await entered.promise
      agent.followup(input('queued during attachment'))
      expect(f.adapter.requests).toHaveLength(1)
      let published = false
      const stream = f.adapter.stream.bind(f.adapter)
      vi.spyOn(f.adapter, 'stream').mockImplementation(options => {
        published = f.ctx.shutterUI.snapshot().publishedSessionIds.includes(agent.id)
        return stream(options)
      })
      release.resolve(); await mounting; await agent.whenIdle()
      expect(published).toBe(true)
      expect(f.adapter.requests).toHaveLength(2)
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
      expect((await readCommittedView(f.ctx, agent.id, () => f.ctx.shutter.readOverview(agent.id),
        view => Number(view.acceptedRawEnd) === Number(agent.session.seq), test.signal)).acceptedRawEnd).toBe(agent.session.seq)
    } finally { release.resolve(); await f.dispose() }
  })

  it('fails durable enrollment followed by an untagged first input during the gap', async test => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let stop: (() => void) | undefined, closing: Promise<void> | undefined
    const cleanup = () => closing ??= (async () => {
      const actual = f.dispose()
      permit.resolve()
      await actual
      stop?.()
    })()
    test.onTestFinished(cleanup)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('missing-first'), agentOptions: route })
      stop = f.ctx.on('agent/pre-step', async (event, next) => {
        const decision = await next()
        if (event.agent === agent && decision.kind !== 'reject') {
          expect(decision.messages.some(message => readBlockTag(message)?.kind === 'shutter-block-start')).toBe(true)
          entered.resolve(); await permit.promise
        }
        return decision // The SDK receives its actual unmodified pre-step result.
      }, { prepend: true })
      agent.followup(input('canceled before returned first start is appended'))
      await Promise.race([entered.promise, agent.whenIdle().then(() => {
        throw new Error('The actual pre-step exited without returning its tagged first-input result')
      })])
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).toContain(agent.id)
      agent.cancel({ kind: 'user' }); permit.resolve(); await agent.whenIdle(); stop(); stop = undefined
      expect(f.adapter.requests).toEqual([])
      expect((await lifecyclePrefix(f, agent)).some(event => event.type === 'user/message')).toBe(false)
      await toggle(f, false)
      agent.followup(input('untagged first input')); await agent.whenIdle()
      const history = await lifecyclePrefix(f, agent)
      await toggle(f, true)
      await writeFile(join(f.directory, 'missing-first-attachment.json'), JSON.stringify({ before: history,
        after: await lifecyclePrefix(f, agent), status: status(f, agent), ui: f.ctx.shutterUI.snapshot(),
        overview: f.ctx.shutterUI.snapshot().publishedSessionIds.includes(agent.id) ? await f.ctx.shutter.readOverview(agent.id) : null }, null, 2))
      expect(status(f, agent)?.failure?.cause).toBeInstanceOf(Error)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
      expect(await lifecyclePrefix(f, agent)).toEqual(history)
      await toggle(f, false); await toggle(f, true)
      expect(status(f, agent)?.failure?.cause).toBeInstanceOf(Error)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
      expect(await lifecyclePrefix(f, agent)).toEqual(history)
    } finally { await cleanup() }
  })

  it('recovers after a replacement fails to activate, with no agent or registration left behind', async () => {
    const f = await fixture()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('failed-update'), agentOptions: route })
      agent.followup(input()); await agent.whenIdle()
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'shutter')!
      const previous = structuredClone(entry.options.config) as unknown
      await toggle(f, false)
      await f.ctx.hmr.runExclusive(async () => {
        await entry.update({ disabled: false, config: { rolloverPrices: {} } })
        await f.ctx.loader.await()
      })
      expect(f.ctx.get('shutter')).toBeUndefined()
      expect(managedTools(f, agent.id)).toEqual([])
      await f.ctx.hmr.runExclusive(async () => {
        await entry.update({ config: previous })
        await f.ctx.loader.await()
      })
      expect(f.ctx.agents.get(agent.id) === agent).toBe(true)
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
      expect(managedTools(f, agent.id)).toEqual([...management].sort())
      agent.followup(input('after rollback')); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(2)
    } finally { await f.dispose() }
  })

  it('ends the old UI subscription and drains its issued SQL read before closing the store', async test => {
    const f = await fixture(true, { storageRoot: sqlRoot })
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), cancellation = new AbortController()
    let stream: AsyncGenerator<UIReadNotice, void, unknown> | undefined, reading: Promise<unknown> | undefined, closing: Promise<void> | undefined
    let held: unknown, requestId: number | undefined, target: Worker | undefined
    let stop: (() => void) | undefined, cleanupActual: Promise<void> | undefined
    const cleanup = () => cleanupActual ??= (async () => {
      const actual = f.dispose()
      permit.resolve(); cancellation.abort()
      await stream?.return(); await reading; await closing; await actual
      stop?.()
    })()
    test.onTestFinished(cleanup)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('ui-drain'), agentOptions: route })
      agent.followup(input()); await agent.whenIdle()
      const old = readers(f, agent.id), owner = findStorageOwnerForAgent(agent)
      if (owner === undefined) throw new Error('Actual published reader lost its Owner')
      stream = f.ctx.shutterUI.watchSession(agent.id, { rawRange: null }, cancellation.signal)
      expect((await stream.next()).value).toEqual({ kind: 'ready' })
      const next = (async () => {
        // Already committed step/end may invalidate this subscription before withdrawal.
        // Consume those real hints, then observe its exact terminal instead of assuming no hint.
        try { for await (const _notice of stream!) { /* no page/body cache */ } }
        catch (cause: unknown) { return cause }
        throw new Error('Old UI subscription ended without a cancellation/source terminal')
      })()
      stop = sql.watch({
        beforeSend(command, worker) {
          if (command.kind === 'read-overview' && requestId === undefined) {
            requestId = command.id; target = worker
          }
        },
        beforeMessage(response, worker) {
          if (worker === target && requestId !== undefined && 'id' in response && response.id === requestId) {
            if (held !== undefined) throw new Error('The addressed UI read produced more than one original reply')
            held = response; entered.resolve(); return permit.promise
          }
        }
      })
      reading = f.ctx.shutterUI.readOverview(agent.id).then(value => ({ value }), (cause: unknown) => ({ cause })); await entered.promise
      let done = false; closing = toggle(f, false).then(() => { done = true })
      expect(await next).toMatchObject({ message: expect.stringMatching(/Shutter UI is disposed|Published Session readers were withdrawn or replaced/) })
      await setImmediate()
      const draining = owner.bindingDrain
      if (draining === undefined) throw new Error('Actual withdrawal did not begin its original Binding drain')
      expect(done).toBe(false); expect(held).toBeDefined()
      // Return the actual reply unchanged; this gate never claims SQL worker exit.
      expect(target).toBeDefined()
      permit.resolve()
      expect(await reading).toMatchObject({ cause: expect.objectContaining({ message: 'Shutter UI is disposed' }) })
      await closing; expect((await draining).release).toBe('released')
      expect(target!.threadId).toBe(-1)
      stop(); stop = undefined
      await expect(Promise.resolve().then(() => old.readOverview())).rejects.toThrow()
      await toggle(f, true); expect(readers(f, agent.id)).not.toBe(old)
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
    } finally { await cleanup() }
  })

  it('does not reuse a retired Session identity before its issued initialization read actually closes', async () => {
    const f = await fixture()
    let gate: ReturnType<typeof holdRead> | undefined, retiring: Promise<void> | undefined
    let reopening: ReturnType<Fixture['ctx']['agents']['resume']> | undefined
    try {
      const id = SessionId('retired-enrollment'), old = await f.ctx.agents.create({ sessionId: id, agentOptions: route })
      gate = holdRead(f); old.agent.followup(input()); await gate.entered
      retiring = old.dispose()
      // The real SDK rejects a second writer while old.dispose still owns this handle.
      // It does not promise to queue resume behind an unfinished public read.
      await expect(f.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })).rejects.toMatchObject({ name: 'SessionAlreadyOwnedError' })
      expect(f.adapter.requests).toEqual([])
      gate.release(); await retiring
      reopening = f.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
      const fresh = await reopening
      expect(fresh.agent.session).not.toBe(old.agent.session)
      // This cancellation precedes the real enrollment writer. The durable inbox is now
      // historical input, so the new occurrence stays ordinary instead of retroactive enrollment.
      expect(f.ctx.shutter.readAdmissionStatus(fresh.agent.session)).toEqual({ kind: 'ordinary' })
      expect((await lifecyclePrefix(f, fresh.agent)).some(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length !== 0)).toBe(true)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      expect(managedTools(f, fresh.agent.id)).toEqual([])
      fresh.agent.followup(input()); await fresh.agent.whenIdle(); expect(f.adapter.requests).toHaveLength(1)
    } finally { gate?.release(); await retiring; await reopening; vi.restoreAllMocks(); await f.dispose() }
  })

  it('still releases registrations and Native resources after a proved-released store reports a cleanup diagnostic', async () => {
    const f = await fixture()
    const resources: { readonly close: () => Promise<StoreClosure>; readonly closed: Promise<StoreClosure> }[] = []
    const kinds: ('initialize' | 'open')[] = []
    const cause = new Error('Reported post-close diagnostic')
    let diagnostic: ReturnType<typeof vi.spyOn> | undefined, draining: Promise<StoreClosure> | undefined
    let primary: { readonly cause: unknown } | undefined
    const stop = storeBoundary.observe(({ store, options, kind }) => {
      if (store.paths.canonicalRoot !== f.storageRoot || store.paths.sessionId !== 'close-diagnostic') return
      resources.push({ close: store.close.bind(store), closed: store.closed }) // Own the real acquisition first.
      expect(options.guard.paths).toEqual(store.paths)
      kinds.push(kind)
      if (resources.length === 1) {
        const close = resources[0]!.close
        diagnostic = vi.spyOn(store, 'close').mockImplementation(async () => {
          const outcome = await close()
          expect(outcome.release).toBe('released')
          return { release: outcome.release, errors: [...outcome.errors, cause] }
        })
      }
    })
    let stopWithdrawal: (() => void) | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('close-diagnostic'), agentOptions: route })
      agent.followup(input()); await agent.whenIdle()
      expect(kinds).toEqual(['initialize'])
      const meters = f.nativeOwners.filter(event => event.kind === 'meter')
      expect(meters).toHaveLength(1)
      const closed = vi.spyOn(meters[0]!.owner, 'dispose'), owner = findStorageOwnerForAgent(agent)
      if (owner === undefined) throw new Error('Actual diagnostic target has no Owner')
      stopWithdrawal = f.ctx.on('shutter/runtime-read-change', notice => {
        if (notice.kind === 'withdrawn' && notice.sessionId === agent.id) draining = owner.bindingDrain
      })
      await toggle(f, false)
      expect(closed).toHaveBeenCalledTimes(1); expect(managedTools(f, agent.id)).toEqual([])
      if (draining === undefined) throw new Error('Actual withdrawal did not expose its existing Binding drain')
      const outcome = await draining
      expect(outcome.release).toBe('released'); expect(outcome.errors).toContain(cause)
      expect(await resources[0]!.closed).toEqual({ release: 'released', errors: [] })
      await toggle(f, true)
      agent.followup(input('after released diagnostic')); await agent.whenIdle()
      expect(kinds).toEqual(['initialize', 'open'])
      expect(f.adapter.requests).toHaveLength(2); expect(status(f, agent)?.failure).toBeNull()
    } catch (cause: unknown) { primary = { cause }; throw cause } finally {
      const errors: unknown[] = []
      try {
        const host = await Promise.allSettled([f.dispose()])
        const closed = await Promise.allSettled(resources.map(resource => {
          try { return resource.close() } catch (cause: unknown) { return Promise.reject(cause) }
        }))
        const proofs = await Promise.allSettled(resources.map(resource => resource.closed))
        errors.push(...host.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
        for (const result of [...closed, ...proofs]) {
          if (result.status === 'rejected') errors.push(result.reason)
          else {
            errors.push(...result.value.errors)
            if (result.value.release !== 'released') errors.push(new Error('Observed Store acquisition remains unproven'))
          }
        }
      } finally {
        // Returning an observation never claims release or drops the original fault owner.
        for (const restore of [() => stopWithdrawal?.(), stop, () => diagnostic?.mockRestore(), () => vi.restoreAllMocks()]) {
          try { restore() } catch (cause: unknown) { errors.push(cause) }
        }
      }
      if (errors.length !== 0) throw new AggregateError(
        [...(primary === undefined ? [] : [primary.cause]), ...errors], 'Actual diagnostic Store resources did not exit',
        primary === undefined ? undefined : { cause: primary.cause })
    }
  })

  it('keeps the meter/store and guard until an actually sent Native operation exits during unload', async () => {
    const f = await fixture(true, { storageRoot: sqlRoot })
    const entered = Promise.withResolvers<void>(), withdrawn = Promise.withResolvers<void>()
    const meterOwners = f.nativeOwners.filter(event => event.kind === 'meter')
    expect(meterOwners).toHaveLength(1)
    const meter = meterOwners[0]!.owner, child: ChildProcessWithoutNullStreams = Reflect.get(meter, 'child')
    let deliver: (() => void) | undefined, closing: Promise<void> | undefined, holding = true
    let primary: { readonly cause: unknown } | undefined, storeClose: ReturnType<typeof vi.spyOn> | undefined
    const storeResources: { readonly close: () => Promise<StoreClosure>; readonly closed: Promise<StoreClosure> }[] = []
    const stopStore = storeBoundary.observe(({ store, options, kind }) => {
      if (store.paths.canonicalRoot !== sqlRoot || store.paths.sessionId !== 'native-drain') return
      storeResources.push({ close: store.close.bind(store), closed: store.closed })
      expect(kind).toBe('initialize'); expect(options.guard.paths).toEqual(store.paths)
      if (storeResources.length !== 1) throw new Error('Native-drain acquired more than one actual writer')
      storeClose = vi.spyOn(store, 'close')
    })
    const workers = new Set<Worker>()
    let closes = 0
    const stop = sql.watch({ beforeSend(command, worker) {
      workers.add(worker)
      if (command.kind === 'close') closes++
    } })
    const stdout = child.stdout, emit = stdout.emit, chunks: unknown[][] = []
    vi.spyOn(stdout, 'emit').mockImplementation(function (this: typeof stdout, name: string | symbol, ...values: unknown[]) {
      if (name === 'data' && holding) { chunks.push(values); entered.resolve(); return true }
      return Reflect.apply(emit, this, [name, ...values])
    })
    // Preserve arbitrary stdout fragmentation and ordering until the exact Native reply is delivered.
    deliver = () => { holding = false; for (const values of chunks.splice(0)) Reflect.apply(emit, stdout, ['data', ...values]) }
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('native-drain'), agentOptions: route })
      f.ctx.on('shutter/runtime-read-change', change => { if (change.kind === 'withdrawn' && change.sessionId === agent.id) withdrawn.resolve() })
      agent.followup(input()); await entered.promise
      const owner = findStorageOwnerForAgent(agent), root = await readStorageRoot(f.storageRoot)
      if (owner === undefined || root === undefined) throw new Error('Native operation lost its Owner/root')
      expect(storeResources).toHaveLength(1); expect(storeClose).toBeDefined()
      const meterClose = vi.spyOn(meter, 'dispose')
      const childClose = Promise.withResolvers<void>(); child.once('close', () => childClose.resolve())
      let done = false; closing = toggle(f, false).then(() => { done = true })
      await withdrawn.promise; await setImmediate()
      const drain = owner.bindingDrain
      if (drain === undefined) throw new Error('Withdrawal did not begin its actual Binding drain')
      expect(done).toBe(false); expect(storeClose!).not.toHaveBeenCalled()
      expect(closes).toBe(0); expect(meterClose).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(sessionPaths(root, agent.id), true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      deliver!(); await closing; await agent.whenIdle(); await childClose.promise
      expect((await drain).release).toBe('released'); expect(meterClose).toHaveBeenCalledTimes(1)
      expect(storeClose!).toHaveBeenCalledTimes(1)
      expect(closes).toBe(1); expect(workers.size).toBe(1)
      expect(child.stdout.destroyed).toBe(true); expect(child.stderr.destroyed).toBe(true)
      expect(managedTools(f, agent.id)).toEqual([])
    } catch (cause: unknown) { primary = { cause }; throw cause } finally {
      const disposal = f.dispose()
      deliver?.()
      const errors: unknown[] = []
      try {
        const host = await Promise.allSettled([closing, disposal])
        const stores = await Promise.allSettled(storeResources.map(resource => {
          try { return resource.close() } catch (cause: unknown) { return Promise.reject(cause) }
        }))
        const proofs = await Promise.allSettled(storeResources.map(resource => resource.closed))
        errors.push(...host.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
        for (const result of [...stores, ...proofs]) {
          if (result.status === 'rejected') errors.push(result.reason)
          else {
            errors.push(...result.value.errors)
            if (result.value.release !== 'released') errors.push(new Error('Native-drain Store remains unproven'))
          }
        }
      } finally {
        for (const restore of [stopStore, stop, () => vi.restoreAllMocks()]) {
          try { restore() } catch (cause: unknown) { errors.push(cause) }
        }
      }
      if (errors.length !== 0) throw new AggregateError(
        [...(primary === undefined ? [] : [primary.cause]), ...errors], 'Actual Native-drain resources did not exit',
        primary === undefined ? undefined : { cause: primary.cause })
    }
  })

  it('cancels and drains issued retrieval before returning its corpus and releasing the search process', async () => {
    const f = await fixture()
    const searchOwners = f.nativeOwners.filter(event => event.kind === 'search')
    expect(searchOwners).toHaveLength(1)
    const search = searchOwners[0]!.owner
    const originalStart = Object.getOwnPropertyDescriptor(search, 'start')
    const entered = Promise.withResolvers<void>(), withdrawn = Promise.withResolvers<void>()
    let child: ChildProcessWithoutNullStreams | undefined, deliver: (() => void) | undefined, closing: Promise<void> | undefined
    let result: ReturnType<typeof executeTool> | undefined, holding = true
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('search-drain'), agentOptions: route })
      agent.followup(input()); await agent.whenIdle()
      const searchClose = vi.spyOn(search, 'dispose'), start: () => void = Reflect.get(search, 'start')
      Object.defineProperty(search, 'start', { configurable: true, writable: true, value: function (this: typeof search) {
        Reflect.apply(start, this, []); child = Reflect.get(this, 'child')
        const stdout = child!.stdout, emit = stdout.emit, chunks: unknown[][] = []
        vi.spyOn(stdout, 'emit').mockImplementation(function (this: typeof stdout, name: string | symbol, ...values: unknown[]) {
          if (name === 'data' && holding) { chunks.push(values); entered.resolve(); return true }
          return Reflect.apply(emit, this, [name, ...values])
        })
        deliver = () => { holding = false; for (const values of chunks.splice(0)) Reflect.apply(emit, stdout, ['data', ...values]) }
      } })
      f.ctx.on('shutter/runtime-read-change', change => { if (change.kind === 'withdrawn' && change.sessionId === agent.id) withdrawn.resolve() })
      result = executeTool(f.ctx, { agent, name: 'search_block', arguments: { query: 'evidence' }, signal: new AbortController().signal })
      await entered.promise
      if (child === undefined) throw new Error('Real retrieval did not start its Native process')
      const exited = Promise.withResolvers<void>(); child.once('close', () => exited.resolve())
      let done = false; closing = toggle(f, false).then(() => { done = true })
      await withdrawn.promise; await setImmediate()
      expect(done).toBe(false); expect(searchClose).not.toHaveBeenCalled()
      deliver!(); expect((await result).isError).toBe(true); await closing; await exited.promise
      expect(searchClose).toHaveBeenCalledTimes(1); expect(child.stdout.destroyed).toBe(true); expect(child.stderr.destroyed).toBe(true)
      expect(managedTools(f, agent.id)).toEqual([])
      await writeFile(join(f.directory, 'search-close.json'), JSON.stringify({ exitCode: child.exitCode, signalCode: child.signalCode, requests: f.adapter.requests.length }, null, 2))
    } finally {
      const disposal = f.dispose()
      deliver?.(); await result; await closing; await disposal
      if (originalStart === undefined) Reflect.deleteProperty(search, 'start')
      else Object.defineProperty(search, 'start', originalStart)
      vi.restoreAllMocks()
    }
  })
})

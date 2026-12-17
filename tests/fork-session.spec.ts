import { fixtureDirectory } from './fixture-directory.js'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { appendFileSync, createWriteStream } from 'node:fs'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { readBlockTag } from '../src/source/block-tag.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { maintenanceKind } from './maintenance-context.js'
import { ownConstructionChild } from './storage/fixtures/construction-process-ownership.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { forkSessionFixture as fixture, forkRoute, forkInput } from './fork-session-fixture.js'

/** Every d/m/a and receipt below is produced by the actual Runtime/Runner/Driver.
 * The only application interruption is public Agent.cancel after the first SQL receipt. */
describe('public fork consumers over real SQL inheritance and SDK ownership', () => {
  it.each(['start', 'body', 'end'] as const)('continues the selected inclusive %s message and resumes without importing the parent future', async point => {
    const f = await fixture(`inclusive-${point}`)
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, closed = false
    try {
      await f.seed(2)
      const parentBlocks = await f.blocks(), first = parentBlocks[0]!, source = await f.prefix()
      const cut = point === 'start' ? first.startTagSeq! : point === 'end' ? first.endTagSeq!
        : source.find(event => event.seq > first.startTagSeq! && event.type === 'user/message' && event.data.source.kind === 'user')!.seq
      const selected = source[cut]!
      expect(deriveEventMessage(selected)).not.toBeNull()
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut,
        { sessionId: SessionId(`inclusive-${point}-child`), agentOptions: forkRoute })
      const original = source.slice(0, cut + 1), inherited = await f.prefix(child)
      expect(JSON.stringify(inherited.slice(0, cut + 1))).toBe(JSON.stringify(original))
      expect((await f.blocks(child)).filter(block => block.sealActivityId !== null)).toHaveLength(point === 'end' ? 1 : 0)
      const tags = inherited.flatMap(event => {
        const message = deriveEventMessage(event), tag = message === null ? undefined : readBlockTag(message)
        return tag === undefined ? [] : [[tag.kind, tag.number]]
      })
      expect(tags).toEqual(point === 'end' ? [['shutter-block-start', 1], ['shutter-block-end', 1], ['shutter-block-start', 2]] : [['shutter-block-start', 1]])
      expect(JSON.stringify(child.session.deriveMessages())).not.toContain('UNIQUE FORK ORIGINAL BLOCK 2')
      const before = await f.blocks(child)
      await f.dispose(); closed = true
      restored = await fixture(`inclusive-${point}-cold`, { root: f.root, sessionId: child.id, resume: true })
      expect(await restored.blocks()).toEqual(before)
      expect(restored.ctx.agents.get(f.agent.id)).toBeUndefined()
      expect(restored.adapter.maintenanceRequests).toEqual([])
      await restored.generate('only this child subsequent source '.repeat(1500))
      await restored.generate('seal the child original work at its next genuine request')
      // A body cut already contains >4000 original tokens, so its first genuine request
      // seals block 1 before appending the new large child input into block 2.
      expect((await restored.blocks()).filter(block => block.sealActivityId !== null).map(block => block.blockNumber)).toEqual(point === 'start' ? [1] : [1, 2])
      expect(JSON.stringify((await restored.prefix()).slice(0, cut + 1))).toBe(JSON.stringify(original))
      expect(parentBlocks.filter(block => block.sealActivityId !== null)).toHaveLength(2)
    } finally { await restored?.dispose(); if (!closed) await f.dispose() }
  })

  it('inherits a partially applied authorization and completes only the missing child replacement', async () => {
    const f = await fixture('partial-application')
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, closed = false
    let stop: (() => void) | undefined
    try {
      await f.seed(2)
      expect((await f.blocks()).filter(block => block.sealActivityId !== null)).toHaveLength(2)
      let canceled = false
      stop = f.ctx.on('shutter/runtime-read-change', notice => {
        if (!canceled && notice.kind === 'committed' && notice.sessionId === f.agent.id && notice.change.kind === 'replacement-receipt') {
          canceled = true
          f.agent.cancel({ kind: 'user' })
        }
      })
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('apply the actual forced decision until its first committed receipt')
      expect(canceled).toBe(true)
      expect(f.replacements()).toHaveLength(1)
      const first = f.replacements()[0]!, original = readShutterReplacement(first)!
      const parent = await f.database()
      let originalBefore: unknown[], authorizations: unknown[], originalDecisions: unknown[]
      try {
        originalBefore = parent.prepare('SELECT activityId,beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions ORDER BY activityId').all()
        authorizations = parent.prepare('SELECT * FROM authorized_applications ORDER BY decisionActivityId,blockNumber').all()
        originalDecisions = parent.prepare('SELECT * FROM decisions ORDER BY activityId').all()
        const order = parent.prepare('SELECT activityId AS d,beforeMeasurementActivityId AS m,beforeAdoptionActivityId AS a FROM decisions').get()!
        expect(Number(order.d)).toBeLessThan(Number(order.m)); expect(Number(order.m)).toBeLessThan(Number(order.a))
        expect(authorizations).toHaveLength(2)
        expect(parent.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(1)
      } finally { parent.close() }
      const prefix = (await f.prefix()).slice(0, first.seq + 1), sourceBlocks = await f.blocks()
      const calls = f.adapter.maintenanceRequests.length
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, first.seq,
        { sessionId: SessionId('partial-application-child'), agentOptions: forkRoute })
      expect((await f.prefix(child)).filter(event=>readShutterReplacement(event)!==undefined)).toHaveLength(1)
      const inheritedBlocks = (await f.blocks(child)).filter(block => block.sealActivityId !== null)
      const sourceSamples = sourceBlocks.filter(block => block.sealActivityId !== null).map(block => block.sample)
      expect(sourceSamples).toHaveLength(2)
      expect(sourceSamples.every(sample => sample !== null)).toBe(true)
      expect(inheritedBlocks.map(block => block.representation)).toEqual(['reduced','raw'])
      expect(inheritedBlocks.every(block => block.volumeMeasurementActivityId === null)).toBe(true)
      expect(inheritedBlocks.map(block => block.sample)).toEqual(sourceSamples)
      await f.applyPendingAtRequest(child)
      const childEvents = await f.prefix(child)
      expect(childEvents.slice(0, prefix.length)).toEqual(prefix)
      const carriers = childEvents.flatMap(event => {
        const decoded = readShutterReplacement(event)
        return decoded === undefined ? [] : [decoded.marker]
      })
      expect(carriers.map(marker => marker.ownerSessionId)).toEqual([f.agent.id, child.id])
      expect(carriers.map(marker => marker.decisionKey)).toEqual([original.marker.decisionKey, original.marker.decisionKey])
      expect((await f.blocks(child)).filter(block => block.sealActivityId !== null).map(block => block.representation)).toEqual(['reduced', 'reduced'])
      const database = await f.database(child)
      try {
        expect(database.prepare('SELECT activityId,beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions ORDER BY activityId').all()).toEqual(originalBefore)
        expect(database.prepare('SELECT * FROM authorized_applications ORDER BY decisionActivityId,blockNumber').all()).toEqual(authorizations)
        expect(database.prepare('SELECT * FROM decisions ORDER BY activityId').all()).toEqual(originalDecisions)
        expect(database.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(2)
      } finally { database.close() }
      expect(f.adapter.maintenanceRequests).toHaveLength(calls)
      expect(f.replacements()).toHaveLength(1)
      const completedChild = await f.blocks(child)
      await f.generate('complete the parent permanent pending independently')
      expect(f.replacements()).toHaveLength(2)
      expect(await f.blocks(child)).toEqual(completedChild)
      expect(sourceBlocks.filter(block => block.sealActivityId !== null).map(block => block.representation)).toEqual(['reduced', 'raw'])
      await writeFile(join(f.directory, 'partial-application-proof.json'), JSON.stringify({ originalBefore, authorizations,
        originalDecisions, sourceBlocks, completedChild, carriers, calls, childEvents }, null, 2))
      const counts = (await f.ctx.shutter.readOverview(child.id)).counts
      await f.dispose(); closed = true
      restored = await fixture('partial-application-restored', { root: f.root, sessionId: child.id, resume: true })
      expect(restored.ctx.agents.get(f.agent.id)).toBeUndefined()
      expect(await restored.blocks()).toEqual(completedChild)
      expect((await restored.ctx.shutter.readOverview(child.id)).counts).toEqual(counts)
      expect(restored.adapter.maintenanceRequests).toEqual([])
      expect((await restored.prefix()).filter(event => readShutterReplacement(event) !== undefined)).toHaveLength(2)
    } finally { stop?.(); await restored?.dispose(); if (!closed) await f.dispose() }
  })

  it('resumes the interrupted child checkpoint with its original adopted before and exactly the missing receipt', async () => {
    const f = await fixture('interrupted-application'), target = SessionId('interrupted-application-child')
    const A = new Error('Actual child replacement checkpoint completed before its injected failure')
    let stop: (() => void) | undefined, fault: ReturnType<typeof vi.spyOn> | undefined
    try {
      await f.seed(2)
      let parentStopped = false, childReplacement = false
      stop = f.ctx.on('shutter/runtime-read-change', notice => {
        if (!parentStopped && notice.kind === 'committed' && notice.sessionId === f.agent.id && notice.change.kind === 'replacement-receipt') {
          parentStopped = true; f.agent.cancel({ kind: 'user' })
        }
      })
      const observe = f.ctx.on('session/event', (session, event) => {
        if (session.id === target && readShutterReplacement(event) !== undefined) childReplacement = true
      })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('stop after the original first receipt')
      const first = f.replacements()[0]!
      expect(f.replacements()).toHaveLength(1)
      const failedScope=f.scope()
      const incomplete=await f.ctx.shutter.forkAgent(failedScope.ctx,f.agent.id,first.seq,{sessionId:target,agentOptions:forkRoute})
      expect((await f.prefix(incomplete)).filter(event=>readShutterReplacement(event)!==undefined)).toHaveLength(1)
      childReplacement=false
      const flush = f.ctx.sessions.flush.bind(f.ctx.sessions)
      let injected = false
      fault = vi.spyOn(f.ctx.sessions, 'flush').mockImplementation(async session => {
        const result = await flush(session)
        if (!injected && session.id === target && childReplacement) { injected = true; throw A }
        return result
      })
      try {
        // Construction preserves pending. Only this genuine active request may issue
        // the missing replacement and encounter the post-checkpoint failure.
        await expect(f.generate('Issue the remaining replacement at the actual child request',incomplete))
          .rejects.toMatchObject({code:'SESSION_SOURCE_NOT_READY'})
        const startup=f.ctx.get('shutter')
        if(startup===null||typeof startup!=='object'||!('readExecutionStatus' in startup)||typeof startup.readExecutionStatus!=='function')
          throw new Error('Actual failed request lost its execution observation')
        expect(startup.readExecutionStatus(incomplete.session)?.failure?.cause).toBe(A)
        await failedScope.dispose()
      } finally { fault.mockRestore(); fault = undefined; observe() }
      expect(injected).toBe(true); expect(f.ctx.agents.get(target)).toBeUndefined()
      const failed = await f.database(target)
      let before: unknown[], decisions: unknown[]
      try {
        before = failed.prepare('SELECT activityId,beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions ORDER BY activityId').all()
        decisions = failed.prepare('SELECT * FROM decisions ORDER BY activityId').all()
        expect(before).toHaveLength(1)
        expect(failed.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(1)
        expect(failed.prepare('SELECT * FROM authorized_applications').all()).toHaveLength(2)
      } finally { failed.close() }
      const calls = f.adapter.maintenanceRequests.length
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, first.seq, { sessionId: target, agentOptions: forkRoute })
      const received = await f.prefix(child)
      expect(received.flatMap(event => {
        const decoded = readShutterReplacement(event)
        return decoded === undefined ? [] : [decoded.marker.ownerSessionId]
      })).toEqual([f.agent.id, child.id])
      const complete = await f.database(child)
      try {
        expect(complete.prepare('SELECT activityId,beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions ORDER BY activityId').all()).toEqual(before)
        expect(complete.prepare('SELECT * FROM decisions ORDER BY activityId').all()).toEqual(decisions)
        expect(complete.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(2)
        expect(complete.prepare('SELECT * FROM compression_completions').all()).toHaveLength(1)
      } finally { complete.close() }
      expect(f.adapter.maintenanceRequests).toHaveLength(calls)
      expect((await f.blocks(child)).filter(block => block.sealActivityId !== null).map(block => block.representation)).toEqual(['reduced', 'reduced'])
      expect(f.replacements()).toHaveLength(1)
      await f.generate('actual independent child request', child)
      expect(f.adapter.requests.at(-1)!.sessionId).toBe(child.id)
    } finally { fault?.mockRestore(); stop?.(); await f.dispose() }
  })

  it('repairs both actually executing parent tool calls in the child without executing inherited work', async () => {
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), executions: string[] = []
    const f = await fixture('pending-tools', { setup: host => host.ctx.tools.register(defineContentToolFixture({
      name: 'fork_pending_work', description: 'Actual parent work held across a public fork', parameters: {},
      isConcurrencySafe: () => true,
      async execute(_args, execution) {
        executions.push(execution.callId)
        if (executions.length === 2) entered.resolve()
        await permit.promise
        return [{ type: 'text', text: 'ACTUAL PARENT TOOL RESULT' }]
      },
    })) })
    let running: Promise<void> | undefined
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, closed = false
    try {
      await f.seed(1)
      let supplied = false
      f.adapter.hook = async request => {
        if (supplied || maintenanceKind(request) !== undefined) return undefined
        supplied = true
        return [
          { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Actual original reasoning accompanying two parent work calls' } },
          ...['fork-pending-a', 'fork-pending-b'].map((id, index) => ({ type: 'block-end' as const, index: index + 1,
            block: { type: 'tool-call' as const, id: ToolCallId(id), name: 'fork_pending_work', arguments: '{}' } })),
          { type: 'usage', usage: { inputTokens: 11, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
          { type: 'finish', reason: { kind: 'tool-calls' } },
        ]
      }
      f.agent.followup(forkInput('execute the actual parent tool pair'))
      running = f.agent.whenIdle()
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      expect(executions).toHaveLength(2)
      const selected = f.sourceEvents(f.agent).findLast(event => event.type === 'assistant/message')!
      expect(selected.type).toBe('assistant/message')
      await f.settleForeground(f.agent)
      const parentBefore = await f.blocks(), parentOverview = await f.ctx.shutter.readOverview(f.agent.id)
      expect(parentBefore.some(block => block.protection.openToolCallIds.length === 2)).toBe(true)
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, selected.seq,
        { sessionId: SessionId('pending-tools-child'), agentOptions: forkRoute })
      const childPrefix = await f.prefix(child)
      const repaired = childPrefix.filter(event => event.seq > selected.seq && event.type === 'tool/result')
      expect(repaired.map(event => event.type === 'tool/result' ? event.data.message.toolCallId : null)).toEqual(['fork-pending-a', 'fork-pending-b'])
      expect(repaired.every(event => event.type === 'tool/result' && event.data.message.isError)).toBe(true)
      expect(executions).toHaveLength(2)
      expect((await f.blocks(child)).every(block => block.protection.openToolCallIds.length === 0)).toBe(true)
      const childOverview = await f.ctx.shutter.readOverview(child.id), childBlocks = await f.blocks(child)
      expect(childOverview.counts).toEqual(parentOverview.counts)
      permit.resolve(); await running; running = undefined
      expect(executions).toHaveLength(2)
      expect((await f.blocks()).every(block => block.protection.openToolCallIds.length === 0)).toBe(true)
      expect(await f.blocks(child)).toEqual(childBlocks)
      expect((await f.ctx.shutter.readOverview(child.id)).foregroundHistory).toEqual(childOverview.foregroundHistory)
      expect((await f.prefix(child)).filter(event => event.seq > selected.seq && event.type === 'tool/result')).toEqual(repaired)
      await f.dispose(); closed = true
      restored = await fixture('pending-tools-cold', { root: f.root, sessionId: child.id, resume: true })
      expect(restored.ctx.agents.get(f.agent.id)).toBeUndefined()
      expect(await restored.blocks()).toEqual(childBlocks)
      expect((await restored.prefix()).filter(event => event.seq > selected.seq && event.type === 'tool/result')).toEqual(repaired)
      const cold = await restored.ctx.shutter.readOverview(child.id)
      expect(cold.foregroundHistory).toEqual(childOverview.foregroundHistory)
      expect(cold.counts).toEqual(childOverview.counts)
      expect(cold.local).toEqual(childOverview.local); expect(cold.provider).toEqual(childOverview.provider)
      expect(restored.adapter.requests).toEqual([]); expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally { permit.resolve(); try { await running } finally { await restored?.dispose(); if (!closed) await f.dispose() } }
  })

  it.runIf(process.platform !== 'win32')('forks the real offline crash window after end checkpoint and before the reserved seal command is sent', async () => {
    const root = await mkdtemp(join(fixtureDirectory, 'unsealed-source-')), directory = join(root, 'source-process')
    await mkdir(directory)
    const sourceId = SessionId('actual-unsealed-source'), childURL = new URL('./fixtures/fork-session-parent-crash.mjs', import.meta.url)
    const input = { root, logs: directory, sourceId }, hashes: Record<string, string> = {}
    for (const file of ['dist/runtime/startup.js', 'dist/runtime/managed-session-runtime.js', 'dist/storage/reconstruction/session-target-factory.js', 'dist/storage/reconstruction/reconstruction-collector.js',
      'dist/storage/reconstruction/offline-reconstruction-collector.js', 'dist/storage/target-construction.js', 'dist/storage/worker.js', 'tests/fixtures/fork-session-parent-crash.mjs']) {
      hashes[file] = createHash('sha256').update(await readFile(new URL('../' + file, import.meta.url))).digest('hex')
    }
    await writeFile(join(directory, 'runtime.json'), JSON.stringify({ input, hashes, node: process.version, execPath: process.execPath,
      cwd: process.cwd(), argv: [fileURLToPath(childURL), JSON.stringify(input)], scope: 'Actual public Startup/SDK/JSONL/SQLite/Native; intentional child crash before the real reserved seal command is sent' }, null, 2))
    const child = fork(childURL, [JSON.stringify(input)], { execPath: process.execPath, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const owned = ownConstructionChild(child, createWriteStream(join(directory, 'stdout.log')), createWriteStream(join(directory, 'stderr.log')))
    child.on('message', value => appendFileSync(join(directory, 'ipc.jsonl'), JSON.stringify(value) + '\n'))
    let closing: Awaited<ReturnType<typeof owned.close>> | undefined, f: Awaited<ReturnType<typeof fixture>> | undefined
    try {
      const held = await owned.next()
      expect(held).toMatchObject({ kind: 'seal-held', sourceId, publicCloseFulfilled: true, block: { number: 1, sealActivityId: null } })
      const canonicalRoot = await readStorageRoot(join(root, 'storage'))
      if (canonicalRoot === undefined) throw new Error('The actual crash source never materialized its management root')
      const paths = sessionPaths(canonicalRoot, sourceId)
      expect(held.paths).toEqual(paths)
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      // Deliberate process crash is the operation under test, not cleanup or a timeout.
      expect(child.kill('SIGKILL')).toBe(true)
      await owned.closed // Do not send cleanup/release commands into the intended crash window.
      closing = await owned.close()
      expect(closing).toMatchObject({ actual: { code: null, signal: 'SIGKILL' }, exit: { code: null, signal: 'SIGKILL' }, spawned: true, errors: [] })
      const available = await tryAcquireTargetGuard(paths, true)
      expect(available).toBeDefined(); await available!.release()
      const proof = JSON.parse(await readFile(join(directory, 'durable-unsealed-source.json'), 'utf8')) as {
        bodySeq: number; endSeq: number; events: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['prefix']>>
      }
      const sourceBytes = await readFile(paths.databasePath)
      f = await fixture('unsealed-offline-consumer', { root, sessionId: 'unrelated-empty-caller-host' })
      expect(f.ctx.agents.get(sourceId)).toBeUndefined()
      for (const [point, cut] of [['body', proof.bodySeq], ['end', proof.endSeq]] as const) {
        const target = await f.ctx.shutter.forkAgent(f.scope().ctx, sourceId, cut,
          { sessionId: SessionId(`unsealed-offline-${point}`), agentOptions: forkRoute })
        expect(JSON.stringify((await f.prefix(target)).slice(0, cut + 1))).toBe(JSON.stringify(proof.events.slice(0, cut + 1)))
        expect((await f.blocks(target)).filter(block => block.sealActivityId !== null)).toHaveLength(point === 'end' ? 1 : 0)
        await f.generate(`actual ${point} child continuation without resuming the missing-seal parent`, target)
        expect(f.adapter.requests.at(-1)!.sessionId).toBe(target.id)
        expect(f.ctx.agents.get(sourceId)).toBeUndefined()
      }
      expect(await readFile(paths.databasePath)).toEqual(sourceBytes)
      const source = new DatabaseSync(paths.databasePath, { readOnly: true })
      try { expect(source.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId).toBeNull() }
      finally { source.close() }
    } finally {
      try { await f?.dispose() } finally {
        closing ??= await owned.close()
        await writeFile(join(directory, 'actual-exit.json'), JSON.stringify(closing, null, 2))
      }
    }
  })

  it('inherits actual tool definitions at its selected message rather than a later same-name registration', async () => {
    const tool = (description: string) => defineContentToolFixture({ name: 'historical_fork_search', description,
      parameters: { query: { type: 'string' } }, execute: async () => [{ type: 'text', text: 'Unused historical tool output' }] })
    let unregister: (() => void) | undefined
    const f = await fixture('tool-schema', { setup: host => { unregister = host.ctx.tools.register(tool('Original schema at the selected actual header')) } })
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, closed = false
    try {
      await f.seed(1)
      const cut = f.sourceEvents(f.agent).findLast(event => deriveEventMessage(event) !== null)!.seq
      const history = structuredClone(f.agent.session.toolHistory()), header = f.agent.session.requestHeader()!
      const original = header.tools!.find(value => value.name === 'historical_fork_search')!
      expect(original.description).toBe('Original schema at the selected actual header')
      unregister!(); unregister = f.ctx.tools.register(tool('Later parent schema outside the selected prefix'))
      await f.generate('force the real SDK to record the changed same-name tool header')
      expect(f.agent.session.requestHeader()!.tools!.find(value => value.name === original.name)!.description).toBe('Later parent schema outside the selected prefix')
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut, { sessionId: SessionId('tool-schema-child'), agentOptions: forkRoute })
      expect(child.session.toolHistory()).toEqual(history)
      expect(child.session.requestHeader()!.tools!.find(value => value.name === original.name)).toEqual(original)
      const overview = await f.ctx.shutter.readOverview(child.id)
      await f.dispose(); closed = true
      restored = await fixture('tool-schema-cold', { root: f.root, sessionId: child.id, resume: true })
      expect(restored.agent.session.toolHistory()).toEqual(history)
      expect(restored.agent.session.requestHeader()!.tools!.find(value => value.name === original.name)).toEqual(original)
      expect((await restored.ctx.shutter.readOverview(child.id)).foregroundHistory).toEqual(overview.foregroundHistory)
      expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally { unregister?.(); await restored?.dispose(); if (!closed) await f.dispose() }
  })

  it('rejects changing an accepted child source or cut while preserving the original live child and target facts', async () => {
    const f = await fixture('fixed-child-identity')
    try {
      await f.seed(1)
      const source = await f.prefix(), cut = source.findLast(event => deriveEventMessage(event) !== null)!.seq
      const differentCut = (await f.blocks())[0]!.endTagSeq!
      expect(differentCut).toBeLessThan(cut)
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut,
        { sessionId: SessionId('fixed-child-identity-target'), agentOptions: forkRoute })
      const inherited = await f.prefix(child), overview = await f.ctx.shutter.readOverview(child.id)
      const before = await f.database(child)
      let metadata: unknown[], root: unknown[], calls: unknown[]
      try {
        metadata = before.prepare('SELECT * FROM session_metadata').all()
        root = before.prepare('SELECT * FROM inheritance_owners ORDER BY ownerSessionId').all()
        calls = before.prepare('SELECT * FROM foreground_requests ORDER BY startActivityId').all()
      } finally { before.close() }
      await expect(f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, differentCut, { sessionId: child.id })).rejects.toThrow()
      await expect(f.ctx.shutter.forkAgent(f.scope().ctx, 'a-different-actual-source-id', cut, { sessionId: child.id })).rejects.toThrow()
      expect(f.ctx.agents.get(child.id)).toBe(child); expect(()=>child.ctx.fiber.assertActive()).not.toThrow()
      expect(await f.prefix(child)).toEqual(inherited)
      const after = await f.database(child)
      try {
        expect(after.prepare('SELECT * FROM session_metadata').all()).toEqual(metadata)
        expect(after.prepare('SELECT * FROM inheritance_owners ORDER BY ownerSessionId').all()).toEqual(root)
        expect(after.prepare('SELECT * FROM foreground_requests ORDER BY startActivityId').all()).toEqual(calls)
      } finally { after.close() }
      expect((await f.ctx.shutter.readOverview(child.id)).counts).toEqual(overview.counts)
      await f.generate('the original accepted child can still issue its real next request', child)
      expect(f.adapter.requests.at(-1)!.sessionId).toBe(child.id)
    } finally { await f.dispose() }
  })

  it('preserves consecutive original L1 renewals and lets the child renew independently without plan or authorization', async () => {
    const f = await fixture('renewal-keys')
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, closed = false
    try {
      await f.seed(1)
      f.adapter.choose = () => ({ representation: 'raw', retentionLevel: 1 })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('accept the first actual L1 renewal')
      await f.generate('parent original progress for L1 expiry '.repeat(1500))
      await f.generate('accept the previous completed original history at the next request')
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('accept the second actual L1 renewal')
      await f.settleForeground(f.agent)
      const parent = await f.database()
      let decisions: unknown[], ratings: unknown[]
      try {
        decisions = parent.prepare('SELECT * FROM decisions ORDER BY activityId').all()
        expect(decisions).toHaveLength(2)
        ratings = parent.prepare('SELECT * FROM block_ratings ORDER BY activityId,blockNumber').all()
        expect(parent.prepare('SELECT * FROM authorized_applications').all()).toEqual([])
        expect(parent.prepare("SELECT * FROM local_measurements WHERE kind='plan'").all()).toEqual([])
        expect(parent.prepare('SELECT * FROM replacement_receipts').all()).toEqual([])
      } finally { parent.close() }
      const cut = f.sourceEvents(f.agent).findLast(event => deriveEventMessage(event) !== null)!.seq
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut, { sessionId: SessionId('renewal-keys-child'), agentOptions: forkRoute })
      const initial = await f.database(child)
      try {
        expect(initial.prepare('SELECT * FROM decisions ORDER BY activityId').all()).toEqual(decisions)
        expect(initial.prepare('SELECT * FROM block_ratings ORDER BY activityId,blockNumber').all()).toEqual(ratings)
      } finally { initial.close() }
      const parentBlocks = await f.blocks()
      await f.generate('child independent original progress for L1 expiry '.repeat(1500), child)
      await f.generate('accept only the completed child source clock', child)
      f.ctx.shutter.requestRollover(child.session); await f.generate('renew only this child from its actual original clock', child)
      await f.settleForeground(child)
      const renewed = await f.database(child)
      let childDecisions: unknown[]
      try {
        childDecisions = renewed.prepare('SELECT * FROM decisions ORDER BY activityId').all()
        expect(childDecisions).toHaveLength(3)
        expect(childDecisions.slice(0, 2)).toEqual(decisions)
        expect(renewed.prepare('SELECT * FROM authorized_applications').all()).toEqual([])
        expect(renewed.prepare("SELECT * FROM local_measurements WHERE kind='plan'").all()).toEqual([])
        expect(renewed.prepare('SELECT * FROM replacement_receipts').all()).toEqual([])
      } finally { renewed.close() }
      expect(await f.blocks()).toEqual(parentBlocks)
      const childBlocks = await f.blocks(child)
      expect(childBlocks[0]!.rating).not.toEqual(parentBlocks[0]!.rating)
      await f.dispose(); closed = true
      restored = await fixture('renewal-keys-cold', { root: f.root, sessionId: child.id, resume: true })
      expect(await restored.blocks()).toEqual(childBlocks)
      const cold = await restored.database()
      try { expect(cold.prepare('SELECT * FROM decisions ORDER BY activityId').all()).toEqual(childDecisions) }
      finally { cold.close() }
      expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally { await restored?.dispose(); if (!closed) await f.dispose() }
  })

  it('advances parent and child independently and resumes only the grandchild with unchanged original billing', async () => {
    const f = await fixture('independent-ancestry')
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, closed = false
    try {
      await f.seed(1)
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('prepare and apply the actual parent compression')
      const cut = f.sourceEvents(f.agent).findLast(event => deriveEventMessage(event) !== null)!.seq
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut, { sessionId: SessionId('independent-child'), agentOptions: forkRoute })
      const parentBlocks = await f.blocks(), parentReading = await f.ctx.shutter.readOverview(f.agent.id)
      await f.generate('only the child original branch '.repeat(1700), child)
      await f.generate('seal only the real child branch', child)
      expect(await f.blocks()).toEqual(parentBlocks)
      expect((await f.ctx.shutter.readOverview(f.agent.id)).local).toEqual(parentReading.local)
      expect((await f.ctx.shutter.readOverview(f.agent.id)).provider).toEqual(parentReading.provider)
      const childBeforeParent = await f.blocks(child), childReading = await f.ctx.shutter.readOverview(child.id)
      await f.generate('different parent original branch '.repeat(1700))
      await f.generate('seal only the real parent branch')
      expect(await f.blocks(child)).toEqual(childBeforeParent)
      expect((await f.ctx.shutter.readOverview(child.id)).foregroundHistory).toEqual(childReading.foregroundHistory)
      const startHash = (events: Awaited<ReturnType<typeof f.prefix>>) => events.flatMap(event => {
        const message = deriveEventMessage(event), tag = message === null ? undefined : readBlockTag(message)
        return tag?.kind === 'shutter-block-start' && tag.number === 3 ? [tag.hash] : []
      })
      const parentStart = startHash(await f.prefix()), childStart = startHash(await f.prefix(child))
      expect(parentStart).toHaveLength(1); expect(childStart).toHaveLength(1); expect(childStart).not.toEqual(parentStart)
      f.ctx.shutter.requestRollover(child.session); await f.generate('apply only the child newly sealed block', child)
      const selected = f.sourceEvents(child).findLast(event => deriveEventMessage(event) !== null)!.seq
      const grandchild = await f.ctx.shutter.forkAgent(f.scope().ctx, child.id, selected,
        { sessionId: SessionId('independent-grandchild'), agentOptions: forkRoute })
      const originalBlocks = await f.blocks(grandchild), original = await f.ctx.shutter.readOverview(grandchild.id)
      const prefix = await f.prefix(grandchild)
      await f.dispose(); closed = true
      restored = await fixture('independent-grandchild-cold', { root: f.root, sessionId: grandchild.id, resume: true })
      expect(restored.ctx.agents.list().map(agent => agent.id)).toEqual([grandchild.id])
      expect(await restored.blocks()).toEqual(originalBlocks)
      const before = await restored.ctx.shutter.readOverview(grandchild.id)
      expect(before.counts).toEqual(original.counts); expect(before.local).toEqual(original.local); expect(before.provider).toEqual(original.provider)
      expect(before.foregroundHistory).toEqual(original.foregroundHistory)
      expect((await restored.prefix()).slice(0, prefix.length)).toEqual(prefix)
      expect(restored.adapter.requests).toEqual([]); expect(restored.adapter.maintenanceRequests).toEqual([])
      await restored.generate('one actual independent grandchild continuation')
      await restored.settleForeground(restored.agent)
      expect(restored.adapter.requests).toHaveLength(1)
      const after = await restored.ctx.shutter.readOverview(grandchild.id)
      expect(after.counts.filter(row => row.purpose === 'foreground').reduce((n, row) => n + row.calls, 0))
        .toBe(before.counts.filter(row => row.purpose === 'foreground').reduce((n, row) => n + row.calls, 0) + 1)
      expect(after.provider.purposes.foreground.status).toBe('known')
    } finally { await restored?.dispose(); if (!closed) await f.dispose() }
  })
})

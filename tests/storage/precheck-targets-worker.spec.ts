import { backup, DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { AssistantStreamAccumulator, createSystemMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { ReadPrecheckTargets } from '../../src/storage/accounting/context-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { ownConstructionWire } from './fixtures/construction-process-ownership.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { decisionTaskFixture } from './decision-task-fixture.js'

import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'

// Isolated test-module constructor boundary; every selected instance/IO remains native.
const nativeSqlWorkers=vi.hoisted(()=>new Set<import('node:worker_threads').Worker>())
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>{
    if(String(args[0])!==new URL('../../dist/storage/worker.js',import.meta.url).href) return
    nativeSqlWorkers.add(worker) // Register before installing any per-instance method hook.
    worker.once('exit',()=>nativeSqlWorkers.delete(worker))
  })}
})

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { SessionReadStore } = await import(new URL('../../dist/storage/session-read-store.js', import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained: unknown[] = [] // Only unexpected unproven ownership retains the exact formal resources.

describe('RW precheck captures and actual result acceptance', () => {
  it('accepts later real background end/summary/raw/price during detached calculation and drains only actual work before Store closure', async () => {
    const f = await decisionTaskFixture({ retention: 1 }), directory = await mkdtemp(join(tmpdir(), 'shutter-precheck-targets-'))
    // Complete block3 exists before this input; its real background call is open.
    // The fixed calculation below does not own its later result-acceptance position.
    const tag = createBlockStart(3, Buffer.alloc(32, 3).toString('base64url'))
    f.ordinary(f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('real third block') }, { surfaceOp: 'append' }))
    const end = f.session.append('user/message', createBlockEnd(readBlockTag(tag)!), { surfaceOp: 'append' }); f.ordinary(end)
    const sealed = sealBlock(f.db, { blockNumber: blockNumber(3), endEvent: end, history: { tokens: 15000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } }).acceptance
    const batch = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: sealed.sealActivityId, basisActivityId: activityBasis(Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)),
      instruction: 'actual pending third summary', blockNumbers: [blockNumber(3)] })!
    const call = beginMaintenanceCall(f.db, { taskStartActivityId: batch.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price, generationOptions: {}, baseCallStartActivityId: null,
      parts: [{ payload: 'real source input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const paths = sessionPaths(await materializeStorageRoot(directory), f.paths.sessionId); await backup(f.db, paths.databasePath)
    const guard = (await tryAcquireTargetGuard(paths, false))!, changes: StoreCommit[] = [], store = SessionStore.open({ guard, meterSignature: 'decision-meter', onCommitted: change => changes.push(change) })
    const ordered = new OrderedSession(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let futureEntered = false, drained = false
    const executions: Promise<unknown>[] = []
    try {
      await store.ready
      const cut = rawCut(f.session.seq), captured = ordered.reserve(() => cut, async rawEnd => {
        const fixed = await store.captureContext({ rawEnd, blockNumbers: [] }), reading = { context: { basisActivityId: fixed.basisActivityId, dependsOnActivityId: fixed.dependsOnActivityId!, inputTokens: 300, controlOverrides: null },
          history: { dependsOnActivityId: fixed.dependsOnActivityId!, reading: { tokens: 20000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: cut, anchorOffset: 0 } } }
        const ordinary = await store.acceptPrecheck({ ...reading, blocks: [] }), mutable: ReadPrecheckTargets = { contextMeasurementActivityId: ordinary.contextMeasurementActivityId, purpose: 'economic' }
        const issued = store.readPrecheckTargets(mutable); Object.assign(mutable, { purpose: 'summary' })
        const selection = await issued
        if (selection.purpose !== 'economic') throw new Error('Input mutation changed actual queued selector')
        expect(selection.missing.map(target => target.block.blockNumber)).toEqual([1, 2]); expect(selection.context.basisActivityId).toBe(fixed.basisActivityId)
        return { fixed, reading, ordinary, selection }
      })
      const actual = (async () => {
        const { fixed, reading, ordinary, selection } = await captured
        entered.resolve(); await release.promise // Detached calculation; the public Runtime/Native test covers actual encoding.
        return ordered.captureCurrent(async () => {
        const accepted = await store.acceptPrecheck({ ...reading, blocks: selection.missing.map(target => ({ blockNumber: target.block.blockNumber, sourceRepresentation: 'raw', ratingActivityId: target.block.rating!.activityId,
          rawContextTokens: 120, reducedContextTokens: 60, minimalContextTokens: 30, hiddenContextTokens: 10, prefixContextTokens: 5 })) })
        expect(accepted.contextMeasurementActivityId).toBe(ordinary.contextMeasurementActivityId)
        const count = changes.length, value = await store.readPrecheckTargets({ contextMeasurementActivityId: ordinary.contextMeasurementActivityId, purpose: 'economic' })
        expect(changes).toHaveLength(count)
        return { value, ordinary, fixed }
        })
      })()
      executions.push(actual)
      void actual.catch(cause => entered.reject(cause))
      await entered.promise
      const future = ordered.reserve(() => cut, async () => {
        futureEntered = true
        const ended = await store.finishMaintenanceCall({ startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true,
          response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'real later summary result' }], replayMessage: null, retainedToolCalls: null } })
        const checked = await store.recordSummaryValidation({ callEndActivityId: ended.endActivityId, diagnostic: null, targets: [{ blockNumber: blockNumber(3), status: 'accepted', reason: null }] })
        await store.completeSummary({ batchStartActivityId: batch.batchStartActivityId, results: [{ blockNumber: blockNumber(3), acceptedAtValidationActivityId: checked.validationActivityId,
          reduced: 'reduced', minimal: 'minimal', retentionLevel: 0, audit: auditFixture(3, Buffer.alloc(32, 3).toString('base64url')) }] })
        const header = f.session.append('request/header', { reason: 'initial', header: { config: { provider: 'p', model: 'm' } } }); await store.acceptRaw({ kind: 'ordinary', event: header })
        const fixed = await store.captureContext({ rawEnd: rawCut(f.session.seq), blockNumbers: [] }), started = await store.beginForegroundCall({ route: { provider: 'p', model: 'm' }, price: { ...f.price, fixedCost: 5 }, inputBasisActivityId: fixed.basisActivityId,
          generationOptions: {}, inputOverride: null, actualInputTokens: 300, cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' }, normalHot: { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null } })
        const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
        const response = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
        await store.finishForegroundCall({ startActivityId: started.startActivityId, source: 'live', inputTokens: 300, pullObserved: true, end: { kind: 'committed', event: response, endPayload: null } })
      })
      executions.push(future)
      void future.catch(() => undefined)
      const caller = new AbortController(), waiting = waitForExecution(actual, caller.signal); caller.abort(new Error('Only precheck waiter cancelled'))
      await expect(waiting).rejects.toThrow('Only precheck waiter cancelled')
      await future
      const draining = Promise.allSettled([actual, future]).then(() => ordered.close())
      void draining.then(() => { drained = true })
      expect(futureEntered).toBe(true); expect(drained).toBe(false)
      // Close the independent observation before permitting the result's next write.
      // This test owns actual separately: Ordered no longer owns detached calculation.
      const db = new DatabaseSync(paths.databasePath, { readOnly: true, readBigInts: true })
      try { expect(db.prepare('SELECT endActivityId FROM maintenance_calls WHERE startActivityId=?').get(call.startActivityId)!.endActivityId).not.toBeNull(); expect(db.prepare('SELECT summaryActivityId FROM blocks WHERE number=3').get()!.summaryActivityId).not.toBeNull() } finally { db.close() }
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      release.resolve()
      const result = await actual; await future; expect(await draining).toEqual([])
      expect(result.value.context.basisActivityId).toBe(result.fixed.basisActivityId); expect(result.value.rawEnd).toBe(cut)
      expect(result.value).toMatchObject({ purpose: 'economic', missing: [] })
      if (result.value.purpose !== 'economic') throw new Error('Actual final selector lost economic domain')
      expect(result.value.candidates.map(target => target.block.block.blockNumber)).toEqual([1, 2])
      const oldI=await store.readPrecheckTargets({ contextMeasurementActivityId: result.ordinary.contextMeasurementActivityId, purpose: 'economic' })
      expect(oldI.context).toEqual(result.value.context);expect(oldI.rawEnd).toBe(cut)
      if(oldI.purpose!=='economic') throw new Error('Actual old-I selector lost its domain')
      expect(oldI.candidates.map(target=>target.interval.sample.activityId)).toEqual(result.value.candidates.map(target=>target.interval.sample.activityId))
      let posted=0
      expect(nativeSqlWorkers.size).toBe(1)
      const [worker]=nativeSqlWorkers
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try { await expect(store.readPrecheckTargets({ contextMeasurementActivityId: activityId(1), purpose: 'all' } as never)).rejects.toThrow(TypeError); expect(posted).toBe(0) } finally { await post.join();post.restore() }
      expect(await store.close()).toEqual({ release: 'released', errors: [] })
      const ro = SessionReadStore.open({ guard, meterSignature: 'decision-meter' })
      try { await ro.ready; expect('readPrecheckTargets' in ro).toBe(false); expect((await ro.readOverview()).statistics.summarizedBlocks).toBe(3) } finally { expect(await ro.close()).toEqual({ release: 'released', errors: [] }) }
    } finally {
      release.resolve(); await Promise.allSettled(executions); await ordered.close()
      if ((await store.close()).release !== 'released') retained.push({ f, guard, store, directory })
      else { await guard.release(); await f.close(); await rm(directory, { recursive: true, force: true }) }
    }
  })

  it('keeps the exact new read command outside actual RO/source wire roles without poisoning existing metadata reads', async () => {
    const f = await decisionTaskFixture(), directory = await mkdtemp(join(tmpdir(), 'shutter-precheck-roles-')), paths = sessionPaths(await materializeStorageRoot(directory), f.paths.sessionId)
    await backup(f.db, paths.databasePath)
    const guard = (await tryAcquireTargetGuard(paths, false))!
    let released = true
    try {
      for (const role of ['read-only', 'reconstruction-source'] as const) {
        const worker = new Worker(new URL('../../dist/storage/worker.js', import.meta.url), { workerData: { paths, meterSignature: 'decision-meter', role, ...(role === 'reconstruction-source' ? { fileRole: 'database' } : {}) } }), owner = ownConstructionWire(worker)
        try {
          expect(await owner.next()).toMatchObject({ kind: 'ready' })
          worker.postMessage({ id: 1, kind: 'read-precheck-targets', input: { contextMeasurementActivityId: f.accepted.contextMeasurementActivityId, purpose: 'economic' } })
          expect(await owner.next()).toMatchObject({ kind: 'failed', fatal: false, id: 1, error: { name: 'DomainCommandRejected' } })
          worker.postMessage({id: 2,kind: 'read-raw-refs',input:{fromSeq:0,toSeq:0}}); expect(await owner.next()).toMatchObject({ kind: 'result', id: 2, value: [] })
        } finally { const proof = await owner.close(); expect(proof).toEqual({ released: true, code: 0, errors: [] }); if (!proof.released) { released = false; retained.push({ worker, owner, guard }) } }
      }
    } finally { if (released) { await guard.release(); await f.close(); await rm(directory, { recursive: true, force: true }) } }
  })
})

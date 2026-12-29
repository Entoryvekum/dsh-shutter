import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { providerQuantities } from '../src/call/provider-usage.js'
import { readActualForegroundResponse } from '../src/call/foreground-response.js'
import type { ActivityId } from '../src/storage/primitives.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { sessionPaths } from '../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { forkSessionFixture, forkInput, forkRoute } from './fork-session-fixture.js'
import { readCommittedView } from './runtime-read-change-fixture.js'

type Fixture = Awaited<ReturnType<typeof forkSessionFixture>>
const independent = { inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 }
const outer = { inputTokens: 999, outputTokens: 999, cacheReadTokens: 999, cacheWriteTokens: 999 }

/** Test observations only: every start/end/entry remains the real Runtime/Source/SQL producer.
 * Read-only SQLite observations are closed before another await, so they retain no writer lock. */
async function snapshot(f: Fixture, agent: Agent, start: ActivityId) {
  // SDK idle is not Source.actual. Observe the existing public commit feed while reading
  // this precise call's real obligations; no sleeps, fabricated completion or private hooks.
  const detail = await readCommittedView(f.ctx, agent.id,
    async () => (await f.ctx.shutter.readCallDetails(agent.id, { kind: 'call', startActivityId: start })).calls[0]!,
    value => value.end !== null && value.pendingCalculations.length === 0)
  const prefix = await f.prefix(agent)
  if (detail.end?.raw === null || detail.end?.raw === undefined) throw new Error('Real linked foreground has no raw terminal')
  const raw = prefix[detail.end.raw.seq]!
  expect(raw.type).toMatch(/^assistant\/(message|attempt)$/)
  const response = readActualForegroundResponse(raw, detail.terminal?.value ?? null)
  const db = await f.database(agent)
  try {
    // This independent assertion connection can overlap a genuine trailing raw transaction.
    // Let that SQLite transaction finish; do not treat SDK idle as a writer-exit proof.
    db.exec('PRAGMA busy_timeout=5000; BEGIN')
    const settlement = db.prepare('SELECT eventActivityId,routeId,priceActivityId,tierOrdinal,hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(detail.end.activityId)
    const pending = db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator').all(start)
    return { detail, raw, response, settlement, pending }
  } finally { db.close() }
}

/** R02 has no call start/addressed detail. Observe only its real raw/end accounting and the
 * public aggregate's completeness; a complete provider four-tuple still has no original price. */
async function unassociated(f: Fixture, agent: Agent) {
  const overview = await f.ctx.shutter.readOverview(agent.id), prefix = await f.prefix(agent), db = await f.database(agent)
  try {
    const settlement = db.prepare(`SELECT eventActivityId,routeId,priceActivityId,tierOrdinal,hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal
      FROM foreground_settlements AS s WHERE NOT EXISTS(SELECT 1 FROM foreground_requests AS r WHERE r.endActivityId=s.eventActivityId)`).get()
    if (settlement === undefined) throw new Error('Real unmanaged source has no accepted R02 settlement')
    const raw = db.prepare('SELECT seq FROM raw_events WHERE activityId=?').get(settlement.eventActivityId!)!
    const event = prefix[Number(raw.seq)]!
    const provider = db.prepare('SELECT activityId,dependsOnActivityId,uncachedInput,cacheRead,cacheWrite,output,priceActivityId,tierOrdinal FROM provider_measurements WHERE dependsOnActivityId=?').get(settlement.eventActivityId!)
    return { raw: event, response: readActualForegroundResponse(event, null), settlement, provider, counts: overview.counts,
      local: overview.local, providerTotals: overview.provider }
  } finally { db.close() }
}

/** Reopen real JSONL/SQLite first, then fork from a fresh host with no parent Agent. The chosen
 * inclusive message is a genuine later response, never a fabricated end or a model attempt. */
async function coldAndFork(f: Fixture, start: ActivityId, original: Awaited<ReturnType<typeof snapshot>>) {
  const sourceId = f.agent.id
  const prefix = await f.prefix(), cut = prefix.findLast(event => event.type === 'assistant/message')!.seq
  await f.dispose()
  const cold = await forkSessionFixture('lineage-cold', { root: f.root, sessionId: sourceId, resume: true })
  try {
    expect(cold.adapter.requests).toEqual([])
    expect(await snapshot(cold, cold.agent, start)).toEqual(original)
  } finally { await cold.dispose() }
  const host = await forkSessionFixture('lineage-fork-host', { root: f.root })
  try {
    expect(host.ctx.agents.get(sourceId)).toBeUndefined()
    const child = await host.ctx.shutter.forkAgent(host.scope().ctx, sourceId, cut,
      { sessionId: SessionId(`${sourceId}-cold-child`), agentOptions: forkRoute })
    expect(host.ctx.agents.get(sourceId)).toBeUndefined()
    expect(host.adapter.requests).toEqual([]); expect(host.adapter.maintenanceRequests).toEqual([])
    expect(await snapshot(host, child, start)).toEqual(original)
    expect((await host.prefix(child)).slice(0, cut + 1)).toEqual(prefix.slice(0, cut + 1))
  } finally { await host.dispose() }
}

describe('real public foreground response and DSH usage through cold read and parent-free fork', () => {
  it.each([
    { mode: 'changed', usage: independent, body: true, transform: 'change', H: true },
    { mode: 'filtered', usage: independent, body: false, transform: 'filter', H: false },
    { mode: 'equal', usage: independent, body: false, transform: 'equal', H: true },
    { mode: 'zero', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, body: false, transform: 'equal', H: false },
    { mode: 'partial', usage: { inputTokens: 7, outputTokens: 2 }, body: false, transform: 'equal', H: true },
    { mode: 'synthesized', usage: null, body: false, transform: 'synthesize', H: true },
    { mode: 'real-body-without-usage', usage: null, body: true, transform: 'filter', H: true },
  ] as const)('persists actual DSH usage, missing evidence, fees and H through cold read and fork ($mode)', async sample => {
    const f = await forkSessionFixture(`lineage-${sample.mode}`), starts: ActivityId[] = []
    let first = true
    const stop = f.ctx.on('shutter/runtime-read-change', notice => {
      if (notice.kind === 'committed' && notice.sessionId === f.agent.id && notice.change.kind === 'foreground-request-start') starts.push(notice.change.activityId)
    })
    const middleware = f.ctx.on('llm/stream', (_request, next) => {
      if (!first) return next()
      return (async function* () {
        if (sample.transform === 'synthesize') yield { type: 'usage', usage: outer } as StreamChunk
        if (sample.transform === 'synthesize') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'FIXTURE_STOP', message: 'Controlled usage-only response stopped' } } } as StreamChunk; return
        }
        for await (const chunk of next()) {
          if (chunk.type !== 'usage' || sample.transform === 'equal') yield chunk
          else if (sample.transform !== 'filter') yield { ...chunk, usage: outer }
        }
      })()
    })
    f.adapter.hook = async () => first ? [
      ...(sample.body ? [{ type: 'block-end', index: 0, block: { type: 'text', text: 'actual provider body' } } as const] : []),
      ...(sample.usage === null ? [] : [{ type: 'usage', usage: sample.usage } as const]),
      { type: 'finish', reason: sample.body ? { kind: 'stop' } : { kind: 'error', failure: { code: 'FIXTURE_STOP', message: 'Controlled usage-only response stopped' } } },
    ] : undefined
    try {
      await f.generate('actual independent usage source')
      expect(starts).toHaveLength(1)
      expect(f.adapter.requests).toHaveLength(sample.transform === 'synthesize' ? 0 : 1)
      const saved = await snapshot(f, f.agent, starts[0]!)
      expect(saved.response).toMatchObject({hasBillingEvidence:sample.H})
      const publicUsage=sample.transform==='filter' ? undefined : sample.transform==='equal' ? sample.usage ?? undefined : outer
      expect(saved.response.usage).toEqual(publicUsage)
      expect(saved.response.chunks?.filter(chunk => chunk.type === 'usage')).toEqual(sample.transform === 'filter' ? []
        : [{ type: 'usage', usage: sample.transform === 'equal' ? sample.usage : outer }])
      expect(saved.detail.terminal).toBeNull()
      const quantities=providerQuantities(publicUsage)
      expect(saved.detail.provider?.quantities).toEqual(quantities)
      expect(saved.detail.providerBill).toEqual(quantities === null ? { status: 'unknown', amount: null, knownSubtotal: 0 }
        : { status: 'known', amount: quantities.uncachedInput + quantities.cacheRead + quantities.cacheWrite + quantities.output * 2,
          knownSubtotal: quantities.uncachedInput + quantities.cacheRead + quantities.cacheWrite + quantities.output * 2 })
      if (sample.body) expect(saved.detail.local?.visibleOutputTokens).toBeGreaterThan(0)
      else {
        expect(saved.detail.local?.visibleOutputTokens).toBe(0)
        expect(saved.detail.localBill.amount).toBe(saved.detail.local!.inputTokens)
      }
      expect(saved.detail.local?.reasoningTokens).toBe(0)
      expect(saved.detail.localBill.status).toBe('known')
      expect(saved.settlement).toMatchObject({ hasBillingEvidence: Number(sample.H), priceActivityId: saved.detail.originalPrice.activityId, tierOrdinal: 0 })
      expect(saved.pending).toEqual([])
      first = false
      await f.generate('real later message gives a valid inclusive fork cut')
      await writeFile(join(f.directory, 'lineage-observations.json'), JSON.stringify(saved, null, 2))
      await coldAndFork(f, starts[0]!, saved)
    } finally { stop(); middleware(); await f.dispose() }
  })

  it.each([true, false])('retains copied cancelled public material without inventing raw usage (late usage=%s)', async withUsage => {
    const f = await forkSessionFixture(`lineage-unknown-${withUsage}`), starts: ActivityId[] = []
    const entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let cold: Fixture | undefined, host: Fixture | undefined
    const stop = f.ctx.on('shutter/runtime-read-change', notice => {
      if (notice.kind === 'committed' && notice.sessionId === f.agent.id && notice.change.kind === 'foreground-request-start') starts.push(notice.change.activityId)
    })
    const middleware = f.ctx.on('llm/stream', (_request, next) => {
      return (async function* () {
        for await (const chunk of next()) yield JSON.parse(JSON.stringify(chunk)) as StreamChunk
      })()
    })
    f.adapter.stream = async function* (request) {
      f.adapter.requests.push(request)
      yield { type: 'text-delta', index: 0, text: 'actual early body' }
      entered.resolve(); await deliver.promise
      if (withUsage) yield { type: 'usage', usage: independent }
      else yield { type: 'text-delta', index: 0, text: ' actual late body without usage' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    try {
      f.agent.followup(forkInput('actual interrupted occurrence'))
      await entered.promise
      expect(starts).toHaveLength(1)
      const owner = findStorageOwnerForAgent(f.agent)
      if (owner === undefined) throw new Error('Real foreground did not install its actual Owner')
      const paths = sessionPaths(owner.canonicalRoot, f.agent.id)
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      f.agent.cancel({ kind: 'user' }); deliver.resolve(); await f.agent.whenIdle()
      const prefix = await f.prefix(), cut = prefix.findLast(event => event.type === 'assistant/message')!.seq
      await f.dispose()
      expect((await owner.closed).release).toBe('released')
      const guard = await tryAcquireTargetGuard(paths, true)
      if (guard === undefined) throw new Error('Released real source target disappeared')
      await guard.release()
      // Source.actual owns a real diagnostic; do not race a transient live published reader.
      // Only the new cold occurrence reads the committed old A/end/entries after actual exit.
      cold = await forkSessionFixture('lineage-unknown-cold', { root: f.root, sessionId: f.agent.id, resume: true })
      expect(cold.adapter.requests).toEqual([])
      const saved = await snapshot(cold, cold.agent, starts[0]!)
      expect(saved.response).toMatchObject({usage:undefined,hasBillingEvidence:true})
      expect(saved.response.chunks.some(chunk=>chunk.type===(withUsage ? 'usage' : 'text-delta'))).toBe(true)
      expect(saved.detail.terminal?.value).toHaveProperty('responseDifference')
      expect(saved.detail.terminal?.value).not.toHaveProperty('responseEvidence')
      expect(saved.detail.terminal?.value).not.toHaveProperty('providerUsageDifference')
      expect(saved.detail.local!.visibleOutputTokens).toBeGreaterThan(0)
      expect(saved.detail.local!.reasoningTokens).toBe(0)
      expect(saved.detail.localBill.status).toBe('known')
      expect(saved.detail.providerBill.status).toBe('unknown')
      expect(saved.detail.provider?.quantities).toBeNull()
      expect(saved.pending).toEqual([])
      expect(saved.settlement).toMatchObject({ hasBillingEvidence: 1, priceActivityId: saved.detail.originalPrice.activityId })
      // The real partial assistant response is the inclusive fork cut. Copies are ordinary
      // public occurrences; incomplete provider usage does not invalidate available local output.
      expect(saved.raw.type).toBe('assistant/message')
      await writeFile(join(f.directory,'public-response-observations.json'),JSON.stringify(saved,null,2))
      await cold.dispose()
      host = await forkSessionFixture('lineage-unknown-fork-host', { root: f.root })
      expect(host.ctx.agents.get(f.agent.id)).toBeUndefined()
      const parentS = (await host.ctx.shutter.readOverview(f.agent.id)).basisActivityId
      const child = await host.ctx.shutter.forkAgent(host.scope().ctx, f.agent.id, cut,
        { sessionId: SessionId(`${f.agent.id}-cold-child`), agentOptions: forkRoute })
      const rebuilt = await snapshot(host, child, starts[0]!)
      // T is the actual assistant raw. Its later local entry is outside T and is not a
      // summary supplement: fork must recompute it above S, preserving value/source/price.
      const { activityId: originalMeasurement, ...originalLocal } = saved.detail.local!
      const { activityId: childMeasurement, ...childLocal } = rebuilt.detail.local!
      expect(childMeasurement).toBeGreaterThan(parentS)
      expect(childMeasurement).not.toBe(originalMeasurement)
      expect(childLocal).toEqual(originalLocal)
      expect({ ...rebuilt, detail: { ...rebuilt.detail, local: saved.detail.local } }).toEqual(saved)
      expect((await host.prefix(child)).slice(0, cut + 1)).toEqual(prefix.slice(0, cut + 1))
      expect(host.ctx.agents.get(f.agent.id)).toBeUndefined()
      expect(host.adapter.requests).toEqual([]); expect(host.adapter.maintenanceRequests).toEqual([])
    } finally { deliver.resolve(); stop(); middleware(); await host?.dispose(); await cold?.dispose(); await f.dispose() }
  })

  it.each(['live', 'reload'])('keeps a genuine unmanaged R02 source unpriced through JSONL reopen and a parent-free cold fork (%s)', async mode => {
    const f = await forkSessionFixture('lineage-R02'), sourceId = f.agent.id
    let cold: Fixture | undefined, host: Fixture | undefined
    try {
      await f.generate('actual managed source before hot unload')
      if (mode === 'reload') {
        const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'shutter')!
        await entry.update({ disabled: true }); await f.ctx.loader.await()
        expect(f.ctx.get('shutter')).toBeUndefined()
        f.agent.followup(forkInput('actual SDK call without a Shutter SourceOwner')); await f.agent.whenIdle()
        expect(f.ctx.get('shutter')).toBeUndefined(); expect(f.adapter.requests).toHaveLength(2)
        expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
        await entry.update({ disabled: false }); await f.ctx.loader.await()
      } else {
        // A public outer middleware may answer without entering Shutter's stream factory.
        const release = f.ctx.on('llm/stream', () => (async function* (): AsyncGenerator<StreamChunk> {
          yield { type:'block-end', index:0, block:{type:'text',text:'cached response'} }
          yield { type:'usage', usage:{inputTokens:7,outputTokens:3,cacheReadTokens:0,cacheWriteTokens:0} }
          yield { type:'finish', reason:{kind:'stop'} }
        })(), {prepend:true})
        try { await f.generate('outer middleware response') } finally { release() }
        await readCommittedView(f.ctx, f.agent.id, () => f.ctx.shutter.readOverview(f.agent.id),
          view => Number(view.acceptedRawEnd) === Number(f.agent.session.seq), AbortSignal.timeout(5000))
        expect(f.adapter.requests).toHaveLength(1)
      }
      const saved = await unassociated(f, f.agent), prefix = await f.prefix(), cut = saved.raw.seq
      expect(saved.raw.type).toBe('assistant/message')
      expect(saved.response).toMatchObject({ usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 }, hasBillingEvidence: true })
      expect(saved.settlement).toMatchObject({ priceActivityId: null, tierOrdinal: null, hasBillingEvidence: 1, priceEvidenceOrdinal: null, groupEvidenceOrdinal: null })
      expect(saved.provider).toMatchObject({ uncachedInput: 7, cacheRead: 0, cacheWrite: 0, output: 3, priceActivityId: null, tierOrdinal: null })
      expect(saved.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, unassociatedSettlements: 1, localIncompleteCalls: 1, providerIncompleteCalls: 1 }))
      expect(saved.local.total.status).toBe('unknown'); expect(saved.providerTotals.total).toEqual({ status: 'unknown', amount: null, knownSubtotal: 13 })
      await writeFile(join(f.directory, 'lineage-R02-observations.json'), JSON.stringify(saved, null, 2))
      await f.dispose()
      cold = await forkSessionFixture('lineage-R02-cold', { root: f.root, sessionId: sourceId, resume: true })
      expect(await unassociated(cold, cold.agent)).toEqual(saved); expect(cold.adapter.requests).toEqual([])
      await cold.dispose()
      host = await forkSessionFixture('lineage-R02-fork-host', { root: f.root })
      expect(host.ctx.agents.get(sourceId)).toBeUndefined()
      const child = await host.ctx.shutter.forkAgent(host.scope().ctx, sourceId, cut,
        { sessionId: SessionId(`${sourceId}-cold-child`), agentOptions: forkRoute })
      expect(host.ctx.agents.get(sourceId)).toBeUndefined()
      expect(await unassociated(host, child)).toEqual(saved)
      expect((await host.prefix(child)).slice(0, cut + 1)).toEqual(prefix.slice(0, cut + 1))
      expect(host.adapter.requests).toEqual([]); expect(host.adapter.maintenanceRequests).toEqual([])
    } finally { await host?.dispose(); await cold?.dispose(); await f.dispose() }
  })
})

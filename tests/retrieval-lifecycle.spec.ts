import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { defineContentToolFixture, executeTool } from './tool-fixture.js'
import { archiveSessionFixture as fixture, archiveEvidence as evidence, archiveSummary as summary,
  archiveRaw as raw, archiveText as text, archiveSearch as search } from './archive-session-fixture.js'
import { forkRoute, forkInput } from './fork-session-fixture.js'
import { maintenanceKind } from './maintenance-context.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { waitForExecution } from '../src/runtime/execution.js'

/** Controlled lower reply. DSH alone executes and persists each actual tool result. */
function toolReply(name: string, args: unknown, id: string): StreamChunk[] {
  return [{ type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(id), name, arguments: JSON.stringify(args) } },
    { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'tool-calls' } }]
}

describe('retrieval across real preparation and lifecycle replacement', () => {
  it('exposes prepared summaries through fetch, searches only compressed blocks, and retains every representation through hidden', async () => {
    const f = await fixture('archive-representations')
    try {
      await f.seedArchive()
      const originals = await Promise.all([1, 2].map(number => raw(f.ctx, f.agent, { number })))
      expect(originals[0]!.messages[0]!.content).toEqual([{ type: 'text', text: evidence('amberneedle') }])
      expect(originals[0]!.messages.map(message => message.role)).toEqual(['user', 'assistant'])
      const missing = await executeTool(f.ctx, { agent: f.agent, name: 'fetch_block', callId: ToolCallId('missing-summary'),
        arguments: { number: 1, detail: 'reduced' }, signal: new AbortController().signal })
      expect(missing.isError).toBe(true); expect(JSON.stringify(missing.content)).toContain('no prepared reduced')
      expect(f.adapter.maintenanceRequests).toEqual([])
      expect(await search(f.ctx, f.agent, 'amberneedle OR cobaltneedle')).toEqual({ matches: [] })
      await f.prepare()
      expect(f.adapter.maintenanceRequests.filter(request => maintenanceKind(request) === 'preparation')).toHaveLength(1)
      expect((await text(f.ctx, f.agent, { number: 1 }, 'minimal')).text).toBe(summary(1, 'minimal'))
      expect(await search(f.ctx, f.agent, 'amberneedle OR cobaltneedle')).toEqual({ matches: [] })
      for (const representation of ['reduced', 'minimal', 'hidden']) {
        await f.replace()
        expect((await f.blocks()).slice(0, 2).map(block => block.representation)).toEqual([representation, representation])
        await f.settleForeground(f.agent)
        const state = await f.state(), calls = f.adapter.maintenanceRequests.length
        for (const [index, original] of originals.entries()) {
          const { number, hash } = original.source
          for (const selector of [{ number }, { hash: hash.slice(0, 8) }, { hash }, { number, hash }]) {
            expect(await raw(f.ctx, f.agent, selector)).toEqual(original)
            for (const detail of ['reduced', 'minimal'] as const) expect(await text(f.ctx, f.agent, selector, detail)).toMatchObject({ detail, text: summary(number, detail),
              source: { sessionId: f.agent.id, number, hash, startTag: `<shutter_block_start:${number}|${hash.slice(0, 8)}|${detail}>`, endTag: `<shutter_block_end:${number}|${hash.slice(0, 8)}|${detail}>` } })
          }
          const word = ['amberneedle', 'cobaltneedle'][index]!, hits = (await search(f.ctx, f.agent, word)).matches
          expect(hits).toHaveLength(1)
          const hit = hits[0]!
          expect(hit).toMatchObject({ minimal: summary(number, 'minimal'), source: { sessionId: f.agent.id, number, hash } })
          expect(hit.minimal.length).toBeGreaterThan(50); expect([...hit.window.text].length).toBeLessThanOrEqual(50)
          expect(hit.window.text.isWellFormed()).toBe(true); expect(hit.window.text).toContain(word)
          const source = original.messages.filter(message => hit.window.sourceSeqs.includes(message.seq))
          expect(source).toHaveLength(1); expect(source[0]!.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(hit.window.text) })
        }
        expect((await search(f.ctx, f.agent, 'source detail')).matches.map(hit => hit.source.number).sort()).toEqual([1, 2])
        expect(await f.state()).toEqual(state); expect(f.adapter.maintenanceRequests).toHaveLength(calls)
      }
    } finally { await f.dispose() }
  }, 40_000)

  it.each(['reduced', 'minimal', 'hidden'] as const)('rebuilds search after a %s session restart using original records, without model calls', async representation => {
    const f = await fixture('archive-cold-' + representation)
    let restored: Awaited<ReturnType<typeof fixture>> | undefined
    try {
      await f.seedArchive()
      for (let i = 0; i <= ['reduced', 'minimal', 'hidden'].indexOf(representation); i++) await f.replace()
      const expected = await search(f.ctx, f.agent, 'amberneedle OR cobaltneedle'), original = await raw(f.ctx, f.agent, { number: 1 })
      await f.settleForeground(f.agent)
      const events = await f.prefix(), before = await f.state()
      expect(JSON.stringify(f.agent.session.deriveMessages())).not.toContain('amberneedle')
      await f.dispose()
      restored = await fixture('archive-cold-reopen', { root: f.root, sessionId: f.agent.id, resume: true })
      const state = await restored.state()
      expect((await restored.blocks()).slice(0, 2).map(block => block.representation)).toEqual([representation, representation])
      expect(await search(restored.ctx, restored.agent, 'amberneedle OR cobaltneedle')).toEqual(expected)
      expect(await raw(restored.ctx, restored.agent, { hash: original.source.hash })).toEqual(original)
      for (const detail of ['reduced', 'minimal'] as const) expect((await text(restored.ctx, restored.agent, { number: 1 }, detail)).text).toBe(summary(1, detail))
      expect(await restored.state()).toEqual(state); expect(state.events.slice(0, events.length)).toEqual(events)
      expect(state.events.slice(events.length).map(event => event.type)).toEqual(['session/end-seed'])
      expect(state.overview.foregroundHistory).toEqual(before.overview.foregroundHistory)
      expect(state.overview.local).toEqual(before.overview.local); expect(state.overview.provider).toEqual(before.overview.provider)
      expect(restored.adapter.requests).toEqual([]); expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally { await restored?.dispose(); await f.dispose() }
  }, 40_000)

  it('accepts the checkpointed carrier on restart and applies only the remaining archive replacement at the first real request', async () => {
    const f = await fixture('archive-partial-receipt'), A = new Error('Actual replacement checkpoint completed before archive interruption')
    let restored: Awaited<ReturnType<typeof fixture>> | undefined, fault: ReturnType<typeof vi.spyOn> | undefined
    let restoring: Promise<Awaited<ReturnType<typeof fixture>>> | undefined, coldFault: ReturnType<typeof vi.spyOn> | undefined
    const checkpoint = Promise.withResolvers<Context>(), permit = Promise.withResolvers<void>()
    let publication: Promise<Awaited<ReturnType<typeof f.ctx.shutter.readBlocks>>> | undefined
    let applying: Promise<Awaited<ReturnType<typeof f.generate>>> | undefined
    const errors: unknown[] = []
    f.ctx.on('agent/error', ({ agent, error }) => { if (agent === f.agent) errors.push(error) })
    try {
      await f.seedArchive()
      const flush = f.ctx.sessions.flush.bind(f.ctx.sessions)
      let injected = false
      fault = vi.spyOn(f.ctx.sessions, 'flush').mockImplementation(async session => {
        const result = await flush(session)
        if (!injected && session === f.agent.session && f.replacements().length === 1) { injected = true; throw A }
        return result
      })
      f.ctx.shutter.requestRollover(f.agent.session)
      f.agent.followup(forkInput('apply the genuine prepared archive batch')); await f.agent.whenIdle()
      expect(injected).toBe(true); expect(errors).toEqual([A]); expect(f.replacements()).toHaveLength(1)
      const source = await f.database()
      let decisions: unknown[], authorizations: unknown[]
      try {
        decisions = source.prepare('SELECT * FROM decisions ORDER BY activityId').all(); authorizations = source.prepare('SELECT * FROM authorized_applications ORDER BY blockNumber').all()
        expect(authorizations).toHaveLength(2); expect(source.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(0)
      } finally { source.close() }
      const calls = f.adapter.maintenanceRequests.length, events = await f.prefix()
      fault.mockRestore(); fault = undefined; await f.dispose()
      restoring = fixture('archive-partial-receipt-cold', { root: f.root, sessionId: f.agent.id, resume: true, setup: host => {
        let carrier = false
        host.ctx.on('session/event', (session, event) => { if (session.id === f.agent.id && readShutterReplacement(event) !== undefined) carrier = true })
        const flush = host.ctx.sessions.flush.bind(host.ctx.sessions)
        coldFault = vi.spyOn(host.ctx.sessions, 'flush').mockImplementation(async session => {
          const result = await flush(session)
          if (session.id === f.agent.id && carrier) { checkpoint.resolve(host.ctx); await permit.promise }
          return result
        })
        host.ctx.on('shutter/runtime-read-change', notice => {
          if (notice.kind === 'published' && notice.sessionId === f.agent.id) {
            publication = host.ctx.shutter.readBlocks(f.agent.id, { afterNumber: null, limit: 100 })
            void publication.then(() => undefined, () => undefined)
          }
        })
      } })
      restored = await restoring; restoring = undefined
      expect(publication).toBeDefined()
      expect((await publication)!.blocks.slice(0, 2).map(block => block.representation)).toEqual(['reduced', 'raw'])
      expect(restored.replacements()).toEqual([])
      expect(restored.adapter.requests).toEqual([])
      const recovered = await restored.database()
      try {
        expect(recovered.prepare('SELECT * FROM decisions ORDER BY activityId').all()).toEqual(decisions)
        expect(recovered.prepare('SELECT * FROM authorized_applications ORDER BY blockNumber').all()).toEqual(authorizations)
        expect(recovered.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(1)
      } finally { recovered.close() }
      applying=restored.generate('A real active request completes the remaining original archive authorization')
      const cold = await waitForExecution(checkpoint.promise, AbortSignal.timeout(10_000))
      // The current committed reader stays available while checkpoint IO is outside SQL.
      expect((await cold.shutter.readBlocks(f.agent.id,{afterNumber:null,limit:100})).blocks.slice(0,2).map(block=>block.representation)).toEqual(['reduced','raw'])
      expect(restored.adapter.requests).toEqual([])
      permit.resolve(); await applying; applying=undefined
      await restored.settleForeground(restored.agent)
      expect((await restored.blocks()).slice(0, 2).map(block => block.representation)).toEqual(['reduced', 'reduced'])
      const complete = await restored.database()
      try {
        expect(complete.prepare('SELECT * FROM decisions ORDER BY activityId').all()).toEqual(decisions)
        expect(complete.prepare('SELECT * FROM authorized_applications ORDER BY blockNumber').all()).toEqual(authorizations)
        expect(complete.prepare('SELECT * FROM replacement_receipts').all()).toHaveLength(2)
      } finally { complete.close() }
      const hits = (await search(restored.ctx, restored.agent, 'amberneedle OR cobaltneedle')).matches
      expect(hits.map(hit => hit.source.number).sort()).toEqual([1, 2])
      for (const hit of hits) expect((await raw(restored.ctx, restored.agent, { number: hit.source.number, hash: hit.source.hash })).messages.length).toBeGreaterThan(0)
      expect((await restored.prefix()).slice(0, events.length)).toEqual(events)
      expect(restored.replacements()).toHaveLength(1); expect(restored.adapter.maintenanceRequests).toEqual([])
      await writeFile(join(restored.directory, 'archive-pending-recovery.json'), JSON.stringify({ A: A.message, calls, decisions, authorizations, events, hits }, null, 2))
    } finally {
      permit.resolve()
      await applying
      if (restoring !== undefined) {
        const result = await Promise.allSettled([restoring])
        if (result[0]!.status === 'fulfilled') await result[0]!.value.dispose()
      }
      coldFault?.mockRestore(); fault?.mockRestore(); await restored?.dispose(); await f.dispose()
    }
  }, 40_000)

  it('searches archived tool-registry changes after the tool is removed, without using its current definition', async () => {
    const f = await fixture('archive-tool-history')
    try {
      await f.seedArchive()
      const unregister = f.ctx.tools.register(defineContentToolFixture({ name: 'dynamicneedle', description: 'Historical definition.', parameters: {},
        async execute() { throw new Error('Archived registrations must never execute') } }))
      await f.generate('Observe the newly available tool.'); unregister()
      await f.generate(evidence('registryhistory')); await f.generate('Close the registry history.'); await f.replace()
      const original = await raw(f.ctx, f.agent, { number: 3 }), updates = original.messages.filter(message => message.role === 'developer')
      expect(updates.map(message => message.content)).toEqual([[{ type: 'tool-addition', toolName: 'dynamicneedle' }], [{ type: 'tool-removal', toolName: 'dynamicneedle' }]])
      await f.settleForeground(f.agent)
      const before = await f.state(), hits = (await search(f.ctx, f.agent, 'dynamicneedle')).matches
      expect(hits).toHaveLength(1); expect(hits[0]!.source.number).toBe(3); expect(hits[0]!.window.text).toContain('dynamicneedle')
      expect(hits[0]!.window.sourceSeqs.some(seq => updates.some(message => message.seq === seq))).toBe(true)
      expect(hits[0]!.window.sourceSeqs.every(seq => original.messages.some(message => message.seq === seq))).toBe(true)
      expect((await search(f.ctx, f.agent, 'registryhistory')).matches.map(hit => hit.source.number)).toEqual([3])
      expect(await f.state()).toEqual(before)
    } finally { await f.dispose() }
  }, 40_000)
})

describe('retrieval through foreground tool feedback and fork ownership', () => {
  it('corrects a real query error, fetches a search hit and logs provenance without replaying archived calls', async () => {
    const executed: string[] = [], f = await fixture('archive-tool-feedback', { setup: host => host.ctx.tools.register(defineContentToolFixture({ name: 'archive_probe', description: 'Read test evidence.', parameters: {},
      async execute() { executed.push('archive_probe'); throw new Error('resultneedle: the original probe failed; no verification occurred.') } })) })
    try {
      const summaryHook = f.adapter.hook; let probe = true
      f.adapter.hook = async request => {
        if (probe && maintenanceKind(request) === undefined) {
          probe = false
          return [{ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'reasoningneedle: check the precondition before claiming success.' } },
            { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('original-probe'), name: 'archive_probe', arguments: '{}' } },
            { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'tool-calls' } }]
        }
        return summaryHook?.(request)
      }
      await f.seedArchive()
      for (let i = 0; i < 3; i++) await f.replace()
      const original = await raw(f.ctx, f.agent, { number: 1 })
      expect(original.messages.some(message => message.role === 'assistant' && message.content.some(part => part.type === 'reasoning' && part.text.includes('reasoningneedle')))).toBe(true)
      expect(original.messages.find(message => message.role === 'tool')).toMatchObject({ toolCallId: 'original-probe', isError: true })
      expect((await search(f.ctx, f.agent, 'reasoningneedle')).matches.map(hit => hit.source.number)).toEqual([1])
      await f.settleForeground(f.agent)
      const before = await f.state(), count = before.events.length, lifecycle = before.blocks.slice(0, 2), base = f.adapter.hook
      let step = 0
      f.adapter.hook = async request => {
        if (maintenanceKind(request) !== undefined) return base?.(request)
        const previous = request.messages.findLast(message => message.role === 'tool')
        if (step++ === 0) return toolReply('search_block', { query: '"unterminated' }, 'bad-query')
        if (step === 2) { expect(previous).toMatchObject({ role: 'tool', toolCallId: 'bad-query', isError: true }); return toolReply('search_block', { query: 'resultneedle' }, 'find-evidence') }
        expect(previous?.role).toBe('tool')
        const value = JSON.parse(previous!.content.filter(part => part.type === 'text').map(part => part.text).join(''))
        if (step === 3) { expect(value.matches).toHaveLength(1); return toolReply('fetch_block', { number: value.matches[0].source.number, hash: value.matches[0].source.hash, detail: 'raw' }, 'read-evidence') }
        expect(value).toEqual(original)
        return [{ type: 'block-end', index: 0, block: { type: 'text', text: 'The original probe failed; its evidence has been retrieved.' } },
          { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
      }
      await f.generate('Locate the historical probe and read its evidence.')
      expect(step).toBe(4)
      const events = await f.prefix(), results = events.slice(count).filter(event => event.type === 'tool/result')
      expect(events.slice(0, count)).toEqual(before.events); expect(results.map(event => event.data.message.isError)).toEqual([true, false, false])
      const hit = JSON.parse(results[1]!.data.message.content.filter(part => part.type === 'text').map(part => part.text).join('')).matches[0]
      expect(results[1]!.data.meta).toEqual({ sources: [hit.source] }); expect(results[2]!.data.meta).toEqual({ source: original.source })
      expect(executed).toEqual(['archive_probe']); expect((await f.blocks()).slice(0, 2)).toEqual(lifecycle)
      expect((await f.ctx.shutter.readOverview(f.agent.id)).counts.find(value => value.purpose === 'foreground')!.calls).toBeGreaterThan(before.overview.counts.find(value => value.purpose === 'foreground')!.calls)
    } finally { await f.dispose() }
  }, 40_000)

  it('isolates equal block numbers in parent and child, then rebuilds the child archive without a live parent', async () => {
    const f = await fixture('archive-fork-isolation'); let restored: Awaited<ReturnType<typeof fixture>> | undefined
    try {
      await f.seedArchive()
      const cut = (await f.blocks())[0]!.endTagSeq!
      await f.replace()
      expect((await search(f.ctx, f.agent, 'cobaltneedle')).matches.map(hit => hit.source.number)).toEqual([2])
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut, { sessionId: SessionId('retrieval-child'), agentOptions: forkRoute })
      expect((await f.blocks(child)).filter(block => block.sealActivityId !== null)).toHaveLength(1)
      expect((await raw(f.ctx, child, { number: 1 })).source.sessionId).toBe(child.id)
      for (const args of [{ number: 2, detail: 'raw' }, { number: 1, detail: 'minimal' }]) expect((await executeTool(f.ctx, { agent: child, name: 'fetch_block', callId: ToolCallId('future-range'), arguments: args, signal: new AbortController().signal })).isError).toBe(true)
      expect(await search(f.ctx, child, 'cobaltneedle')).toEqual({ matches: [] })
      await f.generate(evidence('rubyneedle'), child); await f.generate('Continue the child task.', child); await f.replace(child)
      const childRaw = await raw(f.ctx, child, { number: 2 }), parentRaw = await raw(f.ctx, f.agent, { number: 2 })
      expect(JSON.stringify(childRaw.messages)).toContain('rubyneedle'); expect(JSON.stringify(childRaw.messages)).not.toContain('cobaltneedle')
      expect(JSON.stringify(parentRaw.messages)).toContain('cobaltneedle'); expect(JSON.stringify(parentRaw.messages)).not.toContain('rubyneedle')
      expect(await search(f.ctx, f.agent, 'rubyneedle')).toEqual({ matches: [] }); expect(await search(f.ctx, child, 'cobaltneedle')).toEqual({ matches: [] })
      const expected = await search(f.ctx, child, 'amberneedle OR rubyneedle')
      expect(expected.matches.map(hit => hit.source.number).sort()).toEqual([1, 2]); expect(expected.matches.every(hit => hit.source.sessionId === child.id)).toBe(true)
      const parentBefore = await f.ctx.shutter.readOverview(f.agent.id)
      await f.dispose(); restored = await fixture('archive-isolated-child-cold', { root: f.root, sessionId: child.id, resume: true })
      expect(restored.ctx.agents.get(f.agent.id)).toBeUndefined()
      const observed = vi.spyOn(restored.ctx.sessionQuery, 'observeSession')
      const parentOffline = await restored.ctx.shutter.readOverview(f.agent.id)
      expect(parentOffline.foregroundHistory).toEqual(parentBefore.foregroundHistory)
      expect(parentOffline.local).toEqual(parentBefore.local); expect(parentOffline.provider).toEqual(parentBefore.provider)
      expect(await search(restored.ctx, restored.agent, 'amberneedle OR rubyneedle')).toEqual(expected)
      expect(await search(restored.ctx, restored.agent, 'cobaltneedle')).toEqual({ matches: [] })
      expect(await raw(restored.ctx, restored.agent, { number: 2, hash: childRaw.source.hash })).toEqual(childRaw)
      expect(observed.mock.calls.every(([id]) => id === child.id)).toBe(true)
      expect(restored.adapter.requests).toEqual([]); expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally { await restored?.dispose(); await f.dispose() }
  }, 40_000)
})

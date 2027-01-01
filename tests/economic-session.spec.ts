import { describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { maintenancePublicFixture as fixture } from './maintenance-public-fixture.js'
import { executeTool } from './tool-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Real public preparation and failed D, leaving the accepted fixed samples visible.
 * Runtime owns task/summary/instruction transactions; this helper writes no private facts. */
async function prepareWithoutDowngrade(f: Fixture) {
  const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('hold original economic samples', 'AUTH') })
  try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate('prepare the real economic source, without an accepted downgrade') }
  finally { remove(); f.setHook(undefined) }
  await f.settleForeground(f.agent)
  expect((await f.overview()).maintenance.mode).toBe('silenced')
}

/** Public SQL economics replaces readBranchSnapshot/Block identity objects. Original-I
 * cut/control rejection is protected by session-source-assembly's real beyond-cut tests
 * and fixed-context-readings' actual future-message/whole-hypothesis Native assertions. */
describe('economic sources through actual public SQL readers and requests', () => {
  it('reads accepted fixed samples and original amounts without changing raw history, model input or durable source facts', async () => {
    const f = await fixture()
    try {
      await f.seed(2); await prepareWithoutDowngrade(f)
      const history = f.agent.session.snapshotEvents(), messages = f.agent.session.deriveMessages(), trace = f.trace.slice()
      const before = await f.overview(), blocks = await f.blocks()
      const sealed = blocks.filter(block => block.sealActivityId !== null)
      expect(sealed).toHaveLength(2)
      expect(sealed.every(block => block.summary !== null && block.sample !== null && block.sample.reducedContextTokens !== null && block.sample.minimalContextTokens !== null && block.representation === 'raw')).toBe(true)
      expect(sealed.every(block => block.sample!.rawContextTokens > block.sample!.reducedContextTokens!)).toBe(true)
      for (let read = 0; read < 3; read++) {
        expect(await f.overview()).toEqual(before)
        expect(await f.blocks()).toEqual(blocks)
      }
      expect(f.agent.session.snapshotEvents()).toEqual(history)
      expect(f.agent.session.deriveMessages()).toEqual(messages)
      expect(f.trace).toEqual(trace)
      expect((await f.decisions()).every(task => task.endActivityId === null)).toBe(true)
    } finally { await f.dispose() }
  })

  it('keeps an unselected raw block in the whole Native plan while applying only the authorized replacement and retaining original provenance', async () => {
    const f = await fixture()
    try {
      await f.seed(2)
      const history = f.agent.session.snapshotEvents()
      f.setHook(async (request, kind) => {
        if (kind !== 'decision') return
        const prompt = request.messages.flatMap(message => message.content)
          .find(part => part.type === 'text' && part.text.includes('Targets (locate each block by its number and hash):\n'))
        if (prompt?.type !== 'text') throw new Error('Missing actual decision target list')
        const targets = JSON.parse(prompt.text.split('Targets (locate each block by its number and hash):\n')[1]!) as {id:number;hash:string}[]
        return (async function* () {
          yield {type:'block-end' as const,index:0,block:{type:'text' as const,text:JSON.stringify({decisions:targets.map(target=>({ id:target.id,hash:target.hash,
            representation:target.id===2?'raw':'reduced',rating:{retentionLevel:target.id===2?1:2}}))})}}
          yield {type:'finish' as const,reason:{kind:'stop' as const}}
        })()
      })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('apply only the first real target and retain the second raw')
      f.setHook(undefined)
      const blocks = (await f.blocks()).filter(block => block.sealActivityId !== null)
      expect(blocks.map(block => block.representation)).toEqual(['reduced', 'raw'])
      const task = (await f.decisions()).at(-1)!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })
      expect(detail.decision!.choices.map(choice => choice.targetRepresentation)).toEqual(['reduced', 'raw'])
      expect(detail.decision!.authorizedBlockNumbers).toEqual([blocks[0]!.blockNumber])
      expect(detail.decision!.receipts.map(receipt => receipt.blockNumber)).toEqual([blocks[0]!.blockNumber])
      expect(detail.decision!.plan).not.toBeNull()
      expect(task.compression).toMatchObject({ authorizedTargets: 1, receivedTargets: 1, completion: { afterMeasurementActivityId: expect.any(Number) } })
      expect(blocks[1]!.rating!.activityId).toBe(detail.decision!.activityId)
      const sent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(sent).toContain('Prepared public Runtime summary.')
      expect(sent).not.toContain('UNIQUE RAW BLOCK 1 '); expect(sent).toContain('UNIQUE RAW BLOCK 2 ')
      const raw = await executeTool(f.ctx, { agent: f.agent, name: 'fetch_block', arguments: { number: 1, detail: 'raw' }, signal: new AbortController().signal })
      expect(raw.isError).toBe(false)
      expect(JSON.stringify(raw.content)).toContain('UNIQUE RAW BLOCK 1 ')
      expect(f.agent.session.snapshotEvents().slice(0, history.length)).toEqual(history)
    } finally { await f.dispose() }
  })

  it('restores identical original samples, prices and calculator amounts from durable history without asking a model or resampling', async () => {
    const f = await fixture()
    let restored: Fixture | undefined
    try {
      await f.seed(2); await prepareWithoutDowngrade(f)
      const before = await f.overview(), blocks = await f.blocks(), history = f.agent.session.snapshotEvents(), messages = f.agent.session.deriveMessages()
      expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
      await f.stop()
      restored = await fixture({ root: f.root, resume: true, fixedCost: 17 })
      const after = await restored.overview(), current = await restored.blocks()
      expect(after.prices).toEqual(before.prices); expect(after.waiting).toEqual(before.waiting)
      expect(after.local).toEqual(before.local); expect(after.provider).toEqual(before.provider)
      expect(after.statistics).toEqual(before.statistics)
      expect(after.foregroundHistory).toEqual(before.foregroundHistory)
      for (const block of blocks.filter(block => block.sealActivityId !== null)) {
        const same = current.find(value => value.blockNumber === block.blockNumber)!
        expect(same.hash).toBe(block.hash); expect(same.sealActivityId).toBe(block.sealActivityId)
        expect(same.summary).toEqual(block.summary); expect(same.rating).toEqual(block.rating)
        expect(same.sample).toEqual(block.sample)
        expect(same.candidateMeasurementActivityId).toBe(block.candidateMeasurementActivityId)
      }
      expect(restored.agent.session.snapshotEvents().slice(0, history.length)).toEqual(history)
      expect(restored.agent.session.deriveMessages()).toEqual(messages)
      expect(restored.trace).toEqual([])
    } finally { try { await restored?.dispose() } finally { await f.dispose() } }
  })
})

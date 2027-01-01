import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ContextMeter } from '../../src/measurement/context-meter.js'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import { sentContext, unpricedResponse } from '../economic-reference.js'
import { summaryRecords } from '../preparation-record-fixture.js'
import { requestedBlocks } from '../preparation-hints.js'
import { decisionJsonChunks } from '../decision-json-fixture.js'
import { expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { maintenanceTask } from '../maintenance-context.js'
import { maintenanceInput, maintenancePublicFixture as fixture } from '../maintenance-public-fixture.js'

type Host = Awaited<ReturnType<typeof fixture>>

async function decision(f: Host, index: number) {
  const tasks = await f.decisions()
  const result = await f.ctx.shutter.readCallDetails(f.agent.id, {
    kind: 'decision-task',
    taskStartActivityId: tasks[index]!.startActivityId,
  })
  return result.decision!
}

// Keep the first block for a long time. The second is still worth shortening,
// but it must now meet the threshold on its own.
async function* choose(request: GenerateOptions): AsyncGenerator<StreamChunk> {
  const targets = JSON.parse(
    maintenanceTask(request)!.instruction.split(
      'Targets (locate each block by its number and hash):\n',
    )[1]!,
  ) as { id: number; hash: string }[]
  const decisions = targets.map(({ id, hash }) => ({
    id,
    hash,
    representation: id === 1 ? 'raw' : 'reduced',
    rating: { retentionLevel: id === 1 ? 4 : 2 },
  }))
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'text', text: JSON.stringify({ decisions }) },
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

it.each([undefined, { upper: 0.3 }])('raises the precheck threshold after a refusal and restores it on completion, with restart and fork (%j)', async rolloverTolerance => {
  const options = { seedRepetitions: 6000, fixedCost: 240000, ...(rolloverTolerance ? { rolloverTolerance } : {}) }
  const retryCost = rolloverTolerance === undefined ? 264000 : 312000
  let f = await fixture(options)
  const comparison = () => f.ctx.shutterUI.snapshot().footers.find(row => row.owner === f.agent.id)?.comparison
  const prepared = Promise.withResolvers<void>()
  const stop = f.ctx.on('shutter/maintenance-settled', (op) => {
    if (op.reference.kind === 'summary' && op.session === f.agent.session) prepared.resolve()
  })
  const instructions: string[] = []
  const answer = async (request: GenerateOptions, kind: string) => {
    if (kind !== 'decision') return
    instructions.push(maintenanceTask(request)!.instruction)
    return choose(request)
  }
  try {
    f.setHook(answer)
    await f.seed(2)
    await prepared.promise
    await f.settleForeground(f.agent)
    for (let i = 0; i < 6 && (await f.decisions()).length === 0; i++)
      await f.generate('wait for both candidates ' + i)
    await f.settleForeground(f.agent)
    const cut = f.agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')!
    const rejected = await decision(f, 0)
    expect(instructions).toHaveLength(1)
    expect(instructions[0]).toContain(JSON.stringify({ openBlock: 3, latestUserBlock: 3 }))
    expect(JSON.parse(instructions[0]!.trimEnd().split('\n').at(-1)!)).toEqual([1,2].map(id =>
      ({id, hash: expect.any(String), representation:'raw', minimal:'Public memory.'})))
    const blocks = await f.blocks()
    const block = blocks[1]!
    const sample = block.sample!
    const original = sample.rawContextTokens - sample.reducedContextTokens!
    const alternative = sample.rawContextTokens - sample.minimalContextTokens!
    expect(original).toBeGreaterThan(0)
    expect(alternative).toBeGreaterThan(0)
    expect(original).not.toBe(alternative)
    expect(rejected.force).toBe(false)
    expect(rejected.choices.map((choice) => choice.targetRepresentation)).toEqual([
      'raw',
      'reduced',
    ])
    expect(rejected.plan!.inputTokens).toBeLessThan(
      (await f.overview()).quality.current!.inputTokens,
    )
    expect(rejected.amounts.Kcache.amount).toBe(options.fixedCost)
    expect(rejected.amounts.Hkv.amount).toBeGreaterThan(0)
    expect(rejected.amounts.Hkv.amount).toBeLessThan(options.fixedCost)
    expect(rejected.amounts.Hquality.amount).toBe(0)
    expect(rejected.amounts.J).toEqual({ status: 'not-applicable', amount: null })
    expect(rejected.amounts.Bnow.amount).toBe(0)
    expect(rejected.authorizedBlockNumbers).toEqual([])
    expect(f.replacements()).toEqual([])
    expect(block.representation).toBe('raw')
    expect(block.candidateMeasurementActivityId).not.toBeNull()
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('UNIQUE RAW BLOCK 2')
    const before = await f.overview()
    // The entry comparison covered both candidates, before the model renewed one.
    expect(comparison()!.threshold).toBe(options.fixedCost)
    expect(comparison()!.benefit).toBeGreaterThan(options.fixedCost)
    expect(comparison()!.contextMeasurementActivityId).toBe(before.quality.current!.activityId)
    expect(before.waiting.Hkv.amount).toBe(rejected.amounts.Hkv.amount! + original)
    await f.dispose()
    f = await fixture({ ...options, root: f.root, resume: true })
    expect(comparison()).toBeUndefined()
    expect(await decision(f, 0)).toEqual(rejected)
    expect((await f.overview()).waiting).toEqual(before.waiting)
    expect((await f.blocks())[1]!.candidateMeasurementActivityId).toBe(
      block.candidateMeasurementActivityId,
    )
    expect(f.trace).toEqual([])
    f.setHook(answer)
    let waiting = before.waiting.Hkv.amount!
    while (waiting <= retryCost) {
      await f.generate('keep the second raw block for one more turn')
      await f.settleForeground(f.agent)
      expect(comparison()).toEqual({
        contextMeasurementActivityId: (await f.overview()).quality.current!.activityId,
        benefit: waiting,
        threshold: retryCost,
      })
      waiting += original
      expect((await f.overview()).waiting.Hkv.amount).toBe(waiting)
      expect(f.replacements()).toEqual([])
      expect(f.trace).not.toContain('decision')
    }
    // The larger configured margin spans at least one full settlement above K.
    if (rolloverTolerance) expect(waiting - original).toBeGreaterThan(options.fixedCost)
    await f.generate('now consider the remaining candidate')
    await f.settleForeground(f.agent)
    expect(await f.decisions()).toHaveLength(2)
    const accepted = await decision(f, 1)
    expect(accepted.choices.map((choice) => choice.targetRepresentation)).toEqual(['reduced'])
    expect(accepted.force).toBe(false)
    expect(accepted.amounts.Hkv.amount).toBe(waiting)
    expect(accepted.authorizedBlockNumbers).toEqual([2])
    expect(f.replacements()).toHaveLength(1)
    expect(comparison()).toBeUndefined()
    await f.generate('after the economic decision')
    await f.settleForeground(f.agent)
    for (const request of f.adapter.requests.slice(-2)) {
      const sent = JSON.stringify(request.messages)
      expect(sent).toContain('UNIQUE RAW BLOCK 1')
      expect(sent).not.toContain('UNIQUE RAW BLOCK 2')
      expect(sent).toContain('Prepared public Runtime summary.')
    }
    // A new candidate after the completion sees ordinary cost again.
    await f.generate(' advance the original history'.repeat(9500))
    await f.generate('check the new cycle')
    await f.settleForeground(f.agent)
    expect((await f.blocks())[1]!.expiryActivityId).not.toBeNull()
    expect(comparison()?.threshold).toBe(options.fixedCost)

    // Fork back to the refusal after the parent has compressed. Only the retained
    // decisions/completions can determine which threshold the child sees.
    const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const caller = createScope(consumer.ctx, {})
    try {
      const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut.seq, {
        sessionId: SessionId('retry-after-refusal'),
      })
      child.followup(maintenanceInput('Continue independently after the economic refusal'))
      await child.whenIdle()
      await f.settleForeground(child)
      expect(f.ctx.shutterUI.snapshot().footers.find(row => row.owner === child.id)?.comparison?.threshold).toBe(retryCost)
      expect(comparison()?.threshold).toBe(options.fixedCost)
    } finally {
      await caller.dispose()
    }
  } finally {
    stop()
    await f.dispose()
  }
}, 90000)

it('only a returning route with an uncached block and a miss premium triggers the decision, then its own request warms the block', async () => {
  const tariff = (missPrice: number) => ({
    fixedCost: 50000,
    tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice, outputPrice: 1 }],
  })
  const f = await fixture({
    seedRepetitions: 6000,
    rolloverPrices: { models: { fixed: tariff(0), cheap: tariff(0), costly: tariff(2) } },
  })
  const ready = Promise.withResolvers<void>()
  const stop = f.ctx.on('shutter/maintenance-settled', (op, success) => {
    if (op.reference.kind === 'summary' && success) ready.resolve()
  })
  try {
    for (const route of ['cheap', 'costly', 'fixed'] as const) {
      f.selectModel(route)
      await f.generate('establish a short prefix for ' + route)
    }
    const prior = sentContext(f.adapter.requests[1]!)
    expect(JSON.stringify(prior.messages)).toContain('establish a short prefix for costly')
    await f.seed(2)
    await ready.promise
    f.selectModel('cheap')
    await f.generate('return without a premium')
    await f.settleForeground(f.agent)
    const sample = (await f.blocks())[1]!.sample!
    const coldSaving = 2 * (sample.rawContextTokens - sample.reducedContextTokens!)
    expect(coldSaving).toBeGreaterThan(50000)
    expect((await f.overview()).waiting.Hkv.amount).toBe(0)
    expect(await f.decisions()).toEqual([])
    f.selectModel('costly')
    await f.generate('return with an uncached target')
    await f.settleForeground(f.agent)
    // No hit charges, no tier jumps, no quality decline. Only the uncached
    // saving can meet the threshold. Re-evaluation uses the decision's input.
    expect(f.trace.slice(-2)).toEqual(['decision', 'foreground'])
    const result = await decision(f, 0)
    expect(result.force).toBe(false)
    expect(result.amounts.Hkv.amount).toBe(0)
    expect(result.amounts.Hquality.amount).toBe(0)
    expect(result.amounts.J.status).toBe('not-applicable')
    expect(result.uncachedTargets.map((t) => t.classification)).toEqual(['cached', 'cached'])
    // The earlier costly request ends inside block 1. Verify the actual prefix
    // independently of the new decision's cache reference. Only block 2 is fully cold.
    const meter = new ContextMeter(nativeArtifacts.meter)
    try {
      const pair = await meter.inspect({
        inputs: [
          { id: 'prior', context: prior, blocks: [] },
          { id: 'now', context: sentContext(f.adapter.requests.at(-1)!), blocks: [] },
        ],
        comparisons: [{ id: 'prefix', left: 'prior', right: 'now' }],
      })
      const prefix = pair.comparisons[0]!.sharedPrefixTokens
      expect(prefix).toBeGreaterThan(result.uncachedTargets[0]!.rangeStart)
      expect(prefix).toBeLessThan(result.uncachedTargets[0]!.rangeEnd)
      expect(prefix).toBeLessThanOrEqual(result.uncachedTargets[1]!.rangeStart)
    } finally {
      await meter.dispose()
    }
    const precheck = f.ctx.shutterUI.snapshot().footers.find(row => row.owner === f.agent.id)?.comparison
    expect(precheck?.benefit).toBe(coldSaving)
    expect(result.amounts.Bnow.amount).toBe(0)
    expect(result.amounts.Kcache.amount).toBeGreaterThan(50000)
    expect(result.authorizedBlockNumbers).toEqual([])
    for (const route of ['costly', 'cheap', 'costly'] as const) {
      f.selectModel(route)
      await f.generate('normal request with a known reference on ' + route)
      await f.settleForeground(f.agent)
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('UNIQUE RAW BLOCK 1')
    }
    expect(await f.decisions()).toHaveLength(1)
    expect(f.replacements()).toEqual([])
  } finally {
    stop()
    await f.dispose()
  }
})

// Size the two model responses using only the real outgoing messages and the
// standalone tokenizer. Do not derive a cancelling pair from Shutter's samples.
async function balancedReports(f: Host, meter: ContextMeter) {
  const context = sentContext(f.adapter.requests.at(-1)!)
  const raw = await meter.countPrefix(context)
  async function reduction(number: number, text: string) {
    const start = context.messages.findIndex(
      (m) =>
        m.role === 'user' &&
        'source' in m &&
        m.source.kind === 'shutter-block-start' &&
        m.source.number === number,
    )
    const end = context.messages.findIndex(
      (m) =>
        m.role === 'user' &&
        'source' in m &&
        m.source.kind === 'shutter-block-end' &&
        m.source.number === number,
    )
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const id = number + '|' + (await f.blocks())[number - 1]!.hash.slice(0, 8) + '|reduced'
    const messages = [...context.messages]
    messages.splice(start, end - start + 1, {
      role: 'user',
      content: [
        {
          type: 'text',
          text: '<shutter_block_start:' + id + '>\n' + text + '\n<shutter_block_end:' + id + '>',
        },
      ],
    })
    return raw - (await meter.countPrefix({ ...context, messages }))
  }
  const gain = await reduction(1, 'short report')
  expect(gain).toBeGreaterThan(0)
  const padding = (await reduction(2, 'long report')) + gain
  const long = 'long report' + ' apple'.repeat(padding)
  expect(await reduction(2, long)).toBe(-gain)
  return { gain, long }
}

it('retains an unpriced contribution when the final decision selects only the positive half of a cancelling pair', async () => {
  const f = await fixture({ seedRepetitions: 950 })
  const meter = new ContextMeter(nativeArtifacts.meter)
  try {
    await f.seed(2)
    await f.settleForeground(f.agent)
    const { gain, long } = await balancedReports(f, meter)
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      const records = requestedBlocks(request).flatMap((t) =>
        summaryRecords(t.id, t.hash, t.id === 1 ? 'short report' : long, 'brief', 0, t.source_units),
      )
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'text', text: JSON.stringify({ records }) },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('both choices together give no reduction')
    await f.settleForeground(f.agent)
    const blocks = (await f.blocks()).slice(0, 2)
    expect(blocks.map((b) => b.sample!.rawContextTokens - b.sample!.reducedContextTokens!)).toEqual(
      [gain, -gain],
    )
    expect(blocks.every((b) => b.candidateMeasurementActivityId !== null)).toBe(true)
    expect((await decision(f, 0)).authorizedBlockNumbers).toEqual([])
    const stop = f.ctx.on('llm/stream', unpricedResponse, { prepend: true })
    try {
      await f.generate('both candidates wait through one unpriced call')
    } finally {
      stop()
    }
    await f.generate('another priced call')
    const whole = await f.settleForeground(f.agent)
    expect(whole.counts.find((c) => c.purpose === 'foreground')?.unassociatedSettlements).toBe(1)
    expect(whole.waiting.Hkv).toMatchObject({ status: 'known', amount: 0 })
    f.setHook(async (_, kind) => {
      if (kind !== 'decision') return
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield* decisionJsonChunks(
          blocks.map((b) => ({
            id: b.blockNumber,
            hash: b.hash.slice(0, 8),
            representation: b.blockNumber === 1 ? 'reduced' : 'raw',
            rating: { retentionLevel: 2 },
          })),
        )
      })()
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('only the first block is shorter')
    await f.settleForeground(f.agent)
    const final = await decision(f, 1)
    expect(final.force).toBe(true)
    expect(final.amounts.Hkv).toMatchObject({ status: 'unknown', amount: null })
    expect(final.authorizedBlockNumbers).toEqual([1])
    expect(final.receipts.map((r) => r.blockNumber)).toEqual([1])
    await f.generate('continue using only the selected representation')
    await f.settleForeground(f.agent)
    expect(f.replacements()).toHaveLength(1)
    for (const request of f.adapter.requests.slice(-2)) {
      const sent = JSON.stringify(request.messages)
      expect(sent).toContain('short report')
      expect(sent).not.toContain('UNIQUE RAW BLOCK 1')
      expect(sent).toContain('UNIQUE RAW BLOCK 2')
    }
  } finally {
    await Promise.all([f.dispose(), meter.dispose()])
  }
}, 60000)

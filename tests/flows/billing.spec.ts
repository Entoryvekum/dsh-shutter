import { maintenanceTask } from '../maintenance-context.js'
import { modelText } from '../maintenance-adversary.js'
import { expect, it, vi } from 'vitest'
import { ContextMeter, type MeterContext } from '../../src/measurement/context-meter.js'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import { generator, sentContext } from '../economic-reference.js'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import type { ActivityId } from '../../src/storage/primitives.js'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineContentToolFixture } from '../tool-fixture.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'

const tiers = [
  { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
]
const prices = {
  models: {
    fixed: { fixedCost: 100, tiers },
    costly: { fixedCost: 100, tiers: [{ ...tiers[0]!, missPrice: 3 }] },
  },
}
async function laterTool(description: string) {
  const f = await fixture()
  let unregister: (() => void) | undefined
  try {
    await f.seed()
    const name = 'ledger_lookup'
    expect(f.agent.session.requestHeader()?.tools?.some((tool) => tool.name === name)).toBe(false)
    unregister = f.ctx.tools.register(
      defineContentToolFixture({
        name,
        description,
        parameters: {},
        async execute() {
          return []
        },
      }),
    )
    await f.generate('make the new tool available only from here')
    expect(
      f.agent.session.requestHeader()?.tools?.find((tool) => tool.name === name)?.description,
    ).toBe(description)
    expect(f.agent.session.toolHistory()?.updates.length).toBeGreaterThan(0)
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('prepare the earlier block')
    const first = (await f.blocks())[0]!
    const before = sentContext(f.adapter.requests[0]!)
    const start = before.messages.findIndex(
      (m) => m.role === 'user' && 'source' in m && m.source.kind === 'shutter-block-start',
    )
    expect(start).toBeGreaterThanOrEqual(0)
    const meter = new ContextMeter(nativeArtifacts.meter)
    try {
      const expected = await meter.countPrefix({
        ...before,
        messages: before.messages.slice(0, start),
      })
      expect(first.sample!.prefixContextTokens).toBe(expected)
    } finally {
      await meter.dispose()
    }
    return first.sample!
  } finally {
    unregister?.()
    await f.dispose()
  }
}

it('a later tool declaration changes full input size but cannot move the beginning of an earlier block', async () => {
  const short = await laterTool('look up invoices')
  const long = await laterTool('look up invoices '.repeat(500))
  expect(long.rawContextTokens).toBeGreaterThan(short.rawContextTokens + 500)
  expect(long.prefixContextTokens).toBe(short.prefixContextTokens)
})
async function* reply(): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
  yield {
    type: 'usage',
    usage: { inputTokens: 17, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 11 },
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

it('a past route with expensive misses cannot charge the current flat-price route for compression', async () => {
  const cheap = { fixedCost: 1, tiers: [{ ...tiers[0]!, hitPrice: 1 }] }
  const f = await fixture({
    rolloverPrices: {
      models: { ...prices.models, cheap },
    },
  })
  try {
    await f.seed()
    f.selectModel('cheap')
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('use the flat-price route for compression')
    const [task] = await f.decisions()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: task!.startActivityId,
    })
    expect(detail.calls[0]?.route.model).toBe('cheap')
    expect(detail.decision?.authorizedBlockNumbers).toEqual([1])
    expect(detail.decision?.amounts.Bnow.amount).toBe(0)
    // Kcache stores all of K, including the fixed charge even with a zero miss premium.
    expect(detail.decision?.amounts.Kcache.amount).toBe(cheap.fixedCost)
    expect(detail.decision?.cacheEvidence.map((c) => c.routeId)).toEqual([
      detail.calls[0]!.route.routeId,
    ])
  } finally {
    await f.dispose()
  }
})

type Route = keyof typeof prices.models

// In the pinned V4.1 vocabulary each separated digit and each space is one token.
// Generate the bodies independently of both the measured lengths and provider usage.
function trajectory(seed: number) {
  const random = generator(seed)
  const digits = (n: number) => Array.from({ length: n }, () => random(10)).join(' ')
  const head: Route[] = ['fixed', 'fixed', 'costly', 'fixed']
  return Array.from({ length: 14 }, (_, index) => ({
    model: head[index] ?? (random(2) ? ('fixed' as const) : ('costly' as const)),
    prompt: 'step ' + index + ' ' + digits(1 + random(48)),
    reasoning: digits(1 + random(9)),
    visible: digits(1 + random(5)),
  }))
}

async function* scriptedReply(
  turn: ReturnType<typeof trajectory>[number],
): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: turn.reasoning } }
  yield { type: 'block-end', index: 1, block: { type: 'text', text: turn.visible } }
  yield {
    type: 'usage',
    usage: { inputTokens: 17, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 11 },
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

it.each([
  [0x2560, 1],
  [0xa317, 1],
  [0x2560, 0.5],
  [0xa317, 1.35],
])(
  'replays every sent input, original route and both bills through restart (seed %i, correction %s)',
  async (seed, correction) => {
    const turns = trajectory(seed)
    const configuredPrices = (factor: number) => ({
      models: Object.fromEntries(
        Object.entries(prices.models).map(([model, rule]) => [
          model,
          { ...rule, tokenCorrection: factor },
        ]),
      ),
    })
    const correctedPrices = configuredPrices(correction)
    let f = await fixture({ rolloverPrices: correctedPrices })
    const meter = new ContextMeter(nativeArtifacts.meter)
    const history: { model: Route; context: MeterContext }[] = []
    let localTotal = 0,
      providerTotal = 0,
      initialHits = 0
    try {
      for (const [index, turn] of turns.entries()) {
        if (index === 7) {
          const before = await f.overview()
          await f.dispose()
          f = await fixture({
            root: f.root,
            resume: true,
            rolloverPrices: configuredPrices(correction === 1 ? 1 : correction * 2),
          })
          expect(await f.overview()).toMatchObject({
            local: before.local,
            provider: before.provider,
          })
          expect(f.trace).toEqual([])
        }
        const starts: ActivityId[] = []
        const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
          if (notice.kind === 'committed' && notice.change.kind === 'foreground-request-start')
            starts.push(notice.change.activityId)
        })
        f.setHook(async (request, kind) => {
          expect(kind).toBe('foreground')
          expect(request.model).toBe(turn.model)
          history.push({ model: turn.model, context: sentContext(request) })
          return scriptedReply(turn)
        })
        try {
          f.selectModel(turn.model)
          await f.generate(turn.prompt)
          await f.settleForeground(f.agent)
        } finally {
          stop()
        }
        expect(starts).toHaveLength(1)
        expect(history).toHaveLength(index + 1)
        // Scan all earlier requests for the most recent same-route input, including
        // requests made by the previous process. Compare the complete encodings anew.
        const prior = history.slice(0, index).findLast((h) => h.model === turn.model)
        const actual = history[index]!.context
        const inspected = await meter.inspect({
          inputs: [
            { id: 'now', context: actual, blocks: [] },
            ...(prior ? [{ id: 'previous', context: prior.context, blocks: [] }] : []),
          ],
          comparisons: prior ? [{ id: 'shared', left: 'previous', right: 'now' }] : [],
        })
        const input = inspected.inputs[0]!.inputTokens
        const hits = prior ? inspected.comparisons[0]!.sharedPrefixTokens : 0
        if (index === 1) {
          expect(hits).toBeGreaterThan(0)
          initialHits = hits
        }
        if (index === 3) expect(hits).toBeGreaterThan(initialHits)
        const missPrice = turn.model === 'fixed' ? 1 : 3
        const factor = index < 7 || correction === 1 ? correction : correction * 2
        const local =
          Math.round(hits * factor) / 4 +
          (Math.round(input * factor) - Math.round(hits * factor)) * missPrice +
          Math.round((turn.visible.length + turn.reasoning.length) * factor) * 2
        const provider = 19 * missPrice + 3 / 4 + 22
        const result = await f.ctx.shutter.readCallDetails(f.agent.id, {
          kind: 'call',
          startActivityId: starts[0]!,
        })
        const call = result.calls[0]!
        expect(call, JSON.stringify({ seed, index, turn })).toMatchObject({
          route: { model: turn.model },
          local: {
            inputTokens: input,
            cacheRead: hits,
            cacheWrite: input - hits,
            reasoningTokens: turn.reasoning.length,
            visibleOutputTokens: turn.visible.length,
          },
          provider: { quantities: { uncachedInput: 17, cacheRead: 3, cacheWrite: 2, output: 11 } },
          localBill: { amount: local },
          providerBill: { amount: provider },
        })
        localTotal += local
        providerTotal += provider
        const overview = await f.overview()
        expect(overview.local.purposes.foreground.knownSubtotal).toBe(localTotal)
        expect(overview.provider.purposes.foreground.knownSubtotal).toBe(providerTotal)
      }
    } finally {
      await Promise.all([meter.dispose(), f.dispose()])
    }
  },
)

async function* timeout(): AsyncGenerator<StreamChunk> {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'Timed out before first token' } } }
}

it('charges output for the body only and computes quality costs from the same local readings', async () => {
  const f = await fixture({ rolloverPrices: prices })
  try {
    f.setHook(async () => reply())
    await f.generate('begin the baseline')
    f.setHook(async () => timeout())
    await f.generate('timeout after the input was sent')
    f.setHook(async () => reply())
    await f.generate('repeat the single token output')
    const view = await f.settleForeground(f.agent)
    const db = await maintenanceReadDatabase(f)
    try {
      // "ok" is token 633 in the shipped DeepSeek V4.1 vocabulary.
      const calls = db
        .prepare(
          "SELECT inputTokens,cacheRead,reasoningTokens,visibleOutputTokens FROM local_measurements WHERE kind='call' ORDER BY activityId",
        )
        .all()
      expect(calls).toHaveLength(3)
      expect(calls[1]!.inputTokens).toBeGreaterThan(0n)
      expect.soft(calls.map((c) => [c.reasoningTokens, c.visibleOutputTokens])).toEqual([
        [0n, 1n],
        [0n, 0n],
        [0n, 1n],
      ])
      const total = calls.reduce((sum, c) => sum + BigInt(String(c.inputTokens)), 0n)
      const hits = calls.reduce((sum, c) => sum + BigInt(String(c.cacheRead)), 0n)
      expect(view.local.purposes.foreground.amount).toBe(Number(total - hits) + Number(hits) * 0.25 + 4)
      expect(view.provider.purposes.foreground.status).toBe('unknown')
      const quality = db
        .prepare(
          'SELECT uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals',
        )
        .all()
      expect(quality).toEqual([
        {
          uncachedInput: 0n,
          cacheRead: hits,
          cacheWrite: total - hits,
          output: 2n,
          unresolvedCalls: 0n,
        },
      ])
    } finally {
      db.close()
    }
  } finally {
    await f.dispose()
  }
})

it('corrects real summary and decision bills while retaining raw call quantities and provider bills', async () => {
  const correction = 1.35
  const correctedPrices = {
    models: Object.fromEntries(
      Object.entries(prices.models).map(([model, rule]) => [
        model,
        { ...rule, tokenCorrection: correction },
      ]),
    ),
  }
  const f = await fixture({ rolloverPrices: correctedPrices })
  try {
    const stream = vi.spyOn(f.adapter, 'stream'),
      original = stream.getMockImplementation()!
    stream.mockImplementation(async function* (request) {
      for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
        if (request.purpose === 'compaction' && chunk.type === 'finish')
          yield {
            type: 'usage',
            usage: { inputTokens: 17, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 11 },
          }
        yield chunk
      }
    })
    await f.seed()
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('complete one real summary and decision')
    await f.generate('continue after the maintenance calls')
    await f.settleForeground(f.agent)
    const summaries = await f.summaries(),
      decisions = await f.decisions()
    expect(summaries.length).toBeGreaterThan(0)
    expect(decisions.length).toBeGreaterThan(0)
    const totals = { summary: 0, decision: 0 }
    for (const [purpose, tasks] of [
      ['summary', summaries],
      ['decision', decisions],
    ] as const) {
      for (const task of tasks) {
        const details = await f.ctx.shutter.readCallDetails(f.agent.id, {
          kind: purpose === 'summary' ? 'summary-task' : 'decision-task',
          taskStartActivityId: task.startActivityId,
        })
        expect(details.calls.length).toBeGreaterThan(0)
        for (const call of details.calls) {
          expect(call.originalPrice.tokenCorrection).toBe(correction)
          const raw = call.local!
          const correctedInput = Math.round(raw.inputTokens * correction)
          const tier = call.originalPrice.tiers.findLast(
            (tier) => tier.lowerBoundTokens <= correctedInput,
          )!
          const hits = Math.round(raw.cacheRead! * correction)
          const output = Math.round((raw.reasoningTokens! + raw.visibleOutputTokens!) * correction)
          const expected =
            hits * tier.hitPrice +
            (correctedInput - hits) * tier.missPrice +
            output * tier.outputPrice
          expect(call.localBill.amount).toBe(expected)
          totals[purpose] += expected
          const provider = call.provider!.quantities!
          const providerInput = provider.uncachedInput + provider.cacheRead + provider.cacheWrite
          const providerTier = call.originalPrice.tiers.findLast(
            (tier) => tier.lowerBoundTokens <= providerInput,
          )!
          expect(call.providerBill.amount).toBe(
            provider.cacheRead * providerTier.hitPrice +
              (provider.uncachedInput + provider.cacheWrite) * providerTier.missPrice +
              provider.output * providerTier.outputPrice,
          )
        }
      }
    }
    const overview = await f.overview()
    expect(overview.local.purposes.summary.amount).toBe(totals.summary)
    expect(overview.local.purposes.decision.amount).toBe(totals.decision)
  } finally {
    await f.dispose()
  }
})

it.each([1, 1.5])(
  'rebuilds corrected foreground quality from raw readings at the message fork and after reopening (%s)',
  async (correction) => {
    const correctedPrices = {
      models: Object.fromEntries(
        Object.entries(prices.models).map(([model, rule]) => [
          model,
          { ...rule, tokenCorrection: correction },
        ]),
      ),
    }
    const f = await fixture({ rolloverPrices: correctedPrices })
    const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const caller = createScope(consumer.ctx, {})
    async function totals(host: typeof f, sessionId = host.agent.id) {
      const db = await maintenanceReadDatabase(host, sessionId)
      try {
        return db
          .prepare(
            'SELECT uncachedInput, cacheRead, cacheWrite, output, unresolvedCalls FROM quality_usage_totals',
          )
          .all()
      } finally {
        db.close()
      }
    }
    let reopened: typeof f | undefined
    try {
      f.setHook(async () => reply())
      await f.generate('one local token with eleven reported by the provider')
      await f.settleForeground(f.agent)
      const expected = await totals(f)
      const db = await maintenanceReadDatabase(f)
      try {
        const raw = db
          .prepare("SELECT inputTokens,cacheRead FROM local_measurements WHERE kind='call'")
          .get()!
        const correctedInput = BigInt(Math.round(Number(raw.inputTokens) * correction))
        const correctedRead = BigInt(Math.round(Number(raw.cacheRead) * correction))
        expect(expected).toEqual([
          {
            uncachedInput: 0n,
            cacheRead: correctedRead,
            cacheWrite: correctedInput - correctedRead,
            output: BigInt(Math.round(correction)),
            unresolvedCalls: 0n,
          },
        ])
      } finally {
        db.close()
      }
      const cut = f.agent.session
        .snapshotEvents()
        .findLast((event) => deriveEventMessage(event) !== null)!
      const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut.seq, {
        sessionId: SessionId('local-quality-child'),
      })
      expect(await totals(f, child.id)).toEqual(expected)
      expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
      await caller.dispose()
      await f.dispose()
      reopened = await fixture({ root: f.root, resume: true, rolloverPrices: correctedPrices })
      expect(await totals(reopened)).toEqual(expected)
      expect(reopened.trace).toEqual([])
    } finally {
      try {
        await caller.dispose()
      } finally {
        try {
          await reopened?.dispose()
        } finally {
          await f.dispose()
        }
      }
    }
  },
)

it('reuses a declined downgrade for planning without applying it or changing its waiting sample', async () => {
  // Two reduced blocks justify a decision together. Renew one and propose hiding the
  // other. Its original reduced-to-minimal waiting credit cannot pay for a decision alone.
  const f = await fixture({
    reducedSummary: 'detail '.repeat(5000),
    minimalSummary: 'memory '.repeat(2000),
    fixedCost: 12000,
  })
  const plans: number[] = []
  const unwatch = f.sql.watch({
    beforeSend(command) {
      if (command.kind === 'capture-precheck-economics') plans.push(command.input.planInputTokens)
    },
  })
  try {
    await f.seed(2)
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('reduce both blocks')
    expect((await f.blocks()).slice(0, 2).map((b) => b.representation)).toEqual([
      'reduced',
      'reduced',
    ])
    await f.generate('age '.repeat(33000))
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      const targets = JSON.parse(
        maintenanceTask(request)!.instruction.trimEnd().split('\n').at(-1)!,
      ) as { id: number; hash: string }[]
      return modelText(
        JSON.stringify({
          decisions: targets.map(({ id, hash }) =>
            id === 1
              ? { id, hash, representation: 'reduced', rating: { retentionLevel: 4 } }
              : { id, hash, representation: 'hidden' },
          ),
        }),
      )
    })
    for (let i = 0; i < 5 && (await f.decisions()).length === 1; i++)
      await f.generate('accrue another foreground settlement')
    const [, second] = await f.decisions()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: second!.startActivityId,
    })
    expect(detail.decision?.choices[1]?.targetRepresentation).toBe('hidden')
    expect(detail.decision?.authorizedBlockNumbers).toEqual([])
    const prior = (await f.blocks())[1]!
    expect(prior.candidateMeasurementActivityId).not.toBeNull()
    const sample = prior.sample!
    const initialSavings = sample.reducedContextTokens! - sample.minimalContextTokens!
    expect(initialSavings).toBeGreaterThan(2900)
    expect(initialSavings).toBeLessThan(3100)
    // Two settled foreground calls at unit hit price. H still uses the original sample.
    expect(detail.decision!.amounts.Hkv.amount).toBe(2 * initialSavings)
    plans.length = 0
    await f.generate('evaluate the same candidate again')
    const current = (await f.blocks())[1]!
    const context = (await f.overview()).quality.current!.inputTokens
    expect(context - plans[0]!).toBeGreaterThan(4900)
    expect(current.candidateMeasurementActivityId).toBe(prior.candidateMeasurementActivityId)
    expect(current.representation).toBe('reduced')
    expect(f.replacements()).toHaveLength(2)
  } finally {
    unwatch()
    await f.dispose()
  }
})

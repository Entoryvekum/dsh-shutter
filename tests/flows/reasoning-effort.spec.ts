import { expect, it, vi } from 'vitest'
import { ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ContextMeter, type MeterContext } from '../../src/measurement/context-meter.js'
import type { ActivityId } from '../../src/storage/primitives.js'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import {
  maintenancePublicFixture as fixture,
  maintenanceInput,
} from '../maintenance-public-fixture.js'
import { sentContext } from '../economic-reference.js'

type Host = Awaited<ReturnType<typeof fixture>>
const route = { provider: 'startup-test', model: 'fixed' }
const high = ReasoningEffortId('high')
const extended = ReasoningEffortId('extended')
function setup(host: Pick<Host, 'adapter'>) {
  vi.spyOn(host.adapter, 'resolveModel').mockImplementation(async (provider, id) => ({
    provider,
    id,
    name: id,
    context: { contextWindow: 1_000_000 },
    reasoning: { efforts: [high, extended].map((id) => ({ id, name: id })), defaultEffort: high },
  }))
}
function context(request: GenerateOptions, effort: NonNullable<MeterContext['reasoningEffort']>) {
  const { reasoningEffort: _, ...rest } = request
  expect(request).not.toHaveProperty('meterEffort')
  return { ...sentContext(rest), reasoningEffort: effort }
}
async function* reply(): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
  yield {
    type: 'usage',
    usage: { inputTokens: 17, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 11 },
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

it('sends custom effort unchanged and bills it as high by default, then continues twice', async () => {
  const f = await fixture({ setup })
  const meter = new ContextMeter(nativeArtifacts.meter)
  const starts: ActivityId[] = []
  const sent: GenerateOptions[] = []
  const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
    if (notice.kind === 'committed' && notice.change.kind === 'foreground-request-start')
      starts.push(notice.change.activityId)
  })
  f.setHook(async (request) => {
    sent.push(request)
    return reply()
  })
  try {
    for (const reasoningEffort of [high, extended, high, high]) {
      f.agent.model.select({ ...route, reasoningEffort })
      await f.generate('select ' + reasoningEffort)
      await f.settleForeground(f.agent)
    }
    expect(sent.map((r) => r.reasoningEffort)).toEqual([high, extended, high, high])
    expect(starts).toHaveLength(4)
    const inspected = await meter.inspect({
      inputs: sent.map((r, i) => ({ id: String(i), context: context(r, 'high'), blocks: [] })),
      comparisons: [],
    })
    for (const [i, startActivityId] of starts.entries()) {
      const [call] = (
        await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'call', startActivityId })
      ).calls
      expect(call).toMatchObject({
        local: { inputTokens: inspected.inputs[i]!.inputTokens },
        localBill: { amount: inspected.inputs[i]!.inputTokens + 2 },
        providerBill: { amount: 44 },
        cacheInput: { referenceInputHash: inspected.inputs[i - 1]?.inputHash ?? null },
      })
    }
  } finally {
    stop()
    await Promise.all([f.dispose(), meter.dispose()])
  }
})

it('keeps the original mapped prefix after changing the map, reopening and forking', async () => {
  let f = await fixture({
    setup,
    reasoningEffortMapping: {
      models: { fixed: { extended: 'max' } },
      providers: { 'startup-test': { fixed: { extended: 'low' } } },
    },
  })
  const meter = new ContextMeter(nativeArtifacts.meter)
  try {
    f.agent.model.select({ ...route, reasoningEffort: extended })
    await f.seed()
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('apply the chosen representation')
    await f.settleForeground(f.agent)
    expect(f.replacements()).toHaveLength(1)
    expect(f.adapter.maintenanceRequests.map((r) => r.reasoningEffort)).toEqual([
      extended,
      extended,
    ])
    const last = f.adapter.requests.at(-1)!
    const history = await meter.inspect({
      inputs: [...f.adapter.maintenanceRequests, last].map((r, i) => ({
        id: String(i),
        context: context(r, 'low'),
        blocks: [],
      })),
      comparisons: [],
    })
    const task = (await f.decisions())[0]!
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: task.startActivityId,
    })
    expect(detail.calls[0]!.cacheInput.referenceInputHash).toBe(history.inputs[0]!.inputHash)
    expect(detail.calls[0]!.local?.inputTokens).toBe(history.inputs[1]!.inputTokens)
    const cut = f.agent.session.snapshotEvents().findLast((e) => deriveEventMessage(e) !== null)!
    expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
    await f.dispose()
    f = await fixture({
      setup,
      root: f.root,
      resume: true,
      reasoningEffortMapping: { models: { fixed: { extended: 'max' } } },
    })
    const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const caller = createScope(consumer.ctx, {})
    try {
      const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut.seq, {
        sessionId: SessionId('effort-child'),
      })
      const starts: ActivityId[] = []
      const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
        if (notice.kind === 'committed' && notice.change.kind === 'foreground-request-start')
          starts.push(notice.change.activityId)
      })
      try {
        for (const agent of [child, f.agent]) {
          agent.model.select({ ...route, reasoningEffort: extended })
          agent.followup(maintenanceInput('after changing local settings'))
          await agent.whenIdle()
          await f.settleForeground(agent)
          const sent = f.adapter.requests.at(-1)!
          expect(sent.reasoningEffort).toBe(extended)
          const pair = await meter.inspect({
            inputs: [
              { id: 'old', context: context(last, 'low'), blocks: [] },
              { id: 'new', context: context(sent, 'max'), blocks: [] },
            ],
            comparisons: [{ id: 'compare', left: 'old', right: 'new' }],
          })
          const [call] = (
            await f.ctx.shutter.readCallDetails(agent.id, {
              kind: 'call',
              startActivityId: starts.at(-1)!,
            })
          ).calls
          expect(call).toMatchObject({
            cacheInput: {
              referenceInputHash: history.inputs[2]!.inputHash,
              sharedPrefixTokens: pair.comparisons[0]!.sharedPrefixTokens,
            },
            local: { inputTokens: pair.inputs[1]!.inputTokens },
          })
        }
        expect(starts).toHaveLength(2)
      } finally {
        stop()
      }
    } finally {
      await caller.dispose()
    }
  } finally {
    await Promise.all([f.dispose(), meter.dispose()])
  }
})

import { LlmError, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import {
  maintenancePublicFixture as fixture,
  retryAtNextRequest,
} from '../maintenance-public-fixture.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { requestedBlocks } from '../preparation-hints.js'
import { waitForExecution } from '../../src/runtime/execution.js'

it.each(['max-tokens', 'whole-batch redo'] as const)(
  'keeps the original summary route after a returned response and before %s, including cold reads',
  async (mode) => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const requests: GenerateOptions[] = []
    let watched = false,
      generation: Promise<void> | undefined
    let restored: Awaited<ReturnType<typeof fixture>> | undefined
    const stopError = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
    // This transient gate forwards the original validation command once. It neither writes
    // summary facts nor supplies a completion: the response/end have already been accepted.
    const stop = f.sql.watch({
      beforeSend(command) {
        if (command.kind !== 'record-summary-validation' || watched) return
        watched = true
        entered.resolve()
        return release.promise
      },
    })
    try {
      await f.seed(2)
      const originals = (await f.blocks()).filter((block) => block.sealActivityId !== null)
      f.setHook(async (request, kind) => {
        // Leave the initial rating observable; a successful later decision would renew it.
        if (kind === 'decision')
          throw new LlmError('Inspect the initial summary clock', 'AUTH')
        if (kind !== 'preparation') return
        requests.push(request)
        const round = requests.length
        const records = requestedBlocks(request).flatMap((target) => {
          const audit = auditFixture(
            target.id,
            target.hash,
            mode === 'whole-batch redo' && round === 1
              ? 'Repeated cross-block material. '.repeat(60)
              : `Distinct accepted evidence for original block ${target.id}.`,
            `Memory for block ${target.id}.`,
            0,
            target.source_units,
          )
          if (mode === 'whole-batch redo') return audit
          return audit.filter((record) =>
            round === 1
              ? target.id === 1 || record.type === 'inventory'
              : target.id === 2 && record.type !== 'inventory',
          )
        })
        return (async function* (): AsyncGenerator<StreamChunk> {
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'text', text: JSON.stringify({ records }) },
          }
          yield {
            type: 'usage',
            usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 },
          }
          yield {
            type: 'finish',
            reason: { kind: mode === 'max-tokens' && round === 1 ? 'max-tokens' : 'stop' },
          }
        })()
      })
      f.ctx.shutter.requestRollover(f.agent.session)
      generation = f.generate(
        'repair the originally fixed summary after the model selection changes',
      )
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      expect(requests.map((request) => request.model)).toEqual(['fixed'])
      f.selectModel('cheap')
      release.resolve()
      await generation

      const task = (await f.summaries())[0]!
      const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
        kind: 'summary-task',
        taskStartActivityId: task.startActivityId,
      })
      expect(requests.map((request) => request.model)).toEqual(['fixed', 'fixed'])
      expect(detail.calls.map((call) => call.route.model)).toEqual(['fixed', 'fixed'])
      expect(detail.calls.map((call) => call.originalPrice)).toMatchObject([
        f.config.rolloverPrices.models!.fixed,
        f.config.rolloverPrices.models!.fixed,
      ])
      expect(detail.calls[1]!.originalPrice).toEqual(detail.calls[0]!.originalPrice)
      expect(detail.calls[1]!.generationOptions).toEqual(detail.calls[0]!.generationOptions)
      expect(detail.calls[1]!.startActivityId).toBeGreaterThan(detail.calls[0]!.end!.activityId)
      expect(detail.calls[1]!.baseCallStartActivityId).toBeNull()
      expect(
        detail.calls.every(
          (call) =>
            call.local !== null && call.provider !== null && call.pendingCalculations.length === 0,
        ),
      ).toBe(true)
      expect(detail.calls[0]!.validations[0]!.targets.map((target) => target.status)).toEqual(
        mode === 'max-tokens' ? ['accepted', 'partial'] : ['retry-batch', 'retry-batch'],
      )
      expect(detail.summaryResults.map((result) => result.blockNumber)).toEqual([1, 2])
      expect(task.endActivityId).not.toBeNull()
      const blocks = (await f.blocks()).filter((block) => block.sealActivityId !== null)
      expect(
        blocks.every((block) => block.summary!.completionActivityId === task.endActivityId),
      ).toBe(true)
      expect(
        blocks.every(
          (block) =>
            block.rating!.foregroundHistoryMeasurementActivityId ===
            originals.at(-1)!.foregroundHistoryMeasurementActivityId,
        ),
      ).toBe(true)
      if (mode === 'whole-batch redo') {
        expect(JSON.stringify(requests[1]!.messages)).not.toContain(
          'Repeated cross-block material.',
        )
        expect(
          detail.summaryResults.map((result) => result.acceptedAtValidationActivityId),
        ).toEqual([
          detail.calls[1]!.validations[0]!.activityId,
          detail.calls[1]!.validations[0]!.activityId,
        ])
      }
      await f.generate('the next normal turn uses the newly selected route')
      expect(f.adapter.requests.at(-1)!.model).toBe('cheap')
      await f.stop()
      restored = await fixture({ root: f.root, resume: true })
      const cold = await restored.ctx.shutter.readCallDetails(restored.agent.id, {
        kind: 'summary-task',
        taskStartActivityId: task.startActivityId,
      })
      expect(cold.calls).toEqual(detail.calls)
      expect(cold.summaryResults).toEqual(detail.summaryResults)
      expect(restored.trace).toEqual([])
    } finally {
      release.resolve()
      try {
        await generation
      } finally {
        stop()
        stopError()
        try {
          await restored?.dispose()
        } finally {
          await f.dispose()
        }
      }
    }
  },
)

it('keeps error-interaction retry on A and starts explicit recovery on B without rewriting A facts', async () => {
  const f = await fixture()
  const requests: GenerateOptions[] = []
  let failures = 0
  let restored: Awaited<ReturnType<typeof fixture>> | undefined
  const stop = f.ctx.on('shutter/maintenance-error', async (error) => {
    expect(error.reference?.kind).toBe('summary')
    failures++
    if (failures === 1) {
      f.selectModel('cheap')
      return 'retry' as const
    }
    return 'silence' as const
  })
  try {
    await f.seed(2)
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      requests.push(request)
      throw new LlmError('Summary route A unavailable', 'AUTH')
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('retry in the existing summary execution, then explicitly silence')
    expect(failures).toBe(2)
    expect(requests.map((request) => request.model)).toEqual(['fixed', 'fixed'])
    const failed = await f.summaries()
    expect(failed).toHaveLength(2)
    expect(failed.every((task) => task.endActivityId === null)).toBe(true)
    const historical = await Promise.all(
      failed.map((task) =>
        f.ctx.shutter.readCallDetails(f.agent.id, {
          kind: 'summary-task',
          taskStartActivityId: task.startActivityId,
        }),
      ),
    )
    expect(historical.map((detail) => detail.calls[0]!.route.model)).toEqual(['fixed', 'fixed'])
    expect(historical.map((detail) => detail.calls[0]!.originalPrice)).toMatchObject([
      f.config.rolloverPrices.models!.fixed,
      f.config.rolloverPrices.models!.fixed,
    ])
    expect(failed[1]!.anchor).toEqual(failed[0]!.anchor)
    expect(failed[1]!.sourceEndActivityId).toBe(failed[0]!.sourceEndActivityId)
    expect(failed[1]!.basisActivityId).toBe(failed[0]!.basisActivityId)
    expect(failed[1]!.blockNumbers).toEqual(failed[0]!.blockNumbers)
    const silence = (await f.overview()).maintenance.instruction!
    expect(silence.kind).toBe('silence')

    f.setHook(async (request, kind) => {
      if (kind === 'preparation') requests.push(request)
    })
    expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
    const completed = (await f.summaries()).find((task) => task.endActivityId !== null)!
    const recovered = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'summary-task',
      taskStartActivityId: completed.startActivityId,
    })
    expect(requests.map((request) => request.model)).toEqual(['fixed', 'fixed', 'cheap'])
    expect(recovered.calls[0]!.route.model).toBe('cheap')
    expect(recovered.calls[0]!.originalPrice).toMatchObject(f.config.rolloverPrices.models!.cheap!)
    expect(completed.anchor).toEqual(failed[0]!.anchor)
    expect(completed.sourceEndActivityId).toBe(failed[0]!.sourceEndActivityId)
    expect(completed.basisActivityId).toBe(failed[0]!.basisActivityId)
    expect(completed.blockNumbers).toEqual(failed[0]!.blockNumbers)
    expect((await f.overview()).maintenance).toMatchObject({
      mode: 'normal',
      instruction: { kind: 'resume', resumesActivityId: silence.activityId },
    })
    for (const [index, task] of failed.entries()) {
      const after = await f.ctx.shutter.readCallDetails(f.agent.id, {
        kind: 'summary-task',
        taskStartActivityId: task.startActivityId,
      })
      expect(after.calls).toEqual(historical[index]!.calls)
    }
    await f.stop()
    restored = await fixture({ root: f.root, resume: true })
    const cold = await restored.ctx.shutter.readCallDetails(restored.agent.id, {
      kind: 'summary-task',
      taskStartActivityId: completed.startActivityId,
    })
    expect(cold.calls).toEqual(recovered.calls)
    expect(cold.summaryResults).toEqual(recovered.summaryResults)
    expect((await restored.overview()).maintenance.instruction).toMatchObject({
      kind: 'resume',
      resumesActivityId: silence.activityId,
    })
    expect(restored.trace).toEqual([])
  } finally {
    stop()
    try {
      await restored?.dispose()
    } finally {
      await f.dispose()
    }
  }
})

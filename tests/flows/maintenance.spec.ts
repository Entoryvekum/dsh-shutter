import { readFileSync } from 'node:fs'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import { LlmError, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { maintenancePublicFixture as fixture } from '../maintenance-public-fixture.js'
import { duplicateCalls, modelText, summaryPart } from '../maintenance-adversary.js'
import { maintenanceTask, readDecisionTargets } from '../maintenance-context.js'

it('keeps the summary model through a repair and uses the new selection on the next turn', async () => {
  const f = await fixture()
  const models: string[] = []
  try {
    await f.seed()
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      models.push(request.model)
      if (models.length === 1) {
        f.selectModel('cheap')
        return modelText('invalid')
      }
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('start the originally selected model')
    await f.generate('use new model for the next turn')
    expect(models).toEqual(['fixed', 'fixed'])
    const prompt = maintenanceTask(f.adapter.maintenanceRequests[0]!)!.instruction
    const authored = readFileSync(
      new URL('../../prompt/batch.md', import.meta.url),
      'utf8',
    ).replaceAll('\r\n', '\n')
    const [prefix, suffix] = authored.split('${JSON.stringify(block_index)}')
    expect(prompt.startsWith(prefix!)).toBe(true)
    expect(prompt.endsWith(suffix!)).toBe(true)
    const index = JSON.parse(prompt.slice(prefix!.length, -suffix!.length))
    expect(index[0].source_units[0][1][0]).toBe('1.1')
    const example = JSON.parse(prompt.split('```json\n')[1]!.split('\n```')[0]!)
    expect(example.records.map((row: { kind: string }) => row.kind)).toEqual([
      'reduced',
      'minimal',
      'rating',
    ])
    expect(f.adapter.requests.at(-1)?.model).toBe('cheap')
    const [task] = await f.summaries()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'summary-task',
      taskStartActivityId: task!.startActivityId,
    })
    expect(detail.calls.map((call) => call.route.model)).toEqual(models)
    expect(detail.calls.map((call) => call.validations[0]?.targets[0]?.status)).toEqual([
      'rejected',
      'accepted',
    ])
  } finally {
    await f.dispose()
  }
})

it('cancelling a foreground wait preserves an independent background summary', async () => {
  const f = await fixture()
  const done = Promise.withResolvers<boolean>()
  const off = f.ctx.on('shutter/maintenance-settled', (op, complete) => {
    if (op.session === f.agent.session && op.reference.kind === 'summary') done.resolve(complete)
  })
  try {
    await f.seed()
    f.setHook(async (_request, kind) => {
      if (kind === 'preparation') f.agent.cancel({ kind: 'user' })
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('cancel foreground while waiting')
    expect(await done.promise).toBe(true)
    expect((await f.blocks())[0]?.summary).toBeTruthy()
    expect(f.replacements()).toHaveLength(0)
    f.setHook(undefined)
    await f.generate('resume after background completion')
    expect(await f.summaries()).toHaveLength(1)
    expect((await f.blocks())[0]?.representation).toBe('reduced')
  } finally {
    off()
    await f.dispose()
  }
})

it('revokes a registered manual compression when an independent background summary enters silence', async () => {
  // The fixed cost keeps automatic decisions ineligible. A decision after
  // recovery would therefore reveal an old click leaking into a new request.
  const f = await fixture({ seedRepetitions: 11000, fixedCost: 1_000_000 })
  const entered = Promise.withResolvers<void>()
  const fail = Promise.withResolvers<void>()
  const muted = Promise.withResolvers<number>()
  const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
    if (
      notice.kind === 'committed' &&
      notice.sessionId === f.agent.id &&
      notice.change.kind === 'maintenance-instruction'
    )
      muted.resolve(notice.change.activityId)
  })
  const silence = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  try {
    f.setHook(async (_request, kind) => {
      if (kind !== 'preparation') return
      entered.resolve()
      await fail.promise
      throw new LlmError('background unavailable', 'AUTH')
    })
    await f.seed()
    await waitForExecution(entered.promise, AbortSignal.timeout(10000))
    f.ctx.shutter.requestRollover(f.agent.session)
    fail.resolve()
    const activityId = await waitForExecution(muted.promise, AbortSignal.timeout(10000))
    expect((await f.overview()).maintenance).toMatchObject({
      mode: 'silenced',
      instruction: { kind: 'silence', activityId },
    })
    f.setHook(undefined)
    const offset = f.trace.length
    const [result] = await Promise.all([
      f.ctx.shutter.retryMaintenance(f.agent.id),
      f.generate('recover before spending any pending click'),
    ])
    expect(result).toEqual({ status: 'resumed' })
    await f.generate('normal continuation after resume')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(offset)).toEqual(['preparation', 'foreground', 'foreground'])
    expect(await f.decisions()).toHaveLength(0)
    expect(f.replacements()).toHaveLength(0)
    for (const request of f.adapter.requests.slice(-2))
      expect(JSON.stringify(request.messages)).toContain('UNIQUE RAW BLOCK 1')

    // Prove the same block would be compressed by a fresh click.
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('a new manual request')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(offset + 3)).toEqual(['decision', 'foreground'])
    expect(f.replacements()).toHaveLength(1)
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1')
  } finally {
    fail.resolve()
    silence()
    stop()
    await f.dispose()
  }
}, 60000)

it('user cancellation during a decision retains usage without a model failure', async () => {
  const f = await fixture()
  const failures: string[] = []
  const stop = f.ctx.on('shutter/maintenance-error', async () => {
    failures.push('prompt')
    return 'silence' as const
  })
  try {
    await f.seed()
    let aborted = false
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield {
          type: 'usage',
          usage: { inputTokens: 23, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }
        f.agent.cancel({ kind: 'user' })
        aborted = request.signal!.aborted
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { code: 'aborted', message: 'user stopped generation' },
          },
        }
      })()
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('stop while maintenance is running')
    f.setHook(undefined)
    expect(aborted).toBe(true)
    const [task] = await f.decisions()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: task!.startActivityId,
    })
    const call = detail.calls.at(-1)!
    expect.soft(call.end?.kind).toBe('cancelled')
    expect.soft(call.validations).toEqual([])
    expect.soft(call.provider?.quantities).toMatchObject({ uncachedInput: 23, output: 2 })
    expect.soft(failures).toEqual([])
    expect(f.replacements()).toHaveLength(0)
    expect.soft((await f.overview()).maintenance.mode).toBe('normal')
    await f.generate('keep working after cancellation')
    await f.settleForeground(f.agent)
    expect(JSON.stringify(f.adapter.requests.at(-1)?.messages)).toContain(
      'keep working after cancellation',
    )
    expect((await f.blocks())[0]?.representation).toBe('reduced')
  } finally {
    stop()
    await f.dispose()
  }
})

it('repairs only illegal transitions and ratings and persists the corrected levels through restart', async () => {
  let f = await fixture()
  try {
    await f.seed(4)
    const blocks = await f.blocks()
    const proposal = (id: number, representation: string, retentionLevel: number) => ({
      id,
      hash: blocks[id - 1]!.hash.slice(0, 8),
      representation,
      rating: { retentionLevel },
    })
    const requests: GenerateOptions[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      requests.push(request)
      const decisions =
        requests.length === 1
          ? [
              proposal(1, 'raw', 4),
              proposal(2, 'reduced', 1),
              proposal(3, 'minimal', 3),
              { id: 4, hash: blocks[3]!.hash.slice(0, 8), representation: 'hidden' },
            ]
          : [proposal(2, 'reduced', 2), proposal(3, 'reduced', 2), proposal(4, 'reduced', 2)]
      return modelText(JSON.stringify({ decisions }))
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('repair invalid ratings before applying any replacements')
    await f.settleForeground(f.agent)
    expect(requests).toHaveLength(2)
    const targets = [1, 2, 3, 4].map((id) => ({
      id,
      hash: blocks[id - 1]!.hash.slice(0, 8),
      minimal: 'Public memory.',
      representation: 'raw',
    }))
    for (const request of requests) {
      const instruction = maintenanceTask(request)!.instruction
      expect(readDecisionTargets(instruction)).toEqual(targets)
      expect(instruction.split('Block  Current  Hash  Allowed choices\n').at(-1)!.trimEnd().split('\n')).toEqual(
        targets.map(({ id, hash }) => `${id} raw ${hash} -> raw(1–4), reduced(2–4)`),
      )
    }
    const feedback = requests[1]!.messages
      .flatMap((message) =>
        message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
      )
      .join('\n')
    expect(feedback).toContain(
      'Block 2: For reduced, set rating.retentionLevel to an integer from 2 through 4.',
    )
    for (const id of [3, 4])
      expect(feedback).toContain(`Block ${id}: For a raw block, choose raw or reduced.`)
    const remaining = [2, 3, 4].map((id) => ({ id, hash: blocks[id - 1]!.hash.slice(0, 8) }))
    expect(feedback).toContain(
      `Submit only the remaining blocks: ${JSON.stringify(remaining)}. Accepted blocks: [1].`,
    )
    const tasks = await f.decisions()
    expect(tasks).toHaveLength(1)
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: tasks[0]!.startActivityId,
    })
    expect(detail.calls).toHaveLength(2)
    expect(detail.decision!.authorizedBlockNumbers).toEqual([2, 3, 4])
    const expected = [
      { representation: 'raw', rating: { retentionLevel: 4 } },
      { representation: 'reduced', rating: { retentionLevel: 2 } },
      { representation: 'reduced', rating: { retentionLevel: 2 } },
      { representation: 'reduced', rating: { retentionLevel: 2 } },
    ]
    expect((await f.blocks()).slice(0, 4)).toMatchObject(expected)
    expect(f.replacements()).toHaveLength(3)
    await f.dispose()
    f = await fixture({ root: f.root, resume: true })
    await f.generate('continue after the corrected decision')
    await f.settleForeground(f.agent)
    expect((await f.blocks()).slice(0, 4)).toMatchObject(expected)
    expect(f.trace).toEqual(['foreground'])
    expect(f.replacements()).toHaveLength(3)

    // Age the three L2 blocks through real inputs, then hide one directly from reduced.
    await f.generate('age '.repeat(33000))
    const later: GenerateOptions[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      later.push(request)
      const targets = readDecisionTargets(maintenanceTask(request)!.instruction)
      const decisions =
        later.length === 1
          ? [
              proposal(2, 'minimal', 2),
              { id: 3, hash: blocks[2]!.hash.slice(0, 8), representation: 'hidden' },
              proposal(4, 'reduced', 4),
              ...targets
                .filter((t) => t.id > 4)
                .map(({ id, hash }) => ({
                  id,
                  hash,
                  representation: 'raw',
                  rating: { retentionLevel: 4 },
                })),
            ]
          : [proposal(2, 'minimal', 3)]
      return modelText(JSON.stringify({ decisions }))
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('review the reduced blocks')
    await f.settleForeground(f.agent)
    expect(later).toHaveLength(2)
    for (const id of [2, 3, 4]) {
      expect(maintenanceTask(later[0]!)!.instruction).toContain(
        `${id} reduced ${blocks[id - 1]!.hash.slice(0, 8)} -> reduced(2–4), minimal(3–4), hidden\n`,
      )
    }
    const followup = later[1]!.messages
      .flatMap((message) =>
        message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
      )
      .join('\n')
    expect(followup).toContain(
      'Block 2: For minimal, set rating.retentionLevel to an integer from 3 through 4.',
    )
    expect(followup).toContain(
      `Submit only the remaining blocks: ${JSON.stringify(remaining.slice(0, 1))}.`,
    )
    expect((await f.blocks()).slice(1, 4)).toMatchObject([
      { representation: 'minimal', rating: { retentionLevel: 3 } },
      { representation: 'hidden', rating: null },
      { representation: 'reduced', rating: { retentionLevel: 4 } },
    ])
    expect(f.replacements()).toHaveLength(5)
  } finally {
    await f.dispose()
  }
})

it('uses JSON under the official PTC executor and never runs a proposed program', async () => {
  const f = await fixture({ ptc: true })
  try {
    const run = vi.spyOn(f.ctx.ptcRuntime, 'run')
    await f.seed()
    const [block] = await f.blocks()
    const targets = [
      {
        id: 1,
        hash: block!.hash.slice(0, 8),
        representation: 'raw',
        minimal: 'Public memory.',
      },
    ]
    const expected = readFileSync(new URL('../../prompt/decision.md', import.meta.url), 'utf8')
      .replaceAll('\r\n', '\n')
      .replace('${JSON.stringify(positions)}', JSON.stringify({ openBlock: 2, latestUserBlock: 2 }))
      .replace('${count}', '1')
      .replace('${rows}', `1 raw ${targets[0]!.hash} -> raw(1–4), reduced(2–4)`)
      .replace(/^\$\{JSON\.stringify\(targets\.map\(.*$/m, JSON.stringify(targets))
    const requests: GenerateOptions[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      requests.push(request)
      if (requests.length !== 1) return
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: ToolCallId('ptc-run-code-proposal'),
            name: 'run_code',
            arguments: JSON.stringify({
              description: 'Submit a Shutter decision',
              code: 'return await tools.shutter_decide_block({ id: 1 })',
            }),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('use the normal JSON decision response')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.tools?.map((tool) => tool.name)).toEqual(['run_code'])
      expect(request.tools).toEqual(f.adapter.requests[0]!.tools)
      expect(maintenanceTask(request)?.instruction).toBe(expected)
    }
    expect(JSON.stringify(requests[1]!.messages)).toContain('No tools were executed')
    expect(JSON.stringify(requests[1]!.messages)).not.toContain('ptc-run-code-proposal')
    expect(run).not.toHaveBeenCalled()
    run.mockRestore()
    expect((await f.blocks())[0]!.representation).toBe('reduced')
    const task = (await f.decisions()).at(-1)!
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: task.startActivityId,
    })
    expect(detail.calls).toHaveLength(2)
    expect(detail.calls[0]!.response!.retainedToolCalls).toMatchObject([{ name: 'run_code' }])
    expect(detail.decision!.choices).toHaveLength(1)
  } finally {
    await f.dispose()
  }
})

it.each([
  'invalid JSON',
  'missing source ID',
  'duplicate tool calls',
  'truncated empty shell',
  'repeated truncation',
])('a malformed summary cannot disable the conversation: %s', async (scenario) => {
  const f = await fixture()
  const stop = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  try {
    await f.seed()
    let attempts = 0
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      attempts++
      // The default adapter will finish successfully if an extra repair is issued.
      // That keeps a regression finite and makes the extra request visible below.
      if (attempts > (scenario === 'repeated truncation' ? 2 : 1)) return
      if (scenario === 'duplicate tool calls') return duplicateCalls()
      if (scenario === 'invalid JSON') return modelText('invalid')
      if (scenario === 'missing source ID') return summaryPart(request, 'missing source ID')
      return summaryPart(request, scenario === 'repeated truncation' ? 'reduced' : 'shell')
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('a bad summary is a task problem')
    f.setHook(undefined)
    await f.generate('continue chatting after a malformed response')
    expect(f.ctx.shutterUI.snapshot().footers.filter((v) => v.state === 'disabled')).toEqual([])
    expect(JSON.stringify(f.adapter.requests.at(-1)?.messages)).toContain(
      'continue chatting after a malformed response',
    )
    const [task] = await f.summaries()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'summary-task',
      taskStartActivityId: task!.startActivityId,
    })
    expect(detail.calls).toHaveLength(attempts)
    if (scenario === 'repeated truncation') {
      expect(attempts).toBe(2)
      expect(detail.calls.map((call) => call.validations[0]?.targets[0]?.status)).toEqual([
        'partial',
        'rejected',
      ])
      expect(task!.endActivityId).toBeNull()
      expect((await f.overview()).maintenance.mode).toBe('silenced')
      return
    }
    // A shell with no entries or new field values cannot advance a continuation.
    expect(
      detail.calls.flatMap((call) =>
        call.validations.flatMap((v) => v.targets.map((t) => t.status)),
      ),
    ).not.toContain('partial')
    if (scenario === 'missing source ID') {
      // Readable entries are complete. Missing references cannot discard text or cost a repair.
      expect(attempts).toBe(1)
      expect(detail.calls[0]!.validations[0]?.targets[0]?.status).toBe('accepted')
      expect(JSON.stringify(f.adapter.requests.at(-1)?.messages)).toContain('draft')
      expect(task!.endActivityId).not.toBeNull()
      return
    }
    expect(detail.calls[0]!.validations[0]?.targets[0]?.status).toBe('rejected')
    if (scenario === 'truncated empty shell' || scenario === 'duplicate tool calls') {
      expect(attempts).toBe(1)
      expect(task!.endActivityId).toBeNull()
      expect((await f.overview()).maintenance.mode).toBe('silenced')
    } else {
      expect(attempts).toBe(2)
      expect((await f.blocks())[0]?.summary?.completionActivityId).toEqual(task!.endActivityId)
      expect(task!.endActivityId).not.toBeNull()
    }
  } finally {
    stop()
    await f.dispose()
  }
})

it('retains new material across two truncations and repairs one empty decision without replaying the summary', async () => {
  const f = await fixture()
  // DSH lowers the requested output cap to fit the actual context, then
  // includes that lowered value on max-tokens finishes.
  vi.spyOn(f.adapter, 'resolveModel').mockImplementation(async (provider, id) => ({
    provider, id, name: id, context: { contextWindow: 1_000_000 }, defaultMaxTokens: 999_999,
  }))
  const summaries: GenerateOptions[] = []
  const decisions: GenerateOptions[] = []
  const stop = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  try {
    await f.seed()
    const parts = ['reduced', 'minimal', 'rating'] as const
    f.setHook(async (request, kind) => {
      if (kind === 'preparation') {
        const part = parts[summaries.length]
        summaries.push(request)
        if (part) return summaryPart(request, part, 'Unique phrase from the first partial reply.')
      }
      if (kind === 'decision') {
        decisions.push(request)
        if (decisions.length === 1) return modelText('{}')
      }
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('Allow distinct stages of a single model answer.')
    await f.settleForeground(f.agent)
    expect(summaries).toHaveLength(3)
    expect(summaries[0]!.maxTokens).toBeLessThan(999_999)
    expect(decisions).toHaveLength(2)
    for (const response of summaries.slice(1)) {
      const feedback = JSON.stringify(response.messages.at(-1))
      expect(feedback).toContain('1.1')
      expect(feedback).not.toContain('Unique phrase from the first partial reply.')
    }
    const [task] = await f.summaries()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'summary-task',
      taskStartActivityId: task!.startActivityId,
    })
    expect(detail.calls.map((call) => call.validations[0]?.targets[0]?.status)).toEqual([
      'partial',
      'partial',
      'accepted',
    ])
    expect(task!.endActivityId).not.toBeNull()
    expect(await f.decisions()).toHaveLength(1)
    expect(f.replacements()).toHaveLength(1)
    const marker = f.trace.length
    await f.generate('Follow up without another repair.')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(marker)).toEqual(['foreground'])
    expect((await f.overview()).maintenance.mode).toBe('normal')
    for (const sent of f.adapter.requests.slice(-2)) {
      const body = JSON.stringify(sent.messages)
      expect(body).toContain('Unique phrase from the first partial reply.')
      expect(body).not.toContain('UNIQUE RAW BLOCK 1')
    }
  } finally {
    stop()
    await f.dispose()
  }
})

it.each(['empty summary', 'alternating truncation', 'empty decision'] as const)(
  'stops on a truncated rewrite without progress or at eight replies, then continues: %s',
  async (scenario) => {
    const f = await fixture()
    const decision = scenario === 'empty decision'
    const attempts: GenerateOptions[] = []
    const failures: unknown[] = []
    const stop = f.ctx.on('shutter/maintenance-error', async ({ reference, cause }) => {
      failures.push({ reference, cause })
      return 'silence' as const
    })
    try {
      await f.seed()
      f.setHook(async (request, kind) => {
        if (kind !== (decision ? 'decision' : 'preparation')) return
        attempts.push(request)
        // A ninth call succeeds, making a missing limit fail the test without hanging.
        if (attempts.length > 8) return
        return scenario === 'alternating truncation'
          ? summaryPart(request, 'reduced', attempts.length % 2 ? 'A' : 'B')
          : modelText('{}')
      })
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('wait for the final attempt')
      await f.settleForeground(f.agent)
      const truncated = scenario === 'alternating truncation'
      expect(attempts).toHaveLength(truncated ? 2 : 8)
      const [task] = decision ? await f.decisions() : await f.summaries()
      expect(failures).toMatchObject([
        {
          reference: {
            kind: decision ? 'decision' : 'summary',
            taskStartActivityId: task!.startActivityId,
          },
          cause: { message: expect.stringContaining(truncated ? 'without recoverable record data' : '8 轮') },
        },
      ])
      expect(task!.endActivityId).toBeNull()
      const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
        kind: decision ? 'decision-task' : 'summary-task',
        taskStartActivityId: task!.startActivityId,
      })
      expect(detail.calls).toHaveLength(truncated ? 2 : 8)
      if (truncated)
        expect(detail.calls.map(call => call.validations[0]?.targets[0]?.status)).toEqual(['partial', 'rejected'])
      expect((await f.overview()).maintenance.mode).toBe('silenced')
      expect(Boolean((await f.blocks())[0]!.summary)).toBe(decision)
      const before = f.trace.length
      await f.generate('keep chatting without new maintenance')
      await f.settleForeground(f.agent)
      expect(f.trace.slice(before)).toEqual(['foreground'])
      expect(f.replacements()).toHaveLength(0)
    } finally {
      stop()
      await f.dispose()
    }
  },
)

it('restarts a failed summary from its original source and accepts round eight of each new task', async () => {
  const f = await fixture()
  const summaries: GenerateOptions[] = []
  let decisions = 0
  const failures: number[] = []
  const stop = f.ctx.on('shutter/maintenance-error', async () => {
    failures.push(summaries.length)
    return failures.length === 1 ? ('retry' as const) : ('silence' as const)
  })
  try {
    await f.seed()
    f.setHook(async (request, kind) => {
      if (kind === 'preparation') {
        summaries.push(request)
        if (summaries.length <= 8) return modelText('invalid first attempt')
        if (summaries.length < 16) return modelText('{}')
      }
      if (kind === 'decision' && ++decisions < 8) return modelText('{}')
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('restart after eight invalid summary replies')
    await f.settleForeground(f.agent)
    expect(failures).toEqual([8])
    expect(summaries).toHaveLength(16)
    expect(summaries[8]!.messages).toEqual(summaries[0]!.messages)
    expect(decisions).toBe(8)
    const tasks = await f.summaries()
    expect(tasks).toHaveLength(2)
    expect(tasks[0]!.endActivityId).toBeNull()
    expect(tasks[1]!.endActivityId).not.toBeNull()
    expect(f.replacements()).toHaveLength(1)
    const before = f.trace.length
    await f.generate('after successful eighth replies')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(before)).toEqual(['foreground'])
  } finally {
    stop()
    await f.dispose()
  }
})

it('starts a fresh provider retry budget on each supplement without spending content rounds', async () => {
  const f = await fixture()
  const stop = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  try {
    await f.seed()
    let sends = 0
    f.setHook(async (_request, kind) => {
      if (kind !== 'preparation') return
      sends++
      if (sends < 16 && sends % 2) {
        throw new LlmError('intermittent transport', 'TRANSPORT', { providerRetryAfterMs: 1 })
      }
      if (sends < 16) return modelText('{}')
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('a transport error before every usable response')
    await f.settleForeground(f.agent)
    expect(sends).toBe(16)
    const [task] = await f.summaries()
    expect(task!.endActivityId).not.toBeNull()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'summary-task',
      taskStartActivityId: task!.startActivityId,
    })
    expect(detail.calls.map((call) => call.end!.kind)).toEqual(
      Array(8).fill(['error', 'complete']).flat(),
    )
    expect(f.replacements()).toHaveLength(1)
    const before = f.trace.length
    await f.generate('after intermittent errors')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(before)).toEqual(['foreground'])
  } finally {
    stop()
    await f.dispose()
  }
})

it.each(['extra close', 'broken string'] as const)(
  'preserves entry ownership through application and restart after a summary with %s',
  async (damage) => {
    let f = await fixture()
    const entries = [
      { source: '1.1', text: 'Initial statement.' },
      { source: '1.2', text: 'Second argument.' },
      { source: '1.3', text: 'Final result.' },
    ]
    const reduced = { kind: 'reduced', block: 1, entries }
    const document = JSON.stringify({ records: [
      reduced,
      { kind: 'minimal', block: 1, text: 'Brief memory.' },
      { kind: 'rating', block: 1, retentionLevel: 0 },
    ] })
    const repair = damage === 'broken string'
    const reply = repair
      ? document.replace('Initial statement.', 'unreadable\ntext')
      : document.replace('statement."},', 'statement."},},')
    const requests: GenerateOptions[] = []
    try {
      await f.seed()
      f.setHook(async (request, kind) => {
        if (kind !== 'preparation') return
        requests.push(request)
        if (requests.length === 1) return modelText(reply)
        if (requests.length === 2)
          return modelText(JSON.stringify({ records: [
            { ...reduced, entries: [entries[0], { source: '1.2', text: 'Unrequested replacement' }] },
            { kind: 'minimal', block: 1, text: 'Changed memory' },
            { kind: 'rating', block: 1, retentionLevel: 4 },
          ] }))
      })
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('check the recovered summary')
      await f.settleForeground(f.agent)
      expect(requests).toHaveLength(repair ? 2 : 1)
      if (repair) {
        const feedback = requests[1]!.messages.at(-1)!.content
          .flatMap((part) => part.type === 'text' ? [part.text] : []).join('')
        expect(feedback).toContain('"source":"1.1"')
        expect(feedback).not.toMatch(/"source":"1\.[23]"/)
      }
      const task = (await f.summaries())[0]!
      const ref = { kind: 'summary-task' as const, taskStartActivityId: task.startActivityId }
      const detail = await f.ctx.shutter.readCallDetails(f.agent.id, ref)
      expect(detail.calls.map(call => call.validations[0]?.targets[0]?.status))
        .toEqual(repair ? ['partial', 'accepted'] : ['accepted'])
      const expected = entries.map(entry => entry.text).join('\n\n')
      expect(detail.summaryResults[0]?.reduced).toBe(expected)
      expect(detail.summaryResults[0]?.audit[0].entries).toEqual(entries)
      expect(detail.summaryResults[0]?.audit[1].text).toBe('Brief memory.')
      expect(detail.summaryResults[0]?.audit[2].retentionLevel).toBe(0)
      expect((await f.blocks())[0]?.representation).toBe('reduced')
      const sent = f.adapter.requests.at(-1)!.messages.flatMap(message =>
        message.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('')
      expect(sent).toContain(expected)
      expect(sent).not.toContain('unreadable')
      await f.dispose()
      f = await fixture({ root: f.root, resume: true })
      const cold = await f.ctx.shutter.readCallDetails(f.agent.id, ref)
      expect(cold.summaryResults).toEqual(detail.summaryResults)
      expect(f.trace).toEqual([])
    } finally {
      await f.dispose()
    }
  },
)

it('asks only for minimal and rating across a batch and ignores a full reduced rewrite through reopen', async () => {
  let f = await fixture()
  const prompts: string[] = []
  const records = [1, 2].map(block => ({
    kind: 'reduced', block, entries: [{ source: block + '.1', text: 'First detail ' + block }],
  }))
  try {
    await f.seed(2)
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      prompts.push(request.messages.at(-1)!.content.flatMap(p => p.type === 'text' ? [p.text] : []).join(''))
      if (prompts.length === 1) return modelText(JSON.stringify({ records }))
      if (prompts.length === 2)
        return modelText(JSON.stringify({ records: records.map(record => ({
          ...record, entries: [{ source: record.block + '.1', text: 'Wrong rewrite' }],
        })) }))
      return modelText(JSON.stringify({ records: [1, 2].flatMap(block => [
        { kind: 'minimal', block, text: 'Memory ' + block },
        { kind: 'rating', block, retentionLevel: 0 },
      ]) }))
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('retain both blocks through repair')
    await f.settleForeground(f.agent)
    expect(prompts).toHaveLength(3)
    expect(prompts[1]).toBe(prompts[2])
    expect(prompts[1]).toContain('exactly 4 records')
    expect(prompts[1]).toContain('Do not submit any reduced records')
    expect(prompts[1]).not.toContain('Accepted blocks')
    expect(prompts[1]!.match(/"kind":"\w+","block":\d+/g)).toEqual([
      '"kind":"minimal","block":1', '"kind":"rating","block":1',
      '"kind":"minimal","block":2', '"kind":"rating","block":2',
    ])
    const [task] = await f.summaries()
    const ref = { kind: 'summary-task' as const, taskStartActivityId: task!.startActivityId }
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, ref)
    expect(detail.calls.map(c => c.validations[0]?.targets.map(t => t.status))).toEqual([
      ['partial', 'partial'], ['rejected', 'rejected'], ['accepted', 'accepted'],
    ])
    expect(detail.summaryResults.map(v => v.reduced)).toEqual(['First detail 1', 'First detail 2'])
    expect(detail.summaryResults.map(v => v.minimal)).toEqual(['Memory 1', 'Memory 2'])
    const visible = JSON.stringify(f.adapter.requests.at(-1)!.messages)
    expect(visible).toContain('First detail 1')
    expect(visible).not.toContain('Wrong rewrite')
    await f.dispose()
    f = await fixture({ root: f.root, resume: true })
    const cold = await f.ctx.shutter.readCallDetails(f.agent.id, ref)
    expect(cold.summaryResults).toEqual(detail.summaryResults)
    expect(cold.calls).toEqual(detail.calls)
    expect(f.trace).toEqual([])
  } finally {
    await f.dispose()
  }
})

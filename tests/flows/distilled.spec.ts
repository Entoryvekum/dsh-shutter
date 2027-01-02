import { backup, DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { capturePrecheckEconomics } from '../../src/storage/maintenance/precheck-economics.js'
import { completeDecision } from '../../src/storage/maintenance/decisions.js'
import type { CompleteDecision } from '../../src/storage/maintenance/maintenance-types.js'
import { expect, it } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { ContextMeter } from '../../src/measurement/context-meter.js'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import { sentContext } from '../economic-reference.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'
import { maintenanceTask, readDecisionTargets } from '../maintenance-context.js'
import { modelText } from '../maintenance-adversary.js'
import { executeTool } from '../tool-fixture.js'
import { BlockPageSchema, CallDetailsSchema } from '../../src/ui/read-codecs.js'
import { projectStatusBlock } from '../../src/ui/host-status.js'

type Host = Awaited<ReturnType<typeof fixture>>
type Target = { id: number; hash: string; representation: string; minimal: string }
const lesson = (id: number) => 'Rule ' + id + ': preserve "α"\nexcept in tests.'
const options = {
  seedRepetitions: 220,
  reducedSummary: 'detail '.repeat(410),
  minimalSummary: 'Remember the verified rule, its scope, and exceptions. '.repeat(14),
  rolloverPrices: {
    models: {
      fixed: {
        tokenCorrection: 16,
        fixedCost: 1e10,
        tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 2, outputPrice: 3 }],
      },
    },
  },
}
function targets(request: GenerateOptions): Target[] {
  return readDecisionTargets(maintenanceTask(request)!.instruction)
}
async function force(f: Host) {
  f.ctx.shutter.requestRollover(f.agent.session)
  await f.generate('Review eligible blocks')
  await f.settleForeground(f.agent)
}
async function prepare(f: Host) {
  await f.seed(2)
  await force(f)
  expect((await f.blocks()).slice(0, 2).map((b) => b.representation)).toEqual([
    'reduced',
    'reduced',
  ])
  await f.generate(' apple'.repeat(2100))
  await force(f)
  expect((await f.blocks()).slice(0, 2).map((b) => b.representation)).toEqual([
    'minimal',
    'minimal',
  ])
  await f.generate(' apple'.repeat(8200))
  await f.generate('Open the waiting intervals')
  await f.generate('Advance past the candidate samples' + ' evidence'.repeat(45))
  expect((await f.blocks()).slice(0, 2).every((b) => b.candidateMeasurementActivityId)).toBe(true)
}
async function fetch(f: Host, detail: string, agent = f.agent) {
  return executeTool(f.ctx, {
    agent,
    name: 'fetch_block',
    arguments: { number: 1, detail },
    signal: AbortSignal.timeout(5000),
  })
}
function retain({ id, hash, representation }: Target) {
  return { id, hash, representation, rating: { retentionLevel: 4 } }
}
async function latest(f: Host) {
  const task = (await f.decisions()).at(-1)!
  const details = await f.ctx.shutter.readCallDetails(f.agent.id, {
    kind: 'decision-task',
    taskStartActivityId: task.startActivityId,
  })
  expect(CallDetailsSchema.parse(details)).toEqual(details)
  return details.decision!
}

// Build independent hypotheses from what the public model actually received, excluding
// its appended decision instruction. No production carrier builder or source snapshot.
async function measured(request: GenerateOptions, selected: readonly number[], hide = false) {
  const meter = new ContextMeter(nativeArtifacts.meter)
  const context = sentContext(request)
  const messages = context.messages.slice(0, -1)
  expect(JSON.stringify(context.messages.at(-1))).toContain('Targets (locate each block')
  for (const number of selected) {
    const index = messages.findIndex((message) =>
      JSON.stringify(message.content).includes('<shutter_block_start:' + number + '|'),
    )
    expect(index).toBeGreaterThanOrEqual(0)
    const hash = targets(request).find((item) => item.id === number)!.hash
    const key = number + '|' + hash + '|distilled'
    if (hide) messages.splice(index, 1)
    else
      messages[index] = {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              '<shutter_block_start:' +
              key +
              '>\n' +
              lesson(number) +
              '\n<shutter_block_end:' +
              key +
              '>',
          },
        ],
      }
  }
  try {
    return await meter.countPrefix({ ...context, messages })
  } finally {
    await meter.dispose()
  }
}

it('measures each new lesson on the decision input, repairs only the missing text and resumes the pending choice after restart', async () => {
  let f = await fixture(options)
  try {
    await prepare(f)
    const before = f.agent.session
      .snapshotEvents()
      .findLast((event) => event.type === 'assistant/message')!
    const requests: GenerateOptions[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      requests.push(request)
      const decisions = targets(request)
        .filter((t) => requests.length === 1 || t.id === 2)
        .map((t) =>
          t.id > 2
            ? retain(t)
            : {
                id: t.id,
                hash: t.hash,
                representation: 'distilled',
                rating: { retentionLevel: 4 },
                ...(t.id === 2 && requests.length === 1 ? {} : { text: lesson(t.id) }),
              },
        )
      return modelText(JSON.stringify({ decisions }))
    })
    const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
      if (
        notice.kind === 'committed' &&
        notice.sessionId === f.agent.id &&
        notice.change.kind === 'replacement-receipt'
      )
        f.agent.cancel({ kind: 'user' })
    })
    try {
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('stop at first receipt')
    } finally {
      stop()
    }
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]!.messages)).toContain('Block 2: For minimal to distilled')
    const decision = await latest(f)
    expect(decision.authorizedBlockNumbers).toEqual([1, 2])
    expect(decision.receipts).toHaveLength(1)
    const original = requests[0]!
    for (const { id, hash } of targets(original).slice(0, 2)) {
      expect(maintenanceTask(original)!.instruction).toContain(
        `${id} minimal ${hash} -> minimal(3–4), distilled(4, text), hidden\n`,
      )
    }
    expect(decision.plan!.inputTokens).toBe(await measured(original, [1, 2]))
    for (const number of [1, 2]) {
      expect(decision.choices[number - 1]!.distillation).toEqual({
        text: lesson(number),
        contextTokens: await measured(original, [number]),
        hiddenTokens: await measured(original, [number], true),
      })
    }
    expect((await f.blocks()).slice(0, 2).map((b) => b.representation)).toEqual([
      'distilled',
      'minimal',
    ])
    const root = f.root
    await f.dispose()
    f = await fixture({ ...options, root, resume: true })
    await f.generate('resume')
    await f.settleForeground(f.agent)
    expect(f.trace).toEqual(['foreground'])
    const done = await latest(f)
    expect(done.choices).toEqual(decision.choices)
    expect(done.receipts).toHaveLength(2)
    expect((await f.overview()).statistics.distilledBlocks).toBe(2)
    const page = await f.ctx.shutter.readBlocks(f.agent.id, { afterNumber: null, limit: 100 })
    expect(BlockPageSchema.parse(page)).toEqual(page)
    for (const block of page.blocks.slice(0, 2)) {
      expect(block).toMatchObject({ representation: 'distilled', rating: { retentionLevel: 4 } })
      const row = decision.choices[block.blockNumber - 1]!.distillation!
      expect(projectStatusBlock(block, page.foregroundHistory).distilledTokens).toBe(
        row.contextTokens - row.hiddenTokens,
      )
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain(
        JSON.stringify(row.text).slice(1, -1),
      )
    }
    const fetched = await fetch(f, 'distilled')
    expect(fetched.isError, JSON.stringify(fetched)).toBe(false)
    const search = await executeTool(f.ctx, {
      agent: f.agent,
      name: 'search_block',
      arguments: { query: 'UNIQUE' },
      signal: AbortSignal.timeout(5000),
    })
    expect(search.isError, JSON.stringify(search)).toBe(false)
    expect(JSON.stringify(search.content)).toContain('Remember the verified rule')
    const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const caller = createScope(consumer.ctx, {})
    try {
      const cut = f.agent.session
        .snapshotEvents()
        .findLast((event) => event.type === 'assistant/message')!
      const earlier = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, before.seq, {
        sessionId: SessionId('before-distilled'),
      })
      expect((await f.ctx.shutter.readOverview(earlier.id)).statistics.distilledBlocks).toBe(0)
      expect(JSON.stringify((await fetch(f, 'distilled', earlier)).content)).toContain(
        'no adopted distilled',
      )
      const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut.seq, {
        sessionId: SessionId('distilled-child'),
      })
      expect((await f.ctx.shutter.readOverview(child.id)).statistics.distilledBlocks).toBe(2)
      expect(JSON.stringify((await fetch(f, 'distilled', child)).content)).toContain('Rule 1')
    } finally {
      await caller.dispose()
    }
    await f.generate(' apple'.repeat(24500))
    const renewals: GenerateOptions[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      renewals.push(request)
      return modelText(
        JSON.stringify({
          decisions: targets(request).map((t) =>
            t.id === 1 ? { id: t.id, hash: t.hash, representation: 'hidden' } : retain(t),
          ),
        }),
      )
    })
    await force(f)
    const [hidden, renewed] = await f.blocks()
    expect(renewals).toHaveLength(1)
    expect(maintenanceTask(renewals[0]!)!.instruction).toContain(
      `2 distilled ${renewed!.hash.slice(0, 8)} -> distilled(4), hidden\n`,
    )
    expect(hidden!.representation).toBe('hidden')
    expect(renewed).toMatchObject({ representation: 'distilled', rating: { retentionLevel: 4 } })
    expect(renewed!.rating!.activityId).toBeGreaterThan(page.blocks[1]!.rating!.activityId)
    expect(renewed!.sample!.distilledContextTokens).toBeGreaterThan(0)
    expect(renewed!.distillation).toEqual(page.blocks[1]!.distillation)
    expect(JSON.stringify((await fetch(f, 'distilled')).content)).toContain('Rule 1')
    expect(JSON.stringify((await fetch(f, 'minimal')).content)).toContain(
      'Remember the verified rule',
    )
    expect((await f.overview()).statistics.distilledBlocks).toBe(1)
    const after = createScope(consumer.ctx, {})
    try {
      const last = f.agent.session
        .snapshotEvents()
        .findLast((event) => event.type === 'assistant/message')!
      const child = await f.ctx.shutter.forkAgent(after.ctx, f.agent.id, last.seq, {
        sessionId: SessionId('after-distilled'),
      })
      const result = await f.ctx.shutter.readBlocks(child.id, { afterNumber: null, limit: 100 })
      expect(result.blocks.slice(0, 2)).toEqual([hidden, renewed])
      expect(JSON.stringify((await fetch(f, 'distilled', child)).content)).toContain('Rule 1')
    } finally {
      await after.dispose()
    }
    const again = await executeTool(f.ctx, {
      agent: f.agent,
      name: 'search_block',
      arguments: { query: 'UNIQUE' },
      signal: AbortSignal.timeout(5000),
    })
    expect(again.content).toEqual(search.content)
  } finally {
    await f.dispose()
  }
}, 120000)

// Fork the exact SQL state just before the writer accepts a decision. Only the
// comparison witnesses on the private copy change, to exercise an entirely cold route.
function checkColdDecision(path: string, input: CompleteDecision) {
  const db = new DatabaseSync(path, { readBigInts: true })
  try {
    const economics = input.economics!
    const cold = {
      ...input,
      economics: {
        ...economics,
        routes: economics.routes.map((route) => ({
          ...route,
          comparisons: route.comparisons.map((ref) => ({ ...ref, sharedPrefixTokens: 0 })),
        })),
      },
    }
    const [first, ...rest] = input.choices
    if (first?.targetRepresentation !== 'distilled' || !first.distillation)
      throw new Error('Expected a captured minimal to distilled decision')
    const item = first.distillation
    const { distillation: _, ...missing } = first
    const counts = () =>
      db
        .prepare(
          'SELECT (SELECT COUNT(*) FROM activities) AS activities,(SELECT COUNT(*) FROM request_payloads) AS payloads',
        )
        .get()
    const before = counts()
    for (const bad of [
      missing,
      { ...first, retentionLevel: 3 as const },
      ...[
        { text: '   ' },
        { text: '\ud800' },
        { contextTokens: -1 },
        { contextTokens: item.contextTokens + 1 },
        { hiddenTokens: 0.25 },
        { extra: 'unexpected' },
      ].map((change) => ({ ...first, distillation: { ...item, ...change } })),
    ]) {
      expect(() => completeDecision(db, { ...cold, choices: [bad, ...rest] })).toThrow()
      expect(counts()).toEqual(before)
    }
    db.exec(
      "CREATE TEMP TRIGGER fail_choice BEFORE INSERT ON decision_choices WHEN NEW.distilledPayloadId IS NOT NULL BEGIN SELECT RAISE(ABORT,'reject after payload'); END",
    )
    expect(() => completeDecision(db, cold)).toThrow('reject after payload')
    expect(counts()).toEqual(before)
    db.exec('DROP TRIGGER fail_choice')
    const result = completeDecision(db, cold)
    const id = result.acceptance.decisionActivityId
    const row = db.prepare('SELECT Bnow FROM decisions WHERE activityId=?').get(id)
    const reduction = input.plan!.inputTokens - item.contextTokens
    expect(reduction).not.toBe(0)
    expect(row!.Bnow).toBe(reduction * 16 * (2 - 1))
    expect(completeDecision(db, cold)).toEqual({ changed: false, acceptance: result.acceptance })
    for (const changed of [
      { text: 'different' },
      { contextTokens: item.contextTokens + 1 },
      { hiddenTokens: item.hiddenTokens + 1 },
    ]) {
      const conflict = { ...first, distillation: { ...item, ...changed } }
      expect(() => completeDecision(db, { ...cold, choices: [conflict, ...rest] })).toThrow(
        /Conflicting/,
      )
    }
    expect(completeDecision(db, cold).changed).toBe(false)
  } finally {
    db.close()
  }
}

it('keeps a declined proposal for planning only and later adopts the new text on the same waiting sample', async () => {
  const f = await fixture(options)
  const plans: number[] = []
  const estimates: ReturnType<typeof capturePrecheckEconomics>[] = []
  const copies: { path: string; input: CompleteDecision }[] = []
  const unwatch = f.sql.watch({
    async beforeSend(command) {
      if (
        command.kind === 'complete-decision' &&
        command.input.choices.some((c) => c.distillation)
      ) {
        const path = join(f.root, 'cold-' + copies.length + '.sqlite')
        const db = await maintenanceReadDatabase(f)
        try {
          await backup(db, path)
        } finally {
          db.close()
        }
        copies.push({ path, input: command.input })
      }
      if (command.kind === 'capture-precheck-economics') {
        plans.push(command.input.planInputTokens)
        if (copies.length === 1) {
          const db = await maintenanceReadDatabase(f)
          try {
            estimates.push(capturePrecheckEconomics(db, command.input))
          } finally {
            db.close()
          }
        }
      }
    },
  })
  try {
    await prepare(f)
    const original = (await f.blocks())[0]!
    let text = 'Rejected knowledge ' + ' repeat'.repeat(450)
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      return modelText(
        JSON.stringify({
          decisions: targets(request).map((t) =>
            t.id === 1
              ? {
                  id: 1,
                  hash: t.hash,
                  representation: 'distilled',
                  rating: { retentionLevel: 4 },
                  text,
                }
              : retain(t),
          ),
        }),
      )
    })
    await force(f)
    const rejected = await latest(f)
    expect(rejected.authorizedBlockNumbers).toEqual([])
    expect(rejected.choices[0]!.distillation!.text).toBe(text)
    expect((await f.overview()).statistics.distilledBlocks).toBe(0)
    expect(JSON.stringify((await fetch(f, 'distilled')).content)).toContain('no adopted distilled')
    plans.length = 0
    await f.generate('Keep estimating the selected text')
    expect(plans[0]! - (await f.overview()).quality.current!.inputTokens).toBeGreaterThan(200)
    const proposal = rejected.choices[0]!.distillation!
    const source = copies[0]!.input.plan!.inputTokens
    expect(estimates[0]!.context.inputTokens).not.toBe(source)
    expect(estimates[0]!.targets[0]).toMatchObject({
      targetRepresentation: 'distilled',
      distilledText: text,
      distilledReduction: source - proposal.contextTokens,
    })
    const current = (await f.blocks())[0]!
    expect(current.candidateMeasurementActivityId).toBe(original.candidateMeasurementActivityId)
    expect(current.representation).toBe('minimal')
    expect(current.distillation).toBeUndefined()
    text = lesson(1)
    await force(f)
    const accepted = await latest(f)
    expect(accepted.authorizedBlockNumbers).toEqual([1])
    const retrieved = JSON.stringify((await fetch(f, 'distilled')).content)
    expect(retrieved).toContain('Rule 1')
    expect(retrieved).not.toContain('Rejected knowledge')
    expect(copies).toHaveLength(2)
    for (const { path, input } of copies) checkColdDecision(path, input)
    expect((await f.overview()).statistics.distilledBlocks).toBe(1)
  } finally {
    unwatch()
    await f.dispose()
  }
}, 120000)

it('automatically authorizes the whole batch even when one lesson grows', async () => {
  const cheap = {
    fixedCost: 1,
    tokenCorrection: 16,
    tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 3 }],
  }
  const f = await fixture({
    ...options,
    rolloverPrices: { models: { ...options.rolloverPrices.models, cheap } },
  })
  try {
    await prepare(f)
    const prior = (await f.decisions()).length
    const longer = lesson(1) + ' evidence'.repeat(168)
    const requests: GenerateOptions[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'decision') return
      requests.push(request)
      return modelText(
        JSON.stringify({
          decisions: targets(request).map((t) =>
            t.id > 2
              ? retain(t)
              : {
                  id: t.id,
                  hash: t.hash,
                  representation: 'distilled',
                  rating: { retentionLevel: 4 },
                  text: t.id === 1 ? longer : lesson(2),
                },
          ),
        }),
      )
    })
    f.selectModel('cheap')
    await f.generate('Adopt pricing for the new route')
    await f.settleForeground(f.agent)
    await f.generate('Compare both choices on a fresh cheap route')
    await f.settleForeground(f.agent)
    expect((await f.decisions()).length).toBe(prior + 1)
    expect(requests).toHaveLength(1)
    const decision = await latest(f)
    expect(decision.force).toBe(false)
    const original = await measured(requests[0]!, [])
    expect(decision.choices[0]!.distillation!.contextTokens).toBeGreaterThan(original)
    expect(decision.plan!.inputTokens).toBeLessThan(original)
    expect(decision.authorizedBlockNumbers).toEqual([1, 2])
    expect(decision.receipts.map((r) => r.blockNumber)).toEqual([1, 2])
    expect((await f.overview()).statistics.distilledBlocks).toBe(2)
  } finally {
    await f.dispose()
  }
}, 120000)

import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, it, onTestFailed } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { LlmError, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
  maintenanceInput,
  type PublicMaintenanceCall,
} from '../maintenance-public-fixture.js'
import { fixtureDirectory } from '../fixture-directory.js'
import { lifecyclePrefix } from '../lifecycle-fixture.js'
import { defineContentToolFixture } from '../tool-fixture.js'
import { maintenanceTask } from '../maintenance-context.js'
import { modelText } from '../maintenance-adversary.js'
import { decisionJsonChunks } from '../decision-json-fixture.js'
import { readShutterReplacement } from '../../src/source/replacement-carrier.js'
import {
  initial,
  predict,
  replayActions,
  silent,
  trajectory,
  type HostAction,
  type Expected,
} from './host-actions.js'

type Host = Awaited<ReturnType<typeof fixture>>
const rule = {
  fixedCost: 1_000_000_000,
  tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 2 }],
}
const marker = (block: number) => 'PRIVATE_ORIGINAL_' + block + '_END'
const tool = 'read_sample'
const result = 'THE SAMPLE WAS READ'

function start(root?: string) {
  return fixture({
    ...(root === undefined ? {} : { root }),
    resume: root !== undefined,
    rolloverPrices: { models: { fixed: rule, costly: rule } },
    setup: (host) =>
      host.ctx.tools.register(
        defineContentToolFixture({
          name: tool,
          description: 'Read a sample',
          parameters: {},
          async execute() {
            return [{ type: 'text', text: result }]
          },
        }),
      ),
  })
}

async function* foreground(
  f: Host,
  action: HostAction,
  index: number,
): AsyncGenerator<StreamChunk> {
  yield {
    type: 'usage',
    usage: { inputTokens: 13, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }
  if (action === 'cancel') {
    f.agent.cancel({ kind: 'user' })
    yield {
      type: 'finish',
      reason: { kind: 'aborted', failure: { code: 'aborted', message: 'User cancelled' } },
    }
    return
  }
  if (action === 'tool') {
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: ToolCallId('sample-' + index), name: tool, arguments: '{}' },
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
    return
  }
  yield* modelText('acknowledged')
}

async function* reduceBlocks(request: GenerateOptions) {
  const text = maintenanceTask(request)!.instruction
  const targets: { id: number; hash: string }[] = JSON.parse(
    text.split('Targets (locate each block by its number and hash):\n')[1]!,
  )
  yield* decisionJsonChunks(
    targets.map(({ id, hash }) => ({
      id,
      hash,
      representation: 'reduced',
      rating: { retentionLevel: 4 as const },
    })),
  )
}

type Seen = {
  calls: { kind: PublicMaintenanceCall; model: string; markers: number[]; hasToolResult: boolean }[]
  errors: string[]
  aborted: boolean
}

function script(f: Host, action: HostAction, index: number, seen: Seen) {
  let first = true
  f.setHook(async (request, kind) => {
    const body = JSON.stringify(request.messages)
    seen.calls.push({
      kind,
      model: request.model,
      markers: Array.from(body.matchAll(/PRIVATE_ORIGINAL_(\d+)_END/g), (m) => Number(m[1])),
      hasToolResult: request.messages.some(
        (message) =>
          message.role === 'tool' &&
          message.toolCallId === 'sample-' + index &&
          JSON.stringify(message.content).includes(result),
      ),
    })
    if (kind === 'foreground') {
      const stream = foreground(f, first ? action : 'send', index)
      first = false
      if (action === 'cancel')
        request.signal!.addEventListener(
          'abort',
          () => {
            seen.aborted = true
          },
          { once: true },
        )
      return stream
    }
    if (kind === 'preparation') {
      if (seen.calls.filter((c) => c.kind === 'preparation').length === 1) {
        if (action === 'summary-error' || action === 'retry-summary')
          throw new LlmError('Summary refused', 'AUTH')
        if (action === 'repair') return modelText('{}')
      }
      return
    }
    if (action === 'decision-error') throw new LlmError('Decision refused', 'AUTH')
    return reduceBlocks(request)
  })
  return f.ctx.on('shutter/maintenance-error', async (request) => {
    seen.errors.push(request.reference === null ? request.stage : request.reference.kind)
    return action === 'retry-summary' && seen.errors.length === 1 ? 'retry' : 'silence'
  })
}

// A model change after the last completed answer survives a restart of
// the parent but is outside the child's cut (including cancelled turns).
function forkCut(history: readonly SessionEvent[]) {
  const cut = history.findLast((e) => e.type === 'assistant/message')!
  const header = history.slice(0, cut.seq).findLast((e) => e.type === 'request/header')
  if (header?.type !== 'request/header') throw new Error('The fork cut lost its request header')
  return { seq: cut.seq, model: header.data.header.config.model }
}

async function branch(f: Host, index: number, history: readonly SessionEvent[]) {
  const cut = forkCut(history)
  const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
  await consumer.await()
  const caller = createScope(consumer.ctx, {})
  try {
    const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut.seq, {
      sessionId: SessionId('trace-child-' + index),
    })
    expect((await lifecyclePrefix(f, child)).slice(0, cut.seq + 1)).toEqual(
      history.slice(0, cut.seq + 1),
    )
    const previous = await f.ctx.shutter.readOverview(child.id)
    child.followup(maintenanceInput('child only ' + index))
    await child.whenIdle()
    const view = await f.settleForeground(child)
    expect(view.provider.purposes.foreground.knownSubtotal).toBe(
      previous.provider.purposes.foreground.knownSubtotal + 23,
    )
    expect((await lifecyclePrefix(f, child)).slice(0, cut.seq + 1)).toEqual(
      history.slice(0, cut.seq + 1),
    )
  } finally {
    await caller.dispose()
  }
}

async function execute(
  f: Host,
  action: HostAction,
  index: number,
  state: Expected,
  history: readonly SessionEvent[],
) {
  const id = f.agent.id
  switch (action) {
    case 'switch':
      f.selectModel(state.route === 'fixed' ? 'costly' : 'fixed')
      return
    case 'force':
      if (silent(state))
        expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow('静默')
      else f.ctx.shutter.requestRollover(f.agent.session)
      return
    case 'recover':
      if (silent(state)) expect(await f.ctx.shutterUI.retry(id)).toBe(true)
      else await expect(f.ctx.shutterUI.retry(id)).rejects.toThrow('silence')
      return
    case 'fork':
      return branch(f, index, history)
    case 'seal':
      await f.generate(marker(state.compressed + 1) + ' ' + '7 '.repeat(3450))
      await f.generate('move the protected input')
      await f.generate('leave the sealed block')
      break
    default:
      await f.generate('parent step ' + index)
  }
  await f.settleForeground(f.agent)
}

async function audit(f: Host, state: Expected, history: readonly SessionEvent[]) {
  const current = await lifecyclePrefix(f, f.agent)
  expect(current.slice(0, history.length)).toEqual(history)
  expect(current.filter((e) => e.type === 'tool/result')).toHaveLength(state.tools)
  const numbers = Array.from({ length: state.compressed }, (_, i) => i + 1)
  expect(current.flatMap((e) => readShutterReplacement(e)?.marker.number ?? [])).toEqual(numbers)
  expect(f.agent.model.current()?.model).toBe(state.route)
  const footer = f.ctx.shutterUI.snapshot().footers.find((row) => row.owner === f.agent.id)
  expect(footer?.retryActive === true).toBe(state.intent === 'recover')
  const view = await f.overview()
  expect(view.maintenance.mode).toBe(silent(state) ? 'silenced' : 'normal')
  expect(view.statistics.completedCompressions).toBe(state.compressed)
  expect(view.provider.purposes.foreground.knownSubtotal).toBe(state.foreground * (13 + 2 * 5))
  const calls = view.counts.filter((row) => row.purpose === 'foreground')
  expect(calls.reduce((sum, row) => sum + row.calls, 0)).toBe(state.foreground)
  for (const row of calls) expect(row).toMatchObject({ openCalls: 0, unassociatedSettlements: 0 })
  const blocks = (await f.blocks()).filter((b) => b.sealActivityId !== null)
  expect(blocks.map((b) => b.representation)).toEqual([
    ...numbers.map(() => 'reduced'),
    ...(state.block === 'none' ? [] : ['raw']),
  ])
  expect(blocks.filter((b) => b.summary !== null)).toHaveLength(
    state.compressed + Number(state.block === 'prepared'),
  )
  const db = await maintenanceReadDatabase(f)
  try {
    const instructions = db
      .prepare(
        'SELECT activityId,kind,resumesActivityId FROM maintenance_instructions ORDER BY activityId',
      )
      .all()
    expect(instructions.map((r) => r.kind)).toEqual(state.instructions)
    for (const [i, row] of instructions.entries())
      expect(row.resumesActivityId).toBe(i % 2 ? instructions[i - 1]!.activityId : null)
    expect(
      db
        .prepare('SELECT blockNumber FROM replacement_receipts ORDER BY activityId')
        .all()
        .map((r) => Number(r.blockNumber)),
    ).toEqual(numbers)
    expect(db.prepare('SELECT * FROM pending_applications').all()).toEqual([])
    expect(db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
  }
  return current
}

type RecordStep = { action: HostAction; before: Expected; seen: Seen }
async function saveFailure(seed: number, steps: RecordStep[], errors: unknown) {
  const actions = steps.map((s) => s.action)
  const trace = {
    revision: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null,
    node: process.version,
    platform: process.platform,
    seed,
    actions,
    last: steps.at(-1),
    expected: steps.length ? predict(steps.at(-1)!.before, steps.at(-1)!.action) : null,
  }
  // Ordinary failures keep the reproducer in the runner log. Only opt-in
  // experiments keep the full trace alongside the real test-owned artifacts.
  console.error('Host trace failure', JSON.stringify(trace))
  if (inject('retainArtifacts')) {
    const path = await mkdtemp(join(fixtureDirectory, 'host-trace-'))
    await writeFile(
      join(path, 'failure.json'),
      JSON.stringify({ ...trace, steps, errors }, null, 2),
    )
  }
}

type Crossing = { intent: Expected['intent']; action: HostAction }
async function run(seed: number, actions: HostAction[], required: Crossing[] = []) {
  const steps: RecordStep[] = []
  // Vitest also invokes this for a timeout or a failed disposal.
  onTestFailed(({ task }) => saveFailure(seed, steps, task.result?.errors))
  let state = initial
  let f = await start()
  let history: readonly SessionEvent[] = []
  let observed = 0
  try {
    for (const [index, action] of actions.entries()) {
      const expected = predict(state, action)
      const seen: Seen = { calls: [], errors: [], aborted: false }
      steps.push({ before: state, action, seen })
      if (action === 'restart') {
        await f.dispose()
        f = await start(f.root)
        observed = 0
      } else {
        const stop = script(f, action, index, seen)
        try {
          await execute(f, action, index, state, history)
        } finally {
          stop()
          f.setHook(undefined)
        }
      }
      expect(seen.calls.map((c) => c.kind)).toEqual(expected.calls)
      expect(seen.errors).toEqual(expected.prompts)
      expect(seen.aborted).toBe(action === 'cancel')
      const next = expected.state
      for (const call of seen.calls) {
        expect(call.model).toBe(action === 'fork' ? forkCut(history).model : state.route)
        if (call.kind === 'foreground')
          expect(call.markers).toEqual(next.block === 'none' ? [] : [next.compressed + 1])
      }
      if (action === 'tool') expect(seen.calls.at(-1)!.hasToolResult).toBe(true)
      const current = await audit(f, next, history)
      expect(f.trace.slice(observed)).toEqual(expected.calls)
      observed = f.trace.length
      if (action === 'fork') expect(current).toEqual(history)
      history = current
      state = next
    }
    // A changed generator must not silently retire a protected combination.
    for (const { intent, action } of required) {
      expect(
        steps.some((step) => step.before.intent === intent && step.action === action),
        'Missing ' + intent + ' followed by ' + action,
      ).toBe(true)
    }
    await writeFile(
      join(f.root, 'trajectory.json'),
      JSON.stringify({ seed, steps, state }, null, 2),
    )
  } finally {
    await f.dispose()
  }
}

it.each([
  {
    seed: 17,
    required: [
      { intent: 'force', action: 'fork' },
      { intent: 'recover', action: 'force' },
    ],
  },
  {
    seed: 534,
    required: [
      { intent: 'recover', action: 'restart' },
      { intent: 'force', action: 'restart' },
      { intent: 'force', action: 'tool' },
    ],
  },
  {
    seed: 2339,
    required: [
      { intent: 'force', action: 'retry-summary' },
      { intent: 'recover', action: 'summary-error' },
      { intent: 'recover', action: 'repair' },
    ],
  },
] satisfies { seed: number; required: Crossing[] }[])(
  'checks DSH state transitions after every generated operation (seed $seed)',
  async ({ seed, required }) => {
    await run(seed, trajectory(seed), required)
  },
  180000,
)

const replay = process.env.SHUTTER_TRACE_ACTIONS
if (replay !== undefined)
  it('replays selected host actions', async () => {
    await run(0, replayActions(replay))
  }, 180000)

const extra = process.env.SHUTTER_TRACE_SEEDS
if (extra !== undefined) {
  for (const field of extra.split(',')) {
    const seed = Number(field)
    if (!field.trim() || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
      throw new Error('Invalid trace seed: ' + field)
    it('explores host seed ' + seed, () => run(seed, trajectory(seed)), 180000)
  }
}

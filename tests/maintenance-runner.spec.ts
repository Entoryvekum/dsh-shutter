import { prefixInput } from './prefix-input-fixture.js'
import { fixtureDirectory } from './fixture-directory.js'
import { describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createMessage, createUserMessage, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { MaintenanceRunner } from '../src/maintenance/maintenance-runner.js'
import { MaintenanceTaskFailure } from '../src/maintenance/maintenance-task-failure.js'
import { MaintenanceTaskStopped } from '../src/maintenance/maintenance-task-stop.js'
import { maintenanceCallFixture } from './maintenance-call-fixture.js'
import { readPreparationHints } from './preparation-hints.js'
import { auditFixture } from './preparation-record-fixture.js'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { assembleFixedOriginalHistoryInput } from '../src/source/session-source-assembly.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { blockNumber, rawCut } from '../src/storage/primitives.js'
import type { ActivityId } from '../src/storage/primitives.js'
import type { SummaryTaskPreparation } from '../src/storage/maintenance/maintenance-types.js'

type Fixture = Awaited<ReturnType<typeof maintenanceCallFixture>>
function records(request: GenerateOptions) {
  const instruction = request.messages.findLast(message => message.role === 'user' && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks')))
  if (instruction === undefined) throw new Error('Actual summary request lost its real protocol/source index')
  return readPreparationHints(instruction.content.filter(part => part.type === 'text').map(part => part.text).join('')).flatMap(target =>
    auditFixture(target.id, target.hash, `Actual detail for block ${target.id}`, `Actual memory for block ${target.id}`, 0, target.source_units))
}
function text(value: unknown, finish: 'stop' | 'max-tokens' = 'stop'): StreamChunk[] {
  return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records: value }) } },
    { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 11 } },
    { type: 'finish', reason: { kind: finish } }]
}
async function run(f: Fixture, task: SummaryTaskPreparation = f.task, signal = new AbortController().signal,
  observe?: (runner: MaintenanceRunner) => void) {
  const capture = await f.binding.ordered.captureCurrent(() => f.binding.store.captureContext({ rawEnd: rawCut(f.handle.agent.session.seq), blockNumbers: [] }))
  return f.intake.withApplicationSource(() => f.intake.readCallInputMaterial(capture.firstManagedRawBoundary), async (_first, at) => {
    const runner: MaintenanceRunner = new MaintenanceRunner({ ctx: f.ctx, binding: f.binding, meter: f.meter,
      sourceAt: at, readLiveReferences: () => [runner] })
    observe?.(runner)
    return runner.runSummary(task.taskStartActivityId, { route: { provider: 'startup-test', model: 'fixed' }, price: f.price,
      controls: { ...prefixInput(at(task.rawEnd), task.rawEnd).controls, purpose: 'compaction' } }, signal)
  })
}
const count = (f: Fixture, table: string) => Number(f.sql(db => db.prepare('SELECT COUNT(*) n FROM ' + table).get()!.n))
function ends(f: Fixture): { startActivityId: ActivityId; endActivityId: ActivityId; baseCallStartActivityId: ActivityId | null }[] {
  return f.sql(db => db.prepare('SELECT startActivityId,endActivityId,baseCallStartActivityId FROM maintenance_calls ORDER BY startActivityId').all()) as ReturnType<typeof ends>
}
/** Real second raw block/seal and new task. The fixture's first task has never executed;
 * this is domain source setup, not production scheduler permission to run two tasks. */
async function sealSource(f: Fixture, number: number, end: Parameters<Fixture['binding']['store']['sealBlock']>[0]['endEvent']) {
  await f.ctx.sessions.flush(f.handle.agent.session)
  const source = await f.intake.capture({ provider: 'startup-test', model: 'fixed', purpose: 'compaction' }, [])
  const measuring = measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(source), f.meter), history = await measuring
  await measuring.actual
  return f.binding.ordered.captureCurrent(() => f.binding.store.sealBlock({ blockNumber: blockNumber(number), endEvent: end, history }))
}
async function beginTask(f: Fixture, sourceEndActivityId: ActivityId, numbers: readonly number[]) {
  const batch = await f.binding.ordered.captureCurrent(async () => {
    const current = await f.binding.store.captureContext({ rawEnd: rawCut(f.handle.agent.session.seq), blockNumbers: [] })
    return f.binding.store.beginSummaryBatch({ kind: 'fresh', sourceEndActivityId, basisActivityId: current.basisActivityId,
      instruction: { text: 'Complete both original blocks', nested: ['合法 JSON 指令'] }, blockNumbers: numbers.map(blockNumber) })
  })
  if (batch === null) throw new Error('Two real source blocks lost their new summary task')
  const task = await f.binding.store.readMaintenanceTaskPreparation({ taskStartActivityId: batch.batchStartActivityId })
  if (task.purpose !== 'summary') throw new Error('Actual summary source changed purpose')
  return task
}
async function twoBlockTask(f: Fixture): Promise<SummaryTaskPreparation> {
  const session = f.handle.agent.session
  const start = createBlockStart(2, Buffer.alloc(32, 2).toString('base64url'))
  session.append('user/message', start, { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Real member attached to the second block' }] }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Independent original second block' }] }), { surfaceOp: 'append' })
  const end = session.append('user/message', createBlockEnd(readBlockTag(start)!), { surfaceOp: 'append' })
  return beginTask(f, (await sealSource(f, 2, end)).sealActivityId, [1, 2])
}
/** Actual Agent/SDK tool execution supplies the linked turn/step, original assistant and
 * cross-block return. Only segmentation is deliberately driven by this fixture; the Runner
 * does not execute the model's tool calls or fabricate a cold SDK frame. */
async function crossBlockToolTask(f: Fixture): Promise<SummaryTaskPreparation> {
  const session = f.handle.agent.session, toolId = ToolCallId('historical-cross-block-source')
  const start = createBlockStart(2, Buffer.alloc(32, 2).toString('base64url')), third = createBlockStart(3, Buffer.alloc(32, 3).toString('base64url'))
  session.append('user/message', start, { surfaceOp: 'append' })
  const steps: Promise<void>[] = [], failures: unknown[] = []
  let position: { turn: number; step: number } | undefined
  const unstep = f.ctx.on('agent/pre-step', ({ agent, turn, step }, next) => {
    if (agent === f.handle.agent) { position = { turn, step }; const actual = f.intake.admitStep(turn, step); steps.push(actual); void actual.catch(() => {}) }
    return next()
  })
  const unerror = f.ctx.on('agent/error', ({ agent, error }) => { if (agent === f.handle.agent) failures.push(error) })
  const untool = f.ctx.tools.register(defineContentToolFixture({ name: 'historical_cross_read', description: 'Actual local tool across original blocks', parameters: {},
    async execute(_args, exec) {
      const end = session.append('user/message', createBlockEnd(readBlockTag(start)!), { surfaceOp: 'append' })
      await sealSource(f, 2, end)
      session.append('user/message', third, { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Third block member follows its real start' }] }), { surfaceOp: 'append' })
      if (position === undefined) throw new Error('Actual tool lost its real admitted step')
      session.append('system/message', { ...position, message: createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [] }) }, { surfaceOp: 'append' })
      exec.concludeTurn()
      return [{ type: 'text', text: 'Cross-block original tool result body' }]
    } }))
  const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Retained original reasoning across the block boundary' } }
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: toolId, name: 'historical_cross_read', arguments: '{}' } }
    yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 12 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  try {
    f.handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the original local source tool once' }] }))
    await f.handle.agent.whenIdle(); await Promise.all(steps)
    if (failures.length !== 0) throw new AggregateError(failures, 'Actual original tool source failed')
    const end = session.append('user/message', createBlockEnd(readBlockTag(third)!), { surfaceOp: 'append' })
    return beginTask(f, (await sealSource(f, 3, end)).sealActivityId, [2, 3])
  } finally { adapter.mockRestore(); unstep(); unerror(); untool() }
}

/** Real task/source/SDK/Native/SQL chain with a local scripted adapter. This is the runner
 * domain producer, not production startup, actual model quality or application/checkpoint. */
describe('actual complete summary collection', () => {
  it('publishes only the real full summary transaction and lends the exact active Sender view', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), observations: unknown[] = []
    let runner: MaintenanceRunner | undefined
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      expect(runner!.readReference()).toMatchObject({ participation: 'observed-pull' })
      expect(count(f, 'summary_results')).toBe(0)
      expect(count(f, 'maintenance_calls')).toBe(1)
      yield* text(records(request))
    })
    f.onCommitted(change => { if (change.kind === 'summary-batch-end') observations.push(f.sql(db => ({ task: db.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(f.task.taskStartActivityId),
      results: db.prepare('SELECT blockNumber,completionActivityId,acceptedAtValidationActivityId FROM summary_results').all(),
      stats: db.prepare('SELECT summarizedBlocks FROM session_statistics').get() }))) })
    try {
      const completed = await run(f, f.task, undefined, value => { runner = value })
      expect(completed.foregroundHistoryMeasurementActivityId).toBe(f.task.foregroundHistoryMeasurementActivityId)
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({ task: { endActivityId: completed.completionActivityId }, stats: { summarizedBlocks: 1 } })
      expect(count(f, 'summary_validations')).toBe(1); expect(count(f, 'summary_results')).toBe(1)
      expect(count(f, 'provider_measurements')).toBe(1); expect(count(f, 'provider_prefixes')).toBe(1)
      expect(f.sql(db => db.prepare('SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=?').get(completed.completionActivityId))).toEqual({ retentionLevel: 0, foregroundHistoryMeasurementActivityId: f.task.foregroundHistoryMeasurementActivityId })
      expect(runner!.readReference()).toBeUndefined()
      expect(count(f, 'replacement_receipts')).toBe(0); expect(count(f, 'authorized_applications')).toBe(0)
      expect(f.failures).toEqual([])
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it.each(['stop', 'max-tokens'] as const)('preserves partial source records and uses only the genuine %s repair path', async finish => {
    const f = await maintenanceCallFixture(fixtureDirectory), requests: GenerateOptions[] = []
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      requests.push(request)
      const full = records(request)
      if (requests.length === 1) yield* text(full.filter(record => record.type !== 'minimal'), finish)
      else {
        expect(count(f, 'summary_results')).toBe(0)
        expect(f.sql(db => db.prepare('SELECT status FROM summary_validation_targets').get()!.status)).toBe('partial')
        yield* text(full.filter(record => record.type === 'minimal'))
      }
    })
    try {
      const complete = await run(f), calls = ends(f)
      expect(calls).toHaveLength(2); expect(calls[1]!.startActivityId).toBeGreaterThan(calls[0]!.endActivityId)
      expect(calls[1]!.baseCallStartActivityId).toBe(finish === 'stop' ? calls[0]!.startActivityId : null)
      const parts = f.sql(db => db.prepare('SELECT responseEndActivityId FROM maintenance_input_parts WHERE callStartActivityId=? ORDER BY ordinal').all(calls[1]!.startActivityId))
      if (finish === 'stop') expect(parts[0]!.responseEndActivityId).toBe(calls[0]!.endActivityId)
      else {
        expect(parts.every(part => part.responseEndActivityId === null)).toBe(true)
        expect(f.sql(db => db.prepare('SELECT replayMessageJson FROM maintenance_responses WHERE endActivityId=?').get(calls[0]!.endActivityId)!.replayMessageJson)).toBeNull()
      }
      expect(f.sql(db => db.prepare('SELECT completionActivityId FROM summary_results').get()!.completionActivityId)).toBe(complete.completionActivityId)
      expect(count(f, 'summary_validations')).toBe(2); expect(count(f, 'provider_prefixes')).toBe(2)
      expect(count(f, 'summary_results')).toBe(1)
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('stops when a second truncated reply repeats the same usable fragments', async () => {
    const f=await maintenanceCallFixture(fixtureDirectory)
    let count=0
    const adapter=vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){
      const full=records(request)
      count++
      yield* count<=2 ? text(full.filter(r=>r.type!=='minimal'),'max-tokens') : text(full)
    })
    try{
      await expect(run(f)).rejects.toMatchObject({cause:{failure:{code:'MAX_TOKENS'}}})
      expect(count).toBe(2)
      expect(f.sql(db=>db.prepare('SELECT status FROM summary_validation_targets ORDER BY rowid').all()).map(row=>row.status)).toEqual(['partial','rejected'])
    }finally{adapter.mockRestore();await f.dispose()}
  })

  it('does not turn an unreadable MAX ending into automatic retry or a successful batch', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* text([], 'max-tokens') })
    try {
      const failure = await run(f).then(() => null, cause => cause as unknown)
      expect(failure).toBeInstanceOf(MaintenanceTaskFailure)
      expect((failure as MaintenanceTaskFailure).taskStartActivityId).toBe(f.task.taskStartActivityId)
      expect((failure as MaintenanceTaskFailure).cause).toBeInstanceOf(LlmError)
      expect(((failure as MaintenanceTaskFailure).cause as LlmError).failure.code).toBe('MAX_TOKENS')
      expect(adapter).toHaveBeenCalledTimes(1)
      expect(count(f, 'summary_results')).toBe(0); expect(count(f, 'summary_validations')).toBe(1)
      expect(f.sql(db => db.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(f.task.taskStartActivityId)!.endActivityId)).toBeNull()
      expect(count(f, 'provider_prefixes')).toBe(1)
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('keeps anchor and repeated-check diagnostics observable without making another paid model call',async()=>{
    const f=await maintenanceCallFixture(fixtureDirectory)
    const adapter=vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){
      const audit=records(request),inventory=audit.find(record=>record.type==='inventory')!,reduced=audit.find(record=>record.type==='reduced')!
      inventory.entries=[{id:'1.1',anchor:'x'.repeat(33),text:'First preserved fact'},{id:'1.2',anchor:'wrong source',text:'Second preserved fact'},
        {check_source:1,changes:[]},{check_source:1,changes:[]}]
      reduced.paragraphs=[['1.1','1.2']]
      yield*text(audit)
    })
    try{
      await run(f);expect(adapter).toHaveBeenCalledTimes(1)
      const detail=await f.binding.store.readCallDetails({kind:'summary-task',taskStartActivityId:f.task.taskStartActivityId})
      const diagnostic=JSON.stringify(detail.calls[0]!.validations[0]!.diagnostic)
      expect(diagnostic).toContain('32 characters');expect(diagnostic).toContain('Repeated source check')
      expect(diagnostic).toContain('assigned source');expect(diagnostic).toContain('1.1')
      expect(detail.calls[0]!.providerBill.status).toBe('known');expect(count(f,'summary_results')).toBe(1)
    }finally{adapter.mockRestore();await f.dispose()}
  })

  it('keeps readable JSON and returns genuine tool-call feedback without executing model tools', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), requests: GenerateOptions[] = [], execute = vi.fn(async () => [{ type: 'text' as const, text: 'must never execute' }])
    const untool = f.ctx.tools.register(defineContentToolFixture({ name: 'summary_forbidden_tool', description: 'Never a Summary business operation', parameters: {}, execute }))
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      requests.push(request)
      if (requests.length === 1) {
        yield text(records(request).filter(record => record.type !== 'minimal'))[0]!
        yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('summary-model-tool'), name: 'summary_forbidden_tool', arguments: '{}' } }
        yield text([])[1]!
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        expect(request.messages.filter(message => message.role === 'tool')).toMatchObject([{ toolCallId: 'summary-model-tool', isError: true }])
        yield* text(records(request).filter(record => record.type === 'minimal'))
      }
    })
    try {
      await run(f)
      expect(requests).toHaveLength(2); expect(execute).not.toHaveBeenCalled()
      expect(f.sql(db => db.prepare('SELECT diagnosticJson FROM summary_validations ORDER BY activityId LIMIT 1').get()!.diagnosticJson)).toContain('"ignoredToolCalls":1')
      expect(count(f, 'summary_results')).toBe(1); expect(count(f, 'provider_prefixes')).toBe(2)
    } finally { adapter.mockRestore(); untool(); await f.dispose() }
  })

  it('executes an explicit new retry with its original common cut when only an earlier target remains', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), tasks: SummaryTaskPreparation[] = [], requests: GenerateOptions[] = []
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      requests.push(request)
      yield* (requests.length === 1 ? text([], 'max-tokens') : text(records(request)))
    })
    try {
      const old = await twoBlockTask(f)
      await expect(run(f, old)).rejects.toBeInstanceOf(MaintenanceTaskFailure)
      // A sequential separately accepted task prepares block 2. No two model executions run
      // concurrently, and the failed old task is never given new execution permission.
      const second = await beginTask(f, old.sourceEndActivityId, [2]); tasks.push(second)
      await run(f, second)
      const retry = await f.binding.store.beginSummaryBatch({ kind: 'retry', retryOfBatchStartActivityId: old.taskStartActivityId })
      if (retry === null) throw new Error('Earlier missing target unexpectedly disappeared')
      const task = await f.binding.store.readMaintenanceTaskPreparation({ taskStartActivityId: retry.batchStartActivityId })
      if (task.purpose !== 'summary') throw new Error('Real summary retry changed purpose')
      tasks.push(task)
      expect(task.taskStartActivityId).not.toBe(old.taskStartActivityId)
      expect(task.targets.map(target => target.blockNumber)).toEqual([1])
      expect(task.targets[0]!.endRaw.seq + 1).toBeLessThan(task.rawEnd)
      expect(task.rawEnd).toBe(old.rawEnd); expect(task.basisActivityId).toBe(old.basisActivityId)
      expect(task.instructionPayloadId).toBe(old.instructionPayloadId)
      const completed = await run(f, task)
      expect(completed.foregroundHistoryMeasurementActivityId).toBe(old.foregroundHistoryMeasurementActivityId)
      expect(requests).toHaveLength(3)
      expect(f.sql(db => db.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(old.taskStartActivityId)!.endActivityId)).toBeNull()
      expect(f.sql(db => db.prepare('SELECT blockNumber FROM summary_results ORDER BY blockNumber').all())).toEqual([{ blockNumber: 1 }, { blockNumber: 2 }])
      expect(ends(f).map(call => call.baseCallStartActivityId)).toEqual([null, null, null])
      expect(tasks.map(task => task.foregroundHistoryMeasurementActivityId)).toEqual([old.foregroundHistoryMeasurementActivityId, old.foregroundHistoryMeasurementActivityId])
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it.each([2, 'always'] as const)('bills allowed retries under policy %s and discards all their new output', async budget => {
    const f = await maintenanceCallFixture(fixtureDirectory), requests: GenerateOptions[] = []
    const policy = vi.spyOn(f.ctx.llm, 'providerRetryPolicy').mockReturnValue(budget === 'always'
      ? { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
      : { mode: 'normal', maxRetries: budget, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 })
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      requests.push(request)
      const full = records(request)
      if (requests.length <= 2) { yield* text(full).slice(0, -1); throw new LlmError('Actual paid retry', budget === 'always' ? 'AUTH' : 'RATE_LIMIT', { providerRetryAfterMs: 1 }) }
      else if (requests.length === 3) yield* text(full.filter(record => record.type === 'minimal'))
      else yield* text(full)
    })
    try {
      await run(f)
      expect(requests).toHaveLength(4)
      const calls = ends(f)
      expect(calls[1]!.baseCallStartActivityId).toBe(calls[0]!.startActivityId)
      expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_input_parts WHERE callStartActivityId=?').get(calls[1]!.startActivityId)!.n)).toBe(0)
      expect(f.sql(db => db.prepare('SELECT endKind FROM maintenance_calls ORDER BY startActivityId').all())).toEqual([{ endKind: 'error' }, { endKind: 'error' }, { endKind: 'complete' }, { endKind: 'complete' }])
      expect(count(f, 'provider_prefixes')).toBe(4); expect(count(f, 'summary_validations')).toBe(4)
      expect(f.sql(db => db.prepare('SELECT status FROM summary_validation_targets ORDER BY validationActivityId').all())).toEqual([{ status: 'rejected' }, { status: 'rejected' }, { status: 'partial' }, { status: 'accepted' }])
    } finally { policy.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it.each([0, 1])('stops after the configured %i retries of one failed request', async budget => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const policy = vi.spyOn(f.ctx.llm, 'providerRetryPolicy').mockReturnValue({
      mode: 'normal', maxRetries: budget, retryableCodes: ['RATE_LIMIT'],
      initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0,
    })
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      if (adapter.mock.calls.length > budget + 1) yield* text(records(request))
      else throw new LlmError('Rate limited', 'RATE_LIMIT')
    })
    try {
      await expect(run(f)).rejects.toMatchObject({ cause: { message: 'Rate limited' } })
      expect(adapter).toHaveBeenCalledTimes(budget + 1)
      expect(ends(f)).toHaveLength(budget + 1)
      expect(count(f, 'summary_results')).toBe(0)
    } finally { policy.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it('accepts copied complete summary material while filtered public usage stays unknown', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) { yield* text(records(request)) })
    const stop = f.ctx.on('llm/stream', (_request, next) => (async function* () {
      for await (const chunk of next()) if (chunk.type !== 'usage') yield structuredClone(chunk)
    })())
    try {
      await run(f)
      expect(adapter).toHaveBeenCalledTimes(1); expect(f.binding.signal.aborted).toBe(false)
      const saved = f.sql(db => db.prepare('SELECT streamOutcomeJson,assembledResponseJson FROM maintenance_responses').get()!)
      expect(JSON.parse(String(saved.streamOutcomeJson))).toEqual({ finish: { kind: 'stop' } })
      expect(saved.assembledResponseJson).not.toBeNull()
      expect(f.sql(db => db.prepare("SELECT reasoningTokens,visibleOutputTokens FROM local_measurements WHERE kind='call'").get()!.visibleOutputTokens)).not.toBeNull()
      expect(count(f, 'provider_prefixes')).toBe(0); expect(count(f, 'summary_results')).toBe(1)
      expect(f.sql(db => db.prepare('SELECT status FROM summary_validation_targets').get()!.status)).toBe('accepted')
    } finally { stop(); adapter.mockRestore(); await f.dispose() }
  })

  it('discards the whole transient accepted set and dialogue on serious cross-block repetition', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), requests: GenerateOptions[] = []
    const same = '重复🙂'.repeat(400)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      requests.push(request)
      const hints = records(request).filter(record => record.type === 'inventory')
      const selected = requests.length === 1 || requests.length === 4 ? 1 : 2
      const hint = hints.find(record => record.id === selected)!
      const audit = auditFixture(selected, hint.hash, requests.length <= 2 ? same : `Distinct final block ${selected}`, `Final memory ${selected}`, 1,
        readPreparationHints(request.messages.filter(message => message.role === 'user').flatMap(message => message.content.filter(part => part.type === 'text').map(part => part.text)).join('\n')).find(target => target.id === selected)!.source_units)
      if (requests.length === 3) {
        expect(count(f, 'summary_results')).toBe(0)
        expect(ends(f).at(-1)!.baseCallStartActivityId).toBeNull()
        expect(request.messages.flatMap(message => message.content).filter(part => part.type === 'text').some(part => part.text.includes(same))).toBe(false)
      }
      yield* text(audit)
    })
    try {
      const task = await twoBlockTask(f)
      const completed = await run(f, task)
      expect(requests).toHaveLength(4)
      const validations = f.sql(db => db.prepare('SELECT activityId FROM summary_validations ORDER BY activityId').all())
      expect(validations).toHaveLength(4)
      expect(f.sql(db => db.prepare("SELECT COUNT(*) n FROM summary_validation_targets WHERE status='retry-batch'").get()!.n)).toBe(2)
      const saved = f.sql(db => db.prepare('SELECT blockNumber,acceptedAtValidationActivityId,completionActivityId FROM summary_results ORDER BY blockNumber').all())
      expect(saved).toEqual([{ blockNumber: 1, acceptedAtValidationActivityId: validations[3]!.activityId, completionActivityId: completed.completionActivityId },
        { blockNumber: 2, acceptedAtValidationActivityId: validations[2]!.activityId, completionActivityId: completed.completionActivityId }])
      expect(completed.foregroundHistoryMeasurementActivityId).toBe(task.foregroundHistoryMeasurementActivityId)
      expect(count(f, 'provider_prefixes')).toBe(4)
      const original = task.targets[1]!.original
      expect(original[0]!.seq).toBe(task.targets[1]!.startRaw.seq)
      expect(requests[0]!.messages.flatMap(message => message.content).filter(part => part.type === 'text').some(part => part.text.includes('Real member attached'))).toBe(true)
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('keeps the original cut and task actual after only its caller waiter is cancelled', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), requests: GenerateOptions[] = []
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) { requests.push(request); entered.resolve(); await release.promise; yield* text(records(request)) })
    const actual = run(f)
    try {
      await Promise.race([entered.promise, actual.then(() => { throw new Error('Summary completed before the controlled response') })])
      const caller = new AbortController(), reason = new Error('Only the UI waiter left'), waiter = waitForExecution(actual, caller.signal)
      caller.abort(reason); await expect(waiter).rejects.toBe(reason)
      expect(f.binding.signal.aborted).toBe(false); expect(count(f, 'summary_results')).toBe(0)
      f.handle.agent.session.append('user/message', createBlockStart(2, Buffer.alloc(32, 2).toString('base64url')), { surfaceOp: 'append' })
      f.handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'FUTURE content outside the original summary task' }] }), { surfaceOp: 'append' })
      await f.ctx.sessions.flush(f.handle.agent.session)
      release.resolve()
      const completed = await actual
      expect(completed.foregroundHistoryMeasurementActivityId).toBe(f.task.foregroundHistoryMeasurementActivityId)
      expect(requests).toHaveLength(1)
      expect(requests[0]!.messages.flatMap(message => message.content).filter(part => part.type === 'text').some(part => part.text.includes('FUTURE content'))).toBe(false)
      expect(f.sql(db => db.prepare("SELECT basisActivityId FROM local_measurements WHERE kind='call'").get()!.basisActivityId)).toBe(f.task.basisActivityId)
      expect(count(f, 'summary_results')).toBe(1)
    } finally { release.resolve(); await Promise.allSettled([actual]); adapter.mockRestore(); await f.dispose() }
  })

  it('indexes real in-block null members and resolves a cross-block tool return from the same original prefix', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), requests: GenerateOptions[] = []
    let restore: (() => void) | undefined
    try {
      const task = await crossBlockToolTask(f)
      const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        requests.push(request)
        const combined = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.filter(part => part.type === 'text').map(part => part.text)).join('\n')
        const hints = readPreparationHints(combined), returning = hints.find(target => target.id === 3)!
        expect(returning.source_units).toContainEqual(expect.objectContaining({ kind: 'tool_return', tool: 'historical_cross_read' }))
        const tag = request.messages.findIndex(message => readBlockTag(message as Parameters<typeof readBlockTag>[0])?.number === 3)
        const gap = request.messages.findIndex(message => message.content.some(part => part.type === 'text' && part.text === 'Third block member follows its real start'))
        expect(tag).toBeLessThan(gap)
        expect(request.messages.some(message => message.content.length === 0)).toBe(false)
        expect(request.messages.filter(message => message.role === 'tool')).toMatchObject([{ toolCallId: 'historical-cross-block-source', content: [{ text: 'Cross-block original tool result body' }] }])
        yield* text(records(request))
      })
      restore = () => adapter.mockRestore()
      await run(f, task)
      expect(requests).toHaveLength(1)
      const original = task.targets[1]!.original
      expect(original[0]!.seq).toBe(task.targets[1]!.startRaw.seq)
      expect(original.some(raw => raw.eventType === 'system/message')).toBe(true)
      expect(f.sql(db => db.prepare('SELECT blockNumber FROM summary_results ORDER BY blockNumber').all())).toEqual([{ blockNumber: 2 }, { blockNumber: 3 }])
      expect(count(f, 'provider_prefixes')).toBe(1)
    } finally { restore?.(); await f.dispose() }
  })

  it('propagates lifecycle cancellation after a real validation without installing a batch end', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), cancellation = new AbortController(), reason = new Error('Actual summary task stopped')
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) { yield* text(records(request)) })
    f.onCommitted(change => { if (change.kind === 'summary-validation') cancellation.abort(reason) })
    try {
      await expect(run(f, f.task, cancellation.signal)).rejects.toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: cancellation.signal, cause: reason })
      expect(count(f, 'summary_validations')).toBe(1); expect(count(f, 'summary_results')).toBe(0)
      expect(count(f, 'provider_prefixes')).toBe(1)
      expect(f.sql(db => db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId)).toBeNull()
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it.each(['normal', 'always'] as const)('preserves the eligible %s provider error when cancellation follows its paid validation', async mode => {
    const f = await maintenanceCallFixture(fixtureDirectory), cancellation = new AbortController(), reason = new Error('Actual retry task cancelled')
    const policy = vi.spyOn(f.ctx.llm, 'providerRetryPolicy').mockReturnValue(mode === 'always'
      ? { mode, initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
      : { mode, maxRetries: 0, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 })
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      yield* text(records(request)).slice(0, -1); throw new LlmError('Real failed model call', 'RATE_LIMIT')
    })
    f.onCommitted(change => { if (change.kind === 'summary-validation') cancellation.abort(reason) })
    try {
      const failure = await run(f, f.task, cancellation.signal).then(() => null, cause => cause as unknown)
      expect(failure).toBeInstanceOf(MaintenanceTaskFailure); expect(failure).not.toBeInstanceOf(MaintenanceTaskStopped)
      expect((failure as MaintenanceTaskFailure).cause).toBeInstanceOf(LlmError)
      expect(((failure as MaintenanceTaskFailure).cause as LlmError).failure.code).toBe('RATE_LIMIT')
      expect(adapter).toHaveBeenCalledTimes(1); expect(count(f, 'provider_prefixes')).toBe(1)
      expect(count(f, 'summary_results')).toBe(0); expect(count(f, 'summary_validations')).toBe(1)
      expect(ends(f)).toHaveLength(1)
    } finally { policy.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it('leaves completed call accounting but rolls back a failed full-summary SQL transaction as a core error', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) { yield* text(records(request)) })
    // Real SQLite failure at the production summary-results write, not a mocked Store API.
    const fault = new DatabaseSync(f.paths.databasePath)
    fault.exec("CREATE TRIGGER test_summary_reject BEFORE INSERT ON summary_results BEGIN SELECT RAISE(ABORT,'injected summary transaction fault'); END")
    fault.close()
    try {
      const failure = await run(f).then(() => null, cause => cause as unknown)
      expect(failure).toBeInstanceOf(Error); expect(failure).not.toBeInstanceOf(MaintenanceTaskFailure)
      expect(String(failure)).toContain('injected summary transaction fault')
      expect(count(f, 'summary_results')).toBe(0); expect(count(f, 'summary_validations')).toBe(1); expect(count(f, 'provider_prefixes')).toBe(1)
      expect(f.sql(db => db.prepare("SELECT COUNT(*) n FROM activities WHERE kind='summary-batch-end'").get()!.n)).toBe(0)
      expect(f.sql(db => db.prepare('SELECT summarizedBlocks FROM session_statistics').get()!.summarizedBlocks)).toBe(0)
    } finally { adapter.mockRestore(); await f.dispose() }
  })
})

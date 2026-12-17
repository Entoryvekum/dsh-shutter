import { fixtureDirectory } from './fixture-directory.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ToolCallId, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, vi } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { initializeSession, prepareInitialization } from '../src/storage/reconstruction/initialize.js'
import { acceptRaw, insertRaw } from '../src/storage/core/raw.js'
import { prepareEvent } from '../src/storage/core/source-events.js'
import { buildReplacementCarrier, readShutterReplacement } from '../src/source/replacement-carrier.js'
import { sealBlock } from '../src/storage/maintenance/seal.js'
import { captureContext } from '../src/storage/reads/reads.js'
import { acceptPrecheck } from '../src/storage/maintenance/precheck.js'
import { beginSummaryBatch, completeSummary, recordSummaryValidation } from '../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../src/storage/accounting/call-ends.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'
import { transaction } from '../src/storage/core/sql-domain.js'
import { activityBasis, blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { BlockRepresentation, RawCut } from '../src/storage/primitives.js'
import type { BlockSeal } from '../src/storage/maintenance/block-types.js'
import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { createStartupTestContext } from './startup-context.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { auditFixture } from './preparation-record-fixture.js'

/** Real DSH loop/lifecycle and public persistence, with synchronous current SQL commands.
 * Clock/native readings and accepted D rows are explicit domain IO counterparts for archive
 * projection; this does not certify production admission, a D driver, or a publication gate. */
export async function archiveContentFixture(withData = false) {
  const host = await createStartupTestContext(false), directory = await mkdtemp(join(tmpdir(), 'shutter-archive-content-'))
  const artifactParent = join(fixtureDirectory, 'archive-content')
  await mkdir(artifactParent, { recursive: true })
  const artifacts = await mkdtemp(join(artifactParent, 'run-')), skipped: SessionEvent[] = [], receipts: number[] = []
  const id = SessionId('archive-content'), events: SessionEvent[] = [], gaps: SessionEvent[] = [], failures: unknown[] = []
  const gapIds = new Set<string>()
  let database: DatabaseSync | undefined, header: SessionEvent<'request/header'> | undefined
  let special = false, pendingStart = false, finalize = false, toolCalls = 0, reads = 0
  const originalStream = host.adapter.stream.bind(host.adapter)
  const scripted = vi.spyOn(host.adapter, 'stream').mockImplementation(async function* (request) {
    if (!special) { yield* originalStream(request); return }
    special = false; host.adapter.requests.push(request)
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'reasoningneedle: a hypothesis, not verified' } }
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('recorded-archive-call'), name: 'inspect', arguments: '{"z":2, "a":1}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  const releaseTool = host.ctx.tools.register(defineContentToolFixture({ name: 'inspect', description: 'Original archive evidence.',
    parameters: { z: { type: 'integer', required: true }, a: { type: 'integer', required: true } },
    async execute() { toolCalls++; throw new Error('resultneedle: original failure') },
  }))
  const releaseErrors = host.ctx.on('agent/error', ({ error }) => { failures.push(error) })
  const releaseFeed = host.ctx.on('session/event', (session, event) => {
    if (session.id !== id) return
    events.push(event)
    if (event.type === 'system/message' && gapIds.has(event.data.message.id)) gaps.push(event)
    if (event.type === 'request/header') header = event
    if (database === undefined) return
    if (readShutterReplacement(event) !== undefined) { skipped.push(event); return }
    try {
      if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
        if (header === undefined) throw new Error('Real assistant settlement has no actual request header')
        acceptRaw(database, { kind: 'unassociated-settlement', event, requestHeader: header })
      } else acceptRaw(database, { kind: 'ordinary', event })
    } catch (cause: unknown) { failures.push({cause,seq:event.seq,type:event.type,tail:database.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()}) }
    if (event.type === 'step/start' && pendingStart) {
      // Publication forbids reentrant append. Defer until that publication returns; the
      // loop's next await (prepareRequest) leaves the actual step open before its inputs.
      // This is fixture input, not a management hook or a change to a frozen request.
      pendingStart = false
      queueMicrotask(() => {
        try {
          start(2)
          const gap = createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [] })
          gapIds.add(gap.id)
          session.append('system/message', { turn: event.data.turn, step: event.data.step, message: gap }, { surfaceOp: 'append' })
        } catch (error: unknown) { failures.push(error) }
      })
    }
  }, { global: true })
  const handle = await host.ctx.agents.create({ sessionId: id, agentOptions: { provider: 'startup-test', model: 'fixed' } })
  const session = handle.agent.session
  // Create the genuine harness system head before management. It is outside every block;
  // a fixture that tags before the first loop would incorrectly archive that protected head.
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Initialize the harness before management.' }] }))
  await handle.agent.whenIdle(); expect(failures).toEqual([])
  const paths = sessionPaths(await materializeStorageRoot(directory), id)
  const db = new DatabaseSync(paths.databasePath, { readBigInts: true, enableForeignKeyConstraints: true }); database = db
  const price = { fixedCost: 99, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] }
  initializeSession(db, paths, 'archive-content-meter', prepareInitialization({ routes: [{ provider: 'startup-test', model: 'fixed', price }], rawEvents: events }))
  const seals: BlockSeal[] = [], starts = new Map<number, ReturnType<typeof createBlockStart>>()
  let firstBody = 0
  async function checkpoint() { if (!await host.ctx.sessions.flush(session)) throw new Error('Fixture checkpoint was not confirmed') }
  function start(number: number) {
    const message = createBlockStart(number, Buffer.alloc(32, number).toString('base64url')); starts.set(number, message)
    return session.append('user/message', message, { surfaceOp: 'append' })
  }
  async function seal(number: number) {
    const tag = starts.get(number)
    if (tag === undefined) throw new Error('Fixture has no real start')
    const event = session.append('user/message', createBlockEnd(readBlockTag(tag)!), { surfaceOp: 'append' })
    await checkpoint()
    seals.push(sealBlock(db, { blockNumber: blockNumber(number), endEvent: event,
      history: { tokens: number * 5000, anchorStartSeq: rawSeq(firstBody), conversionBoundarySeq: rawCut(event.seq + 1), anchorOffset: 0 } }).acceptance)
  }
  function precheck() {
    const captured = captureContext(db, { rawEnd: rawCut(session.seq), blockNumbers: [] })
    return acceptPrecheck(db, { context: { basisActivityId: captured.basisActivityId, dependsOnActivityId: captured.dependsOnActivityId!, controlOverrides: null, inputTokens: 100 },
      history: { dependsOnActivityId: captured.dependsOnActivityId!, reading: { tokens: seals.length * 5000, anchorStartSeq: rawSeq(firstBody), conversionBoundarySeq: rawCut(session.seq), anchorOffset: 0 } }, blocks: [] }).acceptance
  }
  let checked: ReturnType<typeof precheck> | undefined
  async function replacement(number: number, kind: Exclude<BlockRepresentation, 'raw'>, turn: number, step: number) {
    if (checked === undefined) throw new Error('Archive receipt has no original context counterpart')
    const check = checked
    const allocated = transaction(db, true, () => {
      const a = (kind: string, parent: number | null = null) => Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind, parent).lastInsertRowid)
      const task = a('decision-task-start'); db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,1,1)').run(task, check.contextMeasurementActivityId, check.foregroundHistoryMeasurementActivityId)
      const sample = a('block-measurement'), rating = db.prepare('SELECT summaryActivityId FROM blocks WHERE number=?').get(number)!.summaryActivityId!
      db.prepare('INSERT INTO block_measurements VALUES (?,?,?,?,100,60,20,10,80)').run(sample, number, check.contextMeasurementActivityId, rating)
      db.prepare('INSERT INTO decision_task_targets VALUES (?,?,?)').run(task, number, sample)
      const decision = a('decision', task); db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(decision, task)
      db.prepare("INSERT INTO decisions(activityId,decisionKey,lowerTolerance,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule) VALUES (?,?,0.1,'unknown','unknown','unknown','unknown','unknown',?)").run(decision, canonicalJson(['archive-content', task]), canonicalJson(['fixed-source-cache-v1','common-support-v1','token-quality-v1']))
      db.prepare('INSERT INTO decision_choices VALUES (?,?,?,?)').run(decision, number, kind, kind === 'hidden' ? null : 1)
      db.prepare('INSERT INTO authorized_applications VALUES (?,?)').run(decision, number)
      const before = a('local-measurement'), depends = db.prepare('SELECT activityId FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.activityId!
      db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,100,?,?)").run(before, depends, decision, check.foregroundHistoryMeasurementActivityId, db.prepare('SELECT baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(check.contextMeasurementActivityId)!.baselineMeasurementActivityId!)
      db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=? WHERE activityId=?').run(before, a('before-adoption'), decision)
      const members = db.prepare('SELECT seq FROM block_sources WHERE blockNumber=? ORDER BY seq').all(number).map(row => Number(row.seq))
      return { decision, members, key: canonicalJson(['archive-content', task]) }
    })
    const operation = { surfaceOp: { op: 'replace' as const, startSeq: SessionSeq(allocated.members[0]!), endSeq: SessionSeq(allocated.members.at(-1)!) }, sourceEventSeqs: allocated.members.map(SessionSeq) }
    const message = buildReplacementCarrier({ decisionKey: allocated.key, ownerSessionId: session.id,
      choice: { blockNumber: number, hash: Buffer.alloc(32, number).toString('base64url'), targetRepresentation: kind },
      text: kind === 'hidden' ? null : kind === 'reduced' ? '' : `minimal ${number}: complete original memory. `.repeat(10) })
    const event = message.role === 'system'
      ? session.append('system/message', { turn, step, message }, operation)
      : session.append('user/message', message, operation)
    await checkpoint()
    transaction(db, true, () => {
      const receipt = insertRaw(db, prepareEvent(event)).raw
      receipts.push(receipt.seq)
      db.prepare('INSERT INTO replacement_receipts VALUES (?,?,?)').run(receipt.activityId, allocated.decision, number)
      if (kind !== 'hidden') db.prepare('INSERT INTO block_ratings VALUES (?,?,1,?)').run(receipt.activityId, number, check.foregroundHistoryMeasurementActivityId)
      db.prepare('UPDATE blocks SET representation=?,currentRatingActivityId=?,expiryActivityId=NULL WHERE number=?').run(kind, kind === 'hidden' ? null : receipt.activityId, number)
    })
  }
  const releaseRequest = host.ctx.on('agent/request', async ({ agent, turn, step }, next) => {
    // Original SDK system replacement requires its genuine active step, not pre-step's
    // proposed coordinates. The component installs receipts before fixing the real request.
    if (agent === handle.agent && finalize) {
      finalize = false
      for (const [number, kind] of [[1, 'reduced'], [2, 'minimal'], [3, 'hidden']] as const) await replacement(number, kind, turn, step)
    }
    return next()
  })
  try {
    for (const number of withData ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5]) {
      if (number === 2) pendingStart = true
      else { start(number); await checkpoint() }
      special = withData && number === 6
      const text = number === 6 ? `${'前😀'.repeat(50)} gapneedle <shutter_block_start:999|abcdefgh|raw> ${'后😀'.repeat(50)}` : `block source ${number}`
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      await handle.agent.whenIdle(); expect(failures).toEqual([])
      if (number === 1) {
        const body = events.find(event => event.type === 'user/message' && event.data.source.kind === 'user'
          && event.data.content.some(part => part.type === 'text' && part.text === text))
        if (body === undefined) throw new Error('Fixture history anchor has no real converted message')
        firstBody = body.seq
      }
      await seal(number)
    }
    checked = precheck()
    const upper = Number(db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)
    const batch = beginSummaryBatch(db, { kind: 'fresh', sourceEndActivityId: seals[3]!.sealActivityId, basisActivityId: activityBasis(upper), instruction: 'Archive content fixture', blockNumbers: [1, 2, 3, 4].map(blockNumber) })!
    const call = beginMaintenanceCall(db, { taskStartActivityId: batch.batchStartActivityId, route: { provider: 'startup-test', model: 'fixed' }, price, generationOptions: {}, baseCallStartActivityId: null,
      parts: [{ payload: 'Archive summary domain response counterpart' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const end = finishMaintenanceCall(db, { startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true,
      response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'complete fixture summaries' }], replayMessage: null, retainedToolCalls: null } }).acceptance
    const validation = recordSummaryValidation(db, { callEndActivityId: end.endActivityId, diagnostic: {}, targets: [1, 2, 3, 4].map(number => ({ blockNumber: blockNumber(number), status: 'accepted' as const, reason: null })) }).validationActivityId
    completeSummary(db, { batchStartActivityId: batch.batchStartActivityId, results: [1, 2, 3, 4].map(number => ({ blockNumber: blockNumber(number), acceptedAtValidationActivityId: validation, reduced: '',
      minimal: `minimal ${number}: complete original memory. `.repeat(10), retentionLevel: 0, audit: auditFixture(number, Buffer.alloc(32, number).toString('base64url'), '', `minimal ${number}: complete original memory. `.repeat(10)) })) })
    checked = precheck(); finalize = true
    start(withData ? 7 : 6)
    handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Finish archive setup.' }] }))
    await handle.agent.whenIdle(); expect(failures).toEqual([])
    if (withData) {
      session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [
        { type: 'file', attachment: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'recorded.txt', bytes: 12 } },
        { type: 'image', attachment: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png', bytes: 20, width: 32, height: 64 } },
      ] }), { surfaceOp: 'append' })
      await seal(7)
    }
    await checkpoint(); await handle.dispose()
    expect(events.map(event => Number(event.seq))).toEqual(Array.from({ length: session.seq }, (_, index) => index))
    const gap = events.find(event => event.type === 'user/message' && event.data.content.some(part => part.type === 'text' && part.text.includes('gapneedle')))
    const assistant = events.find(event => event.type === 'assistant/message' && event.data.message.content.some(part => part.type === 'tool-call' && part.id === 'recorded-archive-call'))
    const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === 'recorded-archive-call')
    const data = withData ? { gap: gap!, assistant: assistant!, result: result! } : undefined
    if (withData && (gap === undefined || assistant === undefined || result === undefined)) throw new Error('Real loop did not produce its scripted source data')
    await writeFile(join(artifacts, 'input.json'), JSON.stringify({withData,node:process.version,header:session.header,events,skipped,receipts,cut:session.seq,sqlRawEnd:Number(db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1,controls:host.adapter.requests.map(({signal,...request})=>request)},null,2))
    return { db, session, host, gaps, data, requestCount: host.adapter.requests.length, toolCalls: () => toolCalls, cut: () => rawCut(session.seq), readCount: () => reads,
      async readOriginals(rawEnd: RawCut) {
        const reader = await host.ctx.sessionPersistence.open(session.id, 'read')
        try {
          reads++; const result = await reader.read(0, rawEnd)
          await writeFile(join(artifacts, `public-read-${reads}.json`), JSON.stringify({rawEnd,eventState:result.eventState,header:reader.header,inheritedEventCount:reader.inheritedEventCount,events:result.events},null,2))
          return result.events
        } finally { await reader.close() }
      },
      async dispose() { releaseRequest(); releaseFeed(); releaseErrors(); releaseTool(); scripted.mockRestore(); database = undefined;
        try { await host.dispose() } finally { db.close(); await rm(directory, { recursive: true, force: true }) } },
    }
  } catch (cause: unknown) {
    await writeFile(join(artifacts, 'failure.json'), JSON.stringify({withData,node:process.version,error:String(cause),events,skipped,receipts,failures},(_,value)=>typeof value==='bigint'?value.toString():value,2))
    releaseRequest(); releaseFeed(); releaseErrors(); releaseTool(); scripted.mockRestore(); database = undefined
    try { await handle.dispose(); await host.dispose() } finally { db.close(); await rm(directory, { recursive: true, force: true }) }
    throw cause
  }
}

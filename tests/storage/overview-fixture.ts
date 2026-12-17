import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantStreamAccumulator, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { beginForegroundCall, beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall, finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { initializeSession, prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { readPriceRule } from '../../src/storage/accounting/prices.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CallStart } from '../../src/storage/accounting/call-types.js'
import type { PriceRuleInput } from '../../src/storage/accounting/economic-model.js'

/** File-backed current-schema source fixture. Initialization/raw/start/end/entry commands are
 * real; the supplied complete token/comparison readings isolate SQL from Native IO. A real
 * summary task/start is still distinct from model success or production driver admission. */
export async function overviewFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-overview-'))
  const paths = sessionPaths(await materializeStorageRoot(directory), 'overview')
  const db = new DatabaseSync(paths.databasePath, { readBigInts: true, enableForeignKeyConstraints: true })
  const session = testSession(SessionId('overview'))
  const rule = (hit = 0.1): PriceRuleInput => ({ fixedCost: 99, tiers: [
    { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: hit, missPrice: hit + 0.1, outputPrice: 0.3 },
    { tierOrdinal: 1, lowerBoundTokens: 150, hitPrice: hit / 2, missPrice: hit / 2 + 0.05, outputPrice: 0.2 },
  ] })
  const selected = session.append('model/selection', { provider: 'p', model: 'm' })
  initializeSession(db, paths, 'overview-meter', prepareInitialization({ routes: [{ provider: 'p', model: 'm', price: rule() }], rawEvents: [selected] }))
  const ordinary = (event: unknown) => acceptRaw(db, { kind: 'ordinary', event })
  ordinary(session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'real fixed input' }] }), { surfaceOp: 'append' }))
  function precheck(tokens = 100) {
    const capture = captureContext(db, { rawEnd: rawCut(session.seq), blockNumbers: [] })
    return acceptPrecheck(db, { context: { basisActivityId: capture.basisActivityId, dependsOnActivityId: capture.dependsOnActivityId!, controlOverrides: null, inputTokens: tokens },
      history: { dependsOnActivityId: capture.dependsOnActivityId!, reading: { tokens: 25, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(session.seq), anchorOffset: 0 } }, blocks: [] }).acceptance
  }
  precheck()
  function fore(price = rule(), tokens = 100, sharedPrefixTokens = 0) {
    const capture = captureContext(db, { rawEnd: rawCut(session.seq), blockNumbers: [] })
    // Unknown complete hot input cannot invent a J crossing. Complete actual cache comparison
    // is the explicit IO counterpart for these bill-reading tests, independent of provider usage.
    const adopted = readPriceRule(db, activityId(Number(db.prepare('SELECT activityId FROM price_adoptions WHERE routeId=1 ORDER BY activityId DESC LIMIT 1').get()!.activityId)))
    const same = canonicalJson([adopted.fixedCost, adopted.tiers]) === canonicalJson([price.fixedCost, price.tiers])
    const previous = same ? db.prepare('SELECT eventActivityId FROM foreground_settlements WHERE routeId=1 AND priceActivityId=? AND hasBillingEvidence=1 ORDER BY eventActivityId DESC LIMIT 1').get(adopted.activityId) : undefined
    return beginForegroundCall(db, { route: { provider: 'p', model: 'm' }, price, inputBasisActivityId: capture.basisActivityId, generationOptions: {}, inputOverride: null,
      actualInputTokens: tokens, cacheInput: sharedPrefixTokens === 0
        ? { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens, estimationRule: 'ideal-prefix-v1' }
        : { referenceStatus: 'observed', referenceInputHash: 'A'.repeat(43), sharedPrefixTokens, estimationRule: 'ideal-prefix-v1' },
      normalHot: previous === undefined ? { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null }
        : { status: 'unknown', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null } })
  }
  function finish(call: CallStart, tokens = 100, pull: boolean | null = true, zero = false) {
    if (pull === false) return finishForegroundCall(db, { startActivityId: call.startActivityId, source: 'live', inputTokens: tokens, pullObserved: false,
      end: { kind: 'abandoned', terminal: { error: 'cancelled before first next' } } }).acceptance
    const stream = new AssistantStreamAccumulator()
    stream.push({ time: 1, chunk: zero ? { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } : { type: 'finish', reason: { kind: 'stop' } } })
    const event = session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    return finishForegroundCall(db, { startActivityId: call.startActivityId, source: 'live', inputTokens: tokens, pullObserved: pull, end: { kind: 'committed', event, endPayload: null } }).acceptance
  }
  function sealed(number = 1, afterStart?: () => void, hash = Buffer.alloc(32, number).toString('base64url')) {
    const tag = createBlockStart(number, hash); ordinary(session.append('user/message', tag, { surfaceOp: 'append' }))
    afterStart?.()
    ordinary(session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('block source') }, { surfaceOp: 'append' }))
    const end = session.append('user/message', createBlockEnd(readBlockTag(tag)!), { surfaceOp: 'append' }); ordinary(end)
    return sealBlock(db, { blockNumber: blockNumber(number), endEvent: end,
      history: { tokens: number * 5000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(session.seq), anchorOffset: 0 } }).acceptance
  }
  function summary(price = rule()) {
    const seal = sealed(), capture = captureContext(db, { rawEnd: rawCut(session.seq), blockNumbers: [] })
    const batch = beginSummaryBatch(db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: capture.basisActivityId,
      instruction: 'summary instruction', blockNumbers: [blockNumber(1)] })
    if (batch === null) throw new Error('Fresh overview summary fixture unexpectedly reused completed results')
    const task = batch.batchStartActivityId
    const call = beginMaintenanceCall(db, { taskStartActivityId: task, route: { provider: 'p', model: 'm' }, price, generationOptions: {}, baseCallStartActivityId: null, parts: [{ payload: 'actual summary input' }],
      cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const end = finishMaintenanceCall(db, { startActivityId: call.startActivityId, endKind: 'error', pullObserved: true,
      response: { streamOutcome: { error: {code:'PROVIDER',message:'model output rejected, actual usage still counts'} }, assembledResponse: null, replayMessage: null, retainedToolCalls: null } }).acceptance
    return { task, call, end }
  }
  return { db, paths, session, rule, ordinary, precheck, fore, finish, sealed, summary,
    async close() { db.close(); await rm(directory, { recursive: true, force: true }) } }
}

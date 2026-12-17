import { testSession } from '../test-session.js'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import { DatabaseSync } from 'node:sqlite'
import { type Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { AssistantStreamAccumulator, createAssistantMessage, createSystemMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { captureReconstructionSource, readReconstructionSourceBatch } from '../../src/storage/reconstruction/target-reconstruction-sources.js'
import { prepareTargetReconstruction } from '../../src/storage/reconstruction/target-reconstruction-selection.js'
import { readReconstructionPayloadIds } from '../../src/storage/reconstruction/reconstruction-material.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { canonicalJson, canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { initializeSession, prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginSummaryBatch, completeSummary, recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall, finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { acceptReplacement, adoptBefore, readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { createStartupTestContext } from '../startup-context.js'
import { ContextMeter } from '../../src/measurement/context-meter.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { activityBasis, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { JsonValue, RawCut } from '../../src/storage/primitives.js'
import type { ReconstructionBoundary, ReconstructionFact, TargetReconstructionInput } from '../../src/storage/reconstruction/reconstruction-types.js'

afterEach(() => vi.restoreAllMocks())
/** Public append values are captured when produced; no deprecated log snapshot/eventAt is
 * introduced. Domain fixtures use controlled model/Native data; this is not a durable read,
 * SourcePin/collector exit or complete target construction claim. */
function observeAppends(session: Session) {
  const events = new Map<number, SessionEvent>(), append = session.append
  vi.spyOn(session, 'append').mockImplementation(function (this: Session, ...args: Parameters<Session['append']>) {
    const event = Reflect.apply(append, this, args) as SessionEvent
    events.set(event.seq, event); return event
  })
  return { events, prefix: (C: number) => Array.from({ length: C }, (_, seq) => events.get(seq)!) }
}
function material(db: DatabaseSync, boundary: ReconstructionBoundary, rawPrefix: readonly unknown[], mode: TargetReconstructionInput['mode'] = 'same-session'): TargetReconstructionInput {
  const facts: ReconstructionFact[] = [], routes: TargetReconstructionInput['routes'][number][] = []
  let after = activityBasis(0)
  for (;;) {
    const page = readReconstructionSourceBatch(db, { kind: 'prefix', boundary, afterActivityId: after, limit: 5 })
    if (page.kind !== 'prefix') throw new Error('Wrong source page')
    facts.push(...page.facts); routes.push(...page.routes)
    if (!page.hasMore) break
    after = page.nextAfterActivityId
  }
  const roots = facts.filter((fact): fact is Extract<ReconstructionFact, { kind: 'summary-batch-start' }> => fact.kind === 'summary-batch-start').map(fact => fact.activityId)
  if (roots.length !== 0) {
    const continuation = readReconstructionSourceBatch(db, { kind: 'summary-continuation', boundary, batchStartActivityIds: roots })
    if (continuation.kind !== 'summary-continuation') throw new Error('Wrong continuation')
    facts.push(...continuation.facts); routes.push(...continuation.routes)
  }
  const starts = [...new Set(facts.filter(fact => fact.kind === 'foreground-request-start' || fact.kind === 'maintenance-call-start').map(fact => fact.activityId))]
  let callPrices: TargetReconstructionInput['callPrices'] = []
  if (starts.length !== 0) {
    const price = readReconstructionSourceBatch(db, { kind: 'original-prices', boundary, callStartActivityIds: starts })
    if (price.kind !== 'original-prices') throw new Error('Wrong original price batch')
    facts.push(...price.prices); routes.push(...price.routes); callPrices = price.bindings
  }
  const root = readReconstructionSourceBatch(db, { kind: 'initialization-root', boundary })
  if (root.kind !== 'initialization-root') throw new Error('Wrong root batch')
  const addresses = readReconstructionPayloadIds(facts)
  return { mode, boundary, facts, routes, callPrices, initializationRoot: root.root, inheritanceOwners: root.inheritanceOwners,
    payloads: readPayloads(db, { payloadIds: addresses }), rawPrefix, initialRoutes: null }
}
async function fixture() {
  const session = testSession(SessionId('decision-source')), observed = observeAppends(session)
  const f = await applicationsFixture({ count: 2, session })
  return { ...f, observed, capture: (C: RawCut = rawCut(f.session.seq)) => {
    const boundary = captureReconstructionSource(f.db, { rawEnd: C })
    return material(f.db, boundary, observed.prefix(C))
  } }
}

describe('pure fixed-source reconstruction selection and prepare', () => {
  it.each([true, false])('rejects changed billing evidence for an unassociated response (actual=%s)', async billing => {
    const f = await fixture()
    try {
      const end = f.unassociated(billing), input = f.capture()
      const facts = input.facts.map(fact => fact.activityId === end.activityId && fact.kind === 'raw-event'
        ? {...fact,settlement:{...fact.settlement!,hasBillingEvidence:!billing}} : fact)
      expect(() => prepareTargetReconstruction({...input,facts})).toThrow('billing evidence')
    } finally {await f.close()}
  })

  it.each(['committed', 'abandoned'] as const)('rejects contradictory no-pull %s foreground evidence including zero usage, while retaining a historical NULL', async kind => {
    const f = await fixture()
    try {
      const call = f.foreground(), usage = { inputTokens: 0, outputTokens: 0 }
      const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'usage', usage } })
      const end = kind === 'committed'
        ? { kind, event: f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] }), endPayload: null }
        : { kind, terminal: { responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'usage',usage}]}]} } }
      const accepted = finishForegroundCall(f.db, { startActivityId: call.startActivityId, source: 'live', inputTokens: 100, pullObserved: true, end }).acceptance
      const input = f.capture(), withPull = (pullObserved: boolean | null) => ({ ...input, facts: input.facts.map(fact => fact.activityId !== accepted.endActivityId ? fact
        : fact.kind === 'raw-event' ? { ...fact, foregroundEnd: { ...fact.foregroundEnd!, pullObserved } }
          : fact.kind === 'foreground-request-end' ? { ...fact, end: { ...fact.end, pullObserved } } : fact) })
      // Historical NULL remains evidence uncertainty, never normalized to true in E.
      const retained = prepareTargetReconstruction(withPull(null)).facts.find(fact => fact.activityId === accepted.endActivityId)!
      expect(retained.kind === 'raw-event' ? retained.foregroundEnd?.pullObserved : retained.kind === 'foreground-request-end' ? retained.end.pullObserved : undefined).toBeNull()
      expect(() => prepareTargetReconstruction(withPull(false))).toThrow('no-pull')
      if (kind === 'committed') expect(() => prepareTargetReconstruction({ ...input, facts: input.facts.map(fact => fact.activityId === accepted.endActivityId && fact.kind === 'raw-event'
        ? { ...fact, settlement: null } : fact) })).toThrow('lost its actual settlement')
    } finally { await f.close() }
  })

  it('rejects contradictory no-pull maintenance evidence without upgrading a historical NULL from its response body', async () => {
    const f = await fixture()
    try {
      const input = f.capture(), withPull = (pullObserved: boolean | null) => ({ ...input, facts: input.facts.map(fact => fact.kind === 'maintenance-call-end'
        ? { ...fact, pullObserved } : fact) })
      expect(prepareTargetReconstruction(withPull(null)).facts.find(fact => fact.kind === 'maintenance-call-end')).toMatchObject({ pullObserved: null })
      expect(() => prepareTargetReconstruction(withPull(false))).toThrow(/no-pull/i)
    } finally { await f.close() }
  })

  it.each(['error', 'cancelled', 'unterminated'] as const)('rejects a complete summary whose accepted validation claims an actually %s response', async state => {
    const f = await fixture()
    try {
      const input = f.capture(), damaged = input.facts.map(fact => fact.kind === 'maintenance-call-end' ? state === 'unterminated'
        ? { ...fact, response: { ...fact.response, streamOutcome: {} } }
        : { ...fact, endKind: state } : fact)
      expect(() => prepareTargetReconstruction({ ...input, facts: damaged })).toThrow('accepted summary')
    } finally { await f.close() }
  })

  it.each(['local', 'provider'] as const)('rejects an accepted %s entry that claims a real no-pull end', async calculator => {
    const f = await fixture()
    try {
      const noPull = f.finish(f.foreground(), 100, false), observed = f.finish(f.foreground())
      const accepted = calculator === 'local' ? f.local(observed.endActivityId).acceptance
        : acceptProviderCallEntry(f.db, { dependsOnActivityId: observed.endActivityId, quantities: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 5 } }).acceptance
      const input = f.capture(), original = input.facts.find(fact => fact.kind === 'foreground-request-end' && fact.activityId === noPull.endActivityId)!
      if (original.kind !== 'foreground-request-end') throw new Error('Missing real no-pull end')
      const start = input.facts.find(fact => fact.kind === 'foreground-request-start' && fact.activityId === original.end.startActivityId)!
      if (start.kind !== 'foreground-request-start') throw new Error('Missing real no-pull start')
      const damaged = input.facts.map(fact => fact.activityId !== accepted.measurementActivityId ? fact
        : fact.kind === 'local-measurement' ? { ...fact, measurement: { ...fact.measurement, dependsOnActivityId: noPull.endActivityId, basisActivityId: start.inputBasisActivityId } }
          : fact.kind === 'provider-measurement' ? { ...fact, dependsOnActivityId: noPull.endActivityId } : fact)
      expect(() => prepareTargetReconstruction({ ...input, facts: damaged })).toThrow('no-pull end cannot own')
    } finally { await f.close() }
  })

  it('accepts actual source DTOs, preserves raw key order/Unicode and detaches without writing any source state', async () => {
    const f = await fixture()
    try {
      const command = f.capture(), before = canonicalJson(command), result = prepareTargetReconstruction(command)
      expect(result.enrollment).toEqual({ kind: 'inherited', activityId: command.boundary.source.enrollmentActivityId })
      expect(result.rawPrefix).toEqual(command.rawPrefix)
      expect(JSON.stringify(result.rawPrefix)).toBe(JSON.stringify(command.rawPrefix))
      expect(result.facts.filter(fact => fact.kind === 'summary-batch-end')).toHaveLength(1)
      expect(canonicalJson(command)).toBe(before); expect(f.db.isTransaction).toBe(false)
      expect(result.facts.map(fact => fact.activityId)).toEqual([...new Set(result.facts.map(fact => fact.activityId))].sort((a, b) => a - b))
      const fixed = JSON.stringify(result)
      ;(command.rawPrefix as unknown[]).push(null)
      expect(JSON.stringify(result)).toBe(fixed)
    } finally { await f.close() }
  })

  it('selects only real before adoption a and clips a late interval exit without reusing an old m', async () => {
    const f = await fixture()
    try {
      const completed = f.complete(), beforeA = f.capture(), d = completed.d
      const adopted = adoptBefore(f.db, f.reading(d)).acceptance
      const afterA = f.capture()
      expect(prepareTargetReconstruction(beforeA).facts.some(fact => fact.kind === 'before-adoption')).toBe(false)
      expect(prepareTargetReconstruction(afterA).facts.find(fact => fact.kind === 'before-adoption')).toMatchObject({ activityId: adopted.adoptionActivityId, measurementActivityId: adopted.measurementActivityId })
      // The sample's real exit may point outside the legal set even though the old source
      // group is available; clipping is not a new interval installation or source mutation.
      const sample = beforeA.facts.find(fact => fact.kind === 'block-measurement' && fact.interval !== null)!
      if (sample.kind !== 'block-measurement') throw new Error('Missing source interval')
      const changed = { ...sample, interval: { ...sample.interval!, exitActivityId: adopted.adoptionActivityId } }
      const input = { ...beforeA, facts: beforeA.facts.map(fact => fact.activityId === sample.activityId ? changed : fact) }
      expect(prepareTargetReconstruction(input).facts.find(fact => fact.activityId === sample.activityId)).toMatchObject({ interval: { exitActivityId: null } })
      expect(changed.interval.exitActivityId).toBe(adopted.adoptionActivityId)
    } finally { await f.close() }
  })

  it('keeps a selected summary repair without an end and its original full price, without pulling an unrelated cache reference', async () => {
    const f = await fixture()
    try {
      const end = f.session.append('user/message', createBlockEnd(readBlockTag(createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')))!), { surfaceOp: 'append' }); f.ordinary(end)
      const sealed = sealBlock(f.db, { blockNumber: blockNumber(3), endEvent: end,
        history: { tokens: 15000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } }).acceptance
      const fixed = f.capture(), task = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: sealed.sealActivityId,
        basisActivityId: fixed.boundary.S, instruction: 'new fixed task', blockNumbers: [blockNumber(3)] })!
      const original = beginMaintenanceCall(f.db, { taskStartActivityId: task.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price,
        generationOptions: {}, baseCallStartActivityId: null, parts: [{ payload: 'actual original maintenance input' }],
        cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
      const originalEnd = finishMaintenanceCall(f.db, { startActivityId: original.startActivityId, endKind: 'complete', pullObserved: true,
        response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'actual reusable response' }],
          replayMessage: JSON.parse(canonicalJson(createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'actual reusable response' }] }))) as JsonValue,
          retainedToolCalls: [] } }).acceptance
      const C = rawCut(f.session.seq); f.ordinary(f.session.append('user/message',createBlockStart(4,Buffer.alloc(32,4).toString('base64url')),{surfaceOp:'append'})); f.user('excluded raw frontier')
      const unrelated = f.foreground(), unrelatedEnd = f.finish(unrelated)
      const referenceInputHash = Buffer.alloc(32, 8).toString('base64url')
      const repair = beginMaintenanceCall(f.db, { taskStartActivityId: task.batchStartActivityId, route: { provider: 'other', model: 'repair' },
        price: { fixedCost: 3, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.01, missPrice: 0.1, outputPrice: 0.2 }] }, generationOptions: {},
        baseCallStartActivityId: original.startActivityId, parts: [{ responseEndActivityId: originalEnd.endActivityId }], cacheInput: { referenceStatus: 'observed', referenceInputHash, sharedPrefixTokens: 5, estimationRule: 'ideal-prefix-v1' } })
      const materialNow = f.capture(C), prepared = prepareTargetReconstruction(materialNow)
      expect(prepared.facts.find(fact => fact.activityId === repair.startActivityId)).toMatchObject({ kind: 'maintenance-call-start', baseCallStartActivityId: original.startActivityId,
        parts: [{ ordinal: 0, responseEndActivityId: originalEnd.endActivityId }] })
      expect(prepared.facts.some(fact => fact.kind === 'price-adoption' && fact.activityId === repair.originalPriceActivityId)).toBe(true)
      expect(prepared.callPrices).toContainEqual({ callStartActivityId: repair.startActivityId, priceActivityId: repair.originalPriceActivityId })
      expect(prepared.facts.some(fact => fact.activityId === unrelated.startActivityId)).toBe(false)
      expect(prepared.facts.some(fact => fact.activityId === unrelatedEnd.endActivityId)).toBe(false)
      expect(prepared.facts.find(fact => fact.activityId === repair.startActivityId)).toMatchObject({ cache: { referenceStatus: 'observed', referenceInputHash, sharedPrefixTokens: 5 } })
    } finally { await f.close() }
  })

  it('checks a summary raw part against the original seal cut even when its later task basis includes another user message', async () => {
    const f = await fixture()
    try {
      const end = f.session.append('user/message', createBlockEnd(readBlockTag(createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')))!), { surfaceOp: 'append' }); f.ordinary(end)
      const seal = sealBlock(f.db, { blockNumber: blockNumber(3), endEvent: end,
        history: { tokens: 15000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } }).acceptance
      f.ordinary(f.session.append('user/message',createBlockStart(4,Buffer.alloc(32,4).toString('base64url')),{surfaceOp:'append'})); const later = f.user('in the task basis but after its original summary input'), fixed = f.capture()
      const original = fixed.facts.find(fact => fact.kind === 'raw-event' && Number(fact.raw.seq) === end.seq)!
      const batch = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: fixed.boundary.S,
        instruction: 'fixed original seal cut', blockNumbers: [blockNumber(3)] })!
      const call = beginMaintenanceCall(f.db, { taskStartActivityId: batch.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price,
        generationOptions: {}, baseCallStartActivityId: null, parts: [{ sourceEventActivityId: original.activityId }],
        cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
      const input = f.capture()
      expect(prepareTargetReconstruction(input).facts.some(fact => fact.activityId === call.startActivityId)).toBe(true)
      expect(later.acceptance.raw.activityId).toBeLessThanOrEqual(fixed.boundary.S)
      const damaged = input.facts.map(fact => fact.kind === 'maintenance-call-start' && fact.activityId === call.startActivityId
        ? { ...fact, parts: [{ ordinal: 0, sourceEventActivityId: later.acceptance.raw.activityId }] } : fact)
      expect(() => prepareTargetReconstruction({ ...input, facts: damaged })).toThrow('fixed original task input')
    } finally { await f.close() }
  })

  it('rejects an actual dictionary address whose audit array is not a maintenance local request part', async () => {
    const f = await fixture()
    try {
      const input = f.capture(), summary = input.facts.find(fact => fact.kind === 'summary-batch-end')!
      if (summary.kind !== 'summary-batch-end') throw new Error('Missing actual summary')
      const source = input.facts.find(fact => fact.kind === 'maintenance-call-start' && fact.parts.some(part => 'payloadId' in part))!
      if (source.kind !== 'maintenance-call-start') throw new Error('Missing actual local input part')
      const address = summary.results[0]!.auditPayloadId, original = JSON.stringify(input)
      expect(input.payloads.find(payload => payload.payloadId === address)?.value).toBeInstanceOf(Array)
      const damaged = input.facts.map(fact => fact.activityId === source.activityId ? { ...source, parts: source.parts.map(part => 'payloadId' in part
        ? { ...part, payloadId: address } : part) } : fact)
      // Both the address and body are genuine and hash-valid. The damaged relationship
      // violates only the same local-part domain enforced by the writer and cold builder.
      expect(() => prepareTargetReconstruction({ ...input, facts: damaged })).toThrow('request-message object')
      expect(JSON.stringify(input)).toBe(original)
    } finally { await f.close() }
  })

  it.each(['string', 'RequestMessage'] as const)('retains a genuine %s local input part without rewriting its dictionary or literal tool arguments', async kind => {
    const f = await fixture()
    try {
      const task = f.task(), payload = kind === 'string' ? 'literal local instruction 原文 😀'
        : createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'local message 原文 😀' },
          { type: 'tool-call', id: ToolCallId('local-arguments'), name: 'inspect', arguments: '{"z":1,"a":2}' }] })
      const call = beginMaintenanceCall(f.db, { taskStartActivityId: task.started.taskStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price,
        generationOptions: {}, baseCallStartActivityId: null, parts: [{ payload }],
        cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
      const input = f.capture(), original = JSON.stringify(input), prepared = prepareTargetReconstruction(input)
      const source = prepared.facts.find(fact => fact.activityId === call.startActivityId)!
      if (source.kind !== 'maintenance-call-start') throw new Error('Missing accepted local start')
      const part = source.parts[0]!
      if (!('payloadId' in part)) throw new Error('Missing accepted local part')
      const accepted = prepared.payloads.find(value => value.payloadId === part.payloadId)!
      expect(accepted.value).toEqual(payload)
      expect(JSON.stringify(accepted)).toBe(JSON.stringify(input.payloads.find(value => value.payloadId === accepted.payloadId)))
      expect(JSON.stringify(input)).toBe(original)
    } finally { await f.close() }
  })

  it('rejects missing promised parents, whole-ID conflicts, bad payload hashes and incomplete summary result groups', async () => {
    const f = await fixture()
    try {
      const input = f.capture(), summary = input.facts.find(fact => fact.kind === 'summary-batch-end')!
      if (summary.kind !== 'summary-batch-end') throw new Error('Missing actual summary')
      const duplicate = prepareTargetReconstruction({ ...input, facts: [...input.facts, structuredClone(summary)] })
      expect(duplicate.facts.filter(fact => fact.activityId === summary.activityId)).toHaveLength(1)
      expect(() => prepareTargetReconstruction({ ...input, facts: [...input.facts, { ...summary, results: summary.results.slice(1) }] })).toThrow('Conflicting repeated')
      expect(() => prepareTargetReconstruction({ ...input, facts: input.facts.filter(fact => fact.activityId !== summary.results[0]!.acceptedAtValidationActivityId) })).toThrow('permanent parent')
      expect(() => prepareTargetReconstruction({ ...input, payloads: [] })).toThrow('promised payload')
      expect(() => prepareTargetReconstruction({ ...input, payloads: input.payloads.map((value, index) => index === 0 ? { ...value, value: 'wrong source bytes' } : value) })).toThrow('canonical address')
      const result = summary.results[0]!, audit = auditFixture(result.blockNumber, Buffer.alloc(32, 9).toString('base64url'), 'reduced', 'minimal', 0), address = canonicalJsonHash(audit).hash
      expect(() => prepareTargetReconstruction({ ...input, payloads: [...input.payloads, { payloadId: address, value: JSON.parse(canonicalJson(audit)) as JsonValue }], facts: input.facts.map(fact => fact.activityId === summary.activityId
        ? { ...summary, results: summary.results.map(value => value === result ? { ...value, auditPayloadId: address } : value) } : fact) })).toThrow('original block identity')
      expect(() => prepareTargetReconstruction({ ...input, rawPrefix: input.rawPrefix.slice(1) })).toThrow('fixed cut')
    } finally { await f.close() }
  })

  it('supplements a complete summary atomically past T while excluding unrelated foreground work', async () => {
    const f = await fixture()
    try {
      const hash = Buffer.alloc(32, 3).toString('base64url'), end = f.session.append('user/message', createBlockEnd(readBlockTag(createBlockStart(3, hash))!), { surfaceOp: 'append' }); f.ordinary(end)
      const seal = sealBlock(f.db, { blockNumber: blockNumber(3), endEvent: end, history: { tokens: 15000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } }).acceptance
      const basis = f.capture().boundary.S, batch = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: basis, instruction: 'frozen complete source', blockNumbers: [blockNumber(3)] })!
      const C = rawCut(f.session.seq); f.ordinary(f.session.append('user/message',createBlockStart(4,Buffer.alloc(32,4).toString('base64url')),{surfaceOp:'append'})); f.user('not inherited after task start')
      const unrelated = f.foreground(), call = beginMaintenanceCall(f.db, { taskStartActivityId: batch.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price,
        generationOptions: {}, baseCallStartActivityId: null, parts: [{ payload: 'actual maintenance input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
      const callEnd = finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true,
        response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'actual controlled response' }], replayMessage: null, retainedToolCalls: [] } }).acceptance
      const validation = recordSummaryValidation(f.db, { callEndActivityId: callEnd.endActivityId, diagnostic: null, targets: [{ blockNumber: blockNumber(3), status: 'accepted', reason: null }] })
      const complete = completeSummary(f.db, { batchStartActivityId: batch.batchStartActivityId, results: [{ blockNumber: blockNumber(3), acceptedAtValidationActivityId: validation.validationActivityId,
        reduced: 'r3', minimal: 'm3', retentionLevel: 0, audit: auditFixture(3, hash, 'r3', 'm3', 0) }] }).acceptance
      const input = f.capture(C), selected = prepareTargetReconstruction(input)
      expect(selected.facts.some(fact => fact.activityId === complete.completionActivityId)).toBe(true)
      expect(selected.facts.some(fact => fact.activityId === callEnd.endActivityId)).toBe(true)
      expect(selected.facts.some(fact => fact.activityId === unrelated.startActivityId)).toBe(false)
      expect(selected.rawPrefix).toHaveLength(C)
      expect(selected.facts.find(fact => fact.activityId === complete.completionActivityId)).toMatchObject({ ratings: [{ blockNumber: 3, retentionLevel: 0 }] })
    } finally { await f.close() }
  })

  it('retains R01 unknown boundary NULLs and R02 complete usage without inventing original prices', async () => {
    const f = await fixture()
    try {
      const rule = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
        { tierOrdinal: 1, lowerBoundTokens: 200, hitPrice: 0.2, missPrice: 0.4, outputPrice: 0.5 }] }
      f.finish(f.foreground(rule, 100), 100)
      const crossing = f.finish(f.foreground(rule, 300, 'unknown'), 300), unassociated = f.unassociated(true, {inputTokens:7,outputTokens:3})
      const provider = acceptProviderCallEntry(f.db, { dependsOnActivityId: unassociated.activityId,
        quantities: { uncachedInput: 7, cacheRead: 0, cacheWrite: 0, output: 3 } }).acceptance
      const input = f.capture(), selected = prepareTargetReconstruction(input)
      expect(selected.facts.find(fact => fact.activityId === crossing.endActivityId)).toMatchObject({ tierBoundaries: [{ supportStatus: 'unknown', normalMissTokens: null }] })
      expect(selected.facts.find(fact => fact.activityId === unassociated.activityId)).toMatchObject({ settlement: { priceActivityId: null, tierOrdinal: null } })
      expect(selected.callPrices.some(binding => binding.callStartActivityId === unassociated.activityId)).toBe(false)
      expect(selected.facts.find(fact => fact.activityId === provider.measurementActivityId)).toMatchObject({ kind: 'provider-measurement', priceActivityId: null, tierOrdinal: null, uncachedInput: 7 })
    } finally { await f.close() }
  })

  it('retains original signed sample differences and the real interval installation without copying parent current totals', async () => {
    const f = await fixture()
    try {
      const accepted = f.measure(300, 'signed'), input = f.capture(), prepared = prepareTargetReconstruction(input)
      const samples = accepted.samples.map(sample => prepared.facts.find(fact => fact.activityId === sample.activityId)!)
      expect(samples).toHaveLength(2)
      expect(samples.map(fact => fact.kind === 'block-measurement' ? fact.sample.rawContextTokens - fact.sample.reducedContextTokens! : null)).toEqual([100, -100])
      for (const sample of samples) {
        expect(sample).toEqual(input.facts.find(fact => fact.activityId === sample.activityId))
        expect(sample).not.toHaveProperty('waitingGroups'); expect(sample).not.toHaveProperty('volume')
      }
    } finally { await f.close() }
  })

  it('retains a legal end-only source but rejects a following raw message without a successor',async()=>{
    const f=await fixture()
    try {
      const end=f.session.append('user/message',createBlockEnd(readBlockTag(createBlockStart(3,Buffer.alloc(32,3).toString('base64url')))!),{surfaceOp:'append'});f.ordinary(end)
      const fixed=f.capture(),selected=prepareTargetReconstruction(fixed)
      expect(selected.facts.some(fact=>fact.kind==='raw-event'&&fact.original?.blockNumber===4)).toBe(false)
      expect(selected.facts.some(fact=>fact.kind==='block-seal'&&fact.blockNumber===4)).toBe(false)
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>f.user('illegal gap before start4 😀')).toThrow('follows an end before its successor start')
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      expect(prepareTargetReconstruction(fixed)).toEqual(selected)
      expect(f.session.seq).toBe(fixed.rawPrefix.length+1)
      expect(selected.rawPrefix.some(event=>event.type==='user/message'&&event.data.source.kind==='shutter-block-start'&&event.data.source.number===4)).toBe(false)
    } finally {await f.close()}
  })

  it('retains immutable authorization, partial receipts and original before while excluding the later final raw/after by C', async () => {
    const f = await fixture()
    try {
      const d = f.complete().d; adoptBefore(f.db, f.reading(d))
      const beforeRaw = f.capture()
      function replace() {
        const source = readPendingApplications(f.db, { decisionActivityId: d }).applications[0]!, target = source.targets[0]!
        const nodes = f.session.surface.nodes, from = nodes.indexOf(SessionSeq(target.original[0]!.seq)), to = nodes.indexOf(SessionSeq(target.original.at(-1)!.seq))
        const sources = nodes.slice(from, to + 1), message = buildReplacementCarrier({ decisionKey: source.decisionKey, ownerSessionId: f.paths.sessionId,
          choice: { blockNumber: target.choice.blockNumber, hash: target.choice.hash, targetRepresentation: 'hidden' }, text: null })
        if (message.role !== 'system') throw new Error('Expected actual hidden carrier')
        const event = f.session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: { op: 'replace', startSeq: sources[0]!, endSeq: sources.at(-1)! }, sourceEventSeqs: sources })
        return acceptReplacement(f.db, { decisionActivityId: d, blockNumber: target.choice.blockNumber, event,
          after: source.targets.length === 1 ? { beforeMeasurementActivityId: source.before!.measurement.activityId, rawEnd: rawCut(event.seq + 1),
            inputTokens: 50, history: { measurementActivityId: source.before!.measurement.foregroundHistoryMeasurementActivityId } } : null }).acceptance
      }
      const first = replace(), C = rawCut(f.session.seq), last = replace()
      const fullInput = f.capture(), partial = prepareTargetReconstruction(f.capture(C)), whole = prepareTargetReconstruction(fullInput)
      expect(prepareTargetReconstruction(beforeRaw).facts.some(fact => fact.kind === 'raw-event' && fact.receipt !== null)).toBe(false)
      expect(partial.facts.find(fact => fact.activityId === first.raw.activityId)).toMatchObject({ receipt: { decisionActivityId: d } })
      expect(partial.facts.some(fact => fact.activityId === last.raw.activityId || fact.activityId === last.afterMeasurementActivityId)).toBe(false)
      expect(whole.facts.find(fact => fact.activityId === last.afterMeasurementActivityId)).toMatchObject({ completion: { decisionActivityId: d, receiptActivityId: last.raw.activityId } })
      expect(() => prepareTargetReconstruction({ ...fullInput, facts: fullInput.facts.filter(fact => fact.activityId !== last.afterMeasurementActivityId) })).toThrow('Final selected receipt lost')
      const missingAdoption = { ...fullInput, facts: fullInput.facts.filter(fact => fact.kind !== 'before-adoption') }
      expect(() => prepareTargetReconstruction(missingAdoption)).toThrow('adopted before')
    } finally { await f.close() }
  })

  it('preserves literal tool schema ordering through the prepared public prefix and the real Native encoder', async () => {
    const f = await fixture(), meter = new ContextMeter(nativeArtifacts.meter)
    try {
      const tools = [{ name: 'ordered', description: 'Unicode 工具😀', parameters: { type: 'object', properties: { z: { type: 'string' }, a: { type: 'number' } }, required: ['z', 'a'] } }]
      const header = f.session.append('request/header', { reason: 'change', header: { config: { provider: 'p', model: 'm' }, tools } }); f.ordinary(header)
      const input = f.capture(), prepared = prepareTargetReconstruction(input), event = prepared.rawPrefix[header.seq]!
      if (event.type !== 'request/header') throw new Error('Lost actual header')
      const restored = event.data.header.tools!
      expect(Object.keys(restored[0]!.parameters!.properties as object)).toEqual(['z', 'a'])
      const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'fixed Unicode😀 request' }] }]
      const result = await meter.inspect({ inputs: [{ id: 'original', context: { messages, tools }, blocks: [] },
        { id: 'prepared', context: { messages, tools: restored }, blocks: [] },
        { id: 'reordered-control', context: { messages, tools: JSON.parse(canonicalJson(tools)) }, blocks: [] }], comparisons: [] })
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.inputs[2]!.inputHash).not.toBe(result.inputs[0]!.inputHash)
      expect(JSON.stringify(input.rawPrefix)).toBe(JSON.stringify(prepared.rawPrefix))
    } finally { await meter.dispose(); await f.close() }
  })

  it('rejects a missing/wrong original start price binding or a raw hash that only looks structurally valid', async () => {
    const f = await fixture()
    try {
      const source = f.capture()
      expect(() => prepareTargetReconstruction({ ...source, callPrices: [] })).toThrow('original full price binding')
      const call = source.facts.find(fact => fact.kind === 'maintenance-call-start')!
      expect(() => prepareTargetReconstruction({ ...source, callPrices: source.callPrices.map(binding => binding.callStartActivityId === call.activityId
        ? { ...binding, priceActivityId: source.initializationRoot.enrollment.activityId } : binding) })).toThrow('original full price binding')
      const raw = source.facts.find(fact => fact.kind === 'raw-event')!
      if (raw.kind !== 'raw-event') throw new Error('Lost actual raw')
      expect(() => prepareTargetReconstruction({ ...source, facts: source.facts.map(fact => fact.activityId === raw.activityId
        ? { ...raw, raw: { ...raw.raw, eventHash: '0'.repeat(64) } } : fact) })).toThrow('complete raw identity')
    } finally { await f.close() }
  })

  it('preserves a partial validation and two identical real attempts without upgrading them to a summary completion', async () => {
    const f = await fixture()
    try {
      const hash = Buffer.alloc(32, 3).toString('base64url'), end = f.session.append('user/message', createBlockEnd(readBlockTag(createBlockStart(3, hash))!), { surfaceOp: 'append' }); f.ordinary(end)
      const seal = sealBlock(f.db, { blockNumber: blockNumber(3), endEvent: end, history: { tokens: 15000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } }).acceptance
      const basis = f.capture().boundary.S, task = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: basis, instruction: 'incomplete task', blockNumbers: [blockNumber(3)] })!
      const C = rawCut(f.session.seq); f.ordinary(f.session.append('user/message',createBlockStart(4,Buffer.alloc(32,4).toString('base64url')),{surfaceOp:'append'})); f.user('excluded frontier for partial task')
      const start = () => beginMaintenanceCall(f.db, { taskStartActivityId: task.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price, generationOptions: {},
        baseCallStartActivityId: null, parts: [{ payload: 'identical fixed attempt input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
      const first = start(), ending = finishMaintenanceCall(f.db, { startActivityId: first.startActivityId, endKind: 'error', pullObserved: true,
        response: { streamOutcome: { error: { code: 'provider', message: 'actual incomplete response' } }, assembledResponse: [{ type: 'text', text: 'partial' }], replayMessage: null, retainedToolCalls: [] } }).acceptance
      const validation = recordSummaryValidation(f.db, { callEndActivityId: ending.endActivityId, diagnostic: null, targets: [{ blockNumber: blockNumber(3), status: 'partial', reason: 'incomplete records' }] })
      const second = start(), selected = prepareTargetReconstruction(f.capture(C))
      expect(first.startActivityId).not.toBe(second.startActivityId)
      expect(selected.facts.filter(fact => fact.kind === 'maintenance-call-start' && fact.taskStartActivityId === task.batchStartActivityId).map(fact => fact.activityId)).toEqual([first.startActivityId, second.startActivityId])
      expect(selected.facts.find(fact => fact.activityId === validation.validationActivityId)).toMatchObject({ targets: [{ status: 'partial' }] })
      expect(selected.facts.some(fact => fact.kind === 'summary-batch-end' && fact.batchStartActivityId === task.batchStartActivityId)).toBe(false)
      expect(selected.callPrices.filter(binding => [first.startActivityId, second.startActivityId].includes(binding.callStartActivityId))).toHaveLength(2)
    } finally { await f.close() }
  })

  it('preserves an actual all-renewal decision as NA without introducing a plan, authorization or replacement', async () => {
    const f = await fixture()
    try {
      const d = f.renew(), input = f.capture(), prepared = prepareTargetReconstruction(input)
      const decision = prepared.facts.find(fact => fact.activityId === d)!
      expect(decision).toMatchObject({ kind: 'decision', authorizedBlockNumbers: [], cacheEvidence: [], tierTerms: [], uncachedTargets: [],
        record: { netMeasurementActivityId: null, HStatus: 'not-applicable', qualityStatus: 'not-applicable', JStatus: 'not-applicable', BStatus: 'not-applicable', KStatus: 'not-applicable' } })
      if (decision.kind !== 'decision') throw new Error('Missing real renewal')
      expect(() => prepareTargetReconstruction({ ...input, facts: input.facts.map(fact => fact.activityId === d
        ? { ...decision, record: { ...decision.record, HStatus: 'unknown' as const } } : fact) })).toThrow('All-renewal decision invented')
      expect(() => prepareTargetReconstruction({ ...input, facts: input.facts.map(fact => fact.activityId === d
        ? { ...decision, record: { ...decision.record, netMeasurementActivityId: f.accepted.contextMeasurementActivityId } } : fact) })).toThrow('All-renewal decision invented')
    } finally { await f.close() }
  })

  it('requires the nonempty decision plan to retain its real successful original response without reevaluating its authorization', async () => {
    const f = await fixture()
    try {
      const d = f.complete().d, input = f.capture(), decision = input.facts.find(fact => fact.kind === 'decision' && fact.activityId === d)!
      if (decision.kind !== 'decision') throw new Error('Missing real decision')
      const plan = input.facts.find(fact => fact.kind === 'local-measurement' && fact.activityId === decision.record.netMeasurementActivityId)!
      if (plan.kind !== 'local-measurement') throw new Error('Missing real plan')
      expect(() => prepareTargetReconstruction({ ...input, facts: input.facts.map(fact => fact.activityId === d
        ? { ...decision, record: { ...decision.record, netMeasurementActivityId: null } } : fact) })).toThrow('distinct original plan')
      const damaged = input.facts.map(fact => fact.kind === 'maintenance-call-end' && fact.activityId === plan.measurement.dependsOnActivityId
        ? { ...fact, endKind: 'error' as const } : fact)
      expect(() => prepareTargetReconstruction({ ...input, facts: damaged })).toThrow('original decision response')
    } finally { await f.close() }
  })
})

describe('early roots at the same fixed C/T', () => {
  it('separates a genuine new-child enrollment from the approved same-session original-root exception at C0', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-select-early-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), 'early-source'), db = new DatabaseSync(paths.databasePath, { readBigInts: true, enableForeignKeyConstraints: true })
    const session = testSession(SessionId(paths.sessionId)), price = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 1, outputPrice: 1 }] }
    const runtime = await createStartupTestContext(false)
    try {
      const events = [session.append('turn/start', { turn: 1 }), session.append('step/start', { turn: 1, step: 1 }),
        session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('pre-management 😀') }, { surfaceOp: 'append' }),
        session.append('step/end', { turn: 1, step: 1 }), session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })]
      initializeSession(db, paths, 'fixed-meter', prepareInitialization({ rawEvents: events, routes: [{ provider: 'p', model: 'm', price }] }))
      const writer = await runtime.ctx.sessionPersistence.create(session.header)
      try { await writer.append(events); await writer.flush() } finally { await writer.close() }
      const reader = await runtime.ctx.sessionPersistence.open(session.id, 'read')
      let cold: readonly SessionEvent[]
      try { cold = (await reader.read(0)).events } finally { await reader.close() }
      expect(cold).toEqual(events)
      const boundary = captureReconstructionSource(db, { rawEnd: rawCut(0) }), source = material(db, boundary, [])
      const same = prepareTargetReconstruction(source)
      expect(same.rawPrefix).toEqual([]); expect(same.facts.map(fact => fact.kind)).toEqual(['enrollment', 'price-adoption'])
      expect(same.enrollment).toEqual({ kind: 'inherited', activityId: source.initializationRoot.enrollment.activityId })
      const child = prepareTargetReconstruction({ ...source, mode: 'child', initialRoutes: [{ provider: 'child', model: 'new', price }] })
      expect(child.facts).toEqual([]); expect(child.enrollment.kind).toBe('new-child'); expect(child.routes).toEqual([])
      expect(child.inheritanceOwners).toEqual([{ ownerSessionId: paths.sessionId, rawEnd: 0 }])
      expect(child.boundary).toEqual(boundary)
      const damaged = structuredClone(source) as any; damaged.initializationRoot.zeroGroups[0].compressibleTokenCalls = 1
      expect(() => prepareTargetReconstruction(damaged)).toThrow('zero evidence')
      expect(() => prepareTargetReconstruction({ ...source, mode: 'child' })).toThrow('initial priced routes')
      const nonempty = captureReconstructionSource(db, { rawEnd: rawCut(3) }), early = material(db, nonempty, cold.slice(0, 3))
      const childPrefix = prepareTargetReconstruction({ ...early, mode: 'child', initialRoutes: [{ provider: 'p', model: 'm', price }] })
      expect(childPrefix.enrollment.kind).toBe('new-child'); expect(JSON.stringify(childPrefix.rawPrefix)).toBe(JSON.stringify(cold.slice(0, 3)))
      expect(childPrefix.facts).toHaveLength(3)
    } finally { db.close(); await runtime.dispose(); await rm(directory, { recursive: true, force: true }) }
  })
})

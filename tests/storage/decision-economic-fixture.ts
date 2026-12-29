import { AssistantStreamAccumulator, createSystemMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { beginDecisionTask } from '../../src/storage/maintenance/decision-tasks.js'
import { readDecisionTaskSource } from '../../src/storage/maintenance/decision-sources.js'
import { readDecisionEconomicSources } from '../../src/storage/maintenance/decision-economics.js'
import { beginForegroundCall, beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall, finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { acceptLocalCallEntry } from '../../src/storage/accounting/call-entries.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { canonicalJson, canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { prepareMaintenanceResponse } from '../../src/maintenance/maintenance-response.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { ActivityId } from '../../src/storage/primitives.js'
import type { CallStart } from '../../src/storage/accounting/call-types.js'
import type { DecisionChoice, DecisionLiveReference } from '../../src/storage/maintenance/maintenance-types.js'
import type { PriceRuleInput } from '../../src/storage/accounting/economic-model.js'
import { decisionTaskFixture } from './decision-task-fixture.js'

/** Real file/source commands with explicit controlled token/response IO counterparts. This
 * fixture proves SQL sourcing, not Native geometry, model quality or runtime admission slots. */
export async function decisionEconomicFixture(options: Parameters<typeof decisionTaskFixture>[0] = {}) {
  const f = await decisionTaskFixture(options)
  function measure(tokens = 300, readings: 'signed' | 'positive' | null = null, numbers?: readonly number[], delta = 100) {
    const source = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    return acceptPrecheck(f.db, { context: { dependsOnActivityId: source.dependsOnActivityId!, basisActivityId: source.basisActivityId, inputTokens: tokens, controlOverrides: null },
      history: { dependsOnActivityId: source.dependsOnActivityId!, reading: { tokens: 12000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } },
      blocks: readings === null ? [] : f.input.targets.filter(target => numbers === undefined || numbers.includes(target.blockNumber)).map(target => ({ blockNumber: target.blockNumber, sourceRepresentation: 'raw' as const,
        ratingActivityId: f.accepted.samples[0]!.ratingActivityId, rawContextTokens: tokens, reducedContextTokens: readings === 'positive' || target.blockNumber === 1 ? tokens - delta : tokens + delta,
        minimalContextTokens: 100, hiddenContextTokens: 50, prefixContextTokens: 10 })) }).acceptance
  }
  function closeTool(readings: 'signed' | 'positive' | null = 'signed') {
    f.ordinary(f.session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId('task-spanning-tool'), content: [{ type: 'text', text: 'actual result' }], isError: false }) }, { surfaceOp: 'append' }))
    return measure(300, readings)
  }
  function foreground(rule: PriceRuleInput = f.price, tokens = 100, hot: 'known' | 'unknown' | 'unsupported-prefix' | 'no-prior' = 'no-prior', previous = 100) {
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    return beginForegroundCall(f.db, { route: { provider: 'p', model: 'm' }, price: rule, inputBasisActivityId: fixed.basisActivityId, generationOptions: {}, inputOverride: null, actualInputTokens: tokens,
      cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' },
      normalHot: hot === 'no-prior' ? { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null }
        : { status: hot, referenceInputHash: hot === 'unknown' ? null : Buffer.alloc(32, 1).toString('base64url'), referenceInputTokens: previous, normalMissTokens: hot === 'known' ? tokens - previous : null } })
  }
  function finish(call: CallStart, tokens = 100, pull = true) {
    if (!pull) return finishForegroundCall(f.db, { startActivityId: call.startActivityId, source: 'live', inputTokens: tokens, pullObserved: false, end: { kind: 'abandoned', terminal: { error: 'before first next' } } }).acceptance
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    const event = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    return finishForegroundCall(f.db, { startActivityId: call.startActivityId, source: 'live', inputTokens: tokens, pullObserved: true, end: { kind: 'committed', event, endPayload: null } }).acceptance
  }
  function local(end: ActivityId, tokens = 100, output: number | null = 5) {
    return acceptLocalCallEntry(f.db, { dependsOnActivityId: end, inputTokens: tokens, reasoningTokens: output === null ? null : 2, visibleOutputTokens: output === null ? null : output - 2, cacheRead: 0, cacheWrite: tokens })
  }
  function unassociated(billing = true, usage?: {inputTokens:number;outputTokens:number}) {
    const header = f.session.append('request/header', { reason: 'initial', header: { config: { provider: 'p', model: 'm' } } }); f.ordinary(header)
    const stream = new AssistantStreamAccumulator()
    if (usage) stream.push({ time: 1, chunk: { type: 'usage', usage } })
    stream.push({ time: 1, chunk: { type: 'finish', reason: billing ? { kind: 'stop' } : { kind: 'error', failure: { code: 'provider', message: 'unassociated failure with no participation proof' } } } })
    const event = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    return acceptRaw(f.db, { kind: 'unassociated-settlement', event, requestHeader: header }).acceptance.raw
  }
  function task(context = f.accepted.contextMeasurementActivityId, targets = f.input.targets, route = f.input.schedulingRoute, force = false) {
    const started = beginDecisionTask(f.db, { ...f.input, contextMeasurementActivityId: context, targets, schedulingRoute: route, force })
    const call = beginMaintenanceCall(f.db, { taskStartActivityId: started.taskStartActivityId, route: { provider: 'maintenance', model: 'engine' }, price: f.price, generationOptions: {}, baseCallStartActivityId: null,
      parts: [{ payload: 'fixed actual decision instruction' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const end = finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true,
      response: prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'selected actual response '.repeat(4000) }], replayMessage: null, retainedToolCalls: null }) }).acceptance
    const choices: DecisionChoice[] = targets.map(({ blockNumber }) => {
      const block = f.db.prepare('SELECT hash,representation FROM blocks WHERE number=?').get(blockNumber)!
      const identity = { blockNumber, hash: String(block.hash) }
      return block.representation === 'raw'
        ? { ...identity, targetRepresentation: 'reduced', retentionLevel: 2 }
        : { ...identity, targetRepresentation: 'hidden', retentionLevel: null }
    })
    function read(changed: readonly DecisionChoice[] = choices, liveReferences: readonly DecisionLiveReference[] = [], planInputTokens = 50) {
      return transaction(f.db, false, () => {
        const source = readDecisionTaskSource(f.db, { taskStartActivityId: started.taskStartActivityId, callEndActivityId: end.endActivityId, choices: changed })
        const basisActivityId = activityBasis(Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId))
        return readDecisionEconomicSources(f.db, { basisActivityId, task: source, planInputTokens, liveReferences })
      })
    }
    return { started, call, end, choices, read }
  }
  /** Typed E-writer counterpart ONLY: complete positive-net force authorization, genuine
   * distinct d<m<a, and one partial receipt with FK/current/waiting consistency. No DSH
   * replacement/checkpoint or production receipt writer is exercised by these SQL facts. */
  function authorize(context: ActivityId) {
    const original = task(context, f.input.targets.slice(1), f.input.schedulingRoute, true)
    const source = original.read().task
    const accepted = transaction(f.db, true, () => {
      const a = (kind: string, result: ActivityId | null = null) => activityId(Number(f.db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind, result).lastInsertRowid))
      const plan = a('local-measurement')
      f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,decisionTaskStartActivityId) VALUES (?,'plan',?,?,50,?)").run(plan, original.end.endActivityId, source.context.basisActivityId, original.started.taskStartActivityId)
      const decision = a('decision', original.started.taskStartActivityId)
      f.db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(decision, original.started.taskStartActivityId)
      f.db.prepare("INSERT INTO decisions(activityId,decisionKey,lowerTolerance,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule,netMeasurementActivityId) VALUES (?, ?,0.1,'unknown','unknown','unknown','unknown','unknown',?,?)")
        .run(decision, canonicalJson([source.sessionId, original.started.taskStartActivityId]), canonicalJson(['fixed-source-cache-v1', 'common-support-v1', 'token-quality-v1']), plan)
      for (const target of source.targets) {
        f.db.prepare("INSERT INTO decision_choices VALUES (?,?,'hidden',NULL)").run(decision, target.choice.blockNumber)
        f.db.prepare('INSERT INTO authorized_applications VALUES (?,?)').run(decision, target.choice.blockNumber)
        f.db.prepare('INSERT INTO pending_applications VALUES (?,?)').run(decision, target.choice.blockNumber)
      }
      const before = a('local-measurement')
      f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,300,?,?)")
        .run(before, source.context.dependsOnActivityId, decision, source.foregroundHistoryMeasurementActivityId, source.context.baselineMeasurementActivityId)
      const adoption = a('before-adoption')
      f.db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=? WHERE activityId=?').run(before, adoption, decision)
      return { decision, before }
    })
    const partialReceipt = () => transaction(f.db, true, () => {
      const event = f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('explicit typed partial replacement source') }, { surfaceOp: 'append' })
      const id = activityId(Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('raw-event')").run().lastInsertRowid))
      f.db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(id, event.seq, event.type, canonicalJsonHash(event).hash)
      f.db.prepare('INSERT INTO replacement_receipts VALUES (?,?,2)').run(id, accepted.decision)
      const waiting = new WaitingChanges(f.db, id); waiting.exit(2); waiting.save()
      f.db.prepare("UPDATE blocks SET representation='hidden',currentRatingActivityId=NULL,expiryActivityId=NULL WHERE number=2").run()
      f.db.prepare('UPDATE session_statistics SET hiddenBlocks=hiddenBlocks+1').run()
      f.db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=? AND blockNumber=2').run(accepted.decision)
      return id
    })
    return { ...accepted, partialReceipt }
  }
  return { ...f, measure, closeTool, foreground, finish, local, unassociated, task, authorize, id: (value: unknown) => activityId(Number(value)) }
}

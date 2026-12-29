import { testReplayData } from './test-session.js'
import { prefixInput } from './prefix-input-fixture.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { measureFixedBlockReadings, inspectFixedContextPlan } from '../src/measurement/fixed-context-readings.js'
import type { FixedContextPlanInput } from '../src/measurement/fixed-context-readings.js'
import { measureDecisionEconomicEvidence } from '../src/measurement/decision-input-readings.js'
import { reconstructCallInputs } from '../src/call/call-input-reconstruction.js'
import type { CallInputMaterial } from '../src/call/call-input-reconstruction.js'
import { nativeRequestControls } from '../src/call/request-controls.js'
import { prepareMaintenanceResponse } from '../src/maintenance/maintenance-response.js'
import { captureContext } from '../src/storage/reads/reads.js'
import { acceptPrecheck } from '../src/storage/maintenance/precheck.js'
import { beginDecisionTask } from '../src/storage/maintenance/decision-tasks.js'
import { beginMaintenanceCall } from '../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../src/storage/accounting/call-ends.js'
import { readMaintenanceReplays } from '../src/storage/accounting/call-references.js'
import { captureDecisionEconomics, completeDecision } from '../src/storage/maintenance/decisions.js'
import { rawCut, rawSeq } from '../src/storage/primitives.js'
import type { ActivityId } from '../src/storage/primitives.js'
import type { PayloadValue } from '../src/storage/core/source-types.js'
import { decisionEconomicFixture } from './storage/decision-economic-fixture.js'

let meter: ContextMeter
beforeAll(() => { meter = new ContextMeter(nativeArtifacts.meter) })
afterAll(async () => { await meter.dispose() })

/** Real file SQL writers, public frozen Session sources and actual Native geometry/comparisons.
 * Prior summary/history IO remains the existing controlled fixture. No model/SDK stream,
 * worker/Ordered owner, DSH replacement/checkpoint or receipt acceptance is claimed. */
describe('actual decision Native producer accepted by the SQL domain', () => {
  it.each([false, true])('accepts the scheduled route only, with an opaque foreground settlement=%s', async opaque => {
    const f = await decisionEconomicFixture({ originalText: 'original source detail '.repeat(20) })
    try {
      if (opaque) f.unassociated(false)
      const capture = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: f.input.targets.map(target => target.blockNumber) })
      const material: CallInputMaterial = { rawPrefix: f.session.snapshotEvents(), sessionHeader: f.session.header,
        inheritedEventCount: f.session.inheritedEventCount, replayData: testReplayData, projectionDefinitions: [], capture }
      const controls = nativeRequestControls(prefixInput(material, capture.rawEnd).controls)
      const input: FixedContextPlanInput = { capture, surface: modelSurfaceFixture(f.session), rawPrefix: material.rawPrefix, controls, controlOverrides: null,
        choices: [...capture.blocks].reverse().map(captured => {
          const summary = captured.block.summary!, rating = captured.block.rating!
          const body = (payloadId: string) => {
            const value: unknown = JSON.parse(String(f.db.prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?').get(payloadId)!.payloadJson))
            if (typeof value !== 'string') throw new Error('Accepted summary fixture lost its actual text payload')
            return value
          }
          return { captured, targetRepresentation: 'reduced', prepared: { summary, rating, reduced: body(summary.reducedPayloadId), minimal: body(summary.minimalPayloadId) } }
        }) }
      const measured = await measureFixedBlockReadings({ ...input, targets: [] }, meter)
      const precheck = acceptPrecheck(f.db, { context: measured.context, blocks: [], history: { dependsOnActivityId: capture.dependsOnActivityId!,
        reading: { tokens: 11000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: capture.rawEnd, anchorOffset: 0 } } }).acceptance
      const schedulingRoute = opaque ? f.input.schedulingRoute : { provider: 'maintenance', model: 'engine' }
      const task = beginDecisionTask(f.db, { ...f.input, schedulingRoute, contextMeasurementActivityId: precheck.contextMeasurementActivityId, force: true })
      const start = (base: ActivityId | null, parts: Parameters<typeof beginMaintenanceCall>[1]['parts']) => beginMaintenanceCall(f.db, {
        taskStartActivityId: task.taskStartActivityId, route: { provider: 'maintenance', model: 'engine' }, price: f.price, generationOptions: {}, baseCallStartActivityId: base, parts,
        cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' },
      })
      const first = start(null, [{ payload: 'earlier response-only call input' }])
      const firstEnd = finishMaintenanceCall(f.db, { startActivityId: first.startActivityId, endKind: 'complete', pullObserved: true,
        response: prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'first answer' }],
          replayMessage: createAssistantMessage({ source: { provider: 'maintenance', model: 'engine' }, content: [{ type: 'text', text: 'first answer' }] }), retainedToolCalls: [] }) }).acceptance
      const base = start(null, [{ payload: 'independent repair feedback input' }])
      finishMaintenanceCall(f.db, { startActivityId: base.startActivityId, endKind: 'cancelled', pullObserved: false,
        response: prepareMaintenanceResponse({ streamOutcome: {}, assembledResponse: null, replayMessage: null, retainedToolCalls: null }) })
      const retry = start(base.startActivityId, [{ responseEndActivityId: firstEnd.endActivityId }])
      const end = finishMaintenanceCall(f.db, { startActivityId: retry.startActivityId, endKind: 'complete', pullObserved: true,
        response: prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'complete choices' }], replayMessage: null, retainedToolCalls: null }) }).acceptance
      const choices = capture.blocks.map(captured => ({ blockNumber: captured.block.blockNumber, hash: captured.block.hash!, targetRepresentation: 'reduced' as const, retentionLevel: 2 as const }))
      const plan = await inspectFixedContextPlan(input, meter)
      expect(plan.inputTokens).toBe(measured.context.inputTokens); expect(plan.planTokens).toBeLessThan(plan.inputTokens)
      expect(input.choices.map(choice => choice.captured.block.blockNumber)).toEqual([2, 1])
      expect(plan.coverage.map(block => block.id)).toEqual(['1', '2'])
      const source = captureDecisionEconomics(f.db, { taskStartActivityId: task.taskStartActivityId, callEndActivityId: end.endActivityId, choices, planInputTokens: plan.planTokens, liveReferences: [] })
      expect(source.basisActivityId).toBeGreaterThan(source.task.context.basisActivityId)
      expect(source.task.contextMeasurementActivityId).toBe(precheck.contextMeasurementActivityId)
      expect(source.cache.routes.map(route => route.route)).toEqual([schedulingRoute])
      expect(source.inputs.some(node => node.startActivityId === base.startActivityId && node.end?.pullObserved === false)).toBe(!opaque)
      expect(source.inputs.some(node => node.startActivityId === first.startActivityId)).toBe(false)
      const roots = source.cache.routes.flatMap(route => route.alternatives.flatMap(alternative => alternative.source.kind === 'call' ? [alternative.source.callStartActivityId] : []))
      if (source.tier.previewSource?.reference.kind === 'call') roots.push(source.tier.previewSource.reference.callStartActivityId)
      const ids = new Set<string>(), replayIds = new Set<ActivityId>()
      for (const node of source.inputs) {
        if (node.purpose === 'foreground') { if (node.inputOverridePayloadId !== null) ids.add(node.inputOverridePayloadId) }
        else for (const part of node.parts) {
          if ('payloadId' in part) ids.add(part.payloadId)
          else if ('replayEndActivityId' in part) replayIds.add(part.replayEndActivityId)
        }
      }
      const payloads: PayloadValue[] = [...ids].map(payloadId => ({ payloadId, value: JSON.parse(String(f.db.prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?').get(payloadId)!.payloadJson)) as PayloadValue['value'] }))
      const replays = readMaintenanceReplays(f.db, { endActivityIds: [...replayIds] })
      expect(replays.map(replay => replay.endActivityId)).toEqual(opaque ? [] : [firstEnd.endActivityId])
      const rebuilt = reconstructCallInputs(source, roots, material, payloads, replays)
      const evidence = await measureDecisionEconomicEvidence(input, plan, source, [], rebuilt, meter)
      expect(evidence.routes.map(route => route.comparisons.map(comparison => comparison.source))).toEqual(source.cache.routes.map(route => route.alternatives.map(alternative => alternative.source)))
      const opaqueComparisons = evidence.routes.flatMap(route => route.comparisons).filter(comparison => comparison.source.kind === 'unassociated')
      expect(opaqueComparisons).toHaveLength(opaque ? 1 : 0)
      if (opaque) expect(opaqueComparisons[0]).toMatchObject({ referenceInputHash: null, sharedPrefixTokens: null })
      const completed = completeDecision(f.db, { taskStartActivityId: task.taskStartActivityId, callEndActivityId: end.endActivityId, choices, lowerTolerance: 0.1, plan, economics: evidence })
      expect(completed.changed).toBe(true); expect(completed.acceptance.authorizedBlockNumbers).toEqual([1, 2])
      expect(f.db.prepare('SELECT inputTokens FROM local_measurements WHERE activityId=?').get(completed.acceptance.planMeasurementActivityId!)!.inputTokens).toBe(BigInt(plan.planTokens))
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(completeDecision(f.db, { taskStartActivityId: task.taskStartActivityId, callEndActivityId: end.endActivityId, choices, lowerTolerance: 0.1, plan, economics: evidence })).toEqual({ acceptance: completed.acceptance, changed: false })
    } finally { await f.close() }
  })
})

import { describe, expect, it } from 'vitest'
import { detachDecisionReadSet } from '../src/measurement/decision-source.js'
import { decisionCacheRoots, checkDecisionClosure } from '../src/measurement/decision-references.js'
import type { PrecheckInputSources } from '../src/measurement/decision-read-set.js'
import type { FixedContextPlanReading } from '../src/measurement/fixed-context-types.js'
import type { CallInputSource } from '../src/storage/accounting/call-types.js'
import type { DecisionLiveReference } from '../src/storage/maintenance/maintenance-types.js'
import { activityBasis, activityId, rawCut, routeId } from '../src/storage/primitives.js'
import type { ActivityId } from '../src/storage/primitives.js'

/** Narrow metadata counterparts for pure pre-IO selection only. No SQL acceptance,
 * source authority, measurement or call is manufactured by this fixture. */
function readSet() {
  const route = { provider: 'p', model: 'm', routeId: null }
  const context = {
    activityId: activityId(5), kind: 'context' as const, basisActivityId: activityBasis(3),
    dependsOnActivityId: activityId(3), inputTokens: 10,
    foregroundHistoryMeasurementActivityId: activityId(4), baselineMeasurementActivityId: activityId(2),
  }
  const sources: PrecheckInputSources = {
    basisActivityId: activityBasis(20), inputs: [], context, rawEnd: rawCut(0),
    schedulingRoute: route, targets: [],
    tier: { input: { beforeTokens: 10, afterTokens: 0 }, previewSource: null },
    cache: { routes: [] },
  }
  const plan = {
    inputTokens: 10, planTokens: 0, rewritePosition: 0, coverage: [],
    inputHash: Buffer.alloc(32, 1).toString('base64url'),
    planHash: Buffer.alloc(32, 2).toString('base64url'),
  } satisfies FixedContextPlanReading
  return { sources, route, context, plan }
}

const foreground = (start: number): CallInputSource => ({
  startActivityId: activityId(start), routeId: routeId(1), originalPriceActivityId: activityId(2),
  basisActivityId: activityBasis(8), rawEnd: rawCut(0), generationOptions: {},
  end: { activityId: activityId(start + 2), kind: 'committed', pullObserved: true },
  purpose: 'foreground', inputOverridePayloadId: null,
})

describe('decision evidence preparation phases', () => {
  it('selects only consumed fields, then detaches source, plan and exact live proofs', () => {
    const f = readSet()
    const live: DecisionLiveReference[] = [{ startActivityId: activityId(10), participation: 'pulled' }]
    const unread = () => { throw new Error('Unconsumed economics must not be read') }
    Object.defineProperty(f.sources, 'quality', { enumerable: true, get: unread })
    Object.defineProperty(f.sources.tier, 'price', { enumerable: true, get: unread })
    const prepared = detachDecisionReadSet(f.sources, f.plan, live)
    f.route.model = 'later model'
    f.plan.inputTokens = 99
    live.push({ startActivityId: activityId(11), participation: 'unpulled' })
    expect('context' in prepared.fixed && prepared.fixed.schedulingRoute.model).toBe('m')
    expect(prepared.savedPlan.inputTokens).toBe(10)
    expect(prepared.live).toEqual([{ startActivityId: activityId(10), participation: 'pulled' }])
    expect(prepared.fixed === f.sources).toBe(false)
  })

  it('preserves the original lossless-JSON rejection before any native batch can be built', () => {
    const f = readSet()
    f.context.inputTokens = -0
    expect(() => detachDecisionReadSet(f.sources, f.plan, []))
      .toThrow(new TypeError('JSON numbers must be finite and lossless'))
  })

  it('keeps route/alternative insertion order without turning no-reference into a call', () => {
    const f = readSet(), first = foreground(10), second = foreground(11)
    const fixed: PrecheckInputSources = {
      ...f.sources,
      cache: { routes: [{ routeId: routeId(1), route: { provider: 'p', model: 'm' }, referenceStatus: 'observed',
        alternatives: [
          { qualification: 'none', source: { kind: 'none' } },
          { qualification: 'observed', source: { kind: 'call', callStartActivityId: second.startActivityId } },
          { qualification: 'observed', source: { kind: 'call', callStartActivityId: first.startActivityId } },
        ] }] },
    }
    const graph = new Map([first, second].map(source => [source.startActivityId, source]))
    expect([...decisionCacheRoots(fixed, graph, new Map(), null)])
      .toEqual([second.startActivityId, first.startActivityId])
  })

  it('allows a required no-pull base but rejects that base as a comparison root and rejects unselected sources', () => {
    const f = readSet()
    const base: CallInputSource = {
      startActivityId: activityId(5), purpose: 'summary', taskStartActivityId: activityId(4),
      baseCallStartActivityId: null, parts: [], routeId: routeId(1), originalPriceActivityId: activityId(2),
      basisActivityId: activityBasis(3), rawEnd: rawCut(0), generationOptions: {},
      end: { activityId: activityId(6), kind: 'cancelled', pullObserved: false },
    }
    const root: CallInputSource = { ...base, startActivityId: activityId(10),
      baseCallStartActivityId: base.startActivityId,
      end: { activityId: activityId(12), kind: 'complete', pullObserved: true } }
    const graph = new Map<ActivityId, CallInputSource>([base, root].map(source => [source.startActivityId, source]))
    expect(() => checkDecisionClosure(graph, new Set([root.startActivityId]), 20)).not.toThrow()
    const extra = foreground(15)
    const enlarged = new Map(graph).set(extra.startActivityId, extra)
    expect(() => checkDecisionClosure(enlarged, new Set([root.startActivityId]), 20))
      .toThrow('Decision input graph contains unselected sources')
    const fixed: PrecheckInputSources = { ...f.sources, cache: { routes: [{
      routeId: routeId(1), route: { provider: 'p', model: 'm' }, referenceStatus: 'observed',
      alternatives: [{ qualification: 'observed', source: { kind: 'call', callStartActivityId: base.startActivityId } }],
    }] } }
    expect(() => decisionCacheRoots(fixed, graph, new Map(), null))
      .toThrow('Known no-pull comparison root was not excluded')
  })
})

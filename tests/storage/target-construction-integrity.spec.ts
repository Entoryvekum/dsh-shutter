import { testSession } from '../test-session.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { constructionMaterial, targetConstructionFixture } from './target-construction-fixture.js'
import { initializeSession, prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { prepareTargetReconstruction } from '../../src/storage/reconstruction/target-reconstruction-selection.js'
import { constructTarget } from '../../src/storage/reconstruction/target-reconstruction.js'

afterEach(() => vi.restoreAllMocks())

describe('complete target raw installation integrity', () => {
  it('rejects a lost internal middle raw fact even when the final raw seq and C still agree', async () => {
    const f = await targetConstructionFixture()
    try {
      const parent = f.target('integrity-parent'), session = testSession(SessionId(parent.paths.sessionId))
      const prefix = [session.append('turn/start', { turn: 1 }), session.append('step/start', { turn: 1, step: 1 }),
        session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('complete public initial head') }, { surfaceOp: 'append' }),
        session.append('step/end', { turn: 1, step: 1 }), session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })]
      initializeSession(parent.db, parent.paths, 'decision-meter', prepareInitialization({ rawEvents: prefix,
        routes: [{ provider: 'p', model: 'm', price: f.price }] }))
      const prepared = prepareTargetReconstruction(constructionMaterial(parent.db, prefix)), target = f.target(parent.paths.sessionId)
      // Pure prepare has proven all five real facts. Losing the independent middle control
      // fact after that boundary is internal corruption; neither the end seq nor any FK
      // distinguishes the missing row, so the complete target transaction must reject it.
      const damaged = { ...prepared, facts: prepared.facts.filter(fact => fact.kind !== 'raw-event' || fact.raw.seq !== 3) }
      expect(damaged.facts.filter(fact => fact.kind === 'raw-event').map(fact => fact.raw.seq)).toEqual([0, 1, 2, 4])
      expect(damaged.boundary.C).toBe(5)
      expect(() => constructTarget(target.db, target.paths, 'decision-meter', damaged)).toThrow()
      expect(target.db.isTransaction).toBe(false)
      expect(target.db.prepare("SELECT 1 FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").get()).toBeUndefined()
    } finally { await f.close() }
  })
})

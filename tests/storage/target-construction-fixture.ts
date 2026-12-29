import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { vi } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { captureReconstructionSource, readReconstructionSourceBatch } from '../../src/storage/reconstruction/target-reconstruction-sources.js'
import { readReconstructionPayloadIds } from '../../src/storage/reconstruction/reconstruction-material.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { acceptReplacement, adoptBefore, readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { activityBasis, rawCut } from '../../src/storage/primitives.js'
import type { ApplicationSource, ApplicationTarget, DecisionChoice } from '../../src/storage/maintenance/maintenance-types.js'
import type { RawCut, StorageRoot } from '../../src/storage/primitives.js'
import type { ReconstructionFact, TargetReconstructionInput } from '../../src/storage/reconstruction/reconstruction-types.js'

/** Real synchronous source commands; resource/collector completeness is a separate contract. */
export function constructionMaterial(db: DatabaseSync, rawPrefix: readonly SessionEvent[], mode: TargetReconstructionInput['mode'] = 'same-session'): TargetReconstructionInput {
    const boundary = captureReconstructionSource(db, { rawEnd: rawCut(rawPrefix.length) }), facts: ReconstructionFact[] = [], routes: TargetReconstructionInput['routes'][number][] = []
    let after = activityBasis(0)
    for (;;) {
      const page = readReconstructionSourceBatch(db, { kind: 'prefix', boundary, afterActivityId: after, limit: 7 })
      if (page.kind !== 'prefix') throw new Error('Wrong prefix source')
      facts.push(...page.facts); routes.push(...page.routes)
      if (!page.hasMore) break
      after = page.nextAfterActivityId
    }
    const summaries = facts.filter(fact => fact.kind === 'summary-batch-start').map(fact => fact.activityId)
    if (summaries.length !== 0) {
      const page = readReconstructionSourceBatch(db, { kind: 'summary-continuation', boundary, batchStartActivityIds: summaries })
      if (page.kind !== 'summary-continuation') throw new Error('Wrong continuation source')
      facts.push(...page.facts); routes.push(...page.routes)
    }
    const starts = [...new Set(facts.filter(fact => fact.kind === 'foreground-request-start' || fact.kind === 'maintenance-call-start').map(fact => fact.activityId))]
    let callPrices: TargetReconstructionInput['callPrices'] = []
    if (starts.length !== 0) {
      const prices = readReconstructionSourceBatch(db, { kind: 'original-prices', boundary, callStartActivityIds: starts })
      if (prices.kind !== 'original-prices') throw new Error('Wrong original-price source')
      facts.push(...prices.prices); routes.push(...prices.routes); callPrices = prices.bindings
    }
    const initialization = readReconstructionSourceBatch(db, { kind: 'initialization-root', boundary })
    if (initialization.kind !== 'initialization-root') throw new Error('Wrong initialization source')
    routes.push(initialization.root.route)
    return { mode, boundary, facts, routes, callPrices, inheritanceOwners: initialization.inheritanceOwners,
      initializationRoot: initialization.root, payloads: readPayloads(db, { payloadIds: readReconstructionPayloadIds(facts) }), rawPrefix, initialRoutes: null }
}

/** Actual domain/source commands and public Session append material. Token/model observations
 * remain controlled counterparts; no persistence checkpoint, Native or runtime driver is used. */
export async function targetConstructionFixture(options: Parameters<typeof applicationsFixture>[0] = {}) {
  const session = options.session ?? testSession(SessionId('decision-source'))
  if (session.seq !== 0) throw new Error('Construction fixture requires its actual unseeded empty Session')
  const events = new Map<number, SessionEvent>(), append = session.append
  const observation = vi.spyOn(session, 'append').mockImplementation(function (this: Session, ...args: Parameters<Session['append']>) {
    const event = Reflect.apply(append, this, args) as SessionEvent
    if (this === session) events.set(event.seq, event)
    return event
  })
  let f: Awaited<ReturnType<typeof applicationsFixture>>
  try { f = await applicationsFixture({ ...options, session }) }
  catch (cause) { observation.mockRestore(); throw cause }
  const targets: DatabaseSync[] = [], directory = await mkdtemp(join(tmpdir(), 'shutter-construct-'))
  await materializeStorageRoot(directory)
  function material(C: RawCut = rawCut(f.session.seq), mode: TargetReconstructionInput['mode'] = 'same-session'): TargetReconstructionInput {
    return constructionMaterial(f.db, Array.from({ length: C }, (_, seq) => events.get(seq)!), mode)
  }
  function target(id = f.paths.sessionId, suffix = String(targets.length)) {
    const folder = join(directory, suffix); mkdirSync(folder)
    const paths = sessionPaths(realpathSync(folder) as StorageRoot, id), db = new DatabaseSync(paths.databasePath, { readBigInts: true, enableForeignKeyConstraints: true })
    targets.push(db); return { db, paths }
  }
  function replacement(source: ApplicationSource, target: ApplicationTarget) {
    const first = target.receipt?.seq ?? target.original[0]!.seq, last = target.receipt?.seq ?? target.original.at(-1)!.seq
    const nodes = f.session.surface.nodes, start = nodes.indexOf(SessionSeq(first)), end = nodes.indexOf(SessionSeq(last)), selected = nodes.slice(start, end + 1)
    if (start < 0 || end < start) throw new Error('Missing actual public source interval')
    const representation = target.choice.targetRepresentation
    const body = representation === 'hidden' ? null : readPayloads(f.db, { payloadIds: [representation === 'reduced' ? target.summary.reducedPayloadId : target.summary.minimalPayloadId] })[0]!.value
    if (body !== null && typeof body !== 'string') throw new Error('Expected actual summary text')
    const message = buildReplacementCarrier({ decisionKey: source.decisionKey, ownerSessionId: f.paths.sessionId,
      choice: target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'], text: body })
    const op = { surfaceOp: { op: 'replace' as const, startSeq: selected[0]!, endSeq: selected.at(-1)! }, sourceEventSeqs: selected }
    return message.role === 'user' ? f.session.append('user/message', message, op) : f.session.append('system/message', { turn: 1, step: 1, message }, op)
  }
  function receipt(d: ReturnType<typeof f.complete>['d']) {
    const source = readPendingApplications(f.db, { decisionActivityId: d }).applications[0]!, selected = source.targets.at(-1)!, event = replacement(source, selected)
    return acceptReplacement(f.db, { decisionActivityId: d, blockNumber: selected.choice.blockNumber, event,
      after: source.targets.length === 1 ? { beforeMeasurementActivityId: source.before!.measurement.activityId, rawEnd: rawCut(event.seq + 1), inputTokens: 80,
        history: { measurementActivityId: source.before!.measurement.foregroundHistoryMeasurementActivityId } } : null })
  }
  function authorize() { const result = f.complete(); adoptBefore(f.db, f.reading(result.d)); return result }
  function authorizeFromReduced(choices: readonly DecisionChoice[]) {
    const first = authorize()
    for (const _target of f.input.targets) receipt(first.d)
    const { task, history } = f.reducedTask()
    const { d } = f.completeTask(task, choices)
    const input = f.reading(d)
    adoptBefore(f.db, { ...input, source: { ...input.source, history } })
    return d
  }
  return { ...f, events, material, target, receipt, authorize, authorizeFromReduced,
    async close() {
      try { for (const db of targets) db.close(); await f.close(); await rm(directory, { recursive: true, force: true }) }
      finally { observation.mockRestore() }
    } }
}

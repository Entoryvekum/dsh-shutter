import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { emptySchema } from './initialize.js'
import { SESSION_SCHEMA_SQL } from '../core/schema.js'
import { validateConstructedSessionTarget } from '../core/file-inspection-domain.js'
import { adoptRoutePrice } from '../accounting/prices.js'
import { ReconstructionFactReader } from './reconstruction-facts.js'
import { readReconstructionFactsByIdentity } from './reconstruction-material.js'
import { installReconstructionFact } from './installation.js'
import { sessionPaths } from '../core/paths.js'
import { activityId } from '../primitives.js'
import { integer, transaction } from '../core/sql-domain.js'
import type { ActivityId } from '../primitives.js'
import type { SessionPaths } from '../core/store-types.js'
import type {
  ConstructedTarget,
  PreparedTargetReconstruction,
  ReconstructionBoundary,
  ReconstructionFact,
} from './reconstruction-types.js'

/** Verify every retained original group through the sole source decoder, not just today's
 * current pointers. Ordinals/prefixes are target projections and are absent from that grammar.
 * A supplemented complete summary may exit a target's still-open unknown interval; otherwise
 * every retained non-null source exit must retain its exact actual identity. */
function verifyFacts(
  db: DatabaseSync,
  facts: readonly ReconstructionFact[],
  S: number,
  T: number,
): void {
  const reader = new ReconstructionFactReader(db, S)
  const selected = new Map(facts.map((fact) => [fact.activityId, fact]))
  for (const fact of facts) {
    const installed = reader.read(fact.activityId)
    if (
      fact.kind === 'block-measurement' &&
      installed.kind === 'block-measurement' &&
      fact.interval !== null &&
      installed.interval !== null
    ) {
      if (
        fact.interval.exitActivityId !== null &&
        fact.interval.exitActivityId !== installed.interval.exitActivityId
      )
        throw new Error('Constructed interval lost its retained actual exit')
      if (fact.interval.exitActivityId === null && installed.interval.exitActivityId !== null) {
        const source = selected.get(installed.interval.exitActivityId)
        if (
          source?.kind !== 'summary-batch-end' ||
          source.activityId <= T ||
          fact.sample.ratingActivityId !== null ||
          !source.results.some((result) => result.blockNumber === fact.sample.blockNumber)
        )
          throw new Error(
            'Construction invented an interval exit outside its legal summary continuation',
          )
      }
      if (canonicalJson({ ...installed, interval: fact.interval }) !== canonicalJson(fact))
        throw new Error('Constructed block sample changed its original fact')
    } else if (canonicalJson(installed) !== canonicalJson(fact))
      throw new Error('Constructed ' + fact.kind + ' differs from its accepted original source')
  }
}

/** These immutable dictionaries and initial projections belong to the one empty-target TX. */
function installSourceDictionaries(
  db: DatabaseSync,
  paths: SessionPaths,
  meterSignature: string,
  input: PreparedTargetReconstruction,
): void {
  db.prepare('INSERT INTO session_metadata VALUES (?,?,?)').run(
    paths.sessionId,
    meterSignature,
    input.mode === 'child'
      ? input.boundary.source.sessionId
      : input.boundary.source.parentSessionId,
  )
  for (const owner of input.inheritanceOwners)
    db.prepare('INSERT INTO inheritance_owners VALUES (?,?)').run(
      owner.ownerSessionId,
      owner.rawEnd,
    )
  for (const route of input.routes)
    db.prepare('INSERT INTO routes VALUES (?,?,?)').run(route.routeId, route.provider, route.model)
  for (const payload of input.payloads) {
    const value = canonicalJsonHash(payload.value)
    if (value.hash !== payload.payloadId)
      throw new Error('Construction payload lost its accepted canonical address')
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.payloadId, value.json)
  }
  db.exec(
    'INSERT INTO preparation_volume VALUES (0,0); INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0);',
  )
}

/** Every original activity exists before its dependent groups are installed in that same TX. */
function installSourceFacts(
  db: DatabaseSync,
  input: PreparedTargetReconstruction,
  facts: readonly ReconstructionFact[],
): void {
  for (const fact of facts)
    db.prepare('INSERT INTO activities(activityId,kind,resultOfActivityId) VALUES (?,?,?)').run(
      fact.activityId,
      fact.kind,
      fact.resultOfActivityId,
    )
  const installation = { db, input, available: new Map<ActivityId, boolean>() }
  for (const fact of facts) installReconstructionFact(installation, fact)
  verifyFacts(db, facts, input.boundary.S, input.boundary.T)
}

/** Internal allocation metadata restores actual holes; it creates no activity/root fact. */
function restoreAllocationFloor(db: DatabaseSync, boundary: ReconstructionBoundary): void {
  const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()
  const floor = Math.max(
    boundary.S,
    boundary.allocationFloor,
    sequence === undefined ? 0 : integer(sequence.seq),
  )
  // sqlite_sequence has no INTEGER affinity: bind bigint so its internal floor remains an
  // exact SQLite integer, also when no retained activity reaches that allocation position.
  if (sequence === undefined)
    db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('activities',?)").run(BigInt(floor))
  else db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='activities'").run(BigInt(floor))
}

/** Only a genuinely new child receives new root activities, after restoring the source floor. */
function enrollNewChild(db: DatabaseSync, input: PreparedTargetReconstruction): void {
  if (input.enrollment.kind === 'new-child') {
    const enrollment = activityId(
      integer(
        BigInt(
          db.prepare("INSERT INTO activities(kind) VALUES ('enrollment')").run().lastInsertRowid,
        ),
      ),
    )
    db.prepare('INSERT INTO enrollments VALUES (?)').run(enrollment)
    for (const route of input.enrollment.routes) adoptRoutePrice(db, route, route.price)
  }
}

/** Pure final verification inside construction's TX, before its sole completion COMMIT. */
function readCompleteTarget(
  db: DatabaseSync,
  paths: SessionPaths,
  meterSignature: string,
  boundary: ReconstructionBoundary,
): ConstructedTarget {
  const target = validateConstructedSessionTarget(db, {
    sessionId: paths.sessionId,
    meterSignature,
  })
  // This low-frequency construction-only scan, plus the actual exclusive tail and the
  // schema's unique nonnegative seq, proves exactly [0,C), including interior positions.
  // Ordinary inspection remains narrow and does not acquire this full-history obligation.
  const rawCount = db.prepare('SELECT COUNT(*) AS count FROM raw_events').get()!
  if (integer(rawCount.count) !== boundary.C || target.rawEnd !== boundary.C)
    throw new Error('Constructed target lost its fixed complete raw prefix')
  return {
    identity: target.identity,
    basisActivityId: target.basisActivityId,
    rawEnd: target.rawEnd,
    sourceBoundary: boundary,
  }
}

/** Accept one COMPLETE internal Prepared material into a genuinely empty target. The resource
 * factory calls sole prepare before its first await and transfers the detached value; this
 * synchronous domain does not reverse Prepared into TargetInput or choose facts a second time.
 * A single target transaction is completion proof. Existing targets reject, not rewrite/replay.
 * No Guard, filesystem, public persistence, Native, model or publication operation occurs here. */
export function constructTarget(
  db: DatabaseSync,
  paths: SessionPaths,
  meterSignature: string,
  original: PreparedTargetReconstruction,
): ConstructedTarget {
  if (db.isTransaction) throw new Error('Target construction cannot nest in another transaction')
  const input = structuredClone(original)
  const boundary = input.boundary
  if (
    meterSignature !== boundary.source.meterSignature ||
    typeof meterSignature !== 'string' ||
    meterSignature.length === 0
  )
    throw new TypeError('Target construction changed the accepted meter signature')
  if (canonicalJson(paths) !== canonicalJson(sessionPaths(paths.canonicalRoot, paths.sessionId)))
    throw new TypeError('Invalid target session paths')
  if (
    input.mode === 'same-session'
      ? paths.sessionId !== boundary.source.sessionId
      : paths.sessionId === boundary.source.sessionId
  )
    throw new TypeError('Target identity conflicts with reconstruction mode')
  const facts = [...readReconstructionFactsByIdentity(input.facts).values()].sort(
    (a, b) => a.activityId - b.activityId,
  )
  emptySchema(db)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
  if (
    db.prepare('PRAGMA foreign_keys').get()!.foreign_keys !== 1n ||
    db.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'delete'
  )
    throw new Error('Target construction requires foreign keys and DELETE journaling')
  return transaction(db, true, () => {
    if (emptySchema(db) === 'absent') db.exec(SESSION_SCHEMA_SQL)
    installSourceDictionaries(db, paths, meterSignature, input)
    installSourceFacts(db, input, facts)
    restoreAllocationFloor(db, boundary)
    enrollNewChild(db, input)
    return readCompleteTarget(db, paths, meterSignature, boundary)
  })
}

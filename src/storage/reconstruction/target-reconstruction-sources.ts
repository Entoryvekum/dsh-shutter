import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { ReconstructionFactReader } from './reconstruction-facts.js'
import {
  prepareReconstructionBoundary,
  prepareReconstructionSourceBatch,
} from './reconstruction-ingress.js'
import { readOriginalCallPriceSource } from '../accounting/prices.js'
import {
  DomainCommandRejected,
  integer,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, rawCut, routeId } from '../primitives.js'
import type { ActivityId, RawCut } from '../primitives.js'
import type {
  InitializationRootSource,
  PriceSource,
  ReadReconstructionSourceBatch,
  ReconstructionBoundary,
  ReconstructionSourceBatch,
} from './reconstruction-types.js'

/** Pure exact capture ingress, shared by direct SQL and the later real async facade. */
export function prepareReconstructionCapture(original: { readonly rawEnd: RawCut }): {
  readonly rawEnd: RawCut
} {
  const value = JSON.parse(canonicalJson(original)) as { readonly rawEnd: RawCut }
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).join(',') !== 'rawEnd'
  )
    throw new TypeError('Invalid reconstruction capture input')
  return { rawEnd: rawCut(value.rawEnd) }
}
function identity(db: DatabaseSync): ReconstructionBoundary['source'] {
  const rows = db
    .prepare('SELECT sessionId,meterSignature,parentSessionId FROM session_metadata LIMIT 2')
    .all()
  const root = db.prepare('SELECT activityId FROM enrollments LIMIT 2').all()
  if (rows.length !== 1 || root.length !== 1)
    throw new Error('Reconstruction source has no complete actual identity/enrollment')
  const row = rows[0]!
  const enrollment = activityId(integer(root[0]!.activityId))
  const actual = db
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(enrollment)
  if (actual?.kind !== 'enrollment' || actual.resultOfActivityId !== null)
    throw new Error('Reconstruction source lost its true enrollment')
  return {
    sessionId: text(row.sessionId),
    meterSignature: text(row.meterSignature),
    parentSessionId: row.parentSessionId === null ? null : text(row.parentSessionId),
    enrollmentActivityId: enrollment,
  }
}
function tail(db: DatabaseSync): number {
  const row = db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()
  if (row === undefined) throw new Error('Initialized reconstruction source lost its activity tail')
  return integer(row.activityId)
}
function floor(db: DatabaseSync): number {
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()
  if (row === undefined) throw new Error('Reconstruction source lost its real allocation floor')
  return integer(row.seq)
}
function rawEndAt(db: DatabaseSync, S: number): RawCut {
  const row = db
    .prepare(
      `SELECT raw.seq,actual.kind FROM raw_events AS raw LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    WHERE raw.activityId<=? ORDER BY raw.activityId DESC LIMIT 1`,
    )
    .get(S)
  if (row === undefined) return rawCut(0)
  if (row.kind !== 'raw-event') throw new Error('Source raw tail lost its real parent')
  return rawCut(integer(row.seq) + 1)
}
function fixedT(db: DatabaseSync, S: number, C: RawCut): number {
  const end = rawEndAt(db, S)
  if (C > end)
    throw new DomainCommandRejected('Reconstruction cut exceeds the fixed accepted source prefix')
  if (C === end) return S
  // Actual raw seq is a continuous intake key. A point lookup does not scan a parent's
  // growing S-later suffix when this fixed C was its former end.
  const first = db
    .prepare(
      `SELECT raw.activityId,actual.kind FROM raw_events AS raw LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    WHERE raw.seq=? AND raw.activityId<=?`,
    )
    .get(C, S)
  if (first === undefined || first.kind !== 'raw-event')
    throw new Error('Reconstruction raw cut lost its continuous actual source')
  return integer(first.activityId) - 1
}
function checked(db: DatabaseSync, input: ReconstructionBoundary): ReconstructionBoundary {
  const boundary = prepareReconstructionBoundary(input)
  const source = identity(db)
  const current = tail(db)
  const allocation = floor(db)
  if (allocation < current)
    throw new Error('Source allocation floor fell below its real accepted tail')
  if (
    canonicalJson(source) !== canonicalJson(boundary.source) ||
    boundary.S > current ||
    boundary.allocationFloor > allocation ||
    fixedT(db, boundary.S, boundary.C) !== boundary.T
  )
    throw new DomainCommandRejected('Reconstruction boundary does not match its fixed source')
  return boundary
}
function rootSource(
  db: DatabaseSync,
  boundary: ReconstructionBoundary,
  reader: ReconstructionFactReader,
): InitializationRootSource {
  const enrollment = reader.read(boundary.source.enrollmentActivityId)
  if (enrollment.kind !== 'enrollment') throw new Error('Source initialization root changed kind')
  const first = db
    .prepare('SELECT activityId FROM price_adoptions ORDER BY activityId LIMIT 1')
    .get()
  if (
    first === undefined ||
    integer(first.activityId) <= enrollment.activityId ||
    integer(first.activityId) > boundary.S
  )
    throw new Error('Source lost its original initial price adoption')
  const price = reader.read(activityId(integer(first.activityId)))
  if (price.kind !== 'price-adoption') throw new Error('Source initial price changed kind')
  const rows = db
    .prepare(
      'SELECT * FROM foreground_waiting_history WHERE activityId=? AND priceActivityId=? ORDER BY tierOrdinal',
    )
    .all(price.activityId, price.activityId)
  if (rows.length !== price.rule.tiers.length)
    throw new Error('Source initial price lost its complete real zero groups')
  const zeroGroups = rows.map((row, index) => {
    if (
      integer(row.routeId) !== price.rule.routeId ||
      integer(row.tierOrdinal) !== price.rule.tiers[index]!.tierOrdinal ||
      [
        'compressibleTokens',
        'unpreparedWaitingTokens',
        'compressibleTokenCalls',
        'unpreparedTokenCalls',
      ].some((key) => signedInteger(row[key]) !== 0)
    )
      throw new Error('Source initial price has broken real empty waiting evidence')
    return {
      activityId: price.activityId,
      routeId: routeId(integer(row.routeId)),
      priceActivityId: price.activityId,
      tierOrdinal: integer(row.tierOrdinal),
      compressibleTokens: 0,
      unpreparedWaitingTokens: 0,
      compressibleTokenCalls: 0,
      unpreparedTokenCalls: 0,
    }
  })
  return { enrollment, price, route: reader.route(price.rule.routeId), zeroGroups }
}

/** One short capture at the caller's actual Ordered position. No Pin/IO outside SQLite,
 * state change or completed-capture record is created; a later page keeps these positions. */
export function captureReconstructionSource(
  db: DatabaseSync,
  original: { readonly rawEnd: RawCut },
): ReconstructionBoundary {
  const input = prepareReconstructionCapture(original)
  return transaction(db, false, () => {
    const S = activityBasis(tail(db))
    const allocationFloor = activityBasis(floor(db))
    if (allocationFloor < S)
      throw new Error('Source allocation floor fell below its real accepted tail')
    const result: ReconstructionBoundary = {
      source: identity(db),
      S,
      C: input.rawEnd,
      T: activityBasis(fixedT(db, S, input.rawEnd)),
      allocationFloor,
    }
    rootSource(db, result, new ReconstructionFactReader(db, S))
    return prepareReconstructionBoundary(result)
  })
}

/** Closed source batching. Every request finishes its actual read transaction before any
 * caller can issue asynchronous public-prefix/payload/target work; nothing is accepted. */
export function readReconstructionSourceBatch(
  db: DatabaseSync,
  original: ReadReconstructionSourceBatch,
): ReconstructionSourceBatch {
  const input = prepareReconstructionSourceBatch(original)
  return transaction(db, false, () => {
    const boundary = checked(db, input.boundary)
    const reader = new ReconstructionFactReader(db, boundary.S)
    switch (input.kind) {
      case 'prefix': {
        const rows = db
          .prepare(
            'SELECT activityId FROM activities WHERE activityId>? AND activityId<=? ORDER BY activityId LIMIT ?',
          )
          .all(input.afterActivityId, boundary.T, input.limit)
        const facts = rows.map((row) => reader.read(activityId(integer(row.activityId))))
        for (const fact of facts)
          if (fact.kind === 'raw-event' && fact.raw.seq >= boundary.C)
            throw new Error('Fixed source prefix included an excluded raw')
        const nextAfterActivityId = activityBasis(facts.at(-1)?.activityId ?? input.afterActivityId)
        const hasMore =
          db
            .prepare('SELECT 1 FROM activities WHERE activityId>? AND activityId<=? LIMIT 1')
            .get(nextAfterActivityId, boundary.T) !== undefined
        return {
          kind: 'prefix',
          boundary,
          facts,
          routes: reader.routes(facts),
          nextAfterActivityId,
          hasMore,
        }
      }
      case 'summary-continuation':
        return readSummaryContinuationBatch(db, input, boundary, reader)
      case 'original-prices':
        return readOriginalPriceBatch(db, input, boundary, reader)
      case 'initialization-root':
        return {
          kind: 'initialization-root',
          boundary,
          root: rootSource(db, boundary, reader),
          inheritanceOwners: db
            .prepare('SELECT ownerSessionId,rawEnd FROM inheritance_owners ORDER BY ownerSessionId')
            .all()
            .map((row) => ({
              ownerSessionId: text(row.ownerSessionId),
              rawEnd: rawCut(integer(row.rawEnd)),
            })),
        }
    }
  })
}

/** This selected summary's owned continuation, in the caller's existing source transaction. */
function readSummaryContinuationBatch(
  db: DatabaseSync,
  input: Extract<ReadReconstructionSourceBatch, { kind: 'summary-continuation' }>,
  boundary: ReconstructionBoundary,
  reader: ReconstructionFactReader,
): ReconstructionSourceBatch {
  const selected = new Set<number>()
  for (const root of input.batchStartActivityIds) {
    if (root > boundary.T)
      throw new DomainCommandRejected('Summary continuation root is outside the selected prefix')
    const actual = db.prepare('SELECT kind FROM activities WHERE activityId=?').get(root)
    if (actual === undefined || actual.kind !== 'summary-batch-start')
      throw new DomainCommandRejected('Summary continuation requires a real selected summary start')
    const batch = db
      .prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?')
      .get(root)
    if (batch === undefined) throw new Error('Selected summary root lost its actual batch')
    selected.add(root)
    if (batch.endActivityId !== null && integer(batch.endActivityId) <= boundary.S)
      selected.add(integer(batch.endActivityId))
    for (const call of db
      .prepare(
        'SELECT startActivityId,endActivityId FROM maintenance_calls WHERE taskStartActivityId=?' +
          ' AND startActivityId<=? ORDER BY startActivityId',
      )
      .all(root, boundary.S)) {
      selected.add(integer(call.startActivityId))
      if (call.endActivityId === null || integer(call.endActivityId) > boundary.S) continue
      const end = integer(call.endActivityId)
      selected.add(end)
      for (const row of db
        .prepare(
          "SELECT activityId FROM local_measurements WHERE kind='call' AND dependsOnActivityId=? AND activityId<=?",
        )
        .all(end, boundary.S))
        selected.add(integer(row.activityId))
      for (const row of db
        .prepare(
          'SELECT activityId FROM provider_measurements WHERE dependsOnActivityId=? AND activityId<=?',
        )
        .all(end, boundary.S))
        selected.add(integer(row.activityId))
      for (const row of db
        .prepare(
          'SELECT activityId FROM summary_validations WHERE callEndActivityId=? AND activityId<=? ORDER BY activityId',
        )
        .all(end, boundary.S))
        selected.add(integer(row.activityId))
    }
  }
  const facts = [...selected].sort((a, b) => a - b).map((id) => reader.read(activityId(id)))
  return { kind: 'summary-continuation', boundary, facts, routes: reader.routes(facts) }
}

/** Independently prove every real selected start's original adoption; share only the immutable rule row. */
function readOriginalPriceBatch(
  db: DatabaseSync,
  input: Extract<ReadReconstructionSourceBatch, { kind: 'original-prices' }>,
  boundary: ReconstructionBoundary,
  reader: ReconstructionFactReader,
): ReconstructionSourceBatch {
  const prices = new Map<number, PriceSource>()
  const bindings = input.callStartActivityIds.map((start) => {
    const actual = db.prepare('SELECT kind FROM activities WHERE activityId=?').get(start)
    if (
      start > boundary.S ||
      actual === undefined ||
      !['foreground-request-start', 'maintenance-call-start'].includes(text(actual.kind))
    )
      throw new DomainCommandRejected('Original price requires a real selected call start')
    if (start > boundary.T) {
      const call = db
        .prepare('SELECT taskStartActivityId FROM maintenance_calls WHERE startActivityId=?')
        .get(start)
      if (actual.kind !== 'maintenance-call-start' || call === undefined)
        throw new DomainCommandRejected('Ordinary call start is outside the selected prefix')
      const task = activityId(integer(call.taskStartActivityId))
      const parent = reader.actual(task)
      if (parent.kind !== 'summary-batch-start' || parent.activityId > boundary.T)
        throw new DomainCommandRejected('Repair belongs to an unselected summary root')
    }
    const original = readOriginalCallPriceSource(db, start)
    if (!prices.has(original.activityId)) {
      const fact = reader.read(original.activityId)
      if (fact.kind !== 'price-adoption')
        throw new Error('Original price source changed its real kind')
      prices.set(fact.activityId, fact)
    }
    return { callStartActivityId: start, priceActivityId: original.activityId }
  })
  const selected = [...prices.values()].sort((a, b) => a.activityId - b.activityId)
  return {
    kind: 'original-prices',
    boundary,
    bindings,
    prices: selected,
    routes: reader.routes(selected),
  }
}

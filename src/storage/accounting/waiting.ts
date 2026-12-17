import type { DatabaseSync } from 'node:sqlite'
import { integer, safeInteger, signedInteger } from '../core/sql-domain.js'
import type { ActivityId } from '../primitives.js'

interface Group {
  readonly route: number
  readonly price: number
  readonly tier: number
  p: bigint
  v: bigint
}
interface Member {
  readonly id: number
  readonly basis: number
  readonly q: bigint
  readonly u: bigint
}

/** Pure source/sample read. The original next-tier difference is derived at the sample's
 * fixed content basis; current representation and a later rating cannot replace that source. */
function member(database: DatabaseSync, id: number, unprepared: boolean): Member {
  const row = database
    .prepare(
      `SELECT sample.*,context.basisActivityId FROM block_measurements AS sample
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId` +
        ' WHERE sample.activityId=?',
    )
    .get(id)
  if (row === undefined) throw new Error('Missing original continuous member sample')
  const basis = integer(row.basisActivityId)
  const raw = BigInt(integer(row.rawContextTokens))
  const hidden = BigInt(integer(row.hiddenContextTokens))
  if (unprepared) {
    if (
      row.reducedContextTokens !== null ||
      row.minimalContextTokens !== null ||
      row.ratingActivityId !== null
    )
      throw new Error('Unprepared member has a prepared sample')
    return { id, basis, q: 0n, u: raw > hidden ? raw - hidden : 0n }
  }
  if (
    row.reducedContextTokens === null ||
    row.minimalContextTokens === null ||
    row.ratingActivityId === null
  )
    throw new Error('Prepared member has no complete original sample')
  const source = database
    .prepare(
      `SELECT choice.targetRepresentation FROM replacement_receipts AS receipt
    LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=receipt.decisionActivityId` +
        ` AND choice.blockNumber=receipt.blockNumber
    WHERE receipt.blockNumber=? AND receipt.activityId<=? ORDER BY receipt.activityId DESC LIMIT 1`,
    )
    .get(integer(row.blockNumber), basis)
  const reduced = BigInt(integer(row.reducedContextTokens))
  const minimal = BigInt(integer(row.minimalContextTokens))
  const q =
    source === undefined
      ? raw - reduced
      : source.targetRepresentation === 'reduced'
        ? reduced - minimal
        : source.targetRepresentation === 'minimal'
          ? minimal - hidden
          : null
  if (q === null)
    throw new Error('Continuous candidate has an invalid historical source representation')
  return { id, basis, q, u: 0n }
}

/** Pure exact group ordinal predecessor. A fork hole is a legal endpoint; no COUNT or future
 * evidence is used. Missing first evidence is the proven empty prefix, hence ordinal zero. */
function ordinal(
  database: DatabaseSync,
  group: Group,
  bound: number,
  comparison: '<' | '<=',
): bigint {
  const row = database
    .prepare(
      `SELECT groupEvidenceOrdinal FROM foreground_settlements WHERE priceActivityId=? AND tierOrdinal=?
    AND hasBillingEvidence=1 AND eventActivityId${comparison}? ORDER BY eventActivityId DESC LIMIT 1`,
    )
    .get(group.price, group.tier, bound)
  return row === undefined ? 0n : BigInt(integer(row.groupEvidenceOrdinal))
}

/** Source-local integer updates. This object exists only in its enclosing actual source
 * transaction; the source fact, interval/current references, all group tails and Q/U commit
 * together. It is neither a completion identity nor a cross-operation cache. */
export class WaitingChanges {
  private readonly groups = new Map<string, Group>()
  private statisticsLoaded = false
  private allGroupsLoaded = false
  private initialQ = 0n
  private initialU = 0n
  private q = 0n
  private u = 0n
  private membershipChanged = false
  // Transaction-local arithmetic assertion only. The real settlement PK remains completion proof.
  private settlementApplied = false
  constructor(
    private readonly database: DatabaseSync,
    private readonly source: ActivityId,
  ) {
    if (!database.isTransaction) throw new Error('Waiting changes require their source transaction')
  }
  private statistics(): void {
    if (this.statisticsLoaded) return
    const statistics = this.database
      .prepare('SELECT compressibleTokens,unpreparedWaitingTokens FROM session_statistics LIMIT 1')
      .get()
    if (statistics === undefined) throw new Error('Missing current waiting aggregates')
    this.q = BigInt(signedInteger(statistics.compressibleTokens))
    this.u = BigInt(integer(statistics.unpreparedWaitingTokens))
    this.initialQ = this.q
    this.initialU = this.u
    this.statisticsLoaded = true
  }
  private group(route: number, price: number, tier: number): Group {
    const key = price + ':' + tier
    const existing = this.groups.get(key)
    if (existing !== undefined) {
      if (existing.route !== route) throw new Error('Waiting price group changed its actual route')
      return existing
    }
    this.statistics()
    const tail = this.database
      .prepare(
        'SELECT * FROM foreground_waiting_history WHERE priceActivityId=? AND tierOrdinal=? ORDER BY activityId DESC LIMIT 1',
      )
      .get(price, tier)
    if (
      tail === undefined ||
      integer(tail.activityId) >= this.source ||
      integer(tail.routeId) !== route ||
      BigInt(signedInteger(tail.compressibleTokens)) !== this.initialQ ||
      BigInt(integer(tail.unpreparedWaitingTokens)) !== this.initialU
    )
      throw new Error('Adopted price group has no valid current waiting source tail')
    const result = {
      route,
      price,
      tier,
      p: BigInt(signedInteger(tail.compressibleTokenCalls)),
      v: BigInt(integer(tail.unpreparedTokenCalls)),
    }
    this.groups.set(key, result)
    return result
  }
  private initialize(): Iterable<Group> {
    if (!this.allGroupsLoaded) {
      this.statistics()
      for (const row of this.database
        .prepare(
          'SELECT adoption.routeId,tier.priceActivityId,tier.tierOrdinal FROM price_tiers AS tier ' +
            'LEFT JOIN price_adoptions AS adoption ON adoption.activityId=tier.priceActivityId' +
            ' ORDER BY tier.priceActivityId,tier.tierOrdinal',
        )
        .all()) {
        this.group(integer(row.routeId), integer(row.priceActivityId), integer(row.tierOrdinal))
      }
      this.allGroupsLoaded = true
    }
    return this.groups.values()
  }
  /** The existing interval and exact current member reference prove a single removal. Other
   * callers cannot clear a sample first and reconstruct its old weight from a newer reading. */
  exit(block: number): void {
    if (this.settlementApplied)
      throw new Error('Source protection exits must precede its actual settlement contribution')
    const row = this.database
      .prepare(
        'SELECT candidateMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number=?',
      )
      .get(block)
    if (row === undefined) throw new Error('Waiting exit names an absent block')
    const candidate = row.candidateMeasurementActivityId
    const unprepared = row.unpreparedMeasurementActivityId
    if (candidate !== null && unprepared !== null)
      throw new Error('Block has competing current continuous members')
    if (candidate === null && unprepared === null) return
    const original = member(this.database, integer(candidate ?? unprepared), unprepared !== null)
    const interval = this.database
      .prepare('SELECT exitActivityId FROM economic_intervals WHERE measurementActivityId=?')
      .get(original.id)
    if (interval === undefined || interval.exitActivityId !== null || original.id > this.source)
      throw new Error('Current waiting reference has no open original interval')
    const groups = this.initialize()
    for (const group of groups) {
      const count =
        ordinal(this.database, group, this.source, '<') -
        ordinal(this.database, group, original.basis, '<=')
      if (count < 0n) throw new Error('Waiting evidence ordinal precedes its theoretical entry')
      group.p -= original.q * count
      group.v -= original.u * count
    }
    this.q -= original.q
    this.u -= original.u
    this.membershipChanged = true
    this.database
      .prepare('UPDATE economic_intervals SET exitActivityId=? WHERE measurementActivityId=?')
      .run(this.source, original.id)
    this.database
      .prepare(
        'UPDATE blocks SET candidateMeasurementActivityId=NULL,unpreparedMeasurementActivityId=NULL WHERE number=?',
      )
      .run(block)
  }
  /** A newly accepted sample is installed in the same transaction, never an old detached
   * reading. Its activity and unique interval are the installation facts. */
  install(block: number, id: ActivityId, unprepared: boolean): void {
    const row = this.database
      .prepare(
        'SELECT candidateMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number=?',
      )
      .get(block)
    if (
      row === undefined ||
      row.candidateMeasurementActivityId !== null ||
      row.unpreparedMeasurementActivityId !== null ||
      id !== this.source
    )
      throw new Error('New interval does not own its source/current membership')
    const original = member(this.database, id, unprepared)
    const groups = this.initialize()
    for (const group of groups) {
      const count =
        ordinal(this.database, group, this.source, '<=') -
        ordinal(this.database, group, original.basis, '<=')
      if (count < 0n) throw new Error('Waiting evidence ordinal precedes its theoretical entry')
      group.p += original.q * count
      group.v += original.u * count
    }
    this.q += original.q
    this.u += original.u
    this.membershipChanged = true
    this.database
      .prepare('INSERT INTO economic_intervals(measurementActivityId) VALUES (?)')
      .run(id)
    this.database
      .prepare(
        `UPDATE blocks SET ${unprepared ? 'unprepared' : 'candidate'}MeasurementActivityId=? WHERE number=?`,
      )
      .run(id, block)
  }
  /** Only the new real settlement owner invokes this once. Protection exits have already
   * removed old (s,e) contributions. Without membership changes this reads only the actual
   * group, never enumerates G, and adds this event's remaining Q/U exactly once. */
  settle(): void {
    if (this.settlementApplied)
      throw new Error('One actual source settlement cannot contribute twice')
    const row = this.database
      .prepare(
        'SELECT routeId,hasBillingEvidence,priceActivityId,tierOrdinal,groupEvidenceOrdinal FROM foreground_settlements' +
          ' WHERE eventActivityId=?',
      )
      .get(this.source)
    if (row === undefined) throw new Error('Waiting settlement has no actual source fact')
    this.settlementApplied = true
    if (row.hasBillingEvidence === 0n || row.priceActivityId === null || row.tierOrdinal === null)
      return
    if (row.hasBillingEvidence !== 1n || integer(row.groupEvidenceOrdinal) < 1)
      throw new Error('Waiting settlement has no valid actual group ordinal')
    const group = this.group(
      integer(row.routeId),
      integer(row.priceActivityId),
      integer(row.tierOrdinal),
    )
    group.p += this.q
    group.v += this.u
  }
  /** At most one tail per affected group for this real source; commit publication belongs to
   * the outer command. Unknown waiting stays nonnegative while known Q/P retain their sign. */
  save(): void {
    if (!this.membershipChanged && this.groups.size === 0) return
    if (this.u < 0n) throw new Error('Current unprepared waiting became negative')
    if (this.membershipChanged)
      this.database
        .prepare('UPDATE session_statistics SET compressibleTokens=?,unpreparedWaitingTokens=?')
        .run(safeInteger(this.q), safeInteger(this.u))
    for (const group of this.groups.values()) {
      if (group.v < 0n) throw new Error('Unprepared historical waiting became negative')
      this.database
        .prepare('INSERT INTO foreground_waiting_history VALUES (?,?,?,?,?,?,?,?)')
        .run(
          this.source,
          group.route,
          group.price,
          group.tier,
          safeInteger(this.q),
          safeInteger(this.u),
          safeInteger(group.p),
          safeInteger(group.v),
        )
    }
  }
}

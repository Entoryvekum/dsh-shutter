import { correctedTokens, localBillQuantities } from '../../economics/token-correction.js'
import { hasSortedEnumerableKeys, isSafeInteger } from '../../validation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { readCallAccountingSource } from './call-accounting-source.js'
import type { CallAccountingSource } from './call-accounting-source.js'
import { validateCallCacheInput } from './call-starts.js'
import { selectPriceTier } from './price-rule.js'
import { acceptLocalQuality } from './quality-period.js'
import { LOCAL_ENTRY_PREDICATE, PROVIDER_ENTRY_PREDICATE } from '../core/schema-business.js'
import { DomainCommandRejected, integer, safeInteger, transaction } from '../core/sql-domain.js'
import { activityId } from '../primitives.js'
import type {
  AcceptLocalCallEntry,
  AcceptProviderCallEntry,
  MeasurementAcceptance,
} from './call-types.js'
import type { ActivityId } from '../primitives.js'
import type { ProviderQuantities } from './economic-model.js'

type Calculator = 'local' | 'provider'
type LinkedSource = Extract<CallAccountingSource, { readonly kind: 'linked' }>
interface EntryAcceptance {
  readonly acceptance: MeasurementAcceptance
  readonly changed: boolean
}
const purposes = ['foreground', 'summary', 'decision'] as const
const quantities = ['UncachedInput', 'CacheRead', 'CacheWrite', 'Output'] as const
const prefixColumns = purposes.flatMap((purpose) =>
  quantities.map((quantity) => purpose + quantity),
)

function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !hasSortedEnumerableKeys(value, keys)
  ) {
    throw new TypeError('Invalid exact call-entry shape')
  }
}
function count(value: unknown): asserts value is number {
  if (!isSafeInteger(value, 0, 'reject'))
    throw new TypeError('Invalid absolute call-entry token count')
}
function nullableCount(value: SQLOutputValue | undefined): number | null {
  return value === null ? null : integer(value)
}

/** Pure ingress snapshot. Missing output/cache evidence is explicit null, never an implicit zero. */
export function prepareLocalCallEntry(original: AcceptLocalCallEntry): AcceptLocalCallEntry {
  const input = JSON.parse(canonicalJson(original)) as AcceptLocalCallEntry
  exact(
    input,
    'cacheRead,cacheWrite,dependsOnActivityId,inputTokens,reasoningTokens,visibleOutputTokens',
  )
  activityId(input.dependsOnActivityId)
  count(input.inputTokens)
  for (const value of [
    input.reasoningTokens,
    input.visibleOutputTokens,
    input.cacheRead,
    input.cacheWrite,
  ])
    if (value !== null) count(value)
  if (
    input.cacheRead !== null &&
    input.cacheWrite !== null &&
    BigInt(input.cacheRead) + BigInt(input.cacheWrite) > BigInt(input.inputTokens)
  ) {
    throw new TypeError('Local cache components exceed the complete actual input')
  }
  if (input.reasoningTokens !== null && input.visibleOutputTokens !== null)
    safeInteger(BigInt(input.reasoningTokens) + BigInt(input.visibleOutputTokens))
  return input
}

/** Pure ingress snapshot. Provider output already includes reasoning, and all four quantities are disjoint. */
export function prepareProviderCallEntry(
  original: AcceptProviderCallEntry,
): AcceptProviderCallEntry {
  const input = JSON.parse(canonicalJson(original)) as AcceptProviderCallEntry
  exact(input, 'dependsOnActivityId,quantities')
  activityId(input.dependsOnActivityId)
  if (input.quantities !== null) {
    exact(input.quantities, 'cacheRead,cacheWrite,output,uncachedInput')
    for (const value of Object.values(input.quantities)) count(value)
    safeInteger(
      BigInt(input.quantities.uncachedInput) +
        BigInt(input.quantities.cacheRead) +
        BigInt(input.quantities.cacheWrite),
    )
  }
  return input
}

/** Only participating/unknown real ends can have measurement facts. Finish owns no-pull settlement. */
function rejectNoPullEntry(source: CallAccountingSource): void {
  if (source.kind === 'linked' && source.pullObserved === false)
    throw new DomainCommandRejected('A proven no-pull end cannot acquire a call entry')
}

/** Pure consistency with actual existing foreground classification/boundaries. Missing boundaries
 * are normal; this never manufactures one or fills an already accepted unknown settlement tier. */
function checkForegroundInput(
  database: DatabaseSync,
  source: LinkedSource,
  inputTokens: number,
  mathematicalTier: number,
): void {
  if (source.purpose !== 'foreground' || source.raw === null) return
  const settlement = database
    .prepare('SELECT tierOrdinal FROM foreground_settlements WHERE eventActivityId=?')
    .get(source.endActivityId)!
  if (settlement.tierOrdinal !== null && integer(settlement.tierOrdinal) !== mathematicalTier)
    throw new Error('Local input disagrees with its original foreground classification')
  const boundaries = database
    .prepare(
      'SELECT inputTokens FROM foreground_tier_boundaries WHERE crossingSettlementActivityId=? ORDER BY tierOrdinal',
    )
    .all(source.endActivityId)
  for (const boundary of boundaries)
    if (integer(boundary.inputTokens) !== inputTokens)
      throw new Error('Local input disagrees with its actual tier boundary length')
}

/** Pure original indexed predecessor plus twelve integer quantities. A missing first entry is
 * a proved empty group; an existing valid predecessor without its prefix is damaged evidence. */
function expectedPrefix(
  database: DatabaseSync,
  calculator: Calculator,
  id: ActivityId,
  source: LinkedSource,
  tier: number,
  value: ProviderQuantities,
): number[] {
  const predicate = calculator === 'local' ? LOCAL_ENTRY_PREDICATE : PROVIDER_ENTRY_PREDICATE
  const table = calculator === 'local' ? 'local_measurements' : 'provider_measurements'
  const prior = database
    .prepare(
      `SELECT activityId FROM ${table} WHERE ${predicate} AND priceActivityId=? AND tierOrdinal=? AND activityId<?` +
        ' ORDER BY activityId DESC LIMIT 1',
    )
    .get(source.originalPrice.activityId, tier, id)
  let totals = Array<number>(12).fill(0)
  if (prior !== undefined) {
    const previous = activityId(integer(prior.activityId))
    const parent = database
      .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
      .get(previous)
    if (parent?.kind !== `${calculator}-measurement` || parent.resultOfActivityId !== null)
      throw new Error('Valid predecessor lost its actual measurement identity')
    const prefix = database
      .prepare(
        `SELECT routeId,${prefixColumns.join(',')} FROM ${calculator}_prefixes WHERE entryActivityId=?`,
      )
      .get(previous)
    if (prefix === undefined || integer(prefix.routeId) !== source.routeId)
      throw new Error('Valid predecessor lost its complete original-group prefix')
    totals = prefixColumns.map((column) => integer(prefix[column]))
  }
  const offset = purposes.indexOf(source.purpose) * 4
  const incoming = [value.uncachedInput, value.cacheRead, value.cacheWrite, value.output]
  return totals.map((total, index) =>
    safeInteger(
      BigInt(total) + BigInt(index >= offset && index < offset + 4 ? incoming[index - offset]! : 0),
    ),
  )
}

/** A new valid entry and this prefix commit together; replay checks the same original predecessor
 * rather than comparing with a later group tail or inventing a replacement completion fact. */
function acceptPrefix(
  database: DatabaseSync,
  calculator: Calculator,
  id: ActivityId,
  source: LinkedSource,
  tier: number,
  value: ProviderQuantities,
): void {
  const totals = expectedPrefix(database, calculator, id, source, tier, value)
  database
    .prepare(
      `INSERT INTO ${calculator}_prefixes(entryActivityId,routeId,${prefixColumns.join(',')}) VALUES (` +
        `${Array(14).fill('?').join(',')})`,
    )
    .run(id, source.routeId, ...totals)
}

/** Pure replay proof. Incomplete facts have no prefix; complete facts must retain the original
 * twelve values even after newer entries/price changes have appended to other or the same group. */
function checkPrefix(
  database: DatabaseSync,
  calculator: Calculator,
  id: ActivityId,
  source: CallAccountingSource,
  tier: number | null,
  value: ProviderQuantities | null,
): void {
  const prefix = database
    .prepare(
      `SELECT routeId,${prefixColumns.join(',')} FROM ${calculator}_prefixes WHERE entryActivityId=?`,
    )
    .get(id)
  if (source.kind === 'unassociated' || tier === null || value === null) {
    if (prefix !== undefined) throw new Error('Incomplete call entry has a fabricated valid prefix')
    return
  }
  if (prefix === undefined || integer(prefix.routeId) !== source.routeId)
    throw new Error('Accepted complete call entry lost its original prefix')
  const expected = expectedPrefix(database, calculator, id, source, tier, value)
  if (prefixColumns.some((column, index) => integer(prefix[column]) !== expected[index]))
    throw new Error('Accepted call prefix contradicts its original predecessor and quantities')
}

/** The real new measurement accepts this calculator's obligation once. Validity, prefix,
 * incomplete decrement and pending deletion share the caller's transaction; no-pull is elsewhere. */
function settleCalculator(
  database: DatabaseSync,
  source: LinkedSource,
  calculator: Calculator,
  complete: boolean,
): void {
  if (complete) {
    const column = calculator === 'local' ? 'localIncompleteCalls' : 'providerIncompleteCalls'
    if (
      database
        .prepare(
          `UPDATE call_accounting_counts SET ${column}=${column}-1 WHERE routeId=? AND purpose=? AND ${column}>0`,
        )
        .run(source.routeId, source.purpose).changes !== 1n
    ) {
      throw new Error('Complete call entry lost its original incomplete responsibility')
    }
  }
  if (
    database
      .prepare('DELETE FROM pending_call_calculations WHERE callStartActivityId=? AND calculator=?')
      .run(source.startActivityId, calculator).changes !== 1n
  ) {
    throw new Error('New call entry lost its actual pending calculator responsibility')
  }
}

/** Pure real-fact completion check, not a retry phase. A pending row cannot survive its accepted entry. */
function checkNoPending(
  database: DatabaseSync,
  source: CallAccountingSource,
  calculator: Calculator,
): void {
  if (
    source.kind === 'linked' &&
    database
      .prepare(
        'SELECT 1 FROM pending_call_calculations WHERE callStartActivityId=? AND calculator=?',
      )
      .get(source.startActivityId, calculator) !== undefined
  ) {
    throw new Error('Accepted call entry retained an uncompleted calculator obligation')
  }
}

/** Pure classification from this actual call's original price and fixed cache evidence.
 * Both ordinary acceptance and retained-fact projection use this one calculation. */
function localClassification(
  database: DatabaseSync,
  source: LinkedSource,
  input: AcceptLocalCallEntry,
) {
  validateCallCacheInput(source.cacheInput, input.inputTokens)
  const cacheMiss = input.cacheRead === null ? null : input.inputTokens - input.cacheRead
  if (input.cacheRead !== source.cacheInput.sharedPrefixTokens || input.cacheWrite !== cacheMiss)
    throw new Error('Local cache reading differs from its fixed ideal-prefix evidence')
  const mathematicalTier = selectPriceTier(
    source.originalPrice,
    correctedTokens(input.inputTokens, source.originalPrice.tokenCorrection),
  ).tierOrdinal
  checkForegroundInput(database, source, input.inputTokens, mathematicalTier)
  const tier = source.pullObserved === true ? mathematicalTier : null
  const value: ProviderQuantities | null =
    tier === null ||
    input.cacheRead === null ||
    input.reasoningTokens === null ||
    input.visibleOutputTokens === null
      ? null
      : localBillQuantities(
          input.inputTokens,
          input.cacheRead,
          safeInteger(BigInt(input.reasoningTokens) + BigInt(input.visibleOutputTokens)),
          source.originalPrice.tokenCorrection,
        )
  return { tier, value }
}
/** Pure independent provider whole-input classification; R-02 never obtains an original price. */
function providerTier(
  source: CallAccountingSource,
  value: ProviderQuantities | null,
): number | null {
  return source.originalPrice === null || value === null
    ? null
    : selectPriceTier(
        source.originalPrice,
        safeInteger(
          BigInt(value.uncachedInput) + BigInt(value.cacheRead) + BigInt(value.cacheWrite),
        ),
      ).tierOrdinal
}

/** Apply only the derived consequences of an already installed real entry. The caller owns
 * the outer source transaction and invokes this once for a NEW fact; ordinary replay returns
 * before this point. No activity is allocated and no completion/quantity setter is accepted.
 * source is the same-transaction result of the sole readCallAccountingSource reader. */
export function projectCallEntry(
  database: DatabaseSync,
  id: ActivityId,
  source: CallAccountingSource,
): void {
  if (!database.isTransaction)
    throw new Error('Call entry projection requires its actual source transaction')
  const actual = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(id)
  if (
    actual === undefined ||
    actual.resultOfActivityId !== null ||
    id <= source.endActivityId ||
    (actual.kind !== 'local-measurement' && actual.kind !== 'provider-measurement')
  )
    throw new Error('Call entry projection lost its actual measurement identity')
  if (source.kind === 'linked' && source.pullObserved === false)
    throw new Error('Persisted call entry contradicts its proven no-pull end')
  const calculator: Calculator = actual.kind === 'local-measurement' ? 'local' : 'provider'
  let tier: number | null
  let value: ProviderQuantities | null
  if (calculator === 'local') {
    if (source.kind !== 'linked')
      throw new Error('Persisted local entry has no actual linked input')
    const row = database.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(id)
    if (
      row === undefined ||
      row.kind !== 'call' ||
      row.dependsOnActivityId !== BigInt(source.endActivityId) ||
      row.basisActivityId !== BigInt(source.basisActivityId) ||
      row.controlOverridesJson !== null ||
      row.foregroundHistoryMeasurementActivityId !== null ||
      row.baselineMeasurementActivityId !== null ||
      row.decisionTaskStartActivityId !== null ||
      row.priceActivityId !== BigInt(source.originalPrice.activityId)
    )
      throw new Error('Local entry projection lost its original call/basis/price source')
    const input = prepareLocalCallEntry({
      dependsOnActivityId: source.endActivityId,
      inputTokens: integer(row.inputTokens),
      reasoningTokens: nullableCount(row.reasoningTokens),
      visibleOutputTokens: nullableCount(row.visibleOutputTokens),
      cacheRead: nullableCount(row.cacheRead),
      cacheWrite: nullableCount(row.cacheWrite),
    })
    const classified = localClassification(database, source, input)
    tier = classified.tier
    value = classified.value
    if (nullableCount(row.tierOrdinal) !== tier)
      throw new Error('Local entry projection changed its original whole-input tier')
  } else {
    const row = database.prepare('SELECT * FROM provider_measurements WHERE activityId=?').get(id)
    if (
      row === undefined ||
      row.dependsOnActivityId !== BigInt(source.endActivityId) ||
      nullableCount(row.priceActivityId) !== (source.originalPrice?.activityId ?? null)
    )
      throw new Error('Provider entry projection lost its original end/price source')
    const counts = [row.uncachedInput, row.cacheRead, row.cacheWrite, row.output]
    if (counts.some((item) => item === null) && !counts.every((item) => item === null))
      throw new Error('Provider entry projection has partial absolute quantities')
    value =
      row.uncachedInput === null
        ? null
        : {
            uncachedInput: integer(row.uncachedInput),
            cacheRead: integer(row.cacheRead),
            cacheWrite: integer(row.cacheWrite),
            output: integer(row.output),
          }
    prepareProviderCallEntry({ dependsOnActivityId: source.endActivityId, quantities: value })
    tier = providerTier(source, value)
    if (nullableCount(row.tierOrdinal) !== tier)
      throw new Error('Provider entry projection changed its original whole-input tier')
  }
  const predicate = calculator === 'local' ? LOCAL_ENTRY_PREDICATE : PROVIDER_ENTRY_PREDICATE
  const complete =
    database
      .prepare(`SELECT 1 FROM ${calculator}_measurements WHERE activityId=? AND ${predicate}`)
      .get(id) !== undefined
  if (complete !== (source.kind === 'linked' && tier !== null && value !== null))
    throw new Error('Call entry projection contradicts its sole validity predicate')
  if (complete && source.kind === 'linked' && tier !== null && value !== null) {
    acceptPrefix(database, calculator, id, source, tier, value)
    if (calculator === 'local' && source.quality !== null)
      acceptLocalQuality(database, source.quality, tier, value)
  }
  if (source.kind === 'linked') settleCalculator(database, source, calculator, complete)
}

/** Unique kind=call/end plus exact immutable values prove replay. A partial accepted measurement
 * is final evidence too: it cannot be backfilled with later guessed components or another input. */
export function acceptLocalCallEntry(
  database: DatabaseSync,
  original: AcceptLocalCallEntry,
): EntryAcceptance {
  const input = prepareLocalCallEntry(original)
  return transaction(database, true, () => {
    const source = readCallAccountingSource(database, input.dependsOnActivityId)
    if (source.kind === 'unassociated')
      throw new DomainCommandRejected(
        'An unassociated settlement cannot prove an actual local input',
      )
    rejectNoPullEntry(source)
    const { tier, value } = localClassification(database, source, input)
    const prior = database
      .prepare(
        'SELECT measurement.*,activity.kind AS activityKind,activity.resultOfActivityId' +
          ` FROM local_measurements AS measurement
      LEFT JOIN activities AS activity ON activity.activityId=measurement.activityId WHERE measurement.kind='call'` +
          ' AND measurement.dependsOnActivityId=?',
      )
      .get(input.dependsOnActivityId)
    if (prior !== undefined) {
      if (
        prior.activityKind !== 'local-measurement' ||
        prior.resultOfActivityId !== null ||
        prior.controlOverridesJson !== null ||
        prior.foregroundHistoryMeasurementActivityId !== null ||
        prior.baselineMeasurementActivityId !== null ||
        prior.decisionTaskStartActivityId !== null ||
        integer(prior.basisActivityId) !== source.basisActivityId ||
        integer(prior.inputTokens) !== input.inputTokens ||
        nullableCount(prior.reasoningTokens) !== input.reasoningTokens ||
        nullableCount(prior.visibleOutputTokens) !== input.visibleOutputTokens ||
        nullableCount(prior.cacheRead) !== input.cacheRead ||
        nullableCount(prior.cacheWrite) !== input.cacheWrite ||
        nullableCount(prior.priceActivityId) !== source.originalPrice.activityId ||
        nullableCount(prior.tierOrdinal) !== tier
      )
        throw new Error('Conflicting or damaged accepted local call measurement')
      const id = activityId(integer(prior.activityId))
      checkPrefix(database, 'local', id, source, tier, value)
      checkNoPending(database, source, 'local')
      return { acceptance: { measurementActivityId: id }, changed: false }
    }
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'INSERT INTO ' +
          ('local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,reasoningTokens,' +
            'visibleOutputTokens,cacheRead,cacheWrite,priceActivityId,tierOrdinal)') +
          `
      VALUES (?,'call',?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.dependsOnActivityId,
        source.basisActivityId,
        input.inputTokens,
        input.reasoningTokens,
        input.visibleOutputTokens,
        input.cacheRead,
        input.cacheWrite,
        source.originalPrice.activityId,
        tier,
      )
    projectCallEntry(database, id, source)
    return { acceptance: { measurementActivityId: id }, changed: true }
  })
}

/** A real provider/end PK accepts exactly one independent observation. Complete actual usage
 * proves its own bill even if local send eligibility is unknown; R-02 never acquires an original price. */
export function acceptProviderCallEntry(
  database: DatabaseSync,
  original: AcceptProviderCallEntry,
): EntryAcceptance {
  const input = prepareProviderCallEntry(original)
  return transaction(database, true, () => installProviderCallEntry(database, input))
}

/** The provider measurement's unique end address proves replay in either owning transaction. */
export function installProviderCallEntry(
  database: DatabaseSync,
  input: AcceptProviderCallEntry,
  mode: 'accept' | 'verify-unassociated' = 'accept',
): EntryAcceptance {
  if (!database.isTransaction) throw new Error('Provider entry requires its source transaction')
  const source = readCallAccountingSource(database, input.dependsOnActivityId)
  rejectNoPullEntry(source)
  const value = input.quantities
  const price = source.originalPrice
  const tier = providerTier(source, value)
  const prior = database
    .prepare(
      'SELECT measurement.*,activity.kind AS activityKind,activity.resultOfActivityId' +
        ` FROM provider_measurements AS measurement
      LEFT JOIN activities AS activity ON activity.activityId=measurement.activityId` +
        ' WHERE measurement.dependsOnActivityId=?',
    )
    .get(input.dependsOnActivityId)
  if (mode === 'verify-unassociated' && (source.kind !== 'unassociated' || prior === undefined))
    throw new Error('Accepted unassociated settlement lost its original provider observation')
  if (prior !== undefined) {
    if (
      prior.activityKind !== 'provider-measurement' ||
      prior.resultOfActivityId !== null ||
      nullableCount(prior.priceActivityId) !== (price?.activityId ?? null) ||
      nullableCount(prior.tierOrdinal) !== tier ||
      nullableCount(prior.uncachedInput) !== (value?.uncachedInput ?? null) ||
      nullableCount(prior.cacheRead) !== (value?.cacheRead ?? null) ||
      nullableCount(prior.cacheWrite) !== (value?.cacheWrite ?? null) ||
      nullableCount(prior.output) !== (value?.output ?? null)
    )
      throw new Error('Conflicting or damaged accepted provider call measurement')
    const id = activityId(integer(prior.activityId))
    checkPrefix(database, 'provider', id, source, tier, value)
    checkNoPending(database, source, 'provider')
    return { acceptance: { measurementActivityId: id }, changed: false }
  }
  const id = activityId(
    integer(
      BigInt(
        database.prepare("INSERT INTO activities(kind) VALUES ('provider-measurement')").run()
          .lastInsertRowid,
      ),
    ),
  )
  database
    .prepare('INSERT INTO provider_measurements VALUES (?,?,?,?,?,?,?,?)')
    .run(
      id,
      input.dependsOnActivityId,
      price?.activityId ?? null,
      tier,
      value?.uncachedInput ?? null,
      value?.cacheRead ?? null,
      value?.cacheWrite ?? null,
      value?.output ?? null,
    )
  projectCallEntry(database, id, source)
  return { acceptance: { measurementActivityId: id }, changed: true }
}

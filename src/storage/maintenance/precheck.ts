import { hasSortedEnumerableKeys, isSafeInteger } from '../../validation.js'
import { acceptContextSource, validateContextReadings } from '../accounting/context-source.js'
import { readMeasurementCorrection } from '../accounting/quality-period.js'
import { retentionDue } from '../../economics/retention-lifetime.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { WaitingChanges } from '../accounting/waiting.js'
import {
  DomainCommandRejected,
  integer,
  signedInteger,
  safeInteger,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber } from '../primitives.js'
import type {
  AcceptPrecheck,
  BlockReading,
  PrecheckAcceptance,
} from '../accounting/context-types.js'
import type { PrecheckChange } from '../accounting/context-types.js'
import type { ActivityId, BlockRepresentation } from '../primitives.js'
import type { BlockSample, EconomicInterval } from '../accounting/economic-model.js'

type Row = Record<string, SQLOutputValue>
function count(value: unknown): void {
  if (!isSafeInteger(value, 0, 'allow'))
    throw new TypeError('Invalid absolute precheck token reading')
}
function exact(value: unknown, keys: string, subject: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !hasSortedEnumerableKeys(value, keys)
  )
    throw new TypeError('Invalid exact ' + subject + ' shape')
}

/** Pure exact input boundary. A precheck is a collection of actual readings, never a synthetic
 * task/call/snapshot identity; calculation and source material are fixed before worker IO. */
export function preparePrecheck(original: AcceptPrecheck): AcceptPrecheck {
  const input = JSON.parse(canonicalJson(original)) as AcceptPrecheck
  exact(input, 'blocks,context,history', 'precheck')
  validateContextReadings(input)
  if (!Array.isArray(input.blocks))
    throw new TypeError('Precheck requires an explicit block selection')
  const numbers = new Set<number>()
  for (const block of input.blocks) {
    exact(
      block,
      'blockNumber,hiddenContextTokens,minimalContextTokens,prefixContextTokens,' +
        'ratingActivityId,rawContextTokens,reducedContextTokens,sourceRepresentation',
      'block reading',
    )
    blockNumber(block.blockNumber)
    if (numbers.has(block.blockNumber)) throw new TypeError('Precheck repeats a block identity')
    numbers.add(block.blockNumber)
    if (!['raw', 'reduced', 'minimal', 'distilled', 'hidden'].includes(block.sourceRepresentation))
      throw new TypeError('Invalid fixed block source representation')
    for (const value of [
      block.rawContextTokens,
      block.hiddenContextTokens,
      block.prefixContextTokens,
    ])
      count(value)
    if (block.reducedContextTokens === null) {
      if (block.minimalContextTokens !== null || block.ratingActivityId !== null)
        throw new TypeError('Unprepared block reading has competing prepared sources')
    } else {
      count(block.reducedContextTokens)
      count(block.minimalContextTokens)
      activityId(block.ratingActivityId!)
    }
  }
  return input
}

/** Pure historical visible representation, proved by the last real receipt at the fixed basis. */
function representation(
  database: DatabaseSync,
  number: number,
  basis: number,
): BlockRepresentation {
  const row = database
    .prepare(
      'SELECT choice.targetRepresentation,raw.activityId,activity.kind FROM' +
        ' replacement_receipts AS receipt\n    LEFT JOIN raw_events AS raw ON' +
        ' raw.activityId=receipt.activityId LEFT JOIN activities AS activity ON' +
        ' activity.activityId=raw.activityId\n    LEFT JOIN decision_choices AS choice' +
        ' ON choice.decisionActivityId=receipt.decisionActivityId AND' +
        ' choice.blockNumber=receipt.blockNumber\n    WHERE receipt.blockNumber=? AND' +
        ' receipt.activityId<=? ORDER BY receipt.activityId DESC LIMIT 1',
    )
    .get(number, basis)
  if (row === undefined) return 'raw'
  if (row.kind !== 'raw-event')
    throw new Error('Historical representation has no actual raw receipt')
  if (
    row.targetRepresentation !== 'reduced' &&
    row.targetRepresentation !== 'minimal' &&
    row.targetRepresentation !== 'distilled' &&
    row.targetRepresentation !== 'hidden'
  )
    throw new Error('Historical receipt has no complete target choice')
  return row.targetRepresentation
}

/** One short-read proof for all targets. Closed ranges and intermediate user movements retain
 * breaks after they clear; sorted union ranges avoid rescanning every tool for every sample.
 * Only this transaction owns these derived sets, with no cross-operation protection cache. */
export function readProtectionBreakCheck(
  database: DatabaseSync,
  basis: number,
): (number: number) => boolean {
  const users = new Set<number>()
  const fields =
    'SELECT user.eventActivityId,raw.activityId AS rawActivityId,' +
    'source.blockNumber,actual.kind AS rawKind FROM user_inputs AS user' +
    '\n    LEFT JOIN raw_events AS raw ON raw.activityId=user.eventActivityId' +
    ' LEFT JOIN activities AS actual ON actual.activityId=raw.activityId LEFT JOIN' +
    ' block_sources AS source ON source.seq=raw.seq'
  const latest = database.prepare(fields + ' ORDER BY user.eventActivityId DESC LIMIT 1').get()
  const original = database
    .prepare(fields + ' WHERE user.eventActivityId<=? ORDER BY user.eventActivityId DESC LIMIT 1')
    .get(basis)
  for (const user of [
    latest,
    original,
    ...database
      .prepare(fields + ' WHERE user.eventActivityId>? ORDER BY user.eventActivityId')
      .all(basis),
  ]) {
    if (user === undefined) continue
    if (user.rawKind !== 'raw-event')
      throw new Error('Historical user protection lost its actual raw source')
    activityId(integer(user.rawActivityId))
    if (user.blockNumber !== null) users.add(blockNumber(integer(user.blockNumber)))
  }
  const ranges: { first: number; last: number }[] = []
  const toolFields =
    'SELECT call.*,raw.activityId AS rawActivityId,source.blockNumber' +
    ' AS originalBlock,actual.kind AS rawKind FROM tool_calls AS call' +
    '\n    LEFT JOIN raw_events AS raw ON raw.activityId=call.eventActivityId' +
    ' LEFT JOIN activities AS actual ON actual.activityId=raw.activityId LEFT JOIN' +
    ' block_sources AS source ON source.seq=raw.seq'
  const calls = database
    .prepare(
      toolFields +
        ' WHERE call.resultEventActivityId IS NULL UNION ALL ' +
        toolFields +
        ' WHERE call.resultEventActivityId>?',
    )
    .all(basis)
  for (const call of calls) {
    if (call.rawKind !== 'raw-event')
      throw new Error('Historical tool protection lost its actual raw source')
    activityId(integer(call.rawActivityId))
    if (call.resultEventActivityId !== null && call.firstProtectedBlock === null) continue
    const first =
      call.firstProtectedBlock === null
        ? blockNumber(integer(call.originalBlock))
        : blockNumber(integer(call.firstProtectedBlock))
    const last =
      call.resultEventActivityId === null
        ? Number.MAX_SAFE_INTEGER
        : blockNumber(integer(call.lastProtectedBlock))
    if (first > last) throw new Error('Actual tool protection endpoints are reversed')
    ranges.push({ first, last })
  }
  ranges.sort((left, right) => left.first - right.first || left.last - right.last)
  const merged: { first: number; last: number }[] = []
  for (const range of ranges) {
    const prior = merged.at(-1)
    if (prior !== undefined && range.first <= prior.last)
      prior.last = Math.max(prior.last, range.last)
    else merged.push({ ...range })
  }
  return (number) => {
    if (users.has(number)) return true
    let lower = 0
    let upper = merged.length
    while (lower < upper) {
      const middle = lower + Math.floor((upper - lower) / 2)
      if (merged[middle]!.first <= number) lower = middle + 1
      else upper = middle
    }
    return lower > 0 && merged[lower - 1]!.last >= number
  }
}

/** First volume is selected only by a genuine NEW sample's enclosing source transaction.
 * The recorded first sample pointer proves retention; later samples never replace it, and
 * a sample accepted after complete summary contributes no unprepared volume. This reducer
 * allocates no fact and deliberately does not test waiting/protection eligibility. */
export function projectFirstPreparationVolume(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('First preparation volume requires its actual sample transaction')
  const sample = database
    .prepare(
      'SELECT sample.blockNumber,sample.ratingActivityId,sample.rawContextTokens,' +
        'sample.reducedContextTokens,sample.minimalContextTokens,' +
        'sample.hiddenContextTokens,\n      actual.kind,context.kind AS contextKind,' +
        'contextParent.kind AS contextParentKind,block.sealActivityId,' +
        'block.summaryActivityId,block.volumeMeasurementActivityId\n    FROM' +
        ' block_measurements AS sample LEFT JOIN activities AS actual ON' +
        ' actual.activityId=sample.activityId\n    LEFT JOIN local_measurements' +
        ' AS context ON context.activityId=sample.contextMeasurementActivityId' +
        ' LEFT JOIN activities AS contextParent ON' +
        ' contextParent.activityId=context.activityId\n    LEFT JOIN blocks AS block ON' +
        ' block.number=sample.blockNumber WHERE sample.activityId=?',
    )
    .get(id)
  if (
    sample === undefined ||
    sample.kind !== 'block-measurement' ||
    sample.contextParentKind !== 'local-measurement' ||
    !['context', 'plan', 'after'].includes(String(sample.contextKind)) ||
    sample.sealActivityId === null
  )
    throw new Error('First preparation volume lost its actual sealed sample source')
  if (sample.summaryActivityId !== null || sample.volumeMeasurementActivityId !== null) return
  if (
    sample.ratingActivityId !== null ||
    sample.reducedContextTokens !== null ||
    sample.minimalContextTokens !== null
  )
    throw new Error('First preparation volume requires its original unprepared sample')
  const delta =
    BigInt(integer(sample.rawContextTokens)) - BigInt(integer(sample.hiddenContextTokens))
  const row = database
    .prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume LIMIT 1')
    .get()
  if (row === undefined || integer(row.pendingMeasurements) < 1)
    throw new Error('Missing first preparation-volume responsibility')
  database
    .prepare('UPDATE preparation_volume SET pendingTokens=?,pendingMeasurements=?')
    .run(
      safeInteger(BigInt(signedInteger(row.pendingTokens)) + delta),
      integer(row.pendingMeasurements) - 1,
    )
  database
    .prepare('UPDATE blocks SET volumeMeasurementActivityId=? WHERE number=?')
    .run(id, integer(sample.blockNumber))
}

/** The accepted expiry already owns its immutable rating/clock. Only its corresponding
 * current-rating pointer is projected here; no age test, history reading or activity is
 * repeated. The enclosing new-expiry transaction invokes this once before publication. */
export function projectBlockExpiry(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Expiry projection requires its actual source transaction')
  const expiry = database
    .prepare(
      'SELECT expiry.blockNumber,expiry.ratingActivityId,' +
        'expiry.foregroundHistoryMeasurementActivityId,actual.kind,' +
        'actual.resultOfActivityId,\n      rating.activityId AS ratingId,' +
        'ratingParent.kind AS ratingKind,clock.activityId AS historyId,clockParent.kind' +
        ' AS historyKind,block.currentRatingActivityId,block.expiryActivityId\n    FROM' +
        ' block_expiries AS expiry LEFT JOIN activities AS actual ON' +
        ' actual.activityId=expiry.activityId\n    LEFT JOIN block_ratings AS rating ON' +
        ' rating.activityId=expiry.ratingActivityId AND' +
        ' rating.blockNumber=expiry.blockNumber LEFT JOIN activities AS ratingParent ON' +
        ' ratingParent.activityId=rating.activityId\n    LEFT JOIN' +
        ' foreground_history_measurements AS clock ON' +
        ' clock.activityId=expiry.foregroundHistoryMeasurementActivityId LEFT JOIN' +
        ' activities AS clockParent ON clockParent.activityId=clock.activityId' +
        '\n    LEFT JOIN blocks AS block ON block.number=expiry.blockNumber WHERE' +
        ' expiry.activityId=?',
    )
    .get(id)
  if (
    expiry === undefined ||
    expiry.kind !== 'block-expiry' ||
    expiry.resultOfActivityId !== null ||
    expiry.ratingId === null ||
    expiry.historyKind !== 'foreground-history-measurement' ||
    !['summary-batch-end', 'decision', 'raw-event'].includes(String(expiry.ratingKind)) ||
    expiry.historyId === null ||
    expiry.currentRatingActivityId !== expiry.ratingActivityId ||
    integer(expiry.ratingActivityId) >= id ||
    integer(expiry.foregroundHistoryMeasurementActivityId) >= id
  )
    throw new Error('Expiry projection lost its actual rating/clock/current source')
  if (expiry.expiryActivityId !== null)
    throw new Error('Expiry projection was already applied to its current rating')
  database
    .prepare('UPDATE blocks SET expiryActivityId=? WHERE number=?')
    .run(id, integer(expiry.blockNumber))
}

/** Each expiry has its actual rating/history source and unique first-expiry key. No age delta
 * is clamped, and a later lower calibrated clock cannot revoke an already accepted expiry. */
function expire(
  database: DatabaseSync,
  history: ActivityId,
  tokens: number,
  basis: number,
  correction: number,
): void {
  const rows = database
    .prepare(
      'SELECT block.number,block.sealActivityId,block.currentRatingActivityId,' +
        'rating.retentionLevel,clock.tokens,activity.kind FROM blocks AS block' +
        '\n    LEFT JOIN block_ratings AS rating ON' +
        ' rating.activityId=block.currentRatingActivityId AND' +
        ' rating.blockNumber=block.number\n    LEFT JOIN activities AS activity ON' +
        ' activity.activityId=rating.activityId\n    LEFT JOIN' +
        ' foreground_history_measurements AS clock ON' +
        ' clock.activityId=rating.foregroundHistoryMeasurementActivityId\n    WHERE' +
        ' block.expiryActivityId IS NULL AND block.currentRatingActivityId IS NOT NULL' +
        ' ORDER BY block.number',
    )
    .all()
  for (const row of rows) {
    const level = integer(row.retentionLevel)
    const ratedAt = integer(row.tokens)
    if (level > 4) throw new Error('Current rating has an invalid lifetime')
    if (integer(row.sealActivityId) > basis) continue
    if (integer(row.currentRatingActivityId) > basis && row.kind !== 'summary-batch-end') continue
    if (!retentionDue(level, tokens - ratedAt, correction)) continue
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('block-expiry')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare('INSERT INTO block_expiries VALUES (?,?,?,?)')
      .run(id, integer(row.number), integer(row.currentRatingActivityId), history)
    projectBlockExpiry(database, id)
  }
}

/** A new sample is immutable. The original context/basis/rating determines its hypothesis;
 * it is never a late patch of an old partial sample or a substitute for current block state. */
function acceptSample(
  database: DatabaseSync,
  reading: BlockReading,
  contextId: ActivityId,
  basis: number,
  inputTokens: number,
): { sample: BlockSample; created: boolean } {
  validateSampleInputSource(database, reading, basis)
  const old = database
    .prepare(
      'SELECT sample.*,activity.kind AS activityKind FROM block_measurements' +
        ' AS sample LEFT JOIN activities AS activity ON' +
        ' activity.activityId=sample.activityId\n    WHERE sample.blockNumber=? AND' +
        ' sample.contextMeasurementActivityId=? AND sample.ratingActivityId IS ?' +
        ' ORDER BY sample.activityId LIMIT 2',
    )
    .all(reading.blockNumber, contextId, reading.ratingActivityId)
  if (old.length > 1) throw new Error('Duplicate original block hypothesis identity')
  const prior = old[0]
  const same =
    prior !== undefined &&
    integer(prior.rawContextTokens) === reading.rawContextTokens &&
    integer(prior.hiddenContextTokens) === reading.hiddenContextTokens &&
    integer(prior.prefixContextTokens) === reading.prefixContextTokens &&
    (prior.reducedContextTokens === null ? null : integer(prior.reducedContextTokens)) ===
      reading.reducedContextTokens &&
    (prior.minimalContextTokens === null ? null : integer(prior.minimalContextTokens)) ===
      reading.minimalContextTokens
  if (prior !== undefined && !same)
    throw new Error('Same original block hypothesis has conflicting complete readings')
  if (prior !== undefined && prior.activityKind !== 'block-measurement')
    throw new Error('Block sample reuse has a missing or invalid actual activity')
  const id =
    prior === undefined
      ? activityId(
          integer(
            BigInt(
              database.prepare("INSERT INTO activities(kind) VALUES ('block-measurement')").run()
                .lastInsertRowid,
            ),
          ),
        )
      : activityId(integer(prior.activityId))
  if (prior === undefined)
    database
      .prepare('INSERT INTO block_measurements VALUES (?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        reading.blockNumber,
        contextId,
        reading.ratingActivityId,
        reading.rawContextTokens,
        reading.reducedContextTokens,
        reading.minimalContextTokens,
        reading.hiddenContextTokens,
        reading.prefixContextTokens,
      )
  return {
    sample: {
      ...reading,
      ...(reading.sourceRepresentation === 'distilled'
        ? { distilledContextTokens: inputTokens }
        : {}),
      activityId: id,
      contextMeasurementActivityId: contextId,
      basisActivityId: activityBasis(basis),
    },
    created: prior === undefined,
  }
}

/** Pure original seal/representation/rating proof. No sample is allocated by this read. */
function validateSampleInputSource(
  database: DatabaseSync,
  reading: BlockReading,
  basis: number,
): void {
  const block = database
    .prepare(
      'SELECT block.*,activity.kind AS sealKind,history.activityId AS sealHistory' +
        ' FROM blocks AS block\n    LEFT JOIN activities AS activity ON' +
        ' activity.activityId=block.sealActivityId LEFT JOIN' +
        ' foreground_history_measurements AS history ON' +
        ' history.activityId=block.foregroundHistoryMeasurementActivityId\n    WHERE' +
        ' block.number=?',
    )
    .get(reading.blockNumber)
  if (block === undefined || block.sealActivityId === null || integer(block.sealActivityId) > basis)
    throw new DomainCommandRejected('Block sample has no complete seal in its original context')
  if (block.sealKind !== 'block-seal' || block.sealHistory === null)
    throw new Error('Block sample has a broken complete seal source')
  if (
    block.summaryActivityId !== null &&
    database
      .prepare('SELECT 1 FROM summary_results WHERE completionActivityId=? AND blockNumber=?')
      .get(integer(block.summaryActivityId), reading.blockNumber) === undefined
  )
    throw new Error('Block sample has a broken complete summary source')
  if (representation(database, reading.blockNumber, basis) !== reading.sourceRepresentation)
    throw new Error('Block sample replaced its original context representation')
  if (
    reading.ratingActivityId === null &&
    block.summaryActivityId !== null &&
    integer(block.summaryActivityId) <= basis
  )
    throw new Error('Unprepared block sample omitted a summary already known in its fixed input')
  if (reading.ratingActivityId !== null) {
    const rating = database
      .prepare(
        'SELECT rating.*,activity.kind FROM block_ratings AS rating JOIN activities' +
          ' AS activity ON activity.activityId=rating.activityId WHERE' +
          ' rating.activityId=? AND rating.blockNumber=?',
      )
      .get(reading.ratingActivityId, reading.blockNumber)
    if (rating === undefined) throw new Error('Block sample rating has no accepted source')
    if (reading.ratingActivityId > basis && rating.kind !== 'summary-batch-end')
      throw new Error('Block sample borrowed a later renewal or downgrade rating')
    const atInput = database
      .prepare(
        'SELECT activityId FROM block_ratings WHERE blockNumber=? AND activityId<=?' +
          ' ORDER BY activityId DESC LIMIT 1',
      )
      .get(reading.blockNumber, basis)
    if (atInput !== undefined && integer(atInput.activityId) !== reading.ratingActivityId)
      throw new Error('Block sample replaced the rating in its original input')
    if (
      atInput === undefined &&
      (rating.kind !== 'summary-batch-end' || reading.ratingActivityId <= basis)
    )
      throw new Error('Block sample has no legal initial rating hypothesis')
    if (block.summaryActivityId === null)
      throw new Error('Prepared block sample has no complete original summary')
    if (
      rating.kind === 'summary-batch-end' &&
      integer(block.summaryActivityId) !== reading.ratingActivityId
    )
      throw new Error('Initial block hypothesis has a different complete summary source')
  }
}

/** Real measurements, expiry, continuous membership, first signed volume and all current/group
 * projections commit together. Reused readings never acquire a previously absent interval or
 * volume choice later; only a fresh accepted sample may perform those state transitions. */
export function acceptPrecheck(
  database: DatabaseSync,
  original: AcceptPrecheck,
): { readonly acceptance: PrecheckAcceptance; readonly change: PrecheckChange | undefined } {
  const input = preparePrecheck(original)
  return transaction(database, true, () => {
    const previous = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    const accepted = acceptContextSource(database, input)
    const history = accepted.foregroundHistoryMeasurementActivityId
    const contextId = accepted.contextMeasurementActivityId
    const basis = input.context.basisActivityId
    if (previous === undefined) throw new Error('Enrolled precheck lost its actual predecessor')
    const before = integer(previous.activityId)
    expire(
      database,
      history,
      accepted.historyTokens,
      basis,
      readMeasurementCorrection(database, contextId),
    )
    const protectedDuring =
      input.blocks.length === 0 ? undefined : readProtectionBreakCheck(database, basis)
    const samples: BlockSample[] = []
    const intervals: EconomicInterval[] = []
    for (const reading of input.blocks) {
      const { sample, created } = acceptSample(
        database,
        reading,
        contextId,
        basis,
        input.context.inputTokens,
      )
      samples.push(sample)
      const block = database
        .prepare('SELECT * FROM blocks WHERE number=?')
        .get(reading.blockNumber)!
      if (created) projectFirstPreparationVolume(database, sample.activityId)
      const old = block.candidateMeasurementActivityId
      const currentRating =
        block.currentRatingActivityId === null
          ? null
          : activityId(integer(block.currentRatingActivityId))
      if (
        block.expiryActivityId !== null &&
        database
          .prepare(
            'SELECT activityId FROM block_expiries WHERE activityId=? AND blockNumber=? AND ratingActivityId=?',
          )
          .get(integer(block.expiryActivityId), reading.blockNumber, currentRating) === undefined
      )
        throw new Error('Current expiry has no matching actual rating source')
      const eligible =
        block.representation !== 'hidden' &&
        !protectedDuring!(reading.blockNumber) &&
        reading.reducedContextTokens !== null &&
        block.summaryActivityId !== null &&
        currentRating === reading.ratingActivityId &&
        block.expiryActivityId !== null
      // validateSampleInputSource proved the real historical rating/representation. A later
      // legitimate renewal/downgrade does not corrupt that reading; eligible=false keeps the
      // old result out of current membership while retaining its immutable measurement fact.
      if (eligible && old === null && created) {
        const changes = new WaitingChanges(database, sample.activityId)
        changes.install(reading.blockNumber, sample.activityId)
        changes.save()
        intervals.push({ sample, exitActivityId: null })
      } else if (old !== null && integer(old) === sample.activityId) {
        const interval = database
          .prepare('SELECT exitActivityId FROM economic_intervals WHERE measurementActivityId=?')
          .get(sample.activityId)
        if (interval === undefined || interval.exitActivityId !== null)
          throw new Error('Current block sample has no actual open interval')
        intervals.push({ sample, exitActivityId: null })
      }
    }
    const latest = database
      .prepare('SELECT activityId,kind FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()!
    const id = activityId(integer(latest.activityId))
    let change: PrecheckChange | undefined
    if (id > before) {
      if (
        latest.kind !== 'local-measurement' &&
        latest.kind !== 'foreground-history-measurement' &&
        latest.kind !== 'block-measurement' &&
        latest.kind !== 'block-expiry'
      )
        throw new Error('Precheck produced a nonmeasurement source identity')
      change = { kind: latest.kind, activityId: id }
    }
    return {
      acceptance: {
        contextMeasurementActivityId: contextId,
        foregroundHistoryMeasurementActivityId: history,
        samples,
        intervals,
      },
      change,
    }
  })
}

import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { readSummaryBatchTargets } from './summary-batches.js'
import { readCurrentBlockProtection } from './block-protection.js'
import { readImmutableBlockSources } from '../reads/block-current-sources.js'
import {
  pendingReplacementBlocks,
  plannedDowngrades,
  readDecisionContextSource,
  readDecisionTargetSource,
} from './decision-sources.js'
import {
  readAcceptedRawEnd,
  readBlockRatingSource,
  readCapturedBlock,
  readLatestBlockReceipt,
  readPreparationVolume,
  readSessionStatistics,
} from '../reads/reads.js'
import { readProtectionBreakCheck } from './precheck.js'
import { readCurrentQuality } from '../accounting/quality-period.js'
import { integer, safeInteger, signedInteger, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber } from '../primitives.js'
import type { ActivityId } from '../primitives.js'
import type { CapturedBlock } from './block-types.js'
import type { PrecheckTargets, ReadPrecheckTargets } from '../accounting/context-types.js'
import type { SessionStatistics, VolumeSummary } from '../accounting/economic-model.js'

/** Pure current preparation state restricted to the original seal boundary. Normally the
 * scalar summaries suffice. An old input subtracts only the newer seal suffix via the
 * unique seal index, never enumerating its original pending members or inventing samples. */
function readFixedPreparationState(database: DatabaseSync, basis: number) {
  const statistics = readSessionStatistics(database)
  const volume = readPreparationVolume(database)
  const later = database
    .prepare('SELECT number FROM blocks WHERE sealActivityId>? LIMIT 1')
    .get(basis)
  if (later === undefined) return { statistics, volume }
  const suffix = database
    .prepare(
      `SELECT COUNT(*) AS sealedBlocks,
    COUNT(block.summaryActivityId) AS summarizedBlocks,
    SUM(block.representation='reduced') AS reducedBlocks,
    SUM(block.representation='minimal') AS minimalBlocks,
    SUM(block.representation='distilled') AS distilledBlocks,
    SUM(block.representation='hidden') AS hiddenBlocks,
    SUM(block.summaryActivityId IS NULL AND block.volumeMeasurementActivityId IS NULL) AS missing,
    SUM(CASE WHEN block.summaryActivityId IS NULL AND block.volumeMeasurementActivityId IS NOT NULL
      THEN sample.rawContextTokens-sample.hiddenContextTokens ELSE 0 END) AS tokens
    FROM blocks AS block LEFT JOIN block_measurements AS sample
      ON sample.activityId=block.volumeMeasurementActivityId AND sample.blockNumber=block.number
    WHERE block.sealActivityId>?`,
    )
    .get(basis)!
  const subtract = (field: keyof SessionStatistics) =>
    safeInteger(BigInt(statistics[field]) - BigInt(integer(suffix[field])))
  const scoped: SessionStatistics = {
    ...statistics,
    sealedBlocks: subtract('sealedBlocks'),
    summarizedBlocks: subtract('summarizedBlocks'),
    reducedBlocks: subtract('reducedBlocks'),
    minimalBlocks: subtract('minimalBlocks'),
    distilledBlocks: subtract('distilledBlocks'),
    hiddenBlocks: subtract('hiddenBlocks'),
  }
  const pending: VolumeSummary = {
    pendingMeasurements: safeInteger(
      BigInt(volume.pendingMeasurements) - BigInt(integer(suffix.missing)),
    ),
    pendingTokens: safeInteger(BigInt(volume.pendingTokens) - BigInt(signedInteger(suffix.tokens))),
  }
  return { statistics: scoped, volume: pending }
}

/** Pure detached closed query. No callback, all-block mode or input material is accepted. */
export function preparePrecheckTargets(original: ReadPrecheckTargets): ReadPrecheckTargets {
  const input = JSON.parse(canonicalJson(original)) as ReadPrecheckTargets
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).sort().join(',') !==
      (input.purpose === 'batches' && input.afterSeal !== undefined
        ? 'afterSeal,contextMeasurementActivityId,purpose'
        : 'contextMeasurementActivityId,purpose') ||
    !['samples', 'economic', 'summary', 'batches'].includes(input.purpose)
  )
    throw new TypeError('Precheck targets require one exact domain selection')
  if (input.afterSeal !== undefined) activityId(input.afterSeal)
  activityId(input.contextMeasurementActivityId)
  return input
}

/** Pure read. The first raw sample also supplies volume. After summary, look only
 * among visible blocks without an active candidate sample. The complete-sample
 * index excludes previously measured blocks even after protection changes. */
function missingBlockSamples(database: DatabaseSync, basis: number) {
  return database
    .prepare(
      `
    SELECT number FROM blocks INDEXED BY blocks_missing_volume
    WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NULL
      AND volumeMeasurementActivityId IS NULL AND sealActivityId<=:basis
    UNION ALL
    SELECT number FROM (
      SELECT number FROM blocks INDEXED BY blocks_unexpired
      WHERE expiryActivityId IS NULL AND currentRatingActivityId IS NOT NULL
        AND currentRatingActivityId<=:basis AND summaryActivityId<=:basis
      UNION ALL
      SELECT number FROM blocks INDEXED BY blocks_missing_candidate
      WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NOT NULL
        AND expiryActivityId IS NOT NULL AND representation!='hidden'
        AND candidateMeasurementActivityId IS NULL AND currentRatingActivityId<=:basis
    ) AS prepared
    WHERE NOT EXISTS (
      SELECT 1 FROM block_measurements INDEXED BY block_measurements_complete
      WHERE blockNumber=prepared.number AND reducedContextTokens IS NOT NULL
        AND minimalContextTokens IS NOT NULL
    )
    ORDER BY number`,
    )
    .all({ ':basis': basis })
}

/** Pure one-view selection in a short reserved action. Context/history acceptance creates
 * actual expiry facts without moving original b_I/rawEnd. Later facts may proceed during
 * Native calculation; current dependencies are qualified again at actual result acceptance.
 * Sample selection is independent of summary reservations and economic eligibility. */
export function readPrecheckTargets(
  database: DatabaseSync,
  original: ReadPrecheckTargets,
): PrecheckTargets {
  const input = preparePrecheckTargets(original)
  return transaction(database, false, () => {
    const fixed = readDecisionContextSource(database, input.contextMeasurementActivityId)
    const acceptedRawEnd = readAcceptedRawEnd(database)
    if (acceptedRawEnd < fixed.rawEnd)
      throw new Error('Precheck lost its accepted original intake prefix')
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined) throw new Error('Accepted precheck lost its real reading position')
    const base = {
      basisActivityId: activityBasis(integer(tail.activityId)),
      context: fixed.context,
      quality: readCurrentQuality(database),
      rawEnd: fixed.rawEnd,
      ...(input.purpose === 'samples'
        ? readFixedPreparationState(database, fixed.basis)
        : { statistics: readSessionStatistics(database), volume: readPreparationVolume(database) }),
    }
    if (input.purpose === 'batches')
      return {
        ...base,
        purpose: 'batches',
        ...readSummaryBatchTargets(
          database,
          fixed.context,
          base.statistics.summarizedBlocks === 0,
          input.afterSeal,
        ),
      }
    if (input.purpose === 'summary')
      return { ...base, purpose: 'summary', ...readSummaryTargetSelection(database, fixed) }
    const rows = input.purpose === 'samples' ? missingBlockSamples(database, fixed.basis) : []
    if (input.purpose === 'samples' && rows.length === 0)
      return { ...base, purpose: 'samples', blocks: [] }
    const protection = readCurrentBlockProtection(database)
    const capture = (number: number) => capturePrecheckBlock(database, number, fixed, protection)
    if (input.purpose === 'samples') {
      const blocks = rows.map((row) => capture(integer(row.number)))
      return { ...base, purpose: 'samples', blocks }
    }
    // Tools protect a suffix, plus one actual latest-user block. Bounds avoid loading a
    // protected missing suffix merely to discard it in JS; first samples deliberately include it.
    const tool = protection.firstToolProtectedBlockNumber ?? Number.MAX_SAFE_INTEGER
    const user = protection.latestUserBlockNumber ?? 0
    // A force continuation waits OUTSIDE Ordered for BG completion, then reserves a new
    // action with the same m_I. Follow-up raw is not new I; actual protection breaks are.
    // No-wait queries avoid scanning that historical suffix when no later raw exists.
    const broken =
      acceptedRawEnd === fixed.rawEnd
        ? (number: number) => protection.has(number)
        : readProtectionBreakCheck(database, fixed.basis)
    const pending = pendingReplacementBlocks(database)
    const missing = readMissingEconomicTargets(
      database,
      fixed,
      protection,
      broken,
      tool,
      user,
      pending,
    )
    const candidates = readContinuousEconomicTargets(database, fixed, protection, broken, pending)
    return {
      ...base,
      purpose: 'economic',
      retryAfterEconomicRefusal: hasEconomicRefusal(database, fixed.basis),
      missing,
      candidates: plannedDowngrades(database, fixed.basis, candidates),
    }
  })
}

/** Pure read at b_I. Only completed automatic decisions with a shrinking plan and no
 * permanent authorization count. A renewal or an interrupted application cannot reset
 * the hurdle. The completion and decision primary keys bound the scan to this cycle. */
function hasEconomicRefusal(database: DatabaseSync, basis: number): boolean {
  return (
    database
      .prepare(
        `SELECT 1 FROM decisions d
    JOIN decision_tasks t ON t.endActivityId=d.activityId
    JOIN local_measurements original ON original.activityId=t.contextMeasurementActivityId
    JOIN local_measurements plan ON plan.activityId=d.netMeasurementActivityId
    WHERE d.activityId>COALESCE((SELECT MAX(activityId) FROM compression_completions WHERE activityId<=?),0)
      AND d.activityId<=? AND t.force=0 AND original.inputTokens>plan.inputTokens
      AND NOT EXISTS (SELECT 1 FROM quality_measurement_references WHERE firstExhaustionMeasurementActivityId<=d.activityId)
      AND NOT EXISTS (SELECT 1 FROM authorized_applications WHERE decisionActivityId=d.activityId)
    LIMIT 1`,
      )
      .get(basis, basis) !== undefined
  )
}

/** Pure original summary selection; only opening an actual batch enumerates this set. */
function readSummaryTargetSelection(
  database: DatabaseSync,
  fixed: ReturnType<typeof readDecisionContextSource>,
) {
  let sourceEnd: ActivityId | null = null
  const numbers = database
    .prepare(
      'SELECT number FROM blocks INDEXED BY blocks_missing_summary WHERE' +
        ' sealActivityId IS NOT NULL AND summaryActivityId IS NULL AND' +
        ' sealActivityId<=? ORDER BY number',
    )
    .all(fixed.basis)
    .map((row) => {
      const number = blockNumber(integer(row.number))
      const source = readImmutableBlockSources(database, number)
      if (
        source === undefined ||
        source.sealActivityId === null ||
        integer(source.sealActivityId) > fixed.basis
      )
        throw new Error('Summary selection lost its original fixed seal')
      sourceEnd = activityId(integer(source.sealActivityId))
      return number
    })
  return { sourceEndActivityId: sourceEnd, blockNumbers: numbers }
}

/** Pure one-block capture at the original I, sharing this operation's protection proof. */
function capturePrecheckBlock(
  database: DatabaseSync,
  number: number,
  fixed: ReturnType<typeof readDecisionContextSource>,
  protection: ReturnType<typeof readCurrentBlockProtection>,
): CapturedBlock {
  const selected = readCapturedBlock(database, number, fixed.rawEnd, protection)
  if (selected.block.sealActivityId === null || selected.block.sealActivityId > fixed.basis)
    throw new Error('Precheck selected a seal outside its original I')
  return selected
}

/** Pure missing-hypothesis selection; late initial summary is the sole permitted supplement. */
function readMissingEconomicTargets(
  database: DatabaseSync,
  fixed: ReturnType<typeof readDecisionContextSource>,
  protection: ReturnType<typeof readCurrentBlockProtection>,
  broken: (number: number) => boolean,
  tool: number,
  user: number,
  pending: ReadonlySet<number>,
) {
  return database
    .prepare(
      'SELECT number FROM blocks INDEXED BY blocks_missing_candidate WHERE' +
        ' sealActivityId IS NOT NULL AND summaryActivityId IS NOT NULL AND' +
        " expiryActivityId IS NOT NULL\n      AND representation!='hidden' AND" +
        ' candidateMeasurementActivityId IS NULL AND (summaryActivityId<=? OR' +
        " (representation='raw' AND currentRatingActivityId=summaryActivityId)) AND" +
        ' sealActivityId<=? AND number<? AND number!=? ORDER BY number',
    )
    .all(fixed.basis, fixed.basis, tool, user)
    .flatMap((row) => {
      const number = blockNumber(integer(row.number))
      if (pending.has(number) || broken(number)) return []
      const selected = capturePrecheckBlock(database, number, fixed, protection)
      const block = selected.block
      const rating = block.rating
      const receipt = readLatestBlockReceipt(database, number, Number.MAX_SAFE_INTEGER)
      if (receipt !== null && receipt.source.activityId > fixed.basis) return []
      if (rating !== null && rating.activityId > fixed.basis) {
        if (
          block.representation !== 'raw' ||
          block.summary === null ||
          rating.activityId !== block.summary.completionActivityId ||
          selected.sources.receipt !== null
        )
          return []
        const original = readImmutableBlockSources(database, number)
        if (
          original?.summaryKind !== 'summary-batch-end' ||
          original.summaryActivityId !== BigInt(rating.activityId)
        )
          throw new Error('Late initial hypothesis lost its actual complete summary')
        readBlockRatingSource(database, number, rating.activityId)
      }
      return [selected]
    })
}

/** Pure current interval/source proof; real historical protection breaks cannot be reopened. */
function readContinuousEconomicTargets(
  database: DatabaseSync,
  fixed: ReturnType<typeof readDecisionContextSource>,
  protection: ReturnType<typeof readCurrentBlockProtection>,
  broken: (number: number) => boolean,
  pending: ReadonlySet<number>,
) {
  return database
    .prepare(
      'SELECT block.number,block.candidateMeasurementActivityId,' +
        'sample.contextMeasurementActivityId,context.basisActivityId,actual.kind' +
        ' AS sampleKind,parent.kind AS contextKind FROM blocks AS block INDEXED BY' +
        ' blocks_candidates\n      LEFT JOIN block_measurements AS sample ON' +
        ' sample.activityId=block.candidateMeasurementActivityId AND' +
        ' sample.blockNumber=block.number\n      LEFT JOIN activities AS actual ON' +
        ' actual.activityId=sample.activityId LEFT JOIN local_measurements AS context' +
        ' ON context.activityId=sample.contextMeasurementActivityId\n      LEFT JOIN' +
        ' activities AS parent ON parent.activityId=context.activityId WHERE' +
        ' block.candidateMeasurementActivityId IS NOT NULL ORDER BY block.number',
    )
    .all()
    .flatMap((row) => {
      const number = blockNumber(integer(row.number))
      const sample = activityId(integer(row.candidateMeasurementActivityId))
      if (
        row.contextMeasurementActivityId === null ||
        row.basisActivityId === null ||
        row.sampleKind !== 'block-measurement' ||
        row.contextKind !== 'local-measurement'
      )
        throw new Error('Current candidate lost its actual context source')
      if (pending.has(number) || integer(row.basisActivityId) > fixed.basis) return []
      if (broken(number))
        throw new Error('Current interval crossed a real protection break in the original input')
      const source = readDecisionTargetSource(
        database,
        { blockNumber: number, measurementActivityId: sample },
        fixed.basis,
        protection,
      )
      return [
        {
          block: capturePrecheckBlock(database, number, fixed, protection),
          interval: source.interval,
        },
      ]
    })
}

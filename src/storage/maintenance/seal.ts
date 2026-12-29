import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { prepareEvent } from '../core/source-events.js'
import {
  DomainCommandRejected,
  integer,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../primitives.js'
import type { ActivityId, BlockNumber } from '../primitives.js'
import type { BlockSeal, SealBlock } from './block-types.js'
import type { HistoryReading } from '../core/source-types.js'

/** Pure complete seal ingress. Checkpoint and the normal length/precheck/tool hard gates belong
 * to the actual producer; a boolean, copied tag text or an invented end is not a replacement. */
export function prepareSeal(original: SealBlock): SealBlock {
  const input = JSON.parse(canonicalJson(original)) as SealBlock
  blockNumber(input.blockNumber)
  validateHistory(input.history)
  const end = prepareEvent(input.endEvent)
  if (end.tag?.kind !== 'shutter-block-end' || end.tag.number !== input.blockNumber)
    throw new TypeError('Seal requires its actual matching end tag event')
  return input
}
/** Pure history reading boundary. Tokens are absolute, offset is signed and no missing value is zero. */
export function validateHistory(value: HistoryReading): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    !Number.isSafeInteger(value.tokens) ||
    value.tokens < 0 ||
    !Number.isSafeInteger(value.anchorOffset)
  )
    throw new TypeError('Invalid complete history reading')
  rawSeq(value.anchorStartSeq)
  rawCut(value.conversionBoundarySeq)
  if (value.anchorStartSeq > value.conversionBoundarySeq)
    throw new TypeError('History anchor exceeds its stable conversion boundary')
}

/** The actual raw FK and complete reading prove reuse. A changed calibration is another real
 * history measurement; this helper participates only in its enclosing source transaction. */
export function acceptHistory(
  database: DatabaseSync,
  dependsOn: ActivityId,
  reading: HistoryReading,
): ActivityId {
  if (!database.isTransaction)
    throw new Error('History acceptance requires its actual source transaction')
  validateHistory(reading)
  const raw = database.prepare('SELECT seq FROM raw_events WHERE activityId=?').get(dependsOn)
  if (raw === undefined || reading.conversionBoundarySeq > integer(raw.seq) + 1)
    throw new DomainCommandRejected('History reading has no valid real raw source boundary')
  const existing = database
    .prepare(
      'SELECT * FROM foreground_history_measurements WHERE dependsOnActivityId=? ORDER BY activityId DESC',
    )
    .all(dependsOn)
    .find(
      (row) =>
        integer(row.tokens) === reading.tokens &&
        integer(row.anchorStartSeq) === reading.anchorStartSeq &&
        integer(row.conversionBoundarySeq) === reading.conversionBoundarySeq &&
        signedInteger(row.anchorOffset) === reading.anchorOffset,
    )
  if (existing !== undefined) return activityId(integer(existing.activityId))
  const id = activityId(
    integer(
      BigInt(
        database
          .prepare("INSERT INTO activities(kind) VALUES ('foreground-history-measurement')")
          .run().lastInsertRowid,
      ),
    ),
  )
  database
    .prepare('INSERT INTO foreground_history_measurements VALUES (?,?,?,?,?,?)')
    .run(
      id,
      dependsOn,
      reading.tokens,
      reading.anchorStartSeq,
      reading.conversionBoundarySeq,
      reading.anchorOffset,
    )
  return id
}

/** The real new seal/history/end sources are already installed in the enclosing transaction.
 * This one invocation performs their one-fill and derived tool/volume/statistic changes;
 * sealBlock replay returns its actual prior completion before invoking this reducer. No
 * activity/history is allocated here, and a retained end alone never authorizes a seal. */
export function projectBlockSeal(
  database: DatabaseSync,
  source: {
    readonly blockNumber: BlockNumber
    readonly sealActivityId: ActivityId
    readonly foregroundHistoryMeasurementActivityId: ActivityId
  },
): void {
  if (!database.isTransaction)
    throw new Error('Seal projection requires its actual source transaction')
  const parent = database
    .prepare(
      `SELECT block.sealActivityId,block.endTagSeq,seal.kind,seal.resultOfActivityId,history.dependsOnActivityId,
      actual.kind AS historyKind,raw.seq AS rawEnd,raw.activityId AS rawId,rawParent.kind AS rawKind
    FROM blocks AS block LEFT JOIN activities AS seal ON seal.activityId=?
    LEFT JOIN foreground_history_measurements AS history ON history.activityId=? ` +
        `LEFT JOIN activities AS actual ON actual.activityId=history.activityId
    LEFT JOIN raw_events AS raw ON raw.activityId=history.dependsOnActivityId ` +
        `LEFT JOIN activities AS rawParent ON rawParent.activityId=raw.activityId
    WHERE block.number=?`,
    )
    .get(source.sealActivityId, source.foregroundHistoryMeasurementActivityId, source.blockNumber)
  if (
    parent === undefined ||
    parent.kind !== 'block-seal' ||
    parent.resultOfActivityId !== null ||
    parent.historyKind !== 'foreground-history-measurement' ||
    parent.rawKind !== 'raw-event' ||
    parent.rawEnd !== parent.endTagSeq ||
    integer(parent.rawId) >= source.foregroundHistoryMeasurementActivityId ||
    source.foregroundHistoryMeasurementActivityId >= source.sealActivityId
  )
    throw new Error('Seal projection lost its actual seal/history/end sources')
  if (parent.sealActivityId !== null)
    throw new Error('Seal projection was already applied to its completed block')
  database
    .prepare(
      'UPDATE blocks SET sealActivityId=?,foregroundHistoryMeasurementActivityId=? WHERE number=?',
    )
    .run(source.sealActivityId, source.foregroundHistoryMeasurementActivityId, source.blockNumber)
  const open = database
    .prepare(
      'SELECT call.eventActivityId,call.toolCallId,call.firstProtectedBlock,call.lastProtectedBlock FROM tool_calls AS call' +
        `
    JOIN raw_events AS raw ON raw.activityId=call.eventActivityId WHERE call.resultEventActivityId IS NULL` +
        ' AND raw.seq<=? ORDER BY call.eventActivityId,call.toolCallId',
    )
    .all(integer(parent.endTagSeq))
  for (const call of open) {
    if (call.lastProtectedBlock !== null && integer(call.lastProtectedBlock) >= source.blockNumber)
      throw new Error('Open tool seal range overtook its genuine source order')
    database
      .prepare(
        'UPDATE tool_calls SET firstProtectedBlock=?,lastProtectedBlock=? WHERE eventActivityId=? AND toolCallId=?',
      )
      .run(
        call.firstProtectedBlock === null ? source.blockNumber : integer(call.firstProtectedBlock),
        source.blockNumber,
        integer(call.eventActivityId),
        text(call.toolCallId),
      )
  }
  if (
    database.prepare('UPDATE session_statistics SET sealedBlocks=sealedBlocks+1').run().changes !==
    1n
  )
    throw new Error('Seal has no accepted session statistics')
  if (
    database
      .prepare('UPDATE preparation_volume SET pendingMeasurements=pendingMeasurements+1')
      .run().changes !== 1n
  )
    throw new Error('Seal has no accepted preparation volume')
}

/** Matching checkpointed raw end plus the blocks one-fill prove seal completion. History,
 * open-tool historical range, sealed count and first volume-missing count share this commit.
 * Four-tier measurements are deliberately not a prerequisite or a synthesized completion. */
export function sealBlock(
  database: DatabaseSync,
  original: SealBlock,
): { readonly acceptance: BlockSeal; readonly changed: boolean } {
  const input = prepareSeal(original)
  const event = prepareEvent(input.endEvent)
  return transaction(database, true, () => {
    const block = database.prepare('SELECT * FROM blocks WHERE number=?').get(input.blockNumber)
    const raw = database.prepare('SELECT * FROM raw_events WHERE seq=?').get(event.seq)
    if (
      block === undefined ||
      raw === undefined ||
      text(raw.eventHash) !== event.eventHash ||
      text(raw.eventType) !== event.eventType ||
      block.endTagSeq === null ||
      integer(block.endTagSeq) !== event.seq ||
      block.hash !== event.tag!.hash
    )
      throw new DomainCommandRejected('Seal has no accepted actual matching block end')
    if (block.sealActivityId !== null) {
      const id = activityId(integer(block.foregroundHistoryMeasurementActivityId))
      const history = database
        .prepare('SELECT * FROM foreground_history_measurements WHERE activityId=?')
        .get(id)
      if (history === undefined) throw new Error('Sealed block has no accepted original history')
      if (
        integer(history.dependsOnActivityId) !== integer(raw.activityId) ||
        integer(history.tokens) !== input.history.tokens ||
        integer(history.anchorStartSeq) !== input.history.anchorStartSeq ||
        integer(history.conversionBoundarySeq) !== input.history.conversionBoundarySeq ||
        signedInteger(history.anchorOffset) !== input.history.anchorOffset
      )
        throw new DomainCommandRejected('Conflicting complete block seal history')
      return {
        acceptance: {
          blockNumber: input.blockNumber,
          sealActivityId: activityId(integer(block.sealActivityId)),
          foregroundHistoryMeasurementActivityId: id,
        },
        changed: false,
      }
    }
    if (input.blockNumber > 1) {
      const prior = database
        .prepare('SELECT sealActivityId FROM blocks WHERE number=?')
        .get(input.blockNumber - 1)
      if (prior === undefined || prior.sealActivityId === null)
        throw new DomainCommandRejected('Seal cannot overtake its actual predecessor block')
    }
    const history = acceptHistory(database, activityId(integer(raw.activityId)), input.history)
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('block-seal')").run()
            .lastInsertRowid,
        ),
      ),
    )
    projectBlockSeal(database, {
      blockNumber: input.blockNumber,
      sealActivityId: id,
      foregroundHistoryMeasurementActivityId: history,
    })
    return {
      acceptance: {
        blockNumber: input.blockNumber,
        sealActivityId: id,
        foregroundHistoryMeasurementActivityId: history,
      },
      changed: true,
    }
  })
}

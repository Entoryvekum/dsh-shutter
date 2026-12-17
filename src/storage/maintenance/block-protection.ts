import type { DatabaseSync } from 'node:sqlite'
import { integer, text } from '../core/sql-domain.js'
import { activityId, blockNumber } from '../primitives.js'
import type { CurrentBlockProtection } from './block-types.js'

export interface CurrentBlockProtectionReader {
  /** Same-view SQL bounds; the existing source read remains their only interpreter. */
  readonly latestUserBlockNumber: ReturnType<typeof blockNumber> | null
  readonly firstToolProtectedBlockNumber: ReturnType<typeof blockNumber> | null
  has(number: number): boolean
  read(number: number): CurrentBlockProtection
}

/** Pure per-operation source read in the caller's consistent transaction. The same current
 * protection meaning serves metadata and task admission; no persistent/cross-operation cache.
 * Admission needs only O(log O) existence, while metadata pays for actual returned tool IDs. */
export function readCurrentBlockProtection(database: DatabaseSync): CurrentBlockProtectionReader {
  if (!database.isTransaction) throw new Error('Current protection requires its source transaction')
  const user = database
    .prepare(
      'SELECT user.eventActivityId,raw.activityId AS rawActivityId,source.blockNumber,actual.kind AS rawKind' +
        ` FROM user_inputs AS user
    LEFT JOIN raw_events AS raw ON raw.activityId=user.eventActivityId ` +
        `LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    LEFT JOIN block_sources AS source ON source.seq=raw.seq ORDER BY user.eventActivityId DESC LIMIT 1`,
    )
    .get()
  const open = database
    .prepare(
      'SELECT call.toolCallId,call.firstProtectedBlock,raw.activityId AS rawActivityId,source.blockNumber AS originalBlock,' +
        `actual.kind AS rawKind FROM tool_calls AS call
    LEFT JOIN raw_events AS raw ON raw.activityId=call.eventActivityId ` +
        `LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    LEFT JOIN block_sources AS source ON source.seq=raw.seq WHERE call.resultEventActivityId IS NULL` +
        ' ORDER BY call.eventActivityId,call.toolCallId',
    )
    .all()
  if (
    user !== undefined &&
    (user.rawKind !== 'raw-event' || integer(user.rawActivityId) !== integer(user.eventActivityId))
  )
    throw new Error('Current user protection lost its actual raw source')
  const userId = user === undefined ? null : activityId(integer(user.eventActivityId))
  const userBlock =
    user === undefined || user.blockNumber === null ? null : blockNumber(integer(user.blockNumber))
  const tools = open
    .map((call) => {
      if (call.rawKind !== 'raw-event')
        throw new Error('Open tool protection lost its actual raw source')
      activityId(integer(call.rawActivityId))
      const first =
        call.firstProtectedBlock === null ? call.originalBlock : call.firstProtectedBlock
      if (first === null) throw new Error('Open tool call has no original managed block source')
      return { id: text(call.toolCallId), first: blockNumber(integer(first)) }
    })
    .sort(
      (left, right) =>
        left.first - right.first || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    )
  const limit = (number: number) => {
    let lower = 0
    let upper = tools.length
    while (lower < upper) {
      const middle = lower + Math.floor((upper - lower) / 2)
      if (tools[middle]!.first <= number) lower = middle + 1
      else upper = middle
    }
    return lower
  }
  return {
    latestUserBlockNumber: userBlock,
    firstToolProtectedBlockNumber: tools[0]?.first ?? null,
    has: (number) => userBlock === number || limit(number) > 0,
    read: (number) => {
      const ids: string[] = []
      const end = limit(number)
      for (let index = 0; index < end; index++) ids.push(tools[index]!.id)
      return {
        latestUserInputActivityId: userBlock === number ? userId : null,
        openToolCallIds: ids,
      }
    },
  }
}

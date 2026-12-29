import type { DatabaseSync } from 'node:sqlite'
import { readApplicationAfterReference } from './application-sources.js'
import {
  adoptQualityMeasurement,
  readCurrentQualityBaseline,
} from '../accounting/quality-period.js'
import type { ActivityId } from '../primitives.js'

/** Only the new last-receipt completion owner invokes this inside its source transaction.
 * That receipt/completion is the replay proof; no standalone reset command/phase exists.
 * Old groups end here, while old calls' original registration still prevents their late
 * provider entries from decrementing the new period. Permanent exhaustion facts stay intact. */
export function adoptAfterQualityBaseline(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('After quality adoption requires its source transaction')
  const source = readApplicationAfterReference(database, id)
  const current = readCurrentQualityBaseline(database)
  if (current === null || current.activityId !== id)
    throw new Error('New after does not own the current actual quality baseline')
  if (
    database
      .prepare('SELECT 1 FROM pending_applications WHERE decisionActivityId=? LIMIT 1')
      .get(source.decisionActivityId) !== undefined
  )
    throw new Error('Final after cannot reset an incomplete application batch')
  // The outer writer inserts after+completion and removes the last pending pair before this
  // one reset. Replay checks the actual receipt first and never invokes this mutation again.
  database.exec('DELETE FROM quality_usage_totals')
  adoptQualityMeasurement(database, id)
}

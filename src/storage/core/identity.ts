import type { DatabaseSync } from 'node:sqlite'
import { SESSION_READS } from './schema.js'
import { integer, nullableText, text, transaction } from './sql-domain.js'
import { activityId } from '../primitives.js'
import type { SessionIdentity } from './store-types.js'

/** Pure short resource identity read. Enrollment may legitimately be absent; this read
 * does not certify a complete target, DSH alignment, initialization or publication. */
export function readIdentity(database: DatabaseSync): SessionIdentity {
  return transaction(database, false, () => {
    const metadata = database.prepare(SESSION_READS.identity).all()
    if (metadata.length !== 1) throw new Error('Missing foundation resource identity')
    const row = metadata[0]!
    const enrollment = database.prepare(SESSION_READS.enrollment).get()
    return {
      sessionId: text(row.sessionId),
      meterSignature: text(row.meterSignature),
      parentSessionId: nullableText(row.parentSessionId),
      enrollmentActivityId:
        enrollment === undefined ? null : activityId(integer(enrollment.activityId)),
    }
  })
}

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'

/** A rejected transition leaves accepted facts valid. It never masks corrupted persisted evidence. */
export class DomainCommandRejected extends Error {
  override name = 'DomainCommandRejected'
}

/** Synchronous source acceptance or short consistent read. Its owner never waits for tokenizer,
 * network, checkpoint, another queue action or caller cancellation while this transaction is open. */
export function transaction<T>(database: DatabaseSync, write: boolean, work: () => T): T {
  database.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const value = work()
    database.exec('COMMIT')
    return value
  } catch (cause: unknown) {
    try {
      database.exec('ROLLBACK')
    } catch (rollback: unknown) {
      throw new AggregateError([cause, rollback], 'Transaction rollback failed', { cause })
    }
    throw cause
  }
}

/** Pure native-boundary decoding. All worker statements use readBigInts; no lossy number fallback. */
export function integer(value: SQLOutputValue | undefined): number {
  const result = signedInteger(value)
  if (result < 0) throw new Error('Invalid persisted nonnegative integer')
  return result
}
export function signedInteger(value: SQLOutputValue | undefined): number {
  if (
    typeof value !== 'bigint' ||
    value < -BigInt(Number.MAX_SAFE_INTEGER) ||
    value > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new Error('Invalid persisted integer')
  return Number(value)
}
export function text(value: SQLOutputValue | undefined): string {
  if (typeof value !== 'string') throw new Error('Invalid persisted text')
  return value
}
export function nullableText(value: SQLOutputValue | undefined): string | null {
  return value === null ? null : text(value)
}
export function amount(value: SQLOutputValue | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error('Invalid persisted amount')
  return value
}

/** Pure exact arithmetic at the JS/SQLite boundary. Signed deltas are never clipped here. */
export function safeInteger(value: bigint): number {
  if (value < -BigInt(Number.MAX_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Domain integer overflow')
  return Number(value)
}

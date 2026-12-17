import { lstatSync } from 'node:fs'

/** Read-only role observation. Regular journals remain SQLite's authority; this neither
 * parses hotness nor follows/removes alien entries. Paths are fixed by the held guard. */
export function assertSqliteCompanions(path: string): void {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    let entry
    try {
      entry = lstatSync(path + suffix)
    } catch (cause: unknown) {
      if (cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT')
        continue
      throw cause
    }
    if (suffix === '-journal') {
      if (!entry.isFile()) throw new Error('Rollback journal must be absent or a regular file')
      continue
    }
    throw new Error('Session role has an unsupported WAL/SHM companion')
  }
}

/** Pure exact native result classification, established by real crashed journal tests.
 * BUSY/LOCKED/other READONLY/IO failures never become an inferred recovery condition. */
export function needsSqliteRollback(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    'code' in cause &&
    cause.code === 'ERR_SQLITE_ERROR' &&
    'errcode' in cause &&
    cause.errcode === 776
  )
}

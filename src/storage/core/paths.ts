import { mkdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { SessionPaths } from './store-types.js'
import type { StorageRoot } from '../primitives.js'

/** Pure identity check: no Unicode normalization, replacement of invalid surrogates, or hash shortening. */
export function encodeSessionId(sessionId: string): string {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || !sessionId.isWellFormed()) {
    throw new TypeError('Session identity must be a nonempty Unicode scalar string')
  }
  return Buffer.from(sessionId, 'utf8').toString('hex')
}

function rootInput(path: string): string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    !isAbsolute(path) ||
    !path.isWellFormed() ||
    path.includes('\0')
  ) {
    throw new TypeError('Storage root must be an absolute Unicode scalar path without NUL')
  }
  return path
}

/** Pure filesystem probe. Missing roots stay missing; all other IO and shape errors propagate. */
export async function readStorageRoot(path: string): Promise<StorageRoot | undefined> {
  let canonical: string
  try {
    canonical = await realpath(rootInput(path))
  } catch (cause: unknown) {
    if (cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT')
      return undefined
    throw cause
  }
  if (!(await stat(canonical)).isDirectory()) throw new TypeError('Storage root is not a directory')
  return canonical as StorageRoot
}

/** Explicit materialization only; mkdir is idempotent and no session, lock or target is created here. */
export async function materializeStorageRoot(path: string): Promise<StorageRoot> {
  await mkdir(rootInput(path), { recursive: true })
  const root = await readStorageRoot(path)
  if (root === undefined) throw new Error('Materialized storage root disappeared')
  return root
}

/** Pure role mapping. Callers must obtain canonicalRoot from one of the realpath boundary functions. */
export function sessionPaths(canonicalRoot: StorageRoot, sessionId: string): SessionPaths {
  const encodedSessionId = encodeSessionId(sessionId)
  const stem = 's' + encodedSessionId
  return Object.freeze({
    canonicalRoot,
    sessionId,
    encodedSessionId,
    databasePath: join(canonicalRoot, stem + '.sqlite'),
    recoveryPath: join(canonicalRoot, stem + '-recovery.sqlite'),
    guardPath: join(canonicalRoot, stem + '.create.lock'),
  })
}

import { createHash } from 'node:crypto'
import { TargetGuardBusyError, TargetGuardReleaseError } from './target-guard-errors.js'

const WAIT_OBJECT_0 = 0
const WAIT_ABANDONED = 0x80
const WAIT_TIMEOUT = 258
const WAIT_FAILED = 0xffffffff
// Stable locator across module versions; incompatible contracts fail instead of opening a second registry.
const REGISTRY = Symbol.for('dsh-shutter.target-guard.windows-mutex')
type Handle = number | bigint
interface KernelApi {
  createMutex: (security: null, initialOwner: number, name: string) => Handle
  wait: (handle: Handle, milliseconds: number) => number
  release: (handle: Handle) => number
  close: (handle: Handle) => number
  error: () => number
}
let loading: Promise<KernelApi> | undefined

/** Same-thread synchronous FFI only: mutex ownership must never move to a libuv worker. */
function kernel(): Promise<KernelApi> {
  loading ??= import('koffi').then(({ default: koffi }) => {
    const library = koffi.load('kernel32.dll')
    return {
      createMutex: library.func('__stdcall', 'CreateMutexW', 'intptr', ['void*', 'int', 'str16']),
      wait: library.func('__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint']),
      release: library.func('__stdcall', 'ReleaseMutex', 'int', ['intptr']),
      close: library.func('__stdcall', 'CloseHandle', 'int', ['intptr']),
      error: library.func('__stdcall', 'GetLastError', 'uint', []),
    }
  })
  return loading
}

/** Transient same-realm ownership only; the mutex still arbitrates across threads and processes. */
function registry(): Map<string, object> {
  const global = globalThis as typeof globalThis & { [REGISTRY]?: unknown }
  if (global[REGISTRY] === undefined)
    Object.defineProperty(global, REGISTRY, {
      value: Object.freeze({ contract: 'windows-mutex-claims', claims: new Map<string, object>() }),
    })
  const value = global[REGISTRY]
  if (
    value === null ||
    typeof value !== 'object' ||
    !('contract' in value) ||
    value.contract !== 'windows-mutex-claims' ||
    !('claims' in value) ||
    !(value.claims instanceof Map)
  )
    throw new Error('Incompatible Windows target guard registry')
  return value.claims as Map<string, object>
}

function failure(syscall: string, code: number): Error {
  return Object.assign(new Error(`${syscall} failed with Windows error ${code}`), {
    syscall,
    win32Code: code,
  })
}

/**
 * Acquires one named kernel mutex with a zero wait. The returned closure must run on this same
 * JS thread. WAIT_ABANDONED grants kernel ownership only, never proof of healthy SQL or files.
 * The registry prevents Windows' same-thread recursive acquisition, including after module reload.
 * No persisted state, TTL, or completion fact is created here.
 */
export async function tryAcquireWindowsMutex(path: string): Promise<() => void> {
  // Global, not the per-logon-session Local namespace: one physical root must have one arbiter.
  // Global mutexes do not require the creation privilege specific to global file mappings/symlinks.
  const name =
    'Global\\dsh-shutter-target-guard-' +
    createHash('sha256').update(path.toLowerCase()).digest('hex')
  const active = registry()
  const token = Object.freeze({})
  if (active.has(name)) throw new TargetGuardBusyError(path)
  active.set(name, token)
  let api: KernelApi
  try {
    api = await kernel()
  } catch (cause: unknown) {
    active.delete(name)
    throw cause
  }
  const handle = api.createMutex(null, 0, name)
  if (handle === 0 || handle === 0n) {
    active.delete(name)
    throw failure('CreateMutexW', api.error())
  }
  const wait = api.wait(handle, 0)
  if (wait !== WAIT_OBJECT_0 && wait !== WAIT_ABANDONED) {
    const cause =
      wait === WAIT_TIMEOUT
        ? new TargetGuardBusyError(path)
        : wait === WAIT_FAILED
          ? failure('WaitForSingleObject', api.error())
          : new Error(`Unexpected mutex wait result ${wait}`)
    // Closing our unsuccessful handle is real cleanup; on failure retain the registry responsibility.
    if (api.close(handle) === 0)
      throw new TargetGuardReleaseError([cause, failure('CloseHandle', api.error())], [handle, api])
    active.delete(name)
    throw cause
  }
  return () => {
    if (active.get(name) !== token) throw new Error('Windows target guard lost its ownership token')
    const errors: unknown[] = []
    if (api.release(handle) === 0) errors.push(failure('ReleaseMutex', api.error()))
    if (api.close(handle) === 0) errors.push(failure('CloseHandle', api.error()))
    // A failed release/close cannot prove resource exit. Keep the local claim and propagate, never retry.
    if (errors.length !== 0) throw new TargetGuardReleaseError(errors, [handle, api])
    active.delete(name)
  }
}

import process from 'node:process'
import { isNativeError, isProxy } from 'node:util/types'
import { sessionPaths } from './paths.js'
import type { SessionPaths } from './store-types.js'
import type { StorageRoot } from '../primitives.js'

const LOCATOR = Symbol.for('dsh-shutter.storage-fault-retention')
const CONTRACT = Symbol.for('dsh-shutter.storage-fault-retention.contract.5')
const SOURCES = [
  'binding-drain',
  'owner-finalization',
  'guard-acquisition',
  'guard-release',
  'file-operation',
] as const
export type StorageFaultSource = (typeof SOURCES)[number]
export type StorageFaultOutcome = 'unproven' | 'rejected'

/** Exact transient resource responsibility; none of these identities are persistence facts. */
export interface TargetStorageFault {
  readonly identity: object
  readonly paths: SessionPaths
  readonly source: StorageFaultSource
  readonly outcome: StorageFaultOutcome
  readonly resources: readonly unknown[]
  readonly errors: readonly unknown[]
}
export interface SessionReadFault {
  readonly identity: object
  readonly source: 'session-read'
  readonly outcome: 'unproven'
  readonly sessionId: string
  readonly agent: object
  readonly persistenceIdentity: symbol
  readonly resources: readonly unknown[]
  readonly errors: readonly unknown[]
}
export type StorageFault = TargetStorageFault | SessionReadFault
export interface StorageFaultFilter {
  readonly canonicalRoot?: StorageRoot
  readonly sessionId?: string
  readonly source?: StorageFaultSource | 'session-read'
  readonly agent?: object
  readonly persistenceIdentity?: symbol
}
/** Detached, capability-free diagnostics. Unknown thrown objects are not reflected into a public DTO. */
export interface StorageFaultError {
  readonly kind: 'error' | 'value' | 'opaque' | 'circular'
  readonly name?: string
  readonly message?: string
  readonly code?: string | number
  readonly value?: string
  readonly cause?: StorageFaultError
  readonly errors?: readonly StorageFaultError[]
}
export interface TargetStorageFaultDiagnostic {
  readonly paths: SessionPaths
  readonly source: StorageFaultSource
  readonly outcome: StorageFaultOutcome
  readonly errors: readonly StorageFaultError[]
}
export interface SessionReadFaultDiagnostic {
  readonly sessionId: string
  readonly source: 'session-read'
  readonly outcome: 'unproven'
  readonly errors: readonly StorageFaultError[]
}
export type StorageFaultDiagnostic = TargetStorageFaultDiagnostic | SessionReadFaultDiagnostic
export interface StorageFaultRetention {
  readonly contract: symbol
  retain(fault: StorageFault): void
  read(
    filter: StorageFaultFilter & { readonly canonicalRoot: StorageRoot },
  ): readonly TargetStorageFaultDiagnostic[]
  read(filter?: StorageFaultFilter): readonly StorageFaultDiagnostic[]
}

function reference(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}
function sameMembers(left: readonly unknown[], right: readonly unknown[]): boolean {
  return (
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  )
}
function checked(fault: StorageFault): StorageFault {
  if (
    !reference(fault.identity) ||
    (fault.outcome !== 'unproven' && fault.outcome !== 'rejected') ||
    !Array.isArray(fault.resources) ||
    !fault.resources.some(reference) ||
    !Array.isArray(fault.errors)
  ) {
    throw new TypeError('Invalid storage fault responsibility')
  }
  const common = {
    identity: fault.identity,
    outcome: fault.outcome,
    resources: Object.freeze([...fault.resources]),
    errors: Object.freeze([...fault.errors]),
  }
  if (fault.source === 'session-read') {
    if (
      fault.outcome !== 'unproven' ||
      typeof fault.sessionId !== 'string' ||
      fault.sessionId.length === 0 ||
      !fault.sessionId.isWellFormed() ||
      !reference(fault.agent) ||
      typeof fault.persistenceIdentity !== 'symbol' ||
      Object.hasOwn(fault, 'paths')
    )
      throw new TypeError('Invalid unproven Session read responsibility')
    return Object.freeze({
      ...common,
      outcome: 'unproven',
      source: fault.source,
      sessionId: fault.sessionId,
      agent: fault.agent,
      persistenceIdentity: fault.persistenceIdentity,
    })
  }
  if (!SOURCES.includes(fault.source)) throw new TypeError('Invalid storage fault responsibility')
  const paths = sessionPaths(fault.paths.canonicalRoot, fault.paths.sessionId)
  for (const key of Object.keys(paths) as (keyof SessionPaths)[]) {
    if (fault.paths[key] !== paths[key])
      throw new TypeError('Inconsistent storage fault target paths')
  }
  return Object.freeze({ ...common, paths, source: fault.source })
}

function sameTarget(left: StorageFault, right: StorageFault): boolean {
  if (left.source === 'session-read')
    return (
      right.source === 'session-read' &&
      left.sessionId === right.sessionId &&
      left.agent === right.agent &&
      left.persistenceIdentity === right.persistenceIdentity
    )
  return (
    right.source !== 'session-read' &&
    left.paths.canonicalRoot === right.paths.canonicalRoot &&
    left.paths.sessionId === right.paths.sessionId
  )
}

/** Pure diagnostic conversion. It never exposes original Error objects or executes their accessors. */
function describe(value: unknown, ancestors = new Set<object>()): StorageFaultError {
  if (!reference(value)) return Object.freeze({ kind: 'value', value: String(value) })
  if (ancestors.has(value)) return Object.freeze({ kind: 'circular' })
  if (isProxy(value) || !isNativeError(value)) return Object.freeze({ kind: 'opaque' })
  ancestors.add(value)
  try {
    const data = (key: string): unknown => {
      const field = Object.getOwnPropertyDescriptor(value, key)
      return field !== undefined && 'value' in field ? field.value : undefined
    }
    const prototype = Object.getPrototypeOf(value) as object | null
    const prototypeName =
      prototype === null || isProxy(prototype)
        ? undefined
        : Object.getOwnPropertyDescriptor(prototype, 'name')
    const name =
      data('name') ??
      (prototypeName !== undefined && 'value' in prototypeName ? prototypeName.value : undefined)
    const message = data('message')
    const code = data('code')
    const errors = data('errors')
    const cause = Object.getOwnPropertyDescriptor(value, 'cause')
    const nested =
      Array.isArray(errors) && !isProxy(errors)
        ? Array.from({ length: errors.length }, (_, index) => {
            const field = Object.getOwnPropertyDescriptor(errors, String(index))
            return field !== undefined && 'value' in field
              ? describe(field.value, ancestors)
              : Object.freeze({ kind: 'opaque' as const })
          })
        : undefined
    return Object.freeze({
      kind: 'error',
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof message === 'string' ? { message } : {}),
      ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
      ...(cause !== undefined && 'value' in cause
        ? { cause: describe(cause.value, ancestors) }
        : {}),
      ...(nested === undefined ? {} : { errors: Object.freeze(nested) }),
    })
  } finally {
    ancestors.delete(value)
  }
}

function createRetention(): StorageFaultRetention {
  const retained = new Map<
    object,
    { readonly fault: StorageFault; readonly diagnostic: StorageFaultDiagnostic }
  >()
  function read(
    filter: StorageFaultFilter & { readonly canonicalRoot: StorageRoot },
  ): readonly TargetStorageFaultDiagnostic[]
  function read(filter?: StorageFaultFilter): readonly StorageFaultDiagnostic[]
  function read(filter: StorageFaultFilter = {}): readonly StorageFaultDiagnostic[] {
    return Object.freeze(
      [...retained.values()]
        .filter(
          ({ fault }) =>
            (filter.canonicalRoot === undefined ||
              (fault.source !== 'session-read' &&
                fault.paths.canonicalRoot === filter.canonicalRoot)) &&
            (filter.sessionId === undefined ||
              (fault.source === 'session-read' ? fault.sessionId : fault.paths.sessionId) ===
                filter.sessionId) &&
            (filter.source === undefined || fault.source === filter.source) &&
            (filter.agent === undefined ||
              (fault.source === 'session-read' && fault.agent === filter.agent)) &&
            (filter.persistenceIdentity === undefined ||
              (fault.source === 'session-read' &&
                fault.persistenceIdentity === filter.persistenceIdentity)),
        )
        .map((entry) => entry.diagnostic),
    )
  }
  return Object.freeze({
    contract: CONTRACT,
    /** Same actual identity and result are idempotent; conflicting ownership is an internal invariant failure. */
    retain(input: StorageFault): void {
      const fault = checked(input)
      const previous = retained.get(fault.identity)?.fault
      if (previous !== undefined) {
        if (
          previous.source !== fault.source ||
          previous.outcome !== fault.outcome ||
          !sameTarget(previous, fault) ||
          !sameMembers(previous.resources, fault.resources) ||
          !sameMembers(previous.errors, fault.errors)
        ) {
          throw new Error('Conflicting storage fault responsibility')
        }
        return
      }
      // This process-rooted reference is the ownership handoff, not a completion or permission to release.
      const errors = Object.freeze(fault.errors.map((error) => describe(error)))
      const diagnostic: StorageFaultDiagnostic =
        fault.source === 'session-read'
          ? Object.freeze({
              sessionId: fault.sessionId,
              source: fault.source,
              outcome: fault.outcome,
              errors,
            })
          : Object.freeze({
              paths: fault.paths,
              source: fault.source,
              outcome: fault.outcome,
              errors,
            })
      // Keep original references for responsibility/idempotence, and the first immutable diagnostic separately.
      retained.set(fault.identity, Object.freeze({ fault, diagnostic }))
    },
    /** Pure reads grow with retained faults, never ordinary event/call history; no resource capability escapes. */
    read,
  })
}

/**
 * Establish/validate the one host-realm process anchor before protected IO. No fiber, listener, timer,
 * worker or extra handle owns it; application-root disposal cannot clear it or introduce keepalive.
 */
export function getStorageFaultRetention(): StorageFaultRetention {
  const target = process as unknown as Record<symbol, unknown>
  const descriptor = Object.getOwnPropertyDescriptor(target, LOCATOR)
  if (descriptor === undefined) {
    const retention = createRetention()
    Object.defineProperty(target, LOCATOR, {
      value: retention,
      writable: false,
      configurable: false,
      enumerable: false,
    })
    return retention
  }
  const value: unknown = 'value' in descriptor ? descriptor.value : undefined
  if (
    !reference(value) ||
    isProxy(value) ||
    !Object.isFrozen(value) ||
    descriptor.writable !== false ||
    descriptor.configurable !== false
  ) {
    throw new Error('Storage fault retention contract mismatch')
  }
  const fields = Object.getOwnPropertyDescriptors(value)
  if (
    Reflect.ownKeys(value).length !== 3 ||
    fields.contract?.value !== CONTRACT ||
    typeof fields.retain?.value !== 'function' ||
    typeof fields.read?.value !== 'function'
  ) {
    throw new Error('Storage fault retention contract mismatch')
  }
  return value as StorageFaultRetention
}

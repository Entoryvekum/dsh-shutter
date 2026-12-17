export interface WireError {
  readonly name: string
  readonly message: string
  readonly stack?: string
  readonly code?: string | number
  readonly cause?: WireError
  readonly errors?: readonly WireError[]
  readonly errcode?: number
  readonly errstr?: string
}

/** Thread-boundary diagnostics only; no business fact, error detail, or cleanup stage is persisted. */
export function wireError(cause: unknown, seen = new Set<object>()): WireError {
  if (!(cause instanceof Error)) return { name: 'Error', message: String(cause) }
  if (seen.has(cause)) return { name: 'Error', message: 'Cyclic error cause' }
  seen.add(cause)
  const code =
    'code' in cause && (typeof cause.code === 'string' || typeof cause.code === 'number')
      ? cause.code
      : undefined
  const errcode =
    'errcode' in cause && typeof cause.errcode === 'number' ? cause.errcode : undefined
  const errstr = 'errstr' in cause && typeof cause.errstr === 'string' ? cause.errstr : undefined
  return {
    name: cause.name,
    message: cause.message,
    ...(cause.stack === undefined ? {} : { stack: cause.stack }),
    ...(code === undefined ? {} : { code }),
    ...(errcode === undefined ? {} : { errcode }),
    ...(errstr === undefined ? {} : { errstr }),
    ...(cause.cause === undefined ? {} : { cause: wireError(cause.cause, seen) }),
    ...(cause instanceof AggregateError
      ? { errors: cause.errors.map((error) => wireError(error, seen)) }
      : {}),
  }
}

/** Pure detached diagnostic reconstruction; it never changes fact or release state. */
export function errorFromWire(wire: WireError): Error {
  const options = wire.cause === undefined ? undefined : { cause: errorFromWire(wire.cause) }
  const error =
    wire.errors === undefined
      ? new Error(wire.message, options)
      : new AggregateError(wire.errors.map(errorFromWire), wire.message, options)
  error.name = wire.name
  if (wire.stack !== undefined) error.stack = wire.stack
  if (wire.code !== undefined)
    Object.defineProperty(error, 'code', { value: wire.code, enumerable: true })
  if (wire.errcode !== undefined)
    Object.defineProperty(error, 'errcode', { value: wire.errcode, enumerable: true })
  if (wire.errstr !== undefined)
    Object.defineProperty(error, 'errstr', { value: wire.errstr, enumerable: true })
  return error
}

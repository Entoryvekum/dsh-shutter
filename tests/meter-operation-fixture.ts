import type { MeterOperation } from '../src/measurement/types.js'

/** Test-only association with mandatory real responsibility, never an optional waiter fallback. */
function operation<T>(result: Promise<T>, actual: Promise<void>): MeterOperation<T> {
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(result, 'actual', { value: actual, enumerable: true }) as MeterOperation<T>
}

/** A substituted pure computation issues no native input. Its own computation must still finish. */
export function computedMeterOperation<T>(value: T | Promise<T>): MeterOperation<T> {
  const result = Promise.resolve(value)
  return operation(result, result.then(() => undefined, () => undefined))
}

/** Change only an observed number/result; preserve the real native operation's independent lifetime. */
export function mapMeterResult<T, U>(native: MeterOperation<T>, transform: (value: T) => U): MeterOperation<U> {
  return operation(native.then(transform), native.actual)
}

/** A controlled test gate before native issuance also owns the eventual operation's actual exit. */
export function deferMeterOperation<T>(gate: Promise<void>, issue: () => MeterOperation<T>): MeterOperation<T> {
  const actual = Promise.withResolvers<void>()
  const result = gate.then(() => {
    let native: MeterOperation<T>
    try { native = issue() } catch (cause) {
      actual.resolve() // A throwing issue callback supplied no native operation.
      throw cause
    }
    void native.actual.then(actual.resolve, actual.reject)
    return native
  }, cause => {
    actual.resolve() // The gate failed before issue was invoked.
    throw cause
  })
  return operation(result, actual.promise)
}

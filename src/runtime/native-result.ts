import type { MeterOperation } from '../measurement/types.js'

/** Join this issued Native result and actual exit; neither rejection replaces the other. */
export async function nativeResult<T>(operation: MeterOperation<T>): Promise<T> {
  const [result, actual] = await Promise.allSettled([operation, operation.actual])
  const errors = new Set<unknown>()
  if (result.status === 'rejected') errors.add(result.reason)
  if (actual.status === 'rejected') errors.add(actual.reason)
  if (errors.size === 1) throw [...errors][0]
  if (errors.size !== 0) {
    throw new AggregateError([...errors], 'Runtime Native result and actual exit failed')
  }
  if (result.status !== 'fulfilled') throw new Error('Runtime Native result is missing')
  return result.value
}

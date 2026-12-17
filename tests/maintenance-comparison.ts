import { vi } from 'vitest'
import type { ContextMeter } from '../src/measurement/context-meter.js'

// Forward every real inspection once. Only hold delivery of the specified
// completed result, leaving the meter and the SQL queue free for other work.
export function pauseComparison(
  meter: ContextMeter,
  timing: 'still preparing' | 'plan measured' | 'cache compared' | 'cancel before adoption',
) {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const inspect = meter.inspect
  let plan = false,
    held = false
  const spy = vi.spyOn(meter, 'inspect').mockImplementation(function (this: ContextMeter, ...args) {
    const operation = Reflect.apply(inspect, this, args)
    if (held || timing === 'still preparing') return operation
    const rewrite = args[0].comparisons.some((c) => c.id === 'rewrite')
    if (rewrite) plan = true
    const cache = plan && args[0].comparisons.some((c) => c.id.startsWith('compare:'))
    if (timing === 'plan measured' ? !rewrite : !cache) return operation
    held = true
    return Object.assign(
      operation.then(async (value) => {
        await operation.actual
        entered.resolve()
        await release.promise
        return value
      }),
      { actual: operation.actual },
    )
  })
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    close() {
      release.resolve()
      spy.mockRestore()
    },
  }
}

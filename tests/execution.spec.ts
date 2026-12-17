import { describe, expect, it } from 'vitest'
import { ForegroundLane, waitForExecution } from '../src/runtime/execution.js'
import { setImmediate } from 'node:timers/promises'
describe('foreground execution ownership', () => {
  it('does not release issued work when its waiter cancels', async () => {
    const lane = new ForegroundLane(), first = await lane.acquireForeground(new AbortController().signal)
    const controller = new AbortController(), waiting = lane.acquireForeground(controller.signal)
    const rejection = expect(waiting).rejects.toBe('cancelled'); controller.abort('cancelled'); await rejection
    let acquired = false
    const next = lane.acquireForeground(new AbortController().signal).then(release => { acquired = true; return release })
    await setImmediate(); expect(acquired).toBe(false)
    first(); (await next)(); expect(() => first()).toThrow('ownership')
  })
  it.each(['resolve', 'reject'] as const)('continues observing a late %s after immediate caller cancellation', async outcome => {
    const operation = Promise.withResolvers<void>(), controller = new AbortController()
    const waiting = waitForExecution(operation.promise, controller.signal)
    const rejection = expect(waiting).rejects.toBe('stop'); controller.abort('stop'); await rejection
    if (outcome === 'resolve') operation.resolve(); else operation.reject(new Error('late failure'))
    await setImmediate()
  })
})

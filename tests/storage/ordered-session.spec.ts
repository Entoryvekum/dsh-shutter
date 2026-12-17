import { describe, expect, it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'

describe('ordered session acceptance', () => {
  it('captures the source before awaiting and reads exactly the reserved predecessor state', async () => {
    const queue = new OrderedSession(), gate = Promise.withResolvers<void>()
    let source = 'original', state = 0
    const first = queue.reserve(() => ({ source }), async fixed => { await gate.promise; state = 1; return fixed.source })
    source = 'later'
    const capture = queue.captureCurrent(() => state)
    const later = queue.reserve(() => undefined, () => { state = 2 })
    gate.resolve()
    expect(await first).toBe('original')
    expect(await capture).toBe(1)
    await later
    expect(state).toBe(2)
    expect(await queue.close()).toEqual([])
  })

  it('cancels only a waiter while retaining actual IO and its late error until drain', async () => {
    const queue = new OrderedSession(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    const failure = new Error('actual IO failed')
    let exited = false
    const actual = queue.reserve(() => 'fixed', async () => {
      started.resolve()
      try { await finish.promise; throw failure } finally { exited = true }
    })
    const caller = new AbortController(), waiting = waitForExecution(actual, caller.signal)
    await started.promise
    caller.abort(new Error('caller stopped waiting'))
    await expect(waiting).rejects.toThrow('caller stopped waiting')
    const closing = queue.close()
    expect(queue.close()).toBe(closing)
    let closed = false; void closing.then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(exited).toBe(false)
    expect(() => queue.reserve(() => undefined, () => undefined)).toThrow('closing')
    finish.resolve()
    expect(await closing).toEqual([failure])
    expect(exited).toBe(true)
  })

  it('rejects self-dependent reads and close immediately, including after an await', async () => {
    const queue = new OrderedSession()
    expect(() => queue.reserve(() => queue.captureCurrent(() => 1), () => undefined)).toThrow('later action')
    await queue.reserve(() => undefined, async () => {
      await Promise.resolve()
      expect(() => queue.captureCurrent(() => 1)).toThrow('later action')
      expect(() => queue.close()).toThrow('own queue')
    })
    expect(await queue.close()).toEqual([])
  })

  it('propagates a failed action and still drains already accepted independent work', async () => {
    const queue = new OrderedSession(), failure = new Error('rejected transaction')
    const first = queue.reserve(() => undefined, () => { throw failure })
    const second = queue.captureCurrent(() => 'unchanged committed state')
    await expect(first).rejects.toBe(failure)
    expect(await second).toBe('unchanged committed state')
    expect(await queue.close()).toEqual([])
  })

  it('checks active self-dependency without sealing admission or looking at closing state', async () => {
    const queue=new OrderedSession()
    expect(()=>queue.reserve(()=>{queue.assertOutsideExecution();return 1},()=>2)).toThrow('own queue')
    expect(()=>queue.assertOutsideExecution()).not.toThrow()
    await queue.reserve(()=>undefined,async()=>{
      await Promise.resolve()
      expect(()=>queue.assertOutsideExecution()).toThrow('own queue')
    })
    expect(()=>queue.assertOutsideExecution()).not.toThrow()
    expect(await queue.reserve(()=>41,value=>value+1)).toBe(42)
    const closing=queue.close()
    expect(()=>queue.assertOutsideExecution()).not.toThrow()
    expect(()=>queue.reserve(()=>undefined,()=>undefined)).toThrow('closing')
    expect(await closing).toEqual([])
  })

  it('allows a descendant callback to reserve after its original action actually ended', async () => {
    const queue = new OrderedSession(), callback = Promise.withResolvers<void>(), finished = Promise.withResolvers<number>()
    await queue.reserve(() => undefined, () => {
      void callback.promise.then(() => {queue.assertOutsideExecution();return queue.captureCurrent(() => 42)}).then(finished.resolve, finished.reject)
    })
    callback.resolve()
    expect(await finished.promise).toBe(42)
    expect(await queue.close()).toEqual([])
  })
})

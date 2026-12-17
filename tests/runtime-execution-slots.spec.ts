import { expect, it } from 'vitest'
import { RuntimeExecutionSlots } from '../src/runtime/execution-slots.js'

it('keeps one actual foreground owner and ignores an old owner retirement', () => {
  const slots = new RuntimeExecutionSlots()
  const previous = { readReference: () => undefined }, current = { readReference: () => undefined }
  const previousActual = Promise.resolve(1), currentActual = Promise.resolve(2)
  slots.claimForeground(previous, previousActual)
  expect(slots.foregroundActual).toBe(previousActual)
  expect(() => slots.claimForeground(current, currentActual)).toThrow('exclusive real admitted step')
  slots.retireForeground(previous)
  slots.claimForeground(current, currentActual)
  slots.retireForeground(previous)
  expect(slots.foreground).toBe(current)
  expect(slots.foregroundActual).toBe(currentActual)
  expect(slots.liveReferences()).toEqual([current])
  slots.retireForeground(current)
  expect(slots.liveReferences()).toEqual([])
  expect(slots.foregroundActual).toBeUndefined()
})

it('retires only the matching background execution and keeps its UI waiter separate', () => {
  const slots = new RuntimeExecutionSlots(), done = Promise.withResolvers<void>()
  const child = { actual: done.promise, cancellation: new AbortController(), owner: undefined }
  slots.claimBackground(child)
  slots.enterBackgroundInteraction(done.promise)
  slots.retireBackground(Promise.resolve())
  expect(slots.background).toBe(child)
  done.resolve()
  slots.retireBackground(done.promise)
  expect(slots.background).toBeUndefined()
  expect(slots.interaction).toBe(done.promise)
  slots.retireBackgroundInteraction(done.promise)
  expect(slots.interaction).toBeUndefined()
})

it('does not let a previous issued check release the next actual gate', () => {
  const slots = new RuntimeExecutionSlots()
  const previous = Promise.resolve(1), current = Promise.resolve(2)
  slots.claimCheck(previous)
  expect(() => slots.claimCheck(current)).toThrow('still owns its issued work')
  slots.retireCheck(previous)
  slots.claimCheck(current)
  slots.retireCheck(previous)
  expect(slots.check).toBe(current)
  slots.retireCheck(current)
  expect(slots.check).toBeUndefined()
})

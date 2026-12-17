import { expect, it } from 'vitest'
import { MaintenanceTaskFailure } from '../src/maintenance/maintenance-task-failure.js'
import { activityId } from '../src/storage/primitives.js'

it('retains the explicit real task and original errors without inspecting arbitrary thrown values', () => {
  const cause = Object.defineProperty({}, 'message', { get() { throw new Error('A transient cause is not a display codec') } })
  const other = new Error('independent released diagnostic'), secondary: unknown[] = [other]
  const failure = new MaintenanceTaskFailure(activityId(42), cause, secondary)
  secondary.length = 0
  expect(failure.name).toBe('MaintenanceTaskFailure')
  expect(failure.taskStartActivityId).toBe(42)
  expect(failure.cause).toBe(cause)
  expect(failure.secondary).toEqual([other])
  expect(failure.secondary[0]).toBe(other)
  expect(Object.isFrozen(failure.secondary)).toBe(true)
  expect(() => new MaintenanceTaskFailure(0 as ReturnType<typeof activityId>, cause, [])).toThrow(TypeError)
})

import { describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { TaskRow } from '../src/ui/task-row.js'
import { ShutterActivityRow } from '../src/ui/rows.js'
import { activityId } from '../src/storage/primitives.js'
import { readCallDetails } from '../src/storage/reads/call-detail-reads.js'
import { overviewFixture } from './storage/overview-fixture.js'

const hooks = vi.hoisted(() => ({
  cells: new Map<number, unknown>(), cursor: 0,
  callback: undefined as { dependencies: readonly unknown[]; value: unknown } | undefined,
  effect: undefined as { dependencies: readonly unknown[]; cleanup: unknown } | undefined,
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useCallback: (value: unknown, dependencies: readonly unknown[]) => {
    if (!hooks.callback || dependencies.some((value, index) => value !== hooks.callback!.dependencies[index]))
      hooks.callback = { value, dependencies }
    return hooks.callback.value
  },
  useState: (initial: unknown) => {
    const key = hooks.cursor++
    if (!hooks.cells.has(key)) hooks.cells.set(key, initial)
    return [hooks.cells.get(key), (value: unknown) => hooks.cells.set(key, typeof value === 'function' ? value(hooks.cells.get(key)) : value)]
  },
  useEffect: (effect: () => unknown, dependencies: readonly unknown[]) => {
    if (hooks.effect && dependencies.every((value, index) => value === hooks.effect!.dependencies[index])) return
    if (typeof hooks.effect?.cleanup === 'function') hooks.effect.cleanup()
    hooks.effect = { dependencies, cleanup: effect() }
  },
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  TextShimmer: () => null, IconApiOutlineRegular: () => null,
  IconChevronDownOutlineRegular: () => null, IconChevronRightOutlineRegular: () => null,
  MarkdownText: () => null,
}))

/** Controlled React hook boundary, not a browser renderer. Actual TaskRow/ActivityRow
 * callbacks, effects and rendered controls run against real SQL detail material. */
describe('selected task row lifetime', () => {
  it('retains expanded content and issues no second detail read on a live task update', async () => {
    const f = await overviewFixture()
    try {
      hooks.cells.clear(); hooks.callback = undefined; hooks.effect = undefined
      const task = f.summary(), material = readCallDetails(f.db, {kind:'summary-task',taskStartActivityId:task.task})
      const read = Promise.withResolvers<typeof material>()
      const view = { readDetails: vi.fn(() => read.promise) }
      const activity = {id:'selected',owner:'overview',reference:{kind:'summary' as const,taskStartActivityId:task.task},status:'running' as const}
      const expandedTasks = new Set<number>()
      const first = TaskRow({expandedTasks,activity,view})
      const draw = (props: typeof first.props) => {
        hooks.cursor = 0
        return ShutterActivityRow(props) as unknown as ReactElement<{children: ReactElement<{onClick():void;'aria-expanded':boolean}>[]}>
      }
      draw(first.props).props.children[0]!.props.onClick();draw(first.props)
      expect(view.readDetails).toHaveBeenCalledTimes(1)
      read.resolve(material)
      await vi.waitFor(()=>expect(hooks.cells.get(1)).toMatchObject({state:'ready',text:expect.stringContaining('所选任务')}))
      const next = TaskRow({expandedTasks,activity:{...activity,reference:{...activity.reference}},view})
      expect(next.props.readDetails).toBe(first.props.readDetails)
      expect(draw(next.props).props.children[0]!.props['aria-expanded']).toBe(true)
      expect(hooks.cells.get(1)).toMatchObject({state:'ready'})
      expect(view.readDetails).toHaveBeenCalledTimes(1)
      const finished = TaskRow({expandedTasks,activity:{...activity,status:'completed'},view})
      expect(finished.props.readDetails).not.toBe(first.props.readDetails)
      const other = TaskRow({expandedTasks,activity:{...activity,reference:{kind:'summary',taskStartActivityId:activityId(task.task+1)}},view})
      expect(other.props.readDetails).not.toBe(first.props.readDetails)
    } finally {
      if(typeof hooks.effect?.cleanup==='function')hooks.effect.cleanup()
      hooks.cells.clear();hooks.callback=undefined;hooks.effect=undefined
      await f.close()
    }
  })
})

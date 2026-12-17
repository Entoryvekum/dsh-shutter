import { describe, expect, it } from 'vitest'
import { SessionTaskWindow } from '../src/ui/session-task-window.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { SummaryTaskReference } from '../src/storage/reads/summary-task-reads.js'
import type { LoadedTaskSelection } from '../src/storage/reads/loaded-task-range.js'

/** Explicit narrow task-page counterpart. No SQL/completion or original-source claim. */
describe('task-window anchor and start cursors', () => {
  it('finds older starts at newly exposed anchors and never refreshes an open ID outside its selected range', async () => {
    const tasks: SummaryTaskReference[] = [
      {startActivityId:activityId(10),endActivityId:null,sourceEndActivityId:activityId(8),basisActivityId:activityBasis(9),anchor:{activityId:activityId(7),seq:rawSeq(20),eventType:'user/message',eventHash:'a'.repeat(64)},awaitingForeground:false,displayAnchor:{activityId:activityId(7),seq:rawSeq(20),eventType:'user/message',eventHash:'a'.repeat(64)},blockNumbers:[]},
      {startActivityId:activityId(40),endActivityId:null,sourceEndActivityId:activityId(35),basisActivityId:activityBasis(39),anchor:{activityId:activityId(34),seq:rawSeq(5),eventType:'user/message',eventHash:'b'.repeat(64)},awaitingForeground:false,displayAnchor:{activityId:activityId(34),seq:rawSeq(5),eventType:'user/message',eventHash:'b'.repeat(64)},blockNumbers:[]},
    ]
    const calls: LoadedTaskSelection[] = []
    const page = (input: LoadedTaskSelection) => ({
      basisActivityId:activityBasis(50),requestedRawRange:input.rawRange,rawRange:input.rawRange,acceptedRawEnd:rawCut(30),
      nextCursor:input.afterStartActivityId,hasMore:false,
    })
    const summary = async (input: LoadedTaskSelection) => {
      calls.push(input)
      const visible = tasks.filter(task=>task.anchor.seq>=input.rawRange.fromSeq&&task.anchor.seq<input.rawRange.toSeq)
      const items = visible.filter(task=>task.startActivityId>(input.afterStartActivityId??0))
      return {...page(input),items,refreshed:input.openTaskStartActivityIds.map(id=>{
        const task=visible.find(task=>task.startActivityId===id)
        if(!task)throw new Error('Open task escaped its selected raw range')
        return task
      }),nextCursor:items.at(-1)?.startActivityId??input.afterStartActivityId}
    }
    const readers = {summary,decision:async(input:LoadedTaskSelection)=>({...page(input),items:[],refreshed:[]})}
    const first = new SessionTaskWindow({fromSeq:rawSeq(0),toSeq:rawCut(10)})
    await first.refresh(readers,()=>true)
    expect([...first.summaries.items.keys()]).toEqual([40])
    calls.length=0
    const next = new SessionTaskWindow({fromSeq:rawSeq(0),toSeq:rawCut(30)},first)
    await next.refresh(readers,()=>true)
    expect([...next.summaries.items.keys()].sort((a,b)=>a-b)).toEqual([10,40])
    expect(calls.map(call=>[call.rawRange.fromSeq,call.rawRange.toSeq,call.afterStartActivityId])).toEqual([[10,30,null],[0,30,40]])
    calls.length=0;await next.refresh(readers,()=>true)
    expect(calls).toHaveLength(1);expect(calls[0]!.afterStartActivityId).toBe(40)
    const clipped = new SessionTaskWindow({fromSeq:rawSeq(10),toSeq:rawCut(30)},next)
    await clipped.refresh(readers,()=>true)
    expect([...clipped.summaries.items.keys()]).toEqual([10])
  })
})

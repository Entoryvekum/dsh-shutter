import { testSession } from './test-session.js'
import { describe,expect,it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage,LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { readLoadedRawRange } from '../src/ui/loaded-range.js'
import { rawSeq, rawCut, activityId, activityBasis } from '../src/storage/primitives.js'
import { projectActivities,timelineDefinition,timelineEvents } from '../src/ui/projection.js'
import { sessionEventSource } from './ui-client-event-fixture.js'

function events(){const session=testSession(SessionId('loaded-window'));return [session.append('turn/start',{turn:1}),session.append('step/start',{turn:1,step:1}),session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual source'}]}),{surfaceOp:'append'}),session.append('step/end',{turn:1,step:1}),session.append('turn/end',{turn:1,reason:{kind:'completed'}})]}
describe('actual SDK loaded event windows',()=>{
  it('uses replace/prepend/append durable entries and excludes integer-position transient chunks',async()=>{
    const source=await sessionEventSource(),raw=events(),attemptId=LlmAttemptId('live')
    source.replace(raw.slice(2,4).map(event=>({type:'event' as const,event})),true)
    expect(readLoadedRawRange(source.getSnapshot().entries)).toEqual({fromSeq:2,toSeq:4})
    source.prepend(raw.slice(0,2).map(event=>({type:'event' as const,event})),false)
    source.append({type:'transient',event:{type:'assistant/live-chunk',seq:4,time:1,data:{turn:1,step:1,attemptId,chunk:{type:'text-delta',index:0,text:'uncommitted'}}}})
    expect(readLoadedRawRange(source.getSnapshot().entries)).toEqual({fromSeq:0,toSeq:4})
    source.settleAssistant(attemptId)
    source.append({type:'event',event:raw[4]!})
    expect(readLoadedRawRange(source.getSnapshot().entries)).toEqual({fromSeq:0,toSeq:5})
    source.replace([],false);expect(readLoadedRawRange(source.getSnapshot().entries)).toBeNull()
  })
  it('rejects actual loaded holes and repeats rather than synthesizing source events',async()=>{
    const source=await sessionEventSource(),raw=events()
    for(const selected of [[raw[0]!,raw[2]!],[raw[1]!,raw[1]!],[raw[2]!,raw[1]!]]) {
      source.replace(selected.map(event=>({type:'event' as const,event})),false)
      expect(()=>readLoadedRawRange(source.getSnapshot().entries)).toThrow('not contiguous')
    }
  })
  it('orders finished batches at one display event, keeping the source and pending calls out of chat',async()=>{
    const raw=events(),source=await sessionEventSource()
    source.replace(raw.map(event=>({type:'event' as const,event})),false)
    const anchor={activityId:activityId(4),seq:rawSeq(2),eventType:'user/message',eventHash:'a'.repeat(64)}
    const displayAnchor={...anchor,activityId:activityId(13),seq:rawSeq(3),eventType:'step/end'}
    const task={startActivityId:activityId(10),endActivityId:activityId(12),basisActivityId:activityBasis(8),
      sourceEndActivityId:activityId(7),anchor,displayAnchor,awaitingForeground:false,blockNumbers:[]}
    const rows=projectActivities('session',[
      {...task,startActivityId:activityId(15),endActivityId:activityId(16)},task,
      {...task,startActivityId:activityId(19),endActivityId:activityId(20),awaitingForeground:true},
      {...task,startActivityId:activityId(24),endActivityId:null},
    ],[],[])
    expect(rows.map(row=>row.activity.reference.taskStartActivityId)).toEqual([10,15])
    expect([...timelineEvents(source.getSnapshot().entries,rows).keys()]).toEqual([3])
  })
  it('places real task anchors only inside the loaded window without scanning earlier history',async()=>{
    const source=await sessionEventSource(),raw=events()
    source.replace(raw.slice(2).map(event=>({type:'event' as const,event})),true)
    const ref={activityId:activityId(10),seq:rawSeq(3),eventType:'step/end',eventHash:'a'.repeat(64)}
    const row={anchor:ref,order:11,activity:{id:'row',owner:'session',status:'completed' as const,reference:{kind:'summary' as const,taskStartActivityId:activityId(8)}}}
    const entries=source.getSnapshot().entries
    const selected=timelineEvents(entries,[row])
    expect([...selected.keys()]).toEqual([3])
    const definition=timelineDefinition('session',selected)
    expect(definition.match(entries[1]!.event)).toEqual({id:'3',role:'start'})
    expect(definition.match(events()[3]!)).toBeNull()
    expect(timelineEvents(entries,[{...row,anchor:{...ref,seq:rawSeq(1),eventType:'step/start'}}]).size).toBe(0)
    expect(()=>timelineEvents(entries,[{...row,anchor:{...ref,eventType:'user/message'}}])).toThrow('event type')
    expect(readLoadedRawRange(entries)?.toSeq).toBe(rawCut(5))
  })
  it('orders preparation after a late human input without moving the original event or crossing a step',async()=>{
    const raw=events(), source=await sessionEventSource()
    const entries=raw.map(event=>({type:'event' as const,event}))
    source.replace(entries.slice(0,2),false)
    const row=(seq:number)=>({
      anchor:{activityId:activityId(10),seq:rawSeq(seq),eventType:raw[seq]!.type,eventHash:'a'.repeat(64)},
      order:11,activity:{id:'row',owner:'session',status:'completed' as const,
        reference:{kind:'summary' as const,taskStartActivityId:activityId(8)}},
    })
    const positions=()=>timelineEvents(source.getSnapshot().entries,[row(0),row(1)])
    expect(positions().get(1)?.after).toBe(1)
    source.append(entries[2]!)
    expect(positions().get(1)).toEqual({event:raw[1],after:2})
    expect(positions().get(0)?.after).toBe(0)
  })
})

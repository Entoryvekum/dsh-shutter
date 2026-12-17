import { testSession } from './test-session.js'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe,expect,it } from 'vitest'
import { readActualForegroundResponse,validateForegroundTermination } from '../src/call/foreground-response.js'
import { prepareMaintenanceResponse,validateMaintenanceTermination } from '../src/maintenance/maintenance-response.js'
import type { JsonValue } from '../src/storage/primitives.js'
import type { MaintenanceResponse } from '../src/storage/accounting/call-types.js'

const empty:MaintenanceResponse={streamOutcome:{},assembledResponse:null,replayMessage:null,retainedToolCalls:null}
const usage={inputTokens:0,outputTokens:0}
const unknown:MaintenanceResponse={...empty,streamOutcome:{error:{code:'TRANSPORT',message:'actual diagnostic'}}}
function raw(chunks:readonly StreamChunk[]) {
  // Event-local public data for the pure decoder: this is not a full model/profile or
  // construction claim, and it creates no SQL H endpoint or response observation itself.
  const session=testSession(SessionId('termination')),stream=new AssistantStreamAccumulator()
  chunks.forEach((chunk,index)=>stream.push({time:index,chunk}))
  return session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
}
describe('shared immutable termination evidence',()=>{
  it.each([
    {...empty,streamOutcome:{usage}},
    {...empty,streamOutcome:{finish:{kind:'stop'}}},
    {...empty,assembledResponse:[]},
    {...empty,retainedToolCalls:[]},
  ] as MaintenanceResponse[])('rejects proven no-pull against actual maintenance material %j',original=>{
    const before=structuredClone(original),response=prepareMaintenanceResponse(original)
    expect(validateMaintenanceTermination(response,'error',null)).toBe(true)
    expect(validateMaintenanceTermination(response,'error',true)).toBe(true)
    expect(()=>validateMaintenanceTermination(response,'error',false)).toThrow('No-pull maintenance termination')
    expect(original).toEqual(before);expect(response).toEqual(before)
  })
  it('keeps missing public evidence and invocation completion separate from business success',()=>{
    const response=prepareMaintenanceResponse(unknown),before=structuredClone(response)
    expect(validateMaintenanceTermination(response,'error',null)).toBe(false)
    expect(validateMaintenanceTermination(response,'cancelled',false)).toBe(false)
    expect(validateMaintenanceTermination(response,'complete',null)).toBe(false)
    expect(response).toEqual(before)
    expect(validateMaintenanceTermination(prepareMaintenanceResponse({...empty,streamOutcome:{error:{code:'E',message:'diagnostic only'}}}),'error',false)).toBe(false)
  })
  it.each([
    {event:raw([{type:'usage',usage}]),payload:null},

    {event:raw([{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text:'actual observed body'},{type:'block-end',index:0,block:{type:'text',text:'actual observed body'}}]),payload:null},
    {event:null,payload:{responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text:'actual abandoned response'},{type:'block-end',index:0,block:{type:'text',text:'actual abandoned response'}}]}]}}},
  ] as {event:ReturnType<typeof raw>|null;payload:JsonValue|null}[])('rejects foreground no-pull using actual independent evidence without requiring positive usage %j',({event,payload})=>{
    const actual=readActualForegroundResponse(event,payload),before=structuredClone(actual)
    expect(validateForegroundTermination(actual,null)).toBe(true)
    expect(()=>validateForegroundTermination(actual,false)).toThrow('Observed provider response contradicts')
    expect(actual).toEqual(before)
  })
  it('does not invent provider usage from a local response difference or diagnostics',()=>{
    const actual=readActualForegroundResponse(null,{responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'usage',usage:{inputTokens:8,outputTokens:2}}]}]}})
    expect(actual.usage).toBeUndefined();expect(actual.hasBillingEvidence).toBe(true)
    expect(()=>validateForegroundTermination(actual,false)).toThrow('Observed provider response contradicts')
    expect(validateForegroundTermination(readActualForegroundResponse(raw([]),{error:'not observed'}),null)).toBe(false)
  })
})

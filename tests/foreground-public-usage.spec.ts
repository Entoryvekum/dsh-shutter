import { testSession } from './test-session.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AssistantStreamAccumulator,createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk,TokenUsage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it } from 'vitest'
import { readActualForegroundResponse } from '../src/call/foreground-response.js'
import type { JsonValue } from '../src/storage/primitives.js'

const real={inputTokens:7,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0}
const outer={inputTokens:999,outputTokens:999}
const failure:StreamChunk={type:'finish',reason:{kind:'error',failure:{code:'provider',message:'original model error'}}}
const text:StreamChunk={type:'text-delta',index:0,text:'actual observed body'}
function raw(chunks:readonly StreamChunk[],usage?:TokenUsage) {
  const session=testSession(SessionId('response-lineage')),stream=new AssistantStreamAccumulator()
  for(const chunk of chunks) stream.push({time:1,chunk})
  return session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[]}),
    stream:[...stream.snapshot()],...(usage===undefined ? {} : {usage})},{surfaceOp:'append'})
}
function cold(value:JsonValue):JsonValue {return JSON.parse(JSON.stringify(value)) as JsonValue}

describe('public foreground raw usage and independent response differences',()=>{
  it('prefers the DSH top-level usage to the last stream sample, without mutating raw',()=>{
    const source=raw([{type:'usage',usage:outer},failure],real),before=JSON.stringify(source)
    const value=readActualForegroundResponse(source,null)
    expect(value).toEqual({chunks:[{type:'usage',usage:outer},failure],usage:real,hasBillingEvidence:true})
    expect(JSON.stringify(source)).toBe(before);expect(Object.isFrozen(value.usage)).toBe(true)
  })
  it('uses the last actual stream usage only when top-level usage is absent',()=>{
    const source=raw([{type:'usage',usage:outer},{type:'usage',usage:real},failure])
    expect(readActualForegroundResponse(source,null).usage).toEqual(real)
    expect(readActualForegroundResponse(raw([failure]),null)).toEqual({chunks:[failure],usage:undefined,hasBillingEvidence:false})
  })
  it('keeps actual non-usage response, real zero and missing provider evidence distinct',()=>{
    const zero={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0},partial={inputTokens:0,outputTokens:0}
    expect(readActualForegroundResponse(raw([{type:'usage',usage:zero}]),null).usage).toEqual(zero)
    expect(readActualForegroundResponse(raw([{type:'usage',usage:partial}]),null).usage).toEqual(partial)
    expect(readActualForegroundResponse(raw([text]),null)).toMatchObject({usage:undefined,hasBillingEvidence:true})
    expect(readActualForegroundResponse(raw([{type:'usage',usage:zero}]),null).hasBillingEvidence).toBe(false)
  })
  it('restores ordered repeated copied observations without inventing raw provider usage',()=>{
    const repeated=Array.from({length:131_072},()=>text as unknown as JsonValue)
    const payload:JsonValue=cold({responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:repeated}]}})
    const actual=readActualForegroundResponse(null,payload)
    expect(actual).toEqual({chunks:repeated,usage:undefined,hasBillingEvidence:true})
  })
  it.each([
    {responseEvidence:null},
    {responseEvidence:{lineage:'known',providerUsage:null}},
    {responseEvidence:{lineage:'unknown'}},
    {responseEvidence:{lineage:'unknown',providerUsage:null,extra:true}},
    {responseEvidence:{lineage:'unknown',providerUsage:{inputTokens:1}}},
    {responseEvidence:{lineage:'unknown',providerUsage:{inputTokens:1,outputTokens:-1}}},
    {responseEvidence:{lineage:'unknown',providerUsage:{inputTokens:1,outputTokens:1,extra:1}}},
    {responseEvidence:{lineage:'unknown',providerUsage:null},providerUsageDifference:null},
    {providerUsageDifference:'not usage'},
    {providerUsageDifference:{inputTokens:0}},
    {providerUsageDifference:{inputTokens:0,outputTokens:0,extra:true}},
    {responseEvidence:{lineage:'unknown',providerUsage:null},responseDifference:{removedRawChunkIndices:[0],insertions:[]}},
  ])('rejects damaged material instead of returning legal unknown (%j)',payload=>{
    expect(()=>readActualForegroundResponse(raw([]),payload as JsonValue)).toThrow()
  })
})

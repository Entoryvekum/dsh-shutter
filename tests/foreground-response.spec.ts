import { testSession } from './test-session.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AssistantStreamAccumulator,createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk,TokenUsage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { readActualForegroundResponse } from '../src/call/foreground-response.js'
import type { JsonValue } from '../src/storage/primitives.js'

function raw() {
  const session = testSession(SessionId('pure-response'))
  return session.append('assistant/attempt', { turn: 1, step: 1, stream: [
    { type: 'text-chunks', time0: 10, index: 0, texts: ['raw-a', 'raw-b'], dt: [1] },
  ] })
}
const text = (value: string): JsonValue => ({ type: 'text-delta', index: 0, text: value })

describe('actual foreground response differences', () => {
  it('borrows normal compact raw and replays only real missing replacements and the exclusive-end tail', () => {
    const event = raw(), saved = JSON.stringify(event)
    expect(readActualForegroundResponse(event, null).chunks).toEqual([text('raw-a'), text('raw-b')])
    const responseDifference = { removedRawChunkIndices: [1], insertions: [
      { beforeRawChunkIndex: 1, chunks: [text('actual-b')] },
      { beforeRawChunkIndex: 2, chunks: [{ type: 'finish', reason: { kind: 'stop' } }] },
    ] }
    const restored = readActualForegroundResponse(event, JSON.parse(JSON.stringify({ error: 'actual error', responseDifference })) as JsonValue).chunks
    expect(restored).toEqual([text('raw-a'), text('actual-b'), { type: 'finish', reason: { kind: 'stop' } }])
    expect(Object.isFrozen(restored)).toBe(true)
    expect(JSON.stringify(event)).toBe(saved)
  })

  it('reconstructs abandoned actual material without inventing a raw settlement or a completeness verdict', () => {
    const terminal: JsonValue = { kind: 'dsh-abandoned', responseDifference: { removedRawChunkIndices: [], insertions: [
      { beforeRawChunkIndex: 0, chunks: [text('observed without a finish')] },
    ] } }
    expect(readActualForegroundResponse(null, terminal).chunks).toEqual([text('observed without a finish')])
    expect(readActualForegroundResponse(null, null).chunks).toEqual([]) // No assertion about billing or successful completion.
  })

  it('reconstructs a long abandoned response in exact chunk order without a function-argument limit', () => {
    const chunks = Array.from({ length: 131_072 }, (_, position) => text(`${position},`))
    const restored = readActualForegroundResponse(null, { responseDifference: { removedRawChunkIndices: [], insertions: [
      { beforeRawChunkIndex: 0, chunks },
    ] } }).chunks
    expect(restored).toHaveLength(chunks.length)
    expect(restored.map(value => {
      if (value.type !== 'text-delta') throw new Error('Actual abandoned delta was lost')
      return value.text
    }).join('')).toBe(chunks.map(value => (value as { text: string }).text).join(''))
    expect(Object.isFrozen(restored)).toBe(true)
  })

  it.each([
    { removedRawChunkIndices: [0, 0], insertions: [] },
    { removedRawChunkIndices: [1, 0], insertions: [] },
    { removedRawChunkIndices: [2], insertions: [] },
    { removedRawChunkIndices: [-1], insertions: [] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 3, chunks: [text('out of range')] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 0, chunks: [] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 1, chunks: [text('a')] }, { beforeRawChunkIndex: 1, chunks: [text('b')] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 2, chunks: [text('a')] }, { beforeRawChunkIndex: 1, chunks: [text('b')] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 0, chunks: [null] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 0, chunks: [{ type: 'invented' }] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 0, chunks: [{ type: 'text-delta', index: -1, text: 'bad' }] }] },
    { removedRawChunkIndices: [], insertions: [{ beforeRawChunkIndex: 0, chunks: [{ type: 'text-delta', index: 0, text: 9 }] }] },
    { removedRawChunkIndices: [], insertions: [], extra: 'not this format' },
  ])('rejects corrupt positions/fragment structure rather than treating them as an empty response (%j)', responseDifference => {
    expect(() => readActualForegroundResponse(raw(), { responseDifference } as JsonValue).chunks).toThrow(TypeError)
  })
})

describe('actual response usage and evidence authority',()=>{
  function message(chunks:readonly StreamChunk[],usage?:TokenUsage) {
    const session=testSession(SessionId('actual-usage')),stream=new AssistantStreamAccumulator()
    for(const chunk of chunks) stream.push({time:1,chunk})
    return session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[]}),
      stream:[...stream.snapshot()],...(usage===undefined ? {} : {usage})},{surfaceOp:'append'})
  }
  const usage={inputTokens:10,outputTokens:2},failure:StreamChunk={type:'finish',reason:{kind:'error',failure:{code:'provider',message:'error'}}}
  it('uses DSH top-level usage before stream samples and leaves raw/chunks unchanged',()=>{
    const raw=message([{type:'usage',usage},{type:'usage',usage:{inputTokens:12,outputTokens:3}}],usage),before=JSON.stringify(raw)
    const actual=readActualForegroundResponse(raw,null)
    expect(actual.usage).toEqual(usage);expect(actual.hasBillingEvidence).toBe(true)
    expect(Object.isFrozen(actual)).toBe(true);expect(Object.isFrozen(actual.usage)).toBe(true)
    expect(JSON.stringify(raw)).toBe(before)
  })
  it('keeps raw top-level provider usage when a local response difference removes its stream chunk',()=>{
    const raw=message([{type:'usage',usage},failure],usage)
    const actual=readActualForegroundResponse(raw,{responseDifference:{removedRawChunkIndices:[0],insertions:[]}})
    expect(actual.chunks).toEqual([failure]);expect(actual.usage).toEqual(usage);expect(actual.hasBillingEvidence).toBe(true)
  })
  it('retains late public usage as local material without replacing DSH provider usage',()=>{
    const raw=message([{type:'usage',usage},failure],usage),late={inputTokens:20,outputTokens:5}
    const actual=readActualForegroundResponse(raw,{responseDifference:{removedRawChunkIndices:[0],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'usage',usage:late}]}]}})
    expect(actual.usage).toEqual(usage);expect(actual.hasBillingEvidence).toBe(true)
  })
  it('preserves independent top-only historical usage and rejects genuinely invalid effective quantities',()=>{
    expect(readActualForegroundResponse(message([],usage),null)).toMatchObject({chunks:[],usage,hasBillingEvidence:true})
    expect(()=>readActualForegroundResponse(message([],{inputTokens:-1,outputTokens:0}),null)).toThrow()
    expect(()=>readActualForegroundResponse(message([{type:'usage',usage:{inputTokens:0,outputTokens:-1}}]),null)).toThrow()
  })
  it('rejects invalid raw provider quantities even when a local difference removes their chunk',()=>{
    const bad={inputTokens:-1,outputTokens:0},raw=message([{type:'usage',usage:bad},failure],bad)
    expect(()=>readActualForegroundResponse(raw,{responseDifference:{removedRawChunkIndices:[0],insertions:[]}})).toThrow()
    expect(()=>readActualForegroundResponse(message([{type:'usage',usage},failure],bad),{responseDifference:{removedRawChunkIndices:[0],insertions:[]}})).toThrow()
  })
  it('retains abandoned public usage as response material without inventing a raw provider sample',()=>{
    const actual=readActualForegroundResponse(null,{responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'usage',usage}]}]}})
    expect(actual).toMatchObject({usage:undefined,hasBillingEvidence:true});expect(actual.chunks).toEqual([{type:'usage',usage}])
    expect(readActualForegroundResponse(null,null)).toEqual({chunks:[],usage:undefined,hasBillingEvidence:false})
  })
})

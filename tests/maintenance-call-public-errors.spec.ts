import { fixtureDirectory } from './fixture-directory.js'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { maintenanceCallFixture } from './maintenance-call-fixture.js'

const text: StreamChunk = { type: 'block-end', index: 0, block: { type: 'text', text: 'Actual public response' } }
const usage: StreamChunk = { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 11 } }
const finish: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }

it.each(['cancel','provider abort','independent error','close error'])('classifies public termination and keeps the original usage: %s',async mode=>{
 const f=await maintenanceCallFixture(fixtureDirectory)
 const caller=new AbortController()
 const stop=f.ctx.on('llm/stream',()=> (async function*():AsyncGenerator<StreamChunk>{
   try {
     yield usage
     if(mode!=='provider abort')caller.abort(new Error('caller stopped'))
     yield {type:'finish',reason:{kind:mode==='independent error'?'error':'aborted',failure:{code:'ABORTED',message:'stream ended'}}}
   }finally{
     if(mode==='close error')throw new Error('independent return failure')
   }
 })())
 try{
   const result=await f.scope((sender,controls)=>sender.send({
     route:{provider:'startup-test',model:'fixed'},price:f.price,controls,
     baseCallStartActivityId:null,parts:[{local:'observe the public terminal reason'}]
   },caller.signal))
   const detail=await f.binding.store.readCallDetails({kind:'call',startActivityId:result.call.startActivityId})
   const call=detail.calls[0]!
   expect(call.provider?.quantities).toEqual({uncachedInput:17,cacheRead:2,cacheWrite:0,output:11})
   expect(call.end?.kind).toBe(mode==='cancel'?'cancelled':'error')
   expect(result.outcome.kind).toBe(call.end?.kind)
   expect(call.response?.replayMessage).toBeNull()
 }finally{stop();await f.dispose()}
})

/** Only the genuine public middleware iterator is controlled. Undefined is a real thrown
 * value, never a missing error or a successful stream/SQL completion. */
it.for(['factory', 'first pull', 'next', 'return'] as const)('preserves actual %s failures from the original public SDK iterator and its issued close', async stage => {
  const f = await maintenanceCallFixture(fixtureDirectory)
  let returns = 0, pulls = 0
  const stop = f.ctx.on('llm/stream', () => {
    if (stage === 'factory') throw undefined
    const chunks = [usage, text, finish]
    return { [Symbol.asyncIterator]() {
      return {
        async next() {
          const index = pulls++
          if (stage === 'first pull') throw undefined
          if (stage === 'next' && index === 2) throw undefined
          return index < chunks.length ? { done: false as const, value: chunks[index]! }
            : { done: true as const, value: undefined }
        },
        async return(): Promise<IteratorResult<StreamChunk>> {
          returns++
          if (stage === 'return') throw undefined
          return { done: true, value: undefined }
        },
      }
    } }
  })
  try {
    const result = await f.scope((sender, controls) => sender.send({
      route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
      baseCallStartActivityId: null, parts: [{ local: 'Original fixed input for public undefined failure' }],
    }, new AbortController().signal))
    expect(result.outcome.kind).toBe('error')
    if (result.outcome.kind !== 'error') throw new Error('Undefined public failure was discarded')
    expect(Object.hasOwn(result.outcome, 'cause')).toBe(true)
    expect(result.outcome.cause).toBeUndefined()
    expect(result.response.streamOutcome.error).toMatchObject({ code: 'TRANSPORT' })
    expect(result.response.replayMessage).toBeNull()
    // The original SDK terminates at finish and closes its underlying iterator. Its
    // real return error is public evidence even though Shutter issues no extra pull.
    expect(returns).toBe(stage === 'factory' ? 0 : 1)
    const details = await f.binding.store.readCallDetails({ kind: 'call', startActivityId: result.call.startActivityId })
    const call = details.calls[0]!
    expect(call.end!.kind).toBe('error')
    expect(call.originalPrice.tiers).toEqual(f.price.tiers)
    const hasUsage = stage === 'next' || stage === 'return'
    expect(call.provider!.quantities).toEqual(!hasUsage
      ? null
      : { uncachedInput: 17, cacheRead: 2, cacheWrite: 0, output: 11 })
    expect(call.localBill.status).toBe(stage === 'factory' ? 'unknown' : 'known')
    expect(call.providerBill.status).toBe(hasUsage ? 'known' : 'unknown')
    if (!hasUsage) {
      const output = stage === 'factory' ? null : 0
      expect(call.local).toMatchObject({ reasoningTokens: output, visibleOutputTokens: output })
    }
    expect(call.pendingCalculations).toEqual([])
    expect(f.binding.signal.aborted).toBe(false)
    expect(f.failures).toEqual([])
  } finally {
    stop(); await f.dispose()
    expect((await f.owner.closed).release).toBe('released')
  }
})

import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import { createStartupTestContext } from '../startup-context.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {installStorageOwner,claimStorageBinding}=await import(new URL('../../dist/storage/core/owner.js',import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('real persisted raw/checkpoint/seal worker source chain',()=>{
  it('orders exact public DSH events through Binding, checkpoints outside SQL, publishes once, then closes and reopens',async()=>{
    const f=await createStartupTestContext(false)
    try {
      const handle=await f.ctx.agents.create({sessionId:SessionId('raw-seal-source-chain')})
      await f.ctx.sessionPersistence.flush()
      const source=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
      let prefix
      try {prefix=await source.read(0)} finally {await source.close()}
      const root=await materializeStorageRoot(join(f.storageRoot,'raw-seal-sql')),paths=sessionPaths(root,handle.agent.id),changes:StoreCommit[]=[]
      const guard=await tryAcquireTargetGuard(paths,false)
      if(guard===undefined) throw new Error('Explicit new target lost its real guard')
      const owner=installStorageOwner({agent:handle.agent,canonicalRoot:root,persistenceIdentity:f.ctx.sessionPersistence.identity,guard})
      const binding=await handle.agent.runMaintenance(async()=>{
        const result=claimStorageBinding(owner,held=>SessionStore.initialize({guard:held,meterSignature:'raw-seal-meter',onCommitted:change=>changes.push(change)},
          {rawEvents:prefix.events,routes:[{provider:'fixed',model:'test-model',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]}))
        await result.ready;await result.prepareResources();return result
      })
      const initial=await binding.store.readIdentity(),start=createBlockStart(1,'A'.repeat(43))
      const first=handle.agent.session.append('user/message',start,{surfaceOp:'append'})
      const startAccepted=await binding.ordered.reserve(()=>first,event=>binding.store.acceptRaw({kind:'ordinary',event}))
      const input=handle.agent.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'content '.repeat(5000)}]}),{surfaceOp:'append'})
      await binding.ordered.reserve(()=>input,event=>binding.store.acceptRaw({kind:'ordinary',event}))
      const end=handle.agent.session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'})
      await binding.ordered.reserve(()=>end,event=>binding.store.acceptRaw({kind:'ordinary',event}))
      const before=await binding.ordered.captureCurrent(()=>binding.store.readBlock({number:blockNumber(1)}))
      expect(before).toMatchObject({startTagSeq:first.seq,endTagSeq:end.seq,sealActivityId:null})
      // A real public persistence checkpoint is outside every SQL transaction/queue action.
      // History/native and the >4000 producer gate are separate encoding tests; this complete
      // deterministic domain reading tests actual source/FK/atomic acceptance only.
      await f.ctx.sessionPersistence.flush()
      const pin=binding.borrowInitializationSource()
      const durable=await pin.run(async()=>{
        const reader=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
        try {return await reader.read(0)} finally {await reader.close()}
      })
      await pin.release()
      const storedEnd=durable.events[end.seq]!
      expect(canonicalJsonHash(storedEnd).hash).toBe(canonicalJsonHash(end).hash)
      const sealInput={blockNumber:blockNumber(1),endEvent:storedEnd,history:{tokens:5001,anchorStartSeq:rawSeq(first.seq),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}}
      const sealed=await binding.ordered.reserve(()=>sealInput,fixed=>binding.store.sealBlock(fixed))
      const view=await binding.ordered.captureCurrent(()=>binding.store.captureContext({rawEnd:rawCut(end.seq+1),blockNumbers:[blockNumber(1)]}))
      expect(view.firstManagedRawBoundary).toBe(prefix.events.length)
      expect(view.blocks[0]!.block).toMatchObject({sealActivityId:sealed.sealActivityId,sample:null})
      expect(view.blocks[0]!.sources.raw.map(raw=>raw.seq)).toEqual([first.seq,input.seq,end.seq])
      expect(view.historyAnchor).toMatchObject({dependsOnActivityId:view.dependsOnActivityId,sourceRawEnd:end.seq+1})
      expect(view.statistics.sealedBlocks).toBe(1);expect(view.volume).toEqual({pendingTokens:0,pendingMeasurements:1})
      const notified=changes.length
      expect(await binding.store.acceptRaw({kind:'ordinary',event:first})).toEqual(startAccepted)
      expect(await binding.store.sealBlock(sealInput)).toEqual(sealed)
      await expect(binding.store.acceptRaw({kind:'ordinary',event:{...end,time:end.time+1}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(changes).toHaveLength(notified)
      expect(changes.filter(change=>change.kind==='block-seal')).toHaveLength(1)
      expect(await binding.drain()).toEqual({release:'released',errors:[]})
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      await handle.dispose();expect(await owner.closed).toEqual({release:'released',errors:[]})
      const next=await tryAcquireTargetGuard(paths,true)
      if(next===undefined) throw new Error('Stable guard path disappeared')
      const reopened=SessionStore.open({guard:next,meterSignature:'raw-seal-meter'})
      try {
        expect(await reopened.ready).toEqual(initial)
        expect(await reopened.captureContext({rawEnd:rawCut(end.seq+1),blockNumbers:[blockNumber(1)]})).toEqual(view)
        expect(await reopened.readBlock({number:blockNumber(1)})).toEqual(view.blocks[0]!.block)
      } finally {expect(await reopened.close()).toEqual({release:'released',errors:[]});await next.release()}
    } finally {await f.dispose()}
  })
})

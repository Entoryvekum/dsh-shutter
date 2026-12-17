import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { createSystemMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createBlockStart,createBlockEnd,readBlockTag } from '../../src/source/block-tag.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { BeginMaintenanceCall } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('real worker original task input source / strict parts / actual guard',()=>{
  it('fixes model order and original seal, rejects bad input without publication, drains issued reads and reopens identical sources',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-task-source-worker-')),stores:Store[]=[],changes:StoreCommit[]=[]
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'task-source'),session=testSession(SessionId(paths.sessionId))
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Task source fixture lost its real guard')
      const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
      const store=SessionStore.initialize({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)},{rawEvents:[],routes:[{provider:'p',model:'m',price}]});stores.push(store);await store.ready
      const tag=createBlockStart(1,'A'.repeat(43)),first=session.append('user/message',tag,{surfaceOp:'append'})
      await store.acceptRaw({kind:'ordinary',event:first})
      const body=session.append('system/message',{turn:1,step:1,message:createSystemMessage('original actual model message')},{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:body})
      const end=session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:end})
      const seal=await store.sealBlock({blockNumber:blockNumber(1),endEvent:end,history:{tokens:20,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(session.seq),anchorOffset:0}})
      const header=session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'newer-than-source'}}});await store.acceptRaw({kind:'ordinary',event:header})
      const successor=session.append('user/message',createBlockStart(2,Buffer.alloc(32,2).toString('base64url')),{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:successor})
      const later=session.append('system/message',{turn:1,step:1,message:createSystemMessage('later gap body')},{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:later})
      const fixed=await store.captureContext({rawEnd:rawCut(session.seq),blockNumbers:[]})
      await store.acceptPrecheck({context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,controlOverrides:null,inputTokens:50},history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:25,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(session.seq),anchorOffset:0}},blocks:[]})
      // All facts use real commands. Token lengths are controlled IO observations, not a claim
      // that a model/Native was invoked or that summary output was accepted in this test.
      const batch=await store.beginSummaryBatch({kind:'fresh',sourceEndActivityId:seal.sealActivityId,basisActivityId:fixed.basisActivityId,instruction:'frozen instruction',blockNumbers:[blockNumber(1)]})
      if(batch===null) throw new Error('Actual new summary source was unexpectedly absent')
      const selected={taskStartActivityId:batch.batchStartActivityId},issued=store.readMaintenanceTaskPreparation(selected)
      selected.taskStartActivityId=activityId(999999)
      const source=await issued
      if(source.purpose!=='summary') throw new Error('Expected actual summary source')
      expect(source).toMatchObject({taskStartActivityId:batch.batchStartActivityId,sourceEndActivityId:batch.sourceEndActivityId,basisActivityId:batch.basisActivityId,sourceEndRaw:{seq:end.seq},rawEnd:end.seq+1})
      expect(source.rawEnd).toBeLessThan(session.seq)
      expect(source.targets[0]).toMatchObject({blockNumber:1,startRaw:{seq:first.seq},endRaw:{seq:end.seq},original:[{seq:first.seq},{seq:body.seq},{seq:end.seq}]})
      expect(Object.isFrozen(source.targets[0]!.original)).toBe(true)
      expect(await store.readPayloads({payloadIds:[source.instructionPayloadId]})).toEqual([{payloadId:source.instructionPayloadId,value:'frozen instruction'}])
      const common:BeginMaintenanceCall={taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price,generationOptions:{},baseCallStartActivityId:null,parts:[],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}}
      const notified=changes.length
      await expect(store.readRawRefsBySeqs({seqs:[rawSeq(body.seq),rawSeq(body.seq)]})).rejects.toThrow('repeats')
      await expect(store.readRawRefsBySeqs({seqs:[rawSeq(999)]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(store.beginMaintenanceCall({...common,parts:[{payload:{fullRequest:[]} as never}]})).rejects.toThrow('role')
      await expect(store.beginForegroundCall({route:{provider:'p',model:'m'},price,generationOptions:{},inputBasisActivityId:fixed.basisActivityId,inputOverride:{messages:['wrong-format']},actualInputTokens:50,cacheInput:common.cacheInput,normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})).rejects.toThrow('codec text')
      const late=(await store.readRawRefsBySeqs({seqs:[rawSeq(later.seq)]}))[0]!
      await expect(store.beginMaintenanceCall({...common,parts:[{sourceEventActivityId:late.activityId}]})).rejects.toThrow('outside its fixed task input')
      expect((await store.readIdentity()).sessionId).toBe(paths.sessionId);expect(changes).toHaveLength(notified)
      const original=(await store.readRawRefsBySeqs({seqs:[rawSeq(body.seq)]}))[0]!
      const message=createUserMessage({source:{kind:'user'},content:[]})
      const call=await store.beginMaintenanceCall({...common,parts:[{sourceEventActivityId:original.activityId},{payload:message}]})
      const atRead=changes.length,selection={seqs:[rawSeq(end.seq),rawSeq(body.seq)]},actual=store.readRawRefsBySeqs(selection),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      selection.seqs.reverse();caller.abort(new Error('only source waiter cancelled'))
      await expect(waiting).rejects.toThrow('only source waiter cancelled')
      const sameSource=store.readMaintenanceTaskPreparation({taskStartActivityId:batch.batchStartActivityId}),closing=store.close(),refs=await actual
      expect(refs.map(raw=>raw.seq)).toEqual([end.seq,body.seq]);expect(Object.isFrozen(refs[0])).toBe(true)
      expect(await sameSource).toEqual(source);expect(await closing).toEqual({release:'released',errors:[]});expect(changes).toHaveLength(atRead)
      const reopened=SessionStore.open({guard,meterSignature:'meter'});stores.push(reopened);await reopened.ready
      expect(await reopened.readMaintenanceTaskPreparation({taskStartActivityId:batch.batchStartActivityId})).toEqual(source)
      expect(await reopened.readRawRefsBySeqs({seqs:[rawSeq(end.seq),rawSeq(body.seq)]})).toEqual(refs)
      expect((await reopened.captureCallReferences({route:{provider:'p',model:'m'},price,excludedUnpulledStartActivityIds:[]})).inputs[0])
        .toMatchObject({startActivityId:call.startActivityId,rawEnd:source.rawEnd,parts:[{raw:original},{payloadId:expect.any(String)}]})
      expect(await reopened.close()).toEqual({release:'released',errors:[]})
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {corrupt.prepare('DELETE FROM activities WHERE activityId=?').run(source.sourceEndRaw.activityId)} finally {corrupt.close()}
      const damaged=SessionStore.open({guard,meterSignature:'meter'});stores.push(damaged);await damaged.ready
      await expect(damaged.readMaintenanceTaskPreparation({taskStartActivityId:batch.batchStartActivityId})).rejects.toThrow('actual complete raw identity')
      expect(await damaged.closed).toMatchObject({release:'released',errors:[expect.any(Error)]})
    } finally {await Promise.all(stores.map(store=>store.close()));if(guard!==undefined) await guard.release();await rm(directory,{recursive:true,force:true})}
  })
})

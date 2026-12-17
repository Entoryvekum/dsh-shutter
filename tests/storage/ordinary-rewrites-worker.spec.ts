import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSystemMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { describe,expect,it } from 'vitest'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { SESSION_TABLE_NAMES } from '../../src/storage/core/schema.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { StoreCommit, TargetGuardHandle } from '../../src/storage/core/store-types.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

/** A completed SQL observation closes before another write starts. No test-held read lock
 * races COMMIT, and the observer introduces neither a production retry nor a test RPC. */
function derived(path:string) {
  const db=new DatabaseSync(path,{readOnly:true,readBigInts:true})
  try {return Object.fromEntries(SESSION_TABLE_NAMES.filter(table=>table!=='activities'&&table!=='raw_events').map(table=>[table,db.prepare('SELECT * FROM '+table).all()]))}
  finally {db.close()}
}

// The loop's runtime-context source augmentation is in an unexported type module. Its real
// persisted source JSON goes through public message creation and Session validation here.
describe('ordinary SDK rewrite real worker acceptance',()=>{
  it('freezes complete events, preserves originals/sample/derived state, publishes only raw commits and replays after close',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-sdk-rewrites-')),resources:Store[]=[]
    let guard:TargetGuardHandle|undefined
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'sdk-rewrites'),session=testSession(SessionId('sdk-rewrites'))
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Expected the actual new-target guard')
      const model=session.append('model/selection',{provider:'p',model:'m'}),head=session.append('system/message',{turn:1,step:1,message:createSystemMessage('original system head')},{surfaceOp:'append'})
      const notifications:StoreCommit[]=[],store=SessionStore.initialize({guard,meterSignature:'rewrite-meter',onCommitted:change=>notifications.push(change)},
        {rawEvents:[model,head],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]})
      resources.push(store);await store.ready
      const ordered=new OrderedSession(),start=createBlockStart(1,'A'.repeat(43))
      const first=session.append('user/message',start,{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:first})
      const runtime=session.append('user/message',createUserMessage({source:JSON.parse('{"kind":"runtime-context"}'),content:[{type:'text',text:'original runtime snapshot'}]}),{surfaceOp:'append'})
      await store.acceptRaw({kind:'ordinary',event:runtime})
      const end=session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:end})
      const sealed=await store.sealBlock({blockNumber:blockNumber(1),endEvent:end,history:{tokens:5000,anchorStartSeq:rawSeq(first.seq),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
      const next=session.append('user/message',createBlockStart(2,'B'.repeat(42)+'A'),{surfaceOp:'append'});await store.acceptRaw({kind:'ordinary',event:next})
      const view=await store.captureContext({rawEnd:rawCut(session.seq),blockNumbers:[blockNumber(1)]})
      const sample=await store.acceptPrecheck({context:{dependsOnActivityId:view.dependsOnActivityId!,basisActivityId:view.basisActivityId,inputTokens:100,controlOverrides:null},history:{measurementActivityId:sealed.foregroundHistoryMeasurementActivityId},
        blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:100,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:20,prefixContextTokens:80}]})
      const before=derived(paths.databasePath),refs=await store.readSourceRefs({rawEnd:rawCut(session.seq),blockNumbers:[blockNumber(1)]}),notified=notifications.length
      const options=(seq:number)=>({surfaceOp:{op:'replace' as const,startSeq:SessionSeq(seq),endSeq:SessionSeq(seq)},sourceEventSeqs:[SessionSeq(seq)]})
      const rewrittenHead=session.append('system/message',{turn:1,step:1,message:createSystemMessage('actual SDK system rewrite')},options(head.seq))
      const actual=ordered.reserve(()=>structuredClone(rewrittenHead),input=>{
        const accepted=store.acceptRaw({kind:'ordinary',event:input})
        input.time+=100 // Facade must already have detached the entire persisted envelope.
        return accepted
      }),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      caller.abort(new Error('cancel only the caller wait'))
      await expect(waiting).rejects.toThrow('cancel only the caller wait')
      const firstAcceptance=await actual
      expect(firstAcceptance).toMatchObject({blockNumber:null,raw:{eventHash:canonicalJsonHash(rewrittenHead).hash,seq:rewrittenHead.seq}})
      const rewrittenRuntime=session.append('user/message',createUserMessage({source:JSON.parse('{"kind":"runtime-context"}'),content:[{type:'text',text:'actual SDK runtime rewrite'}]}),options(runtime.seq))
      const secondAcceptance=await ordered.reserve(()=>rewrittenRuntime,event=>store.acceptRaw({kind:'ordinary',event}))
      expect(secondAcceptance.blockNumber).toBeNull()
      expect(derived(paths.databasePath)).toEqual(before)
      const current=await store.readSourceRefs({rawEnd:rawCut(session.seq),blockNumbers:[blockNumber(1)]})
      expect(current.blocks).toEqual(refs.blocks);expect(current.blocks[0]!.receipt).toBeNull()
      expect((await store.readBlock({number:blockNumber(1)}))!.sample).toMatchObject({reducedContextTokens:null,minimalContextTokens:null}) // Raw evidence is not a fabricated four-tier sample.
      expect((await store.captureContext({rawEnd:rawCut(session.seq),blockNumbers:[]})).volume).toEqual({pendingTokens:80,pendingMeasurements:0})
      expect(sample.samples).toHaveLength(1)
      expect(notifications.slice(notified)).toEqual([
        {kind:'raw-event',activityId:firstAcceptance.raw.activityId,blockNumber:null},
        {kind:'raw-event',activityId:secondAcceptance.raw.activityId,blockNumber:null},
      ])
      const visible=buildReplacementCarrier({decisionKey:'not-authorized',ownerSessionId:'sdk-rewrites',choice:{blockNumber:1,hash:'A'.repeat(43),targetRepresentation:'reduced'},text:'prepared'})
      if(visible.role!=='user') throw new Error('Expected visible carrier')
      const carrier=session.append('user/message',visible,options(rewrittenRuntime.seq))
      await expect(store.acceptRaw({kind:'ordinary',event:carrier})).rejects.toThrow('authorized receipt')
      await expect(store.acceptRaw({kind:'ordinary',event:{...rewrittenHead,time:rewrittenHead.time+1}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(await store.acceptRaw({kind:'ordinary',event:rewrittenHead})).toEqual(firstAcceptance)
      expect(notifications).toHaveLength(notified+2);expect(derived(paths.databasePath)).toEqual(before)
      expect((await store.readIdentity()).sessionId).toBe(paths.sessionId)
      const queued=ordered.captureCurrent(()=>store.readSourceRefs({rawEnd:rawCut(rewrittenRuntime.seq+1),blockNumbers:[blockNumber(1)]})),drain=ordered.close()
      expect(await queued).toEqual(current);expect(await drain).toEqual([])
      expect(await store.close()).toEqual({release:'released',errors:[]})
      const reopened=SessionStore.open({guard,meterSignature:'rewrite-meter',onCommitted:change=>notifications.push(change)});resources.push(reopened)
      await reopened.ready
      expect(await reopened.readSourceRefs({rawEnd:rawCut(rewrittenRuntime.seq+1),blockNumbers:[blockNumber(1)]})).toEqual(current)
      expect(await reopened.acceptRaw({kind:'ordinary',event:rewrittenHead})).toEqual(firstAcceptance)
      expect(await reopened.acceptRaw({kind:'ordinary',event:rewrittenRuntime})).toEqual(secondAcceptance)
      expect(notifications).toHaveLength(notified+2)
    } finally {await Promise.all(resources.map(store=>store.close()));await guard?.release();await rm(directory,{recursive:true,force:true})}
  })
})

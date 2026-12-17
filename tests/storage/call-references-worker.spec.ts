import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { AssistantStreamAccumulator,createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { waitForExecution } from '../../src/runtime/execution.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall,finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, rawCut } from '../../src/storage/primitives.js'
import type { JsonValue } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { accountingFixture } from './accounting-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')

describe('real worker comparison/replay and quality readers',()=>{
  it('fixes references before IO, reads addressed replay, keeps cancellation separate from exit and reopens; broken promised input source is fatal',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-call-reference-worker-')),f=accountingFixture(),resources:Store[]=[]
    try {
      const fore=f.fore(),stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
      const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
      const foreEnd=finishForegroundCall(f.db,{startActivityId:fore.startActivityId,source:'live',inputTokens:100,pullObserved:true,end:{kind:'committed',event,endPayload:null}}).acceptance
      // The task is an explicit complete prior source counterpart. Actual call start/end and
      // parts below use domain commands; this is not a model/summary-publication fixture.
      const instruction=canonicalJsonHash('reader instruction'),task=f.a('summary-batch-start'),seal=f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId!
      f.db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(instruction.hash,instruction.json)
      f.db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(task,seal,task-1,instruction.hash)
      f.db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(task)
      const common={taskStartActivityId:activityId(task),route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},
        cacheInput:{referenceStatus:'none' as const,referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1' as const}}
      const original=beginMaintenanceCall(f.db,{...common,baseCallStartActivityId:null,parts:[{payload:'root local input'}]})
      const replay=createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'text',text:'actual replay'},{type:'reasoning',text:'large unrequested body '.repeat(10000)}]}) as unknown as JsonValue
      const response=finishMaintenanceCall(f.db,{startActivityId:original.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'actual replay'},{type:'reasoning',text:'large unrequested body '.repeat(10000)}],replayMessage:replay,retainedToolCalls:[]}}).acceptance
      const local='only repair input',repair=beginMaintenanceCall(f.db,{...common,baseCallStartActivityId:original.startActivityId,parts:[{responseEndActivityId:response.endActivityId},{payload:local}]})
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'accounting'),guard={paths,assertHeld(){}}
      await backup(f.db,paths.databasePath)
      const changes:StoreCommit[]=[],store=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});resources.push(store);await store.ready
      const cut=Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1
      expect((await store.captureContext({rawEnd:rawCut(cut),blockNumbers:[]})).quality).toMatchObject({current:{activityId:f.initial.contextMeasurementActivityId},baseline:{activityId:f.initial.contextMeasurementActivityId},firstExhaustion:null})
      const selection={route:{provider:'p',model:'m'},price:f.rule(),excludedUnpulledStartActivityIds:[]},actual=store.captureCallReferences(selection),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      selection.route.provider='future';caller.abort(new Error('comparison waiter cancelled'))
      await expect(waiting).rejects.toThrow('comparison waiter cancelled')
      const closing=store.close(),fixed=await actual
      expect(fixed.cache).toEqual({kind:'call',callStartActivityId:repair.startActivityId,qualification:'uncertain'})
      expect(fixed.hot).toMatchObject({kind:'call',callStartActivityId:fore.startActivityId,settlement:{activityId:foreEnd.endActivityId}})
      const originalCut=Number(f.db.prepare('SELECT endTagSeq FROM blocks WHERE number=1').get()!.endTagSeq)+1
      expect(fixed.inputs.filter(input=>input.purpose==='summary').every(input=>input.rawEnd===originalCut)).toBe(true)
      expect(originalCut).toBeLessThan(cut)
      expect(Object.isFrozen(fixed.inputs[0]!.generationOptions)).toBe(true)
      expect(await closing).toEqual({release:'released',errors:[]});expect(changes).toEqual([])
      const reopened=SessionStore.open({guard,meterSignature:'meter'});resources.push(reopened);await reopened.ready
      expect(await reopened.captureCallReferences({...selection,route:{provider:'p',model:'m'}})).toEqual(fixed)
      expect(await reopened.readMaintenanceReplays({endActivityIds:[response.endActivityId]})).toEqual([{endActivityId:response.endActivityId,replayMessage:replay}])
      await expect(reopened.captureCallReferences({...selection,route:{provider:'p',model:'m'},excludedUnpulledStartActivityIds:[original.startActivityId]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(reopened.readMaintenanceReplays({endActivityIds:[response.endActivityId,response.endActivityId]})).rejects.toThrow('repeats')
      expect((await reopened.readIdentity()).sessionId).toBe('accounting')
      expect(await reopened.close()).toEqual({release:'released',errors:[]})
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {corrupt.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(canonicalJsonHash(local).hash)} finally {corrupt.close()}
      const damaged=SessionStore.open({guard,meterSignature:'meter'});resources.push(damaged);await damaged.ready
      await expect(damaged.captureCallReferences({...selection,route:{provider:'p',model:'m'}})).rejects.toThrow('promised local payload')
      const closed=await damaged.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
    } finally {await Promise.all(resources.map(store=>store.close()));f.db.close();await rm(directory,{recursive:true,force:true})}
  })
})

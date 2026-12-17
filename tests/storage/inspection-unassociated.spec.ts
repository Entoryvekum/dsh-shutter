import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantStreamAccumulator,createAssistantMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe,expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { beginForegroundCall } from '../../src/storage/accounting/call-starts.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { readSessionFileContents } from '../../src/storage/core/file-inspection-domain.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'

async function fixture() {
  const directory=await mkdtemp(join(tmpdir(),'shutter-inspection-unassociated-')),paths=sessionPaths(await materializeStorageRoot(directory),'gap-recovery')
  const db=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true}),session=testSession(SessionId(paths.sessionId))
  const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
  initializeSession(db,paths,'gap-meter',prepareInitialization({rawEvents:[],routes:[{provider:'p',model:'m',price}]}))
  const read=()=>readSessionFileContents(db,{sessionId:paths.sessionId,meterSignature:'gap-meter'})
  // Real source/fact commands with controlled local input/history observations. This does
  // not claim Native/model IO or a production resume/DSH publication was executed.
  const context=()=>{
    const fixed=captureContext(db,{rawEnd:rawCut(session.seq),blockNumbers:[]})
    return {fixed,accepted:acceptPrecheck(db,{context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,inputTokens:100,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:100,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(session.seq),anchorOffset:0}},blocks:[]}).acceptance}
  }
  return {db,session,price,read,context,async close(){db.close();await rm(directory,{recursive:true,force:true})}}
}
describe('role inspection quality provenance after lost no-start output',()=>{
  it('accepts genuine initialized gap/R02 evidence before the first ordinary baseline, even with complete independent provider usage',async()=>{
    const f=await fixture()
    try {
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}})
      acceptRaw(f.db,{kind:'ordinary',event:header})
      const stream=new AssistantStreamAccumulator()
      stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:12,outputTokens:3}}})
      stream.push({time:2,chunk:{type:'finish',reason:{kind:'stop'}}})
      const event=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'text',text:'actual no-start output'}]}),stream:[...stream.snapshot()]},{surfaceOp:'append'})
      const raw=acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw
      acceptProviderCallEntry(f.db,{dependsOnActivityId:raw.activityId,quantities:{uncachedInput:12,cacheRead:0,cacheWrite:0,output:3}})
      expect(f.db.prepare('SELECT 1 FROM foreground_requests LIMIT 1').get()).toBeUndefined()
      expect(f.db.prepare('SELECT 1 FROM local_measurements WHERE baselineMeasurementActivityId IS NOT NULL LIMIT 1').get()).toBeUndefined()
      expect(f.db.prepare('SELECT calls,unassociatedSettlements,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get()).toEqual({calls:1n,unassociatedSettlements:1n,localIncompleteCalls:1n,providerIncompleteCalls:1n})
      expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,hasBillingEvidence FROM foreground_settlements').get()).toEqual({priceActivityId:null,tierOrdinal:null,hasBillingEvidence:1n})
      expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,output FROM provider_measurements').get()).toEqual({priceActivityId:null,tierOrdinal:null,uncachedInput:12n,output:3n})
      expect(f.db.prepare('SELECT 1 FROM provider_prefixes LIMIT 1').get()).toBeUndefined()
      expect(f.db.prepare('SELECT 1 FROM quality_usage_totals LIMIT 1').get()).toBeUndefined()
      expect(f.read()).toMatchObject({kind:'target',rawEnd:2})
      const first=f.context()
      expect(f.db.prepare('SELECT baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(first.accepted.contextMeasurementActivityId)!.baselineMeasurementActivityId).toBe(BigInt(first.accepted.contextMeasurementActivityId))
      expect(f.read()).toMatchObject({kind:'target',rawEnd:2})
      expect(f.db.prepare('SELECT priceActivityId,tierOrdinal FROM provider_measurements').get()).toEqual({priceActivityId:null,tierOrdinal:null})
      expect(f.db.prepare('SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get()).toEqual({localIncompleteCalls:1n,providerIncompleteCalls:1n})
    } finally {await f.close()}
  })
  it('rejects a real managed start whose promised adopted baseline was damaged',async()=>{
    const f=await fixture()
    try {
      acceptRaw(f.db,{kind:'ordinary',event:f.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual managed input'}]}),{surfaceOp:'append'})})
      const first=f.context()
      beginForegroundCall(f.db,{route:{provider:'p',model:'m'},price:f.price,inputBasisActivityId:first.fixed.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:100,
        cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})
      expect(f.read()).toMatchObject({kind:'target'})
      f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(first.accepted.contextMeasurementActivityId)
      expect(()=>f.read()).toThrow('adopted initial quality baseline')
      expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1n)
    } finally {await f.close()}
  })
})

import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantStreamAccumulator,createAssistantMessage,createUserMessage,ToolCallId } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import { createBlockStart,createBlockEnd,readBlockTag } from '../../src/source/block-tag.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary } from '../../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { BeginDecisionTask } from '../../src/storage/maintenance/maintenance-types.js'
import type { RetentionLevel } from '../../src/storage/primitives.js'
import type { RequestControlOverrides } from '../../src/call/request-controls.js'
import { auditFixture } from '../preparation-record-fixture.js'

/** Complete current-file source fixture. All initialization/raw/seal/context/summary/sample
 * facts use actual commands; response and token IO observations are controlled local values,
 * not assertions that a real model or Native encoded the scripted values. */
export async function decisionTaskFixture(options:{originalText?:string;count?:number;protectLast?:boolean;retention?:RetentionLevel;controls?:RequestControlOverrides;openTool?:boolean;session?:Session}={}) {
  if(options.session!==undefined&&options.session.id!=='decision-source') throw new TypeError('Decision fixture Session has another actual identity')
  const directory=await mkdtemp(join(tmpdir(),'shutter-decision-task-')),paths=sessionPaths(await materializeStorageRoot(directory),'decision-source')
  const db=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true}),session=options.session??testSession(SessionId(paths.sessionId))
  const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
  initializeSession(db,paths,'decision-meter',prepareInitialization({rawEvents:[],routes:[{provider:'p',model:'m',price}]}))
  const count=options.count??2,seals:ReturnType<typeof sealBlock>['acceptance'][]=[],hashes:string[]=[]
  const ordinary=(event:unknown)=>acceptRaw(db,{kind:'ordinary',event})
  const user=(value:string)=>ordinary(session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:value}]}),{surfaceOp:'append'}))
  for(let number=1;number<=count+1;number++) {
    const hash=Buffer.alloc(32,number).toString('base64url'),tag=createBlockStart(number,hash);hashes.push(hash)
    ordinary(session.append('user/message',tag,{surfaceOp:'append'}))
    if(number>count) break
    user((options.originalText ?? 'original ')+number)
    if(number===1&&options.openTool) {
      const header=session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});ordinary(header)
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'tool-calls'}}})
      const event=session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'reasoning',text:'Valid reasoning permits this tool to span the real block seals.'},{type:'tool-call',id:ToolCallId('task-spanning-tool'),name:'read',arguments:'{}'}]}),stream:[...stream.snapshot()]},{surfaceOp:'append'})
      acceptRaw(db,{kind:'unassociated-settlement',event,requestHeader:header})
    }
    const end=session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'});ordinary(end)
    seals.push(sealBlock(db,{blockNumber:blockNumber(number),endEvent:end,history:{tokens:number*5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(session.seq),anchorOffset:0}}).acceptance)
  }
  if(!options.protectLast) user('current open-block user')
  const fixed=captureContext(db,{rawEnd:rawCut(session.seq),blockNumbers:[]})
  const source={context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:300,controlOverrides:options.controls??null},
    history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:count*5000+1000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(session.seq),anchorOffset:0}}}
  acceptPrecheck(db,{...source,blocks:[]})
  const batch=beginSummaryBatch(db,{kind:'fresh',sourceEndActivityId:seals.at(-1)!.sealActivityId,basisActivityId:fixed.basisActivityId,instruction:'original summary instruction',blockNumbers:seals.map(seal=>seal.blockNumber)})!
  const call=beginMaintenanceCall(db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual original summary input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const end=finishMaintenanceCall(db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'complete scripted records'}],replayMessage:null,retainedToolCalls:null}}).acceptance
  const validation=recordSummaryValidation(db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:seals.map(seal=>({blockNumber:seal.blockNumber,status:'accepted',reason:null}))})
  const completed=completeSummary(db,{batchStartActivityId:batch.batchStartActivityId,results:seals.map((seal,index)=>({blockNumber:seal.blockNumber,acceptedAtValidationActivityId:validation.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:options.retention??0,audit:auditFixture(seal.blockNumber,hashes[index]!,'reduced','minimal',options.retention??0)}))}).acceptance
  // Original I was fixed before the real background summary. This is the approved late
  // initial-summary hypothesis: sample/rating A>b_I, without pretending they existed at b_I.
  const accepted=acceptPrecheck(db,{...source,blocks:seals.map(seal=>({blockNumber:seal.blockNumber,sourceRepresentation:'raw',ratingActivityId:completed.completionActivityId,rawContextTokens:120,reducedContextTokens:60,minimalContextTokens:30,hiddenContextTokens:10,prefixContextTokens:5}))}).acceptance
  const input:BeginDecisionTask={contextMeasurementActivityId:accepted.contextMeasurementActivityId,schedulingRoute:{provider:'p',model:'m'},force:false,targets:accepted.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId}))}
  return {db,paths,session,source,seals,accepted,input,call,end,user,ordinary,price,
    async close(){db.close();await rm(directory,{recursive:true,force:true})}}
}

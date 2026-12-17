import { AssistantStreamAccumulator,createAssistantMessage,createSystemMessage,createToolResultMessage,createUserMessage,ToolCallId } from '@deepseek-ai/dsh-llm'
import { adoptSessionEvent,SessionSeq } from '@deepseek-ai/dsh-session'
import { describe,expect,it } from 'vitest'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { readSourceRefs } from '../../src/storage/reads/reads.js'
import { SESSION_TABLE_NAMES } from '../../src/storage/core/schema.js'
import { blockNumber, rawCut } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'

function rewrite(seq:number) {return {surfaceOp:{op:'replace' as const,startSeq:SessionSeq(seq),endSeq:SessionSeq(seq)},sourceEventSeqs:[SessionSeq(seq)]}}
/** Full current table snapshots prove the absence of unrelated state changes, not an input
 * to production. The fixture's prior finishes/after are explicitly typed source counterparts. */
function derived(f:ReturnType<typeof accountingFixture>) {
  return Object.fromEntries(SESSION_TABLE_NAMES.filter(table=>table!=='activities'&&table!=='raw_events').map(table=>[table,f.db.prepare('SELECT * FROM '+table).all()]))
}

// The loop's runtime-context source augmentation is in an unexported type module. Its real
// persisted source JSON goes through public message creation and Session validation here.
describe('ordinary SDK rewrites are raw facts, distinct from Shutter receipts',()=>{
  it('retains original source members, first sample, waiting and raw clock across public system/runtime rewrites',()=>{
    const f=accountingFixture()
    try {
      // RuntimeContextProjection currently appends snapshots. Public Session replacement is
      // nevertheless legitimate; this tests SQL classification, not a loop producer claim.
      const check=acceptPrecheck(f.db,{...f.input(),blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,
        rawContextTokens:100,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:20,prefixContextTokens:80}]}).acceptance
      const runtime=f.session.append('user/message',createUserMessage({source:JSON.parse('{"kind":"runtime-context"}'),content:[{type:'text',text:'original runtime'}]}),{surfaceOp:'append'})
      f.ordinary(runtime)
      const refs=readSourceRefs(f.db,{blockNumbers:[blockNumber(1),blockNumber(2)],rawEnd:rawCut(f.session.seq)}).blocks,before=derived(f)
      const events=[f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('new system prompt')},rewrite(1)),
        f.session.append('user/message',createUserMessage({source:JSON.parse('{"kind":"runtime-context"}'),content:[{type:'text',text:'new runtime'}]}),rewrite(runtime.seq))]
      for(const event of events) {
        const result=f.ordinary(event)
        expect(result).toMatchObject({changed:true,acceptance:{blockNumber:null,raw:{seq:event.seq,eventType:event.type,eventHash:canonicalJsonHash(event).hash}}})
        expect(derived(f)).toEqual(before)
        const activities=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
        expect(f.ordinary(event)).toEqual({...result,changed:false})
        expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(activities)
      }
      expect(readSourceRefs(f.db,{blockNumbers:[blockNumber(1),blockNumber(2)],rawEnd:rawCut(f.session.seq)}).blocks).toEqual(refs)
      expect(f.db.prepare('SELECT volumeMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number=1').get())
        .toEqual({volumeMeasurementActivityId:BigInt(check.samples[0]!.activityId),unpreparedMeasurementActivityId:BigInt(check.samples[0]!.activityId)})
      expect(()=>f.ordinary({...events[0]!,time:events[0]!.time+1})).toThrow('Conflicting accepted raw')
      expect(derived(f)).toEqual(before)
    } finally {f.db.close()}
  })

  it('does not turn event-local assistant rewrite usage or tool copies into a new settlement or protection',()=>{
    const f=accountingFixture()
    try {
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
      const accumulator=new AssistantStreamAccumulator()
      accumulator.push({time:1,chunk:{type:'usage',usage:{inputTokens:5,outputTokens:2}}});accumulator.push({time:2,chunk:{type:'finish',reason:{kind:'stop'}}})
      const event=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'text',text:'real original response'}]}),stream:[...accumulator.snapshot()]},{surfaceOp:'append'})
      acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header})
      // Public adoption verifies the event-local shape. Current Session.append additionally
      // forbids assistant sourceEventSeqs while full replacement needs them, so this narrow
      // classification counterpart is not claimed as an emitted SDK/full-prefix operation.
      const copy=adoptSessionEvent({...event,seq:SessionSeq(f.session.seq),surfaceOp:rewrite(event.seq).surfaceOp,
        data:{...event.data,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'tool-call',id:ToolCallId('copy-not-executed'),name:'copied',arguments:'{}'}]})}})
      const before=derived(f),activities=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>acceptRaw(f.db,{kind:'unassociated-settlement',event:copy,requestHeader:header})).toThrow('not an actual append-origin settlement')
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(activities)
      expect(()=>f.ordinary(copy)).toThrow('exact linked or unassociated source')
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(activities)
      expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(copy.seq)).toBeUndefined()
      expect(derived(f)).toEqual(before)
      expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(1n)
      expect(f.db.prepare('SELECT COUNT(*) n FROM tool_calls').get()!.n).toBe(0n)
      expect(f.db.prepare('SELECT 1 FROM block_sources WHERE seq=?').get(copy.seq)).toBeUndefined()
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {f.db.close()}
  })

  it('keeps the real tool close and original result identity when public Session rewrites only its content',()=>{
    const f=accountingFixture()
    try {
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
      const callId=ToolCallId('real-executed'),accumulator=new AssistantStreamAccumulator()
      accumulator.push({time:1,chunk:{type:'finish',reason:{kind:'tool-calls'}}})
      const call=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'tool-call',id:callId,name:'executed',arguments:'{}'}]}),stream:[...accumulator.snapshot()]},{surfaceOp:'append'})
      acceptRaw(f.db,{kind:'unassociated-settlement',event:call,requestHeader:header})
      const result=f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId,content:[{type:'text',text:'original result'}],isError:false})},{surfaceOp:'append'})
      const accepted=f.ordinary(result),before=derived(f)
      const changed=f.session.append('tool/result',{...result.data,message:{...result.data.message,content:[{type:'text',text:'SDK rewritten result'}]}},rewrite(result.seq))
      expect(f.ordinary(changed)).toMatchObject({changed:true,acceptance:{blockNumber:null}})
      expect(derived(f)).toEqual(before)
      expect(f.db.prepare('SELECT resultEventActivityId FROM tool_calls WHERE toolCallId=?').get(callId)!.resultEventActivityId).toBe(BigInt(accepted.acceptance.raw.activityId))
      expect(f.session.surface.nodes).not.toContain(result.seq);expect(f.session.surface.nodes).toContain(changed.seq)
    } finally {f.db.close()}
  })

  it('returns the actual Shutter receipt after a later ordinary rewrite without calling it the current surface',()=>{
    const f=accountingFixture()
    try {
      const after=f.installAfter(),receipt=f.session.seq-1
      const original=readSourceRefs(f.db,{blockNumbers:[blockNumber(1)],rawEnd:rawCut(f.session.seq)}).blocks[0]!
      expect(original.receipt).toMatchObject({activityId:after.receiptActivityId,seq:receipt})
      const event=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('ordinary SDK projection shadows the carrier')},rewrite(receipt))
      f.ordinary(event)
      const current=readSourceRefs(f.db,{blockNumbers:[blockNumber(1)],rawEnd:rawCut(f.session.seq)}).blocks[0]!
      expect(current).toEqual(original)
      expect(f.session.surface.nodes).toContain(event.seq);expect(f.session.surface.nodes).not.toContain(receipt)
      expect(f.db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(1n)
    } finally {f.db.close()}
  })

  it.each(['broken-visible','broken-hidden','old-transition','marked-append'] as const)('rejects %s markers atomically instead of accepting an ordinary rewrite',fault=>{
    const f=accountingFixture()
    try {
      const valid=buildReplacementCarrier({decisionKey:'decision',ownerSessionId:'accounting',choice:{blockNumber:1,hash:'A'.repeat(43),targetRepresentation:fault==='broken-hidden' ? 'hidden' : 'reduced'},text:fault==='broken-hidden' ? null : 'prepared'})
      const input=JSON.parse(JSON.stringify(valid))
      if(fault==='broken-hidden') input.source.shutter.ownerSessionId=''
      if(fault==='broken-visible') delete input.source.decisionKey
      if(fault==='old-transition') input.source.transition={decisionKey:'old'}
      const options=fault==='marked-append' ? {surfaceOp:'append' as const} : rewrite(1)
      const event=input.role==='system' ? f.session.append('system/message',{turn:1,step:1,message:input},options) : f.session.append('user/message',input,options)
      const before=derived(f),activities=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,raw=f.db.prepare('SELECT COUNT(*) n FROM raw_events').get()!.n
      expect(()=>f.ordinary(event)).toThrow(TypeError)
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(activities)
      expect(f.db.prepare('SELECT COUNT(*) n FROM raw_events').get()!.n).toBe(raw)
      expect(derived(f)).toEqual(before)
    } finally {f.db.close()}
  })
})

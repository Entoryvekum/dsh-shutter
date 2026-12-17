import { describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptLocalCallEntry,acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { finishForegroundCall } from '../../src/storage/accounting/call-ends.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { PENDING_CALL_PAGE_SQL,preparePendingCallCalculations,readForegroundRecoveryReference,readPendingCallCalculations } from '../../src/storage/reads/pending-call-reads.js'
import { activityId } from '../../src/storage/primitives.js'
import type { ReadPendingCallCalculations } from '../../src/storage/reads/pending-call-reads.js'
import { overviewFixture } from './overview-fixture.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

const selection:ReadPendingCallCalculations={afterStartActivityId:null,limit:1}

describe('indexed actual call calculation and foreground recovery references',()=>{
  it('pages whole real calls, preserves unknown calculator obligations, and consumes each suite only with its actual accepted entry',async()=>{
    const f=await overviewFixture()
    try {
      const first=f.fore(),originalBasis=Number(f.db.prepare('SELECT inputBasisActivityId FROM foreground_requests WHERE startActivityId=?').get(first.startActivityId)!.inputBasisActivityId)
      const end=f.finish(first),summary=f.summary(),open=f.fore()
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,initial=readPendingCallCalculations(f.db,selection)
      expect(initial.items).toEqual([{startActivityId:first.startActivityId,inputBasisActivityId:originalBasis,purpose:'foreground',end:{activityId:end.endActivityId,kind:'committed',raw:end.raw},calculators:['local','provider']}])
      expect(initial.items[0]!.inputBasisActivityId).toBeLessThan(initial.basisActivityId)
      expect(initial.hasMore).toBe(true);expect(initial.nextCursor).toBe(first.startActivityId)
      const second=readPendingCallCalculations(f.db,{...selection,afterStartActivityId:initial.nextCursor})
      expect(second.items).toMatchObject([{startActivityId:summary.call.startActivityId,purpose:'summary',end:{activityId:summary.end.endActivityId,kind:'error',raw:null},calculators:['local','provider']}])
      expect(second.hasMore).toBe(false)
      expect(readPendingCallCalculations(f.db,{...selection,afterStartActivityId:second.nextCursor}).items).toEqual([])
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      acceptLocalCallEntry(f.db,{dependsOnActivityId:end.endActivityId,inputTokens:100,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:100})
      expect(readPendingCallCalculations(f.db,selection).items[0]!.calculators).toEqual(['provider'])
      acceptProviderCallEntry(f.db,{dependsOnActivityId:end.endActivityId,quantities:null})
      expect(readPendingCallCalculations(f.db,selection).items[0]!.startActivityId).toBe(summary.call.startActivityId)
      expect(readForegroundRecoveryReference(f.db).latest).toMatchObject({startActivityId:open.startActivityId,end:null})
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })

  it('returns the actual decision purpose without reading its large response material',async()=>{
    const f=await decisionEconomicFixture()
    try {
      const {call,end}=f.task(),prepare=f.db.prepare.bind(f.db),queries:string[]=[]
      const spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      try {expect(readPendingCallCalculations(f.db,{...selection,limit:10}).items.find(item=>item.startActivityId===call.startActivityId)).toMatchObject({startActivityId:call.startActivityId,purpose:'decision',end:{activityId:end.endActivityId,kind:'complete',raw:null}})}
      finally {spy.mockRestore()}
      expect(queries.some(sql=>/assembledResponseJson|streamOutcomeJson|payloadJson|replayMessageJson/.test(sql))).toBe(false)
    } finally {await f.close()}
  })

  it('keeps historical NULL participation and unknown input provider-only pending, and never enumerates an R02 as a call',async()=>{
    const f=await overviewFixture()
    try {
      expect(readForegroundRecoveryReference(f.db).latest).toBeNull()
      const call=f.fore(),end=finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'continuous-recovery',inputTokens:null,pullObserved:null,end:{kind:'abandoned',terminal:{error:'historical send observation unavailable'}}}).acceptance
      const page=readPendingCallCalculations(f.db,selection)
      expect(page.items).toMatchObject([{startActivityId:call.startActivityId,end:{activityId:end.endActivityId,kind:'abandoned',raw:null},calculators:['provider']}])
      expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endPullObserved).toBeNull()
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:20,outputTokens:5,cacheReadTokens:0,cacheWriteTokens:0}}})
      const raw=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
      const {acceptRaw}=await import('../../src/storage/core/raw.js')
      const r02=acceptRaw(f.db,{kind:'unassociated-settlement',event:raw,requestHeader:header}).acceptance.raw
      acceptProviderCallEntry(f.db,{dependsOnActivityId:r02.activityId,quantities:{uncachedInput:20,cacheRead:0,cacheWrite:0,output:5}})
      expect(readPendingCallCalculations(f.db,selection).items).toEqual(page.items)
      expect(f.db.prepare('SELECT priceActivityId,tierOrdinal FROM provider_measurements WHERE dependsOnActivityId=?').get(r02.activityId)).toEqual({priceActivityId:null,tierOrdinal:null})
      expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1n)
    } finally {await f.close()}
  })

  it('returns the last overall foreground start even when an older lost intent remains open',async()=>{
    const f=await overviewFixture()
    try {
      const lost=f.fore(),latest=f.fore(),end=f.finish(latest,100,false),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(readForegroundRecoveryReference(f.db).latest).toMatchObject({startActivityId:latest.startActivityId,rawEnd:f.session.seq,end:{activityId:end.endActivityId,kind:'abandoned'}})
      expect(f.db.prepare('SELECT endActivityId FROM foreground_requests WHERE startActivityId=?').get(lost.startActivityId)!.endActivityId).toBeNull()
      expect(readPendingCallCalculations(f.db,selection).items).toEqual([])
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    } finally {await f.close()}
  })

  it.each(['missing-start','wrong-parent','missing-end','no-pull','accepted-local','accepted-provider'] as const)('fails a promised pending source rather than silently filtering it (%s)',async damage=>{
    const f=await overviewFixture()
    try {
      const call=f.fore(),end=f.finish(call)
      f.db.exec('PRAGMA foreign_keys=OFF;PRAGMA ignore_check_constraints=ON')
      if(damage==='missing-start') f.db.prepare('DELETE FROM foreground_requests WHERE startActivityId=?').run(call.startActivityId)
      if(damage==='wrong-parent') {f.db.prepare('DELETE FROM activities WHERE activityId=?').run(call.startActivityId);f.db.prepare("INSERT INTO activities(activityId,kind) VALUES (?,'enrollment')").run(call.startActivityId)}
      if(damage==='missing-end') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(end.endActivityId)
      if(damage==='no-pull') {
        const row=f.db.prepare('SELECT * FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!
        f.db.prepare('DELETE FROM foreground_requests WHERE startActivityId=?').run(call.startActivityId)
        f.db.prepare(`INSERT INTO foreground_requests(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.entries(row).map(([key,value])=>key==='endPullObserved' ? 0:value))
      }
      if(damage==='accepted-local') {acceptLocalCallEntry(f.db,{dependsOnActivityId:end.endActivityId,inputTokens:100,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:100});f.db.prepare("INSERT INTO pending_call_calculations VALUES (?,'local')").run(call.startActivityId)}
      if(damage==='accepted-provider') {acceptProviderCallEntry(f.db,{dependsOnActivityId:end.endActivityId,quantities:null});f.db.prepare("INSERT INTO pending_call_calculations VALUES (?,'provider')").run(call.startActivityId)}
      const frozen=f.db.prepare('SELECT * FROM pending_call_calculations').all(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>readPendingCallCalculations(f.db,selection)).toThrow(Error)
      expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual(frozen)
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    } finally {await f.close()}
  })

  it.each(['basis','price','cache','parent'] as const)('fails broken original foreground candidate sources (%s)',async damage=>{
    const f=await overviewFixture()
    try {
      const call=f.fore();f.db.exec('PRAGMA foreign_keys=OFF')
      if(damage==='basis') f.db.prepare('DELETE FROM activities WHERE activityId=(SELECT inputBasisActivityId FROM foreground_requests WHERE startActivityId=?)').run(call.startActivityId)
      if(damage==='price') f.db.prepare('DELETE FROM price_adoptions WHERE activityId=?').run(call.originalPriceActivityId)
      if(damage==='cache') f.db.prepare('DELETE FROM call_cache_inputs WHERE callStartActivityId=?').run(call.startActivityId)
      if(damage==='parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(call.startActivityId)
      expect(()=>readForegroundRecoveryReference(f.db)).toThrow(Error)
    } finally {await f.close()}
  })

  it('bounds enumeration by pending identities despite large nonpending history and cold response bytes',async()=>{
    const f=await overviewFixture()
    try {
      // Real no-pull starts/ends are not obligations. Their number must not affect this
      // page's selected-call/source checks or read any unrelated large response column.
      for(let i=0;i<128;i++) f.finish(f.fore(),100,false)
      const summary=f.summary()
      const large=beginMaintenanceCall(f.db,{taskStartActivityId:summary.task,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'another actual input'}],
        cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
      finishMaintenanceCall(f.db,{startActivityId:large.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'cold '.repeat(131072)}],retainedToolCalls:null,replayMessage:null}})
      const prepare=f.db.prepare.bind(f.db),queries:string[]=[],spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      try {expect(readPendingCallCalculations(f.db,selection).items.map(item=>item.startActivityId)).toEqual([summary.call.startActivityId])} finally {spy.mockRestore()}
      expect(queries.filter(sql=>sql===PENDING_CALL_PAGE_SQL)).toHaveLength(1)
      expect(queries.filter(sql=>sql.startsWith('SELECT calculator FROM pending_call_calculations'))).toHaveLength(1)
      expect(queries.some(sql=>/payloadJson|assembledResponseJson|streamOutcomeJson|replayMessageJson/.test(sql))).toBe(false)
      const plan=prepare('EXPLAIN QUERY PLAN '+PENDING_CALL_PAGE_SQL).all(0,2).map(row=>String(row.detail)).join('\n')
      expect(plan).toMatch(/SEARCH pending_call_calculations USING COVERING INDEX .*\(callStartActivityId>\?\)/)
      expect(plan).not.toMatch(/TEMP B-TREE|SCAN (?:foreground_requests|maintenance_calls|activities)/)
      queries.length=0
      const referenceSpy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      try {expect(readForegroundRecoveryReference(f.db).latest).not.toBeNull()}finally {referenceSpy.mockRestore()}
      const latest=queries.find(sql=>sql.includes('FROM foreground_requests ORDER BY startActivityId DESC LIMIT 1'))!
      expect(latest).toBeDefined();expect(latest).not.toMatch(/WHERE.*endActivityId IS NULL/)
      const bytecode=prepare('EXPLAIN '+latest).all().map(row=>row.opcode)
      expect(bytecode).toContain('Last');expect(bytecode).toContain('DecrJumpZero');expect(bytecode).not.toContain('Sort')
      expect(queries.some(sql=>/generationOptionsJson|payloadJson|assembledResponseJson|streamOutcomeJson|replayMessageJson/.test(sql))).toBe(false)
    } finally {await f.close()}
  })

  it('detaches page inputs and rejects malformed selectors',()=>{
    const input={afterStartActivityId:activityId(1),limit:1},fixed=preparePendingCallCalculations(input)
    input.limit=2;expect(fixed.limit).toBe(1)
    for(const bad of [null,{}, {...selection,afterStartActivityId:0},{...selection,limit:0},{...selection,limit:1001},{...selection,limit:1.5},{...selection,extra:1}]) expect(()=>preparePendingCallCalculations(bad as ReadPendingCallCalculations)).toThrow(TypeError)
  })
})

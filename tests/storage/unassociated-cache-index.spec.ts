import { afterEach,describe,expect,it } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { adoptRoutePrice } from '../../src/storage/accounting/prices.js'
import { validateSessionSchema } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{for(const f of fixtures.splice(0)) f.db.close()})

describe('potential cache input suffix independent of H evidence',()=>{
  it('retains real unassociated no-billing failures and searches only the selected route/range among interference',()=>{
    const f=accountingFixture();fixtures.push(f)
    const failure=()=>{
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'error',failure:{code:'provider',message:'observed failure; actual participation remains unknown'}}}})
      const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
      return acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw.activityId
    }
    const old=failure(),selected=failure(),route=Number(f.db.prepare("SELECT routeId FROM routes WHERE provider='p' AND model='m'").get()!.routeId)
    expect(f.db.prepare('SELECT hasBillingEvidence,priceActivityId,tierOrdinal,routeEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(selected))
      .toEqual({hasBillingEvidence:0n,priceActivityId:null,tierOrdinal:null,routeEvidenceOrdinal:null})
    const other=transaction(f.db,true,()=>adoptRoutePrice(f.db,{provider:'other',model:'route'},f.rule()))
    const original=Number(f.db.prepare('SELECT activityId FROM price_adoptions WHERE routeId=? ORDER BY activityId DESC LIMIT 1').get(route)!.activityId)
    let seq=Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1
    // Complete typed source counterparts are planner interference only. They do not claim
    // actual model calls, billing acceptance or that this mixed fixture is a published target.
    transaction(f.db,true,()=>{
      for(let index=1;index<=1000;index++) {
        const start=f.a('foreground-request-start')
        f.db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,?,?,'{}')").run(start,route,selected)
        const classified=f.a('raw-event',start);f.db.prepare("INSERT INTO raw_events VALUES (?,?,'assistant/attempt',?)").run(classified,seq++,'a'.repeat(64))
        f.db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='committed',endPullObserved=1 WHERE startActivityId=?").run(classified,start)
        f.db.prepare('INSERT INTO foreground_settlements VALUES (?,?,1,?,0,?,?,?)').run(classified,route,original,index,index,index)
        const unknown=f.a('raw-event');f.db.prepare("INSERT INTO raw_events VALUES (?,?,'assistant/attempt',?)").run(unknown,seq++,'b'.repeat(64))
        f.db.prepare('INSERT INTO foreground_settlements VALUES (?,?,0,NULL,NULL,NULL,NULL,NULL)').run(unknown,other.routeId)
      }
    })
    const upper=Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)
    const sql='SELECT eventActivityId,hasBillingEvidence FROM foreground_settlements WHERE routeId=? AND priceActivityId IS NULL AND eventActivityId>? AND eventActivityId<=? ORDER BY eventActivityId'
    expect(f.db.prepare(sql).all(route,old,upper)).toEqual([{eventActivityId:BigInt(selected),hasBillingEvidence:0n}])
    expect(f.db.prepare(sql).all(route,selected,upper)).toEqual([])
    const plan=f.db.prepare('EXPLAIN QUERY PLAN '+sql).all(route,old,upper).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH foreground_settlements USING INDEX foreground_settlements_unassociated_route \(routeId=\? AND eventActivityId>\? AND eventActivityId<\?\)/)
    expect(plan).not.toContain('SCAN');expect(plan).not.toContain('TEMP B-TREE')
    const definition=String(f.db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='foreground_settlements_unassociated_route'").get()!.sql)
    expect(definition).toContain('WHERE priceActivityId IS NULL');expect(definition).not.toContain('hasBillingEvidence')
    expect(()=>validateSessionSchema(f.db)).not.toThrow();expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
})

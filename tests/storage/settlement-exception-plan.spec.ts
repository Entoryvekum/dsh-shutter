import { describe,expect,it } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { accountingFixture } from './accounting-fixture.js'

describe('distinct route and global exception read budgets',()=>{
  it('probes only one route partial range despite classified and other-route interference; global H still ranges the actual cross-route E set',()=>{
    const f=accountingFixture()
    try {
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'other',model:'other'}}});f.ordinary(header)
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
      const other:number[]=[]
      // Real source transactions create both classes of interference. We assert the physical
      // query predicates/plan and exact addressed set, never infer complexity from elapsed time.
      for(let index=0;index<64;index++) {
        f.finish(f.fore())
        const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
        other.push(acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw.activityId)
      }
      const route=Number(f.db.prepare("SELECT routeId FROM routes WHERE provider='p' AND model='m'").get()!.routeId)
      const lower=other[0]!-1,upper=other.at(-1)!+1
      const routed='SELECT eventActivityId FROM foreground_settlements WHERE hasBillingEvidence=1 AND (priceActivityId IS NULL OR tierOrdinal IS NULL) AND eventActivityId>? AND eventActivityId<? AND routeId=? LIMIT 1'
      const routePlan=f.db.prepare('EXPLAIN QUERY PLAN '+routed).all(lower,upper,route).map(row=>String(row.detail)).join('\n')
      expect(routePlan).toContain('foreground_settlements_unclassified_route')
      expect(routePlan).toMatch(/SEARCH .*\(routeId=\? AND eventActivityId>\? AND eventActivityId<\?\)/)
      expect(routePlan).not.toMatch(/SCAN/)
      expect(f.db.prepare(routed).get(lower,upper,route)).toBeUndefined()
      const global='SELECT eventActivityId FROM foreground_settlements WHERE hasBillingEvidence=1 AND (priceActivityId IS NULL OR tierOrdinal IS NULL) AND eventActivityId>? AND eventActivityId<? ORDER BY eventActivityId'
      const globalPlan=f.db.prepare('EXPLAIN QUERY PLAN '+global).all(other[31]!,upper).map(row=>String(row.detail)).join('\n')
      expect(globalPlan).toContain('foreground_settlements_unclassified ')
      expect(globalPlan).toMatch(/SEARCH .*\(eventActivityId>\? AND eventActivityId<\?\)/)
      expect(globalPlan).not.toMatch(/SCAN/)
      expect(f.db.prepare(global).all(other[31]!,upper).map(row=>Number(row.eventActivityId))).toEqual(other.slice(32))
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {f.db.close()}
  })
})

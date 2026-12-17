import { describe,expect,it } from 'vitest'
import { accountingFixture } from './accounting-fixture.js'
import { validateSessionSchema } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'

describe('last proven cache participation independent of an older uncertain suffix',()=>{
  it.each(['foreground_requests','maintenance_calls'] as const)('%s seeks observed directly past uncertain, no-pull and other-route interference',table=>{
    const f=accountingFixture()
    try {
      const route=Number(f.db.prepare("SELECT routeId FROM routes WHERE provider='p' AND model='m'").get()!.routeId)
      const other=Number(f.db.prepare("INSERT INTO routes(provider,model) VALUES ('other','route')").run().lastInsertRowid)
      const task=f.a('decision-task-start')
      f.db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,?,0)').run(task,f.initial.contextMeasurementActivityId,f.initial.foregroundHistoryMeasurementActivityId,route)
      // Genuine-shaped facts below isolate planner membership. They do not claim model IO
      // or publish this counterpart database as a complete target.
      const add=(r:number,pull:0|1|null)=>{
        const start=f.a(table==='foreground_requests' ? 'foreground-request-start' : 'maintenance-call-start')
        if(table==='foreground_requests') f.db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,?,?,'{}')").run(start,r,task)
        else f.db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson) VALUES (?,?,?,'{}')").run(start,task,r)
        const end=f.a(table==='foreground_requests' ? 'foreground-request-end' : 'maintenance-call-end',start)
        f.db.prepare(`UPDATE ${table} SET endActivityId=?,endKind=?,endPullObserved=? WHERE startActivityId=?`).run(end,table==='foreground_requests' ? 'abandoned' : 'error',pull,start)
        return start
      }
      let observed=0
      transaction(f.db,true,()=>{
        observed=add(route,1)
        add(route,null)
        for(let index=0;index<1000;index++) {add(route,null);add(route,0);add(other,1)}
      })
      const upper=Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)
      const latest=`SELECT startActivityId FROM ${table} WHERE routeId=? AND endPullObserved=1 AND startActivityId<=? ORDER BY startActivityId DESC LIMIT 1`
      expect(f.db.prepare(latest).get(route,upper)).toEqual({startActivityId:BigInt(observed)})
      const plan=f.db.prepare('EXPLAIN QUERY PLAN '+latest).all(route,upper).map(row=>String(row.detail)).join('\n')
      expect(plan).toContain('SEARCH '+table+' USING COVERING INDEX '+table+'_observed_route (routeId=? AND startActivityId<?)')
      expect(plan).not.toContain('SCAN');expect(plan).not.toContain('TEMP B-TREE')
      // Existing OR-partial indexes retain their different suffix/reference responsibility.
      expect(String(f.db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table+'_route')!.sql)).toContain('WHERE endPullObserved IS NULL OR endPullObserved=1')
      expect(()=>validateSessionSchema(f.db)).not.toThrow()
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {f.db.close()}
  })
})

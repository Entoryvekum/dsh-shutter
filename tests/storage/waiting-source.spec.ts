import { afterEach,describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { insertRaw } from '../../src/storage/core/raw.js'
import { prepareEvent } from '../../src/storage/core/source-events.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { blockNumber } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}

describe('one actual source waiting contribution',()=>{
  it('touches only the actual group for an ordinary settlement, regardless of other adopted groups',()=>{
    const f=fixture();f.finish(f.fore());f.finish(f.fore(f.rule(0.2)));const call=f.fore(f.rule(0.3))
    const sql:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(value=>{sql.push(value);return prepare(value)})
    const source=f.finish(call)
    expect(sql.filter(value=>value.includes('SELECT * FROM foreground_waiting_history'))).toHaveLength(1)
    expect(sql.some(value=>value.includes('SELECT adoption.routeId,tier.priceActivityId'))).toBe(false)
    expect(sql.some(value=>value.startsWith('UPDATE session_statistics'))).toBe(false)
    expect(prepare('SELECT COUNT(*) n FROM foreground_waiting_history WHERE activityId=?').get(source.endActivityId)!.n).toBe(1n)
    expect(prepare('SELECT COUNT(*) n FROM price_adoptions').get()!.n).toBe(3n)
  })

  it('subtracts a source exit only through (s,e), then adds the same event once to remaining members in one tail per group',()=>{
    const f=fixture(),{db}=f
    acceptPrecheck(db,{...f.firstInput,blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:100,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:20,prefixContextTokens:10}]})
    const prior=f.finish(f.fore()),call=f.fore(),stream=new AssistantStreamAccumulator()
    stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
    const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
    // The arithmetic boundary receives an exact actual source and a counterpart eligibility
    // exit. Real raw protection selection and the full finish writer have their own tests.
    const id=transaction(db,true,()=>{
      const raw=insertRaw(db,prepareEvent(event),call.startActivityId).raw
      db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='committed',endPullObserved=1 WHERE startActivityId=?").run(raw.activityId,call.startActivityId)
      db.prepare('INSERT INTO foreground_settlements VALUES (?,?,1,?,0,2,2,2)').run(raw.activityId,call.routeId,call.originalPriceActivityId)
      const changes=new WaitingChanges(db,raw.activityId);changes.exit(1);changes.settle();changes.save()
      db.prepare("UPDATE call_accounting_counts SET openCalls=openCalls-1 WHERE routeId=? AND purpose='foreground'").run(call.routeId)
      return raw.activityId
    })
    expect(db.prepare('SELECT unpreparedTokenCalls FROM foreground_waiting_history WHERE activityId=?').get(prior.endActivityId)!.unpreparedTokenCalls).toBe(80n)
    expect(db.prepare('SELECT unpreparedWaitingTokens,unpreparedTokenCalls FROM foreground_waiting_history WHERE activityId=?').all(id)).toEqual([{unpreparedWaitingTokens:0n,unpreparedTokenCalls:0n}])
    expect(db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(0n)
    expect(db.prepare('SELECT COUNT(*) n FROM foreground_waiting_history WHERE activityId=?').get(id)!.n).toBe(1n)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
})

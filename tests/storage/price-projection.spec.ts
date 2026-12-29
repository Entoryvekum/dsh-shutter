import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { adoptRoutePrice,projectPriceWaitingGroups } from '../../src/storage/accounting/prices.js'
import { ReconstructionFactReader } from '../../src/storage/reconstruction/reconstruction-facts.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { blockNumber } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'

async function pair() {
  const source=accountingFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-price-project-'))
  acceptPrecheck(source.db,{...source.input(),blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,
    rawContextTokens:100,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:20,prefixContextTokens:0}]})
  const path=join(directory,'target.sqlite');await backup(source.db,path)
  const target=new DatabaseSync(path,{readBigInts:true,enableForeignKeyConstraints:true})
  const accepted=transaction(source.db,true,()=>adoptRoutePrice(source.db,{provider:'p',model:'m'},
    {fixedCost:1,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.2,missPrice:0.3,outputPrice:0.4},{tierOrdinal:1,lowerBoundTokens:200,hitPrice:0.3,missPrice:0.4,outputPrice:0.5}]}))
  const fact=transaction(source.db,false,()=>new ReconstructionFactReader(source.db,accepted.priceActivityId).read(accepted.priceActivityId))
  if(fact.kind!=='price-adoption') throw new Error('Expected original price source')
  const price=fact
  // The base is a complete preceding SQL counterpart. Only this actual new source's IDs,
  // immutable rule and tiers are installed; the source's group tails are not copied.
  function install(withTiers=true) {
    target.prepare('INSERT INTO activities(activityId,kind) VALUES (?,?)').run(price.activityId,price.kind)
    target.prepare('INSERT INTO price_adoptions VALUES (?,?,?,?)').run(price.activityId,price.rule.routeId,price.rule.fixedCost,price.rule.tokenCorrection??null)
    if(withTiers) for(const tier of price.rule.tiers) target.prepare('INSERT INTO price_tiers VALUES (?,?,?,?,?,?)')
      .run(price.activityId,tier.tierOrdinal,tier.lowerBoundTokens,tier.hitPrice,tier.missPrice,tier.outputPrice)
    projectPriceWaitingGroups(target,price.activityId)
  }
  return {source,target,price,install,async close(){source.db.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function state(db:DatabaseSync) {
  return {activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all(),prices:db.prepare('SELECT * FROM price_adoptions ORDER BY activityId').all(),
    tiers:db.prepare('SELECT * FROM price_tiers ORDER BY priceActivityId,tierOrdinal').all(),waiting:db.prepare('SELECT * FROM foreground_waiting_history ORDER BY activityId,priceActivityId,tierOrdinal').all()}
}
describe('original-price waiting projection',()=>{
  it('installs each new original group with current membership and zero P/V, without allocating an adoption',async()=>{
    const f=await pair()
    try {
      expect(()=>projectPriceWaitingGroups(f.target,f.price.activityId)).toThrow('original adoption transaction')
      transaction(f.target,true,()=>f.install())
      expect(state(f.target)).toEqual(state(f.source.db))
      expect(f.target.prepare('SELECT compressibleTokens,unpreparedWaitingTokens,compressibleTokenCalls,unpreparedTokenCalls FROM foreground_waiting_history WHERE activityId=? ORDER BY tierOrdinal').all(f.price.activityId))
        .toEqual(Array(2).fill({compressibleTokens:0n,unpreparedWaitingTokens:80n,compressibleTokenCalls:0n,unpreparedTokenCalls:0n}))
      const before=state(f.target)
      expect(()=>transaction(f.target,true,()=>projectPriceWaitingGroups(f.target,f.price.activityId))).toThrow('UNIQUE')
      expect(state(f.target)).toEqual(before)
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('rolls back original source and derived tails if the full rule or required aggregates are absent',async()=>{
    const f=await pair()
    try {
      const before=state(f.target)
      expect(()=>transaction(f.target,true,()=>f.install(false))).toThrow()
      expect(state(f.target)).toEqual(before)
      expect(()=>transaction(f.target,true,()=>{f.target.exec('DELETE FROM session_statistics');f.install()})).toThrow('initial waiting aggregates')
      expect(state(f.target)).toEqual(before)
      transaction(f.target,true,()=>f.install());expect(state(f.target)).toEqual(state(f.source.db))
    } finally {await f.close()}
  })
})

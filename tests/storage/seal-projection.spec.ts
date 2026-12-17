import { testSession } from '../test-session.js'
import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage,AssistantStreamAccumulator,ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe,expect,it,vi } from 'vitest'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { projectBlockSeal,sealBlock } from '../../src/storage/maintenance/seal.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { BlockSeal } from '../../src/storage/maintenance/block-types.js'

async function fixture() {
  const directory=await mkdtemp(join(tmpdir(),'shutter-seal-project-')),paths=sessionPaths(await materializeStorageRoot(directory),'seal-project')
  const source=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true}),session=testSession(SessionId(paths.sessionId))
  initializeSession(source,paths,'meter',prepareInitialization({rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]}))
  // Public events and actual raw/seal domain commands; not a full loop/persistence prefix claim.
  const start=createBlockStart(1,'A'.repeat(43)),ordinary=(event:unknown)=>acceptRaw(source,{kind:'ordinary',event})
  ordinary(session.append('user/message',start,{surfaceOp:'append'}))
  const header=session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});ordinary(header)
  const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'tool-calls'}}})
  const tool=session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'tool-call',id:ToolCallId('real-tool'),name:'tool',arguments:'{}'}]}),stream:[...stream.snapshot()]},{surfaceOp:'append'})
  acceptRaw(source,{kind:'unassociated-settlement',event:tool,requestHeader:header})
  const end=session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'});ordinary(end)
  const destination=join(directory,'projected.sqlite');await backup(source,destination)
  const target=new DatabaseSync(destination,{readBigInts:true,enableForeignKeyConstraints:true})
  function installParents(accepted:BlockSeal) {
    const history=source.prepare('SELECT * FROM foreground_history_measurements WHERE activityId=?').get(accepted.foregroundHistoryMeasurementActivityId)!
    for(const id of [accepted.foregroundHistoryMeasurementActivityId,accepted.sealActivityId]) {
      const actual=source.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(id)!
      target.prepare('INSERT INTO activities(activityId,kind,resultOfActivityId) VALUES (?,?,?)').run(id,actual.kind!,actual.resultOfActivityId!)
    }
    target.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,?,?,?,?)').run(history.activityId!,history.dependsOnActivityId!,history.tokens!,history.anchorStartSeq!,history.conversionBoundarySeq!,history.anchorOffset!)
  }
  return {source,target,installParents,seal:()=>sealBlock(source,{blockNumber:blockNumber(1),endEvent:end,history:{tokens:5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}}).acceptance,
    async close(){source.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function projection(db:DatabaseSync) {
  return {block:db.prepare('SELECT * FROM blocks').all(),tools:db.prepare('SELECT * FROM tool_calls').all(),statistics:db.prepare('SELECT * FROM session_statistics').all(),volume:db.prepare('SELECT * FROM preparation_volume').all(),
    activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all(),history:db.prepare('SELECT * FROM foreground_history_measurements').all()}
}
describe('same-source seal derived projection',()=>{
  it('projects actual retained seal/history parents without allocating their IDs or changing original tool/source identities',async()=>{
    const f=await fixture()
    try {
      const source=f.seal()
      expect(()=>projectBlockSeal(f.target,source)).toThrow('actual source transaction')
      transaction(f.target,true,()=>{f.installParents(source);projectBlockSeal(f.target,source)})
      expect(projection(f.target)).toEqual(projection(f.source))
      expect(f.target.prepare('SELECT firstProtectedBlock,lastProtectedBlock FROM tool_calls').get()).toEqual({firstProtectedBlock:1n,lastProtectedBlock:1n})
      expect(f.target.prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume').get()).toEqual({pendingTokens:0n,pendingMeasurements:1n})
      const before=projection(f.target)
      expect(()=>transaction(f.target,true,()=>projectBlockSeal(f.target,source))).toThrow('already applied')
      expect(projection(f.target)).toEqual(before);expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('rejects missing promised parents and rolls back the real source installation together with derived changes',async()=>{
    const f=await fixture()
    try {
      const source=f.seal(),before=projection(f.target)
      expect(()=>transaction(f.target,true,()=>projectBlockSeal(f.target,source))).toThrow('actual seal/history/end')
      const prepare=f.target.prepare.bind(f.target),failure=new Error('actual projected volume update rejected')
      const spy=vi.spyOn(f.target,'prepare').mockImplementation(sql=>{
        const statement=prepare(sql)
        if(sql.startsWith('UPDATE preparation_volume')) vi.spyOn(statement,'run').mockImplementation(()=>{throw failure})
        return statement
      })
      expect(()=>transaction(f.target,true,()=>{f.installParents(source);projectBlockSeal(f.target,source)})).toThrow(failure)
      spy.mockRestore();expect(projection(f.target)).toEqual(before)
      transaction(f.target,true,()=>{f.installParents(source);projectBlockSeal(f.target,source)})
      expect(projection(f.target)).toEqual(projection(f.source))
    } finally {vi.restoreAllMocks();await f.close()}
  })
})

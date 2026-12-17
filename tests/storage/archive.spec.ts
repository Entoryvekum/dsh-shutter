import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { createBlockStart } from '../../src/source/block-tag.js'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { prepareArchiveSelection,readArchiveSelection } from '../../src/storage/reads/archive.js'
import { activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { ReadArchiveSelection } from '../../src/storage/reads/archive-types.js'
import { archiveFixture } from './archive-fixture.js'

const opened:Awaited<ReturnType<typeof archiveFixture>>[]=[]
async function fixture() {const f=await archiveFixture();opened.push(f);return f}
afterEach(async()=>{vi.restoreAllMocks();for(const f of opened.splice(0)) await f.close()})
const search=(rawEnd:ReturnType<typeof rawCut>):ReadArchiveSelection=>({rawEnd,selection:{kind:'search',indexed:[]}})

describe('same-cut narrow archive source selections',()=>{
  it('keeps true tags and complete null original membership while hidden immutable summaries stay usable',async()=>{
    const f=await fixture(),result=readArchiveSelection(f.db,search(f.cut()))
    if(result.kind!=='search') throw new Error('Wrong selection')
    expect(result.blocks.map(block=>[block.blockNumber,block.representation])).toEqual([[1,'reduced'],[2,'minimal'],[3,'hidden']])
    expect(result.blocks.every(block=>block.summary!==null&&block.sources.kind==='raw')).toBe(true)
    const first=result.blocks[0]!,sources=first.sources
    if(sources.kind!=='raw') throw new Error('Missing original members')
    const gapBlock=result.blocks[1]!
    if(gapBlock.sources.kind!=='raw') throw new Error('Missing original members')
    expect(gapBlock.sources.refs[0]!.seq).toBe(gapBlock.startRaw.seq)
    expect(gapBlock.sources.refs.map(raw=>raw.seq)).toContain(f.emptyOriginals[0]!.seq)
    expect(f.emptyOriginals[0]!.seq).toBeGreaterThan(gapBlock.startRaw.seq)
    expect(deriveEventMessage(f.emptyOriginals[0]!)).toBeNull()
    expect(sources.refs.map(raw=>raw.eventType)).toContain('system/message')
    expect(sources.refs.some(raw=>raw.activityId===first.startRaw.activityId)).toBe(true)
    expect(sources.refs.at(-1)!.activityId).toBe(first.endRaw.activityId)
    expect(sources.refs.some(raw=>raw.activityId===f.receipts[0]!.activityId)).toBe(false)
    const hidden=readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(3),detail:'minimal'}})
    if(hidden.kind!=='fetch') throw new Error('Wrong selection')
    expect(hidden.block).toMatchObject({representation:'hidden',sources:{kind:'not-requested'},summary:{completionActivityId:first.summary!.completionActivityId}})
    const preparedRaw=readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(4),detail:'reduced'}})
    expect(preparedRaw).toMatchObject({kind:'fetch',block:{representation:'raw',summary:{completionActivityId:first.summary!.completionActivityId},sources:{kind:'not-requested'}}})
    expect(readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(5),detail:'minimal'}})).toMatchObject({block:{summary:null}})
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('uses the full Block hash namespace before sealed qualification, with number/hash conjunction',async()=>{
    const f=await fixture(),hash=Buffer.alloc(32,1).toString('base64url'),other=hash.slice(0,8)+'A'.repeat(34)+'E'
    f.ordinary(f.session.append('user/message',createBlockStart(6,other),{surfaceOp:'append'}))
    expect(readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',hash:hash.slice(0,8),detail:'raw'}})).toMatchObject({block:{blockNumber:1,hash}})
    expect(readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',hash:other,detail:'raw'}})).toMatchObject({block:null})
    expect(readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(1),hash:hash.slice(0,8),detail:'raw'}})).toMatchObject({block:{blockNumber:1,hash}})
    expect(readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(1),hash:other,detail:'raw'}})).toMatchObject({block:null})
    expect(readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(999),detail:'raw'}})).toMatchObject({block:null})
    expect(()=>readArchiveSelection(f.db,search(rawCut(f.cut()-1)))).toThrow('ordered intake prefix')
  })

  it('expands only new corpus members and reads no current rating/sample/quality or cold body',async()=>{
    const f=await fixture(),first=readArchiveSelection(f.db,search(f.cut()))
    if(first.kind!=='search') throw new Error('Wrong selection')
    const prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const exact=readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'search',indexed:first.blocks.map(({blockNumber,hash,sealActivityId})=>({blockNumber,hash,sealActivityId}))}})
    expect(exact).toMatchObject({kind:'search',blocks:[{sources:{kind:'not-requested'}},{sources:{kind:'not-requested'}},{sources:{kind:'not-requested'}}]})
    expect(queries.some(sql=>sql.includes('FROM block_sources'))).toBe(false)
    expect(queries.some(sql=>/block_ratings|block_measurements|local_measurements|quality_|currentRating|payloadJson|controlOverrides/.test(sql))).toBe(false)
    queries.length=0
    const mismatch=readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'search',indexed:first.blocks.map(({blockNumber,hash,sealActivityId})=>({blockNumber,hash,sealActivityId:blockNumber===2 ? activityId(sealActivityId+1) : sealActivityId}))}})
    if(mismatch.kind!=='search') throw new Error('Wrong selection')
    expect(mismatch.blocks.map(block=>block.sources.kind)).toEqual(['not-requested','raw','not-requested'])
    expect(queries.filter(sql=>sql.includes('FROM block_sources'))).toHaveLength(1)
  })

  it('seeks current archived metadata despite many unrelated raw blocks and bounds raw membership to the selected block',async()=>{
    const f=await fixture()
    // Genuine unrelated start/body/end/seal sources obey the same strict format. The
    // query budget must depend on archived members, not all these unprepared blocks.
    for(let number=6;number<1006;number++) {
      const bytes=Buffer.alloc(32);bytes.writeUInt32BE(number)
      f.sealed(number,undefined,bytes.toString('base64url'))
    }
    const prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const selected=readArchiveSelection(f.db,search(f.cut()));expect(selected).toMatchObject({kind:'search',blocks:[{blockNumber:1},{blockNumber:2},{blockNumber:3}]})
    const listing=queries.filter(sql=>sql.includes('FROM blocks'))
    expect(listing).toHaveLength(1)
    const plan=prepare('EXPLAIN QUERY PLAN '+listing[0]!).all().map(row=>row.detail).join('\n')
    expect(plan).toContain('USING INDEX blocks_archived');expect(plan).not.toContain('USE TEMP')
    const members=queries.filter(sql=>sql.includes('FROM block_sources'))
    expect(members).toHaveLength(3)
    for(const sql of members) {
      const detail=prepare('EXPLAIN QUERY PLAN '+sql).all(1).map(row=>row.detail).join('\n')
      expect(detail).toMatch(/SEARCH source USING COVERING INDEX .*\(blockNumber=\?\)/)
      expect(detail).not.toMatch(/SCAN (raw|source)/)
    }
    const complete=queries.find(sql=>sql.includes('FROM summary_results AS result'))!
    const summaryPlan=prepare('EXPLAIN QUERY PLAN '+complete).all(1,1).map(row=>row.detail).join('\n')
    for(const name of ['reduced','minimal','audit']) expect(summaryPlan).toMatch(new RegExp('SEARCH '+name+' USING COVERING INDEX .*\\(payloadId=\\?\\)'))
    expect(complete).not.toContain('payloadJson')
    expect(queries.some(sql=>/COUNT\(|SELECT \* FROM blocks/.test(sql))).toBe(false)
  },120_000) // Real 1000-block SQLite setup took 42s; retain its scale and query assertions.

  it('distinguishes healthy not-found from a broken promised tag, summary or current receipt',async()=>{
    const f=await fixture();f.db.exec('PRAGMA foreign_keys=OFF')
    const original=f.db.prepare('SELECT activityId FROM raw_events WHERE seq=(SELECT startTagSeq FROM blocks WHERE number=1)').get()!.activityId!
    f.db.prepare('DELETE FROM activities WHERE activityId=?').run(original)
    expect(()=>readArchiveSelection(f.db,{rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(1),detail:'minimal'}})).toThrow('real raw source')
    const second=await fixture();second.db.exec('PRAGMA foreign_keys=OFF')
    second.db.prepare('DELETE FROM summary_results WHERE blockNumber=3').run()
    expect(()=>readArchiveSelection(second.db,search(second.cut()))).toThrow('complete summary source')
    const third=await fixture();third.db.exec('PRAGMA foreign_keys=OFF')
    third.db.prepare('DELETE FROM decision_choices WHERE decisionActivityId=(SELECT decisionActivityId FROM replacement_receipts WHERE blockNumber=2)').run()
    expect(()=>readArchiveSelection(third.db,search(third.cut()))).toThrow('Invalid persisted block representation')
  })

  it('detaches ingress and rejects malformed/duplicate corpus or selectors before any SQL',()=>{
    const input={rawEnd:rawCut(10),selection:{kind:'search' as const,indexed:[{blockNumber:blockNumber(1),hash:'A'.repeat(43),sealActivityId:activityId(2)}]}}
    const fixed=prepareArchiveSelection(input);input.selection.indexed.length=0
    expect(fixed.selection).toMatchObject({indexed:[{blockNumber:1}]})
    const invalid:unknown[]=[{},null,{rawEnd:0,selection:{kind:'fetch',detail:'raw'}},{rawEnd:0,selection:{kind:'fetch',number:0,detail:'raw'}},{rawEnd:0,selection:{kind:'fetch',hash:'A'.repeat(43)+'x',detail:'raw'}},{rawEnd:0,selection:{kind:'fetch',number:1,detail:'audit'}},{rawEnd:0,selection:{kind:'search',indexed:[{blockNumber:1,hash:'A'.repeat(8),sealActivityId:2}]}},{rawEnd:0,selection:{kind:'search',indexed:[{blockNumber:1,hash:'A'.repeat(43),sealActivityId:2},{blockNumber:1,hash:'A'.repeat(43),sealActivityId:2}]}},{rawEnd:0,selection:{kind:'search',indexed:[],latest:true}}]
    for(const value of invalid) expect(()=>prepareArchiveSelection(value as ReadArchiveSelection)).toThrow()
  })
})

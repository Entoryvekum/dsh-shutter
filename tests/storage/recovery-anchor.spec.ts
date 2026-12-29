import { backup,DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { mkdtemp,readFile,rename,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { targetConstructionFixture } from './target-construction-fixture.js'
import { finishForegroundCall } from '../../src/storage/accounting/call-ends.js'
import { readRecoveryAnchor,RECOVERY_ANCHOR_SQL } from '../../src/storage/reconstruction/recovery-anchor.js'
import { readRawRefs,readRawRefsInTransaction } from '../../src/storage/reads/reads.js'
import { SESSION_READS } from '../../src/storage/core/schema.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { SessionFileRole } from '../../src/storage/core/store-types.js'
import type { ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'
import { readShutterReplacement } from '../../src/source/replacement-carrier.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'

// Only this test module observes actual SQL Workers; no prototype or backend is replaced.
const nativeSqlBoundary=vi.hoisted(()=>({active:new Map<import('node:worker_threads').Worker,string>(),acquisitions:0}))
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>{
    if(String(args[0])!==new URL('../../dist/storage/worker.js',import.meta.url).href) return
    nativeSqlBoundary.active.set(worker,args[1]?.workerData.role);nativeSqlBoundary.acquisitions++
    worker.once('exit',()=>nativeSqlBoundary.active.delete(worker))
  })}
})

const {openReconstructionSource}=await import(new URL('../../dist/storage/reconstruction/reconstruction-source.js',import.meta.url).href) as typeof import('../../src/storage/reconstruction/reconstruction-source.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const unproven:unknown[]=[] // Unexpected test resources retain their exact guard until this test process exits.
afterEach(()=>{expect(unproven.length,'Unproven source test resources remain strongly held').toBe(0)})

async function fixture(receipts=true) {
  // Actual domain authorization/adoption/public replacement events. Observed model/token
  // values are controlled counterparts, not checkpoint/runtime driver claims.
  const f=await targetConstructionFixture(),call=f.foreground()
  finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:false,end:{kind:'abandoned',terminal:{error:'not pulled'}}})
  const d=f.authorize().d,first=receipts ? f.receipt(d).acceptance.raw : null,second=receipts ? f.receipt(d).acceptance.raw : null
  return {...f,call,d,first,second}
}
async function resourceFixture(role:SessionFileRole) {
  const f=await fixture(),directory=await mkdtemp(join(tmpdir(),'shutter-recovery-anchor-')),paths=sessionPaths(await materializeStorageRoot(directory),f.paths.sessionId)
  await backup(f.db,paths.databasePath);if(role==='recovery') await rename(paths.databasePath,paths.recoveryPath)
  const path=role==='database' ? paths.databasePath : paths.recoveryPath,guard=(await tryAcquireTargetGuard(paths,false))!,resources:ReconstructionSourceResource[]=[]
  function open(){const source=openReconstructionSource({guard,role,meterSignature:'decision-meter'});resources.push(source);return source}
  return {f,directory,paths,path,guard,open,async close(){
    const closures=await Promise.all(resources.map(source=>source.close()))
    if(closures.some(closure=>closure.release!=='released')) {unproven.push({guard,resources,directory});console.error('Recovery anchor test release unproven',closures);await f.close();return}
    await guard.release();await f.close();await rm(directory,{recursive:true,force:true})
  }}
}

describe('bounded true-receipt recovery anchor',()=>{
  it('returns only the latest real receipt below the exact cut, including partial receipt and no-anchor/zero cases',async()=>{
    const empty=await fixture(false)
    try {expect(readRecoveryAnchor(empty.db,{rawEnd:rawCut(0)})).toBeNull();expect(readRecoveryAnchor(empty.db,{rawEnd:rawCut(empty.session.seq)})).toBeNull()}
    finally {await empty.close()}
    const f=await fixture()
    try {
      const first=f.first!,second=f.second!
      expect(readRecoveryAnchor(f.db,{rawEnd:rawCut(first.seq)})).toBeNull()
      expect(readRecoveryAnchor(f.db,{rawEnd:rawCut(first.seq+1)})).toEqual(first)
      expect(readRecoveryAnchor(f.db,{rawEnd:rawCut(second.seq)})).toEqual(first)
      expect(readRecoveryAnchor(f.db,{rawEnd:rawCut(second.seq+1)})).toEqual(second)
      const event=f.events.get(second.seq)!,carrier=readShutterReplacement(event)
      expect(carrier).toBeDefined();expect(canonicalJsonHash(event).hash).toBe(second.eventHash)
      // decisionKey is deterministic; the actual public Message id is the independently
      // generated UUID included in the complete persisted event hash, not a SQL field.
      if(event.type!=='user/message') throw new Error('Expected a reduced receipt')
      expect(event.data.id).toMatch(/^[0-9a-f-]{36}$/i)
      expect(Object.keys(second).sort()).toEqual(['activityId','eventHash','eventType','seq'])
      expect(()=>readRecoveryAnchor(f.db,{rawEnd:rawCut(f.session.seq+1)})).toThrow('not been accepted')
      expect(()=>readRawRefsInTransaction(f.db,{fromSeq:rawSeq(0),toSeq:rawCut(0)})).toThrow('consistent transaction')
      expect(readRawRefs(f.db,{fromSeq:rawSeq(first.seq),toSeq:rawCut(first.seq+1)})).toEqual([first])
    } finally {await f.close()}
  })

  it('keeps fixed-cut reads unchanged after later raw events and selects no response/control body columns',async()=>{
    const f=await fixture()
    try {
      // The existing real decision call already accepted this large response through
      // Finish. We prove selected-column scope with it present; only raw row count is
      // grown below, not response size or a wall-clock/body-byte complexity claim.
      expect(Number(f.db.prepare('SELECT MAX(length(assembledResponseJson)) AS bytes FROM maintenance_responses').get()!.bytes)).toBeGreaterThan(64*1024)
      const queries:string[]=[],sizes:number[]=[],prepare=f.db.prepare.bind(f.db)
      const spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{
        queries.push(sql);const statement=prepare(sql),get=statement.get.bind(statement),all=statement.all.bind(statement)
        vi.spyOn(statement,'get').mockImplementation((...args)=>{const row=get(...args);sizes.push(row===undefined ? 0 : 1);return row})
        vi.spyOn(statement,'all').mockImplementation((...args)=>{const rows=all(...args);sizes.push(rows.length);return rows})
        return statement
      })
      const cut=rawCut(f.first!.seq+1);expect(readRecoveryAnchor(f.db,{rawEnd:cut})).toEqual(f.first)
      const baselineQueries=[...queries],baselineSizes=[...sizes];spy.mockRestore()
      for(let i=0;i<128;i++) f.ordinary(f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}}))
      queries.length=0;sizes.length=0
      const secondSpy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      expect(readRecoveryAnchor(f.db,{rawEnd:cut})).toEqual(f.first);secondSpy.mockRestore()
      expect(queries).toEqual(baselineQueries);expect(baselineSizes.every(size=>size<=1)).toBe(true)
      expect(queries.filter(sql=>sql===SESSION_READS.rawRefs)).toHaveLength(1);expect(queries.filter(sql=>sql===RECOVERY_ANCHOR_SQL)).toHaveLength(1)
      expect(queries.join('\n')).not.toMatch(/payloadJson|assembledResponseJson|replayMessageJson|controlOverridesJson\s*(?:,|FROM)|SELECT \* FROM (?:activities|raw_events)/)
      const plans=f.db.prepare('EXPLAIN QUERY PLAN '+RECOVERY_ANCHOR_SQL).all(f.first!.activityId).map(row=>String(row.detail))
      expect(plans.some(detail=>/SEARCH receipt USING INTEGER PRIMARY KEY.*rowid</.test(detail))).toBe(true)
      expect(plans.some(detail=>/SCAN receipt|TEMP B-TREE/.test(detail))).toBe(false)
      const rawPlan=f.db.prepare('EXPLAIN QUERY PLAN '+SESSION_READS.rawRefs).all(f.first!.seq,f.first!.seq+1).map(row=>String(row.detail)).join('\n')
      expect(rawPlan).toMatch(/SEARCH raw .*seq>.*seq</)
    } finally {vi.restoreAllMocks();await f.close()}
  })

  it.each(['database','recovery'] as const)('roundtrips exact inputs/absence/healthy refusal through the actual source-only worker and reopens without writes (%s)',async role=>{
    const f=await resourceFixture(role)
    try {
      const before=await readFile(f.path),source=f.open();await source.ready
      const input={rawEnd:rawCut(f.f.first!.seq+1)},actual=source.readRecoveryAnchor(input);input.rawEnd=rawCut(0)
      expect(await actual).toEqual(f.f.first);expect(await source.readRecoveryAnchor({rawEnd:rawCut(f.f.second!.seq+1)})).toEqual(f.f.second)
      expect(await source.readRecoveryAnchor({rawEnd:rawCut(0)})).toBeNull()
      let posted=0
      expect(nativeSqlBoundary.active.size).toBe(1)
      const [worker]=nativeSqlBoundary.active.keys()
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {for(const input of [{rawEnd:-0},{rawEnd:-1},{rawEnd:NaN},{rawEnd:0,extra:true}]) await expect(source.readRecoveryAnchor(input as never)).rejects.toBeInstanceOf(TypeError)
      expect(posted).toBe(0)} finally {await post.join();post.restore()}
      await expect(source.readRecoveryAnchor({rawEnd:rawCut(f.f.session.seq+1)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(await source.readRawRefs({fromSeq:rawSeq(f.f.first!.seq),toSeq:rawCut(f.f.first!.seq+1)})).toEqual([f.f.first])
      const accepted=source.readRecoveryAnchor({rawEnd:rawCut(f.f.session.seq)}),caller=new AbortController(),waiter=waitForExecution(accepted,caller.signal)
      caller.abort(new Error('Anchor caller stopped waiting'));await expect(waiter).rejects.toThrow('Anchor caller stopped waiting')
      const closing=source.close();expect(await accepted).toEqual(f.f.second)
      expect(await closing).toEqual({release:'released',errors:[]});expect(await readFile(f.path)).toEqual(before)
      const reopened=f.open();await reopened.ready;expect(await reopened.readRecoveryAnchor({rawEnd:rawCut(f.f.session.seq)})).toEqual(f.f.second)
    } finally {vi.restoreAllMocks();await f.close()}
  })

  it('shares only the existing bounded anchor read with actual RW/RO products, preserving input, close proof and zero notifications',async()=>{
    const f=await resourceFixture('database'),changes:unknown[]=[],products:(ReturnType<typeof SessionReadStore.open>|ReturnType<typeof SessionStore.open>)[]=[]
    try {
      products.push(SessionReadStore.open({guard:f.guard,meterSignature:'decision-meter'}))
      products.push(SessionStore.open({guard:f.guard,meterSignature:'decision-meter',onCommitted:value=>changes.push(value)}))
      const before=await readFile(f.path)
      for(const product of products) {
        await product.ready;expect('readRecoveryAnchor' in product).toBe(true)
        // RW already owns source commands for the established online collector. Sharing
        // this anchor on the product base must not add those commands to the RO leaf.
        if(product instanceof SessionReadStore) {expect('captureReconstructionSource' in product).toBe(false);expect('readReconstructionSourceBatch' in product).toBe(false)}
        const input={rawEnd:rawCut(f.f.first!.seq+1)},first=product.readRecoveryAnchor(input);input.rawEnd=rawCut(0)
        expect(await first).toEqual(f.f.first)
        expect(await product.readRecoveryAnchor({rawEnd:rawCut(0)})).toBeNull()
        let posted=0
        const candidates=[...nativeSqlBoundary.active].filter(([,role])=>role===(product instanceof SessionReadStore?'read-only':'read-write'))
        expect(candidates).toHaveLength(1)
        const worker=candidates[0]![0]
        const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
        try {await expect(product.readRecoveryAnchor({rawEnd:0,extra:true} as never)).rejects.toBeInstanceOf(TypeError)
        expect(posted).toBe(0)} finally {await post.join();post.restore()}
        await expect(product.readRecoveryAnchor({rawEnd:rawCut(f.f.session.seq+1)})).rejects.toMatchObject({name:'DomainCommandRejected'})
        expect((await product.readIdentity()).sessionId).toBe(f.paths.sessionId)
        const actual=product.readRecoveryAnchor({rawEnd:rawCut(f.f.session.seq)}),caller=new AbortController(),waiter=waitForExecution(actual,caller.signal)
        caller.abort(new Error('Product anchor waiter stopped'));await expect(waiter).rejects.toThrow('Product anchor waiter stopped')
        const closing=product.close();expect(await actual).toEqual(f.f.second);expect(await closing).toEqual({release:'released',errors:[]})
      }
      expect(changes).toEqual([]);expect(await readFile(f.path)).toEqual(before)
    } finally {
      const closed=await Promise.all(products.map(product=>product.close()))
      if(closed.some(value=>value.release!=='released')) unproven.push({guard:f.guard,products,directory:f.directory})
      if(unproven.length===0) await f.close()
    }
  })

  it.each(['raw-parent','authorization'] as const)('fails promised %s damage after actual RO ready without repairing source bytes',async damage=>{
    const f=await resourceFixture('database'),product=SessionReadStore.open({guard:f.guard,meterSignature:'decision-meter'})
    try {
      await product.ready
      // Fault injection is deliberately outside the guard protocol; this checks the selected
      // promised source, not a claim that ready certified all history or blocked foreign DB IO.
      const db=new DatabaseSync(f.path,{enableForeignKeyConstraints:false})
      try {
        if(damage==='raw-parent') db.prepare('DELETE FROM activities WHERE activityId=?').run(f.f.first!.activityId)
        else db.prepare('DELETE FROM authorized_applications WHERE decisionActivityId=?').run(f.f.d)
      } finally {db.close()}
      const before=await readFile(f.path)
      await expect(product.readRecoveryAnchor({rawEnd:rawCut(f.f.first!.seq+1)})).rejects.toMatchObject({name:'Error'})
      expect(await product.closed).toMatchObject({release:'released',errors:[expect.any(Error)]})
      expect(await readFile(f.path)).toEqual(before)
    } finally {
      const closure=await product.close()
      if(closure.release!=='released') unproven.push({guard:f.guard,product,directory:f.directory})
      else await f.close()
    }
  })

  it.each(['cut-parent','cut-hole','hash','receipt-result','authorization'] as const)('rejects promised %s damage instead of returning absence or moving to an older candidate',async damage=>{
    const f=await resourceFixture('database')
    try {
      const source=f.open();await source.ready
      // Deliberate out-of-protocol corruption AFTER ready, not a claim that the guard
      // controls foreign SQLite writers or that ordinary open certifies all history.
      const db=new DatabaseSync(f.path,{readBigInts:true});db.exec('PRAGMA foreign_keys=OFF;PRAGMA ignore_check_constraints=ON')
      try {
        const first=f.f.first!
        if(damage==='cut-parent') db.prepare('DELETE FROM activities WHERE activityId=?').run(first.activityId)
        else if(damage==='cut-hole') db.prepare('DELETE FROM raw_events WHERE activityId=?').run(first.activityId)
        else if(damage==='authorization') db.prepare('DELETE FROM authorized_applications WHERE decisionActivityId=?').run(f.f.d)
        else if(damage==='receipt-result') {db.prepare('DELETE FROM activities WHERE activityId=?').run(first.activityId);db.prepare("INSERT INTO activities VALUES (?,'raw-event',?)").run(first.activityId,f.f.call.startActivityId)}
        else {const row=db.prepare('SELECT * FROM raw_events WHERE activityId=?').get(first.activityId)!;db.prepare('DELETE FROM raw_events WHERE activityId=?').run(first.activityId);db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(row.activityId!,row.seq!,row.eventType!,'bad-hash')}
      } finally {db.close()}
      const before=await readFile(f.path)
      await expect(source.readRecoveryAnchor({rawEnd:rawCut(f.f.first!.seq+1)})).rejects.toMatchObject({name:'Error'})
      const closed=await source.closed;expect(closed.release).toBe('released');expect(closed.errors.length).toBeGreaterThan(0);expect(await readFile(f.path)).toEqual(before)
    } finally {await f.close()}
  })
})

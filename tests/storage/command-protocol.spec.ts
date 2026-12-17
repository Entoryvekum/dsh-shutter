import type { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it,vi } from 'vitest'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { NativeInstanceHook } from './fixtures/real-resource-hooks.mjs'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId,rawCut,rawSeq } from '../../src/storage/primitives.js'
import { STORE_COMMAND_ROLES } from '../../src/storage/core/command-protocol.js'
import { STORE_COMMAND_HANDLERS } from '../../src/storage/core/command-handlers.js'
import { ownConstructionWire } from './fixtures/construction-process-ownership.js'

const boundary=vi.hoisted(()=>({observe:undefined as ((worker:Worker)=>void)|undefined}))
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,worker=>boundary.observe?.(worker))}
})
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const {hookInstanceMethod}=await import('./fixtures/real-resource-hooks.mjs')
const retained:unknown[]=[] // Unexpected unproven fixture ownership alone is retained, never released history.

async function fixture(onWorker?:(worker:Worker)=>void,onSetupClosed?:(proofs:readonly {released:boolean;code:number;errors:readonly unknown[]}[])=>void) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-command-protocol-')),paths=sessionPaths(await materializeStorageRoot(directory),'protocol'),guard=(await tryAcquireTargetGuard(paths,false))!
  const resources:Store[]=[],workers:Worker[]=[],wires:ReturnType<typeof ownConstructionWire>[]=[],hooks:NativeInstanceHook[]=[],changes:StoreCommit[]=[],messages:unknown[]=[],committed:unknown[]=[]
  boundary.observe=worker=>{workers.push(worker);wires.push(ownConstructionWire(worker));hooks.push(hookInstanceMethod(worker,'postMessage',{before([message]){messages.push(message)}}));onWorker?.(worker)}
  const open=()=>{
    const store=SessionStore.open({guard,meterSignature:'protocol-meter',onCommitted:observeCommit});resources.push(store);return store
  }
  function observeCommit(change:StoreCommit) {
    changes.push(change)
    if(change.kind==='maintenance-instruction') {
      // This actual read runs only after the sole domain COMMIT and closes before the next write.
      const db=new DatabaseSync(paths.databasePath,{readOnly:true,readBigInts:true})
      try {committed.push(db.prepare('SELECT kind,resumesActivityId FROM maintenance_instructions WHERE activityId=?').get(change.activityId))} finally {db.close()}
    }
  }
  async function close() {
    boundary.observe=undefined
    const closures=await Promise.allSettled(resources.map(resource=>resource.close())),proofs=await Promise.all(wires.map(wire=>wire.close())),errors:unknown[]=[]
    for(const value of closures) {
      if(value.status==='rejected') errors.push(value.reason)
      else if(value.value.release!=='released'||value.value.errors.length) errors.push(new Error('Protocol fixture resource closure failed',{cause:value.value}))
    }
    for(const hook of [...hooks].reverse()){try {await hook.join();hook.restore()}catch(cause){errors.push(cause)}}
    if(proofs.every(proof=>proof.released)) {
      await guard.release();await rm(directory,{recursive:true,force:true})
    } else retained.push({guard,resources,workers,wires,hooks,directory})
    for(const proof of proofs) if(!proof.released||proof.code!==0||proof.errors.length) errors.push(new Error('Protocol fixture actual wire closure failed',{cause:proof}))
    onSetupClosed?.(proofs)
    if(errors.length===1) throw errors[0]
    if(errors.length) throw new AggregateError(errors,'Protocol fixture cleanup failed',{cause:errors[0]})
  }
  try {
    const first=SessionStore.initialize({guard,meterSignature:'protocol-meter',onCommitted:observeCommit},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:1,missPrice:2,outputPrice:3}]}}]});resources.push(first)
    await first.ready;changes.length=0;messages.length=0
    return {paths,guard,first,changes,messages,committed,hooks,open,workers,close}
  } catch(primary) {
    try {await close()} catch(cleanup) {throw new AggregateError([primary,cleanup],'Protocol fixture setup and cleanup failed',{cause:primary})}
    throw primary
  }
}

describe('one typed finite SQL command protocol',()=>{
  it('joins a real acquired worker when its constructor observer fails before the Store returns',async()=>{
    const primary=new Error('Formal protocol constructor observer failure')
    let actual:Worker|undefined,proofs:readonly {released:boolean;code:number;errors:readonly unknown[]}[]|undefined
    await expect(fixture(worker=>{actual=worker;throw primary},value=>{proofs=value})).rejects.toBe(primary)
    expect(proofs).toEqual([{released:true,code:0,errors:[]}]);expect(actual?.threadId).toBe(-1)
    expect(Object.hasOwn(actual!,'postMessage')).toBe(false)
  })

  it('covers exactly the same 46 handlers and role keys without extending source or construction',()=>{
    const names=Object.keys(STORE_COMMAND_ROLES)
    expect(names).toHaveLength(46);expect(Object.keys(STORE_COMMAND_HANDLERS).sort()).toEqual(names.sort())
    expect(Object.values(STORE_COMMAND_ROLES).filter(roles=>(roles as readonly string[]).includes('read-only'))).toHaveLength(14)
    expect(names.filter(name=>(STORE_COMMAND_ROLES[name as keyof typeof STORE_COMMAND_ROLES] as readonly string[]).includes('reconstruction-source')).sort())
      .toEqual(['capture-reconstruction-source','read-payloads','read-raw-refs','read-reconstruction-source-batch','read-recovery-anchor'])
    expect(Object.values(STORE_COMMAND_ROLES).every(roles=>!(roles as readonly string[]).includes('construct-target'))).toBe(true)
  })

  it('fixes instructions before send, commits before notification and preserves resume completion replay after reopening',async()=>{
    const f=await fixture()
    try {
      const reason={message:'actual first reason'},input={reason,referenceTaskStartActivityId:null},actual=f.first.acceptSilence(input)
      reason.message='later mutation';input.referenceTaskStartActivityId=null
      const silence=await actual
      expect(silence.reasonJson).toBe('{"message":"actual first reason"}')
      const mode=await f.first.readMaintenanceMode();expect(mode.instruction).toEqual(silence)
      const resumeInput={resumesActivityId:silence.activityId,reason:{message:'recovered'}},resume=await f.first.acceptResume(resumeInput)
      const count=f.changes.length
      expect(await f.first.acceptResume(resumeInput)).toEqual(resume);expect(f.changes).toHaveLength(count)
      await expect(f.first.acceptResume({...resumeInput,reason:{message:'conflict'}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(f.first.acceptSilence({reason:null,referenceTaskStartActivityId:activityId(999999)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      const sent=f.messages.length
      await expect(f.first.acceptResume({resumesActivityId:0 as ReturnType<typeof activityId>,reason:null})).rejects.toThrow(TypeError)
      expect(f.messages).toHaveLength(sent);expect(f.changes).toHaveLength(count)
      expect(f.committed).toEqual([{kind:'silence',resumesActivityId:null},{kind:'resume',resumesActivityId:BigInt(silence.activityId)}])
      expect(f.messages.every(value=>{const packet=value as {kind:string};return packet.kind==='close'||Object.keys(packet).sort().join(',')==='id,input,kind'})).toBe(true)
      expect(await f.first.close()).toEqual({release:'released',errors:[]})
      const reopened=f.open();await reopened.ready
      expect(await reopened.acceptResume(resumeInput)).toEqual(resume)
      expect((await reopened.readMaintenanceMode()).mode).toBe('normal');expect(f.changes).toHaveLength(count)
    } finally {await f.close()}
  })

  it('projects only the original declared instruction fields, preserving structural callers and ID-before-reason checks',async()=>{
    const f=await fixture()
    try {
      class SilenceChoice {
        referenceTaskStartActivityId=null
        reason={text:'structural original'}
        unrelated=1n
        irrelevant(){throw new Error('Unrelated method was evaluated')}
      }
      const input=new SilenceChoice(),actual=f.first.acceptSilence(input)
      input.reason.text='later caller mutation'
      const silence=await actual
      expect(silence.reasonJson).toBe('{"text":"structural original"}')
      const resume={resumesActivityId:silence.activityId,reason:null,unrelated:Symbol('not JSON')}
      Object.defineProperty(resume,'unread',{enumerable:true,get(){throw new Error('Unrelated getter was evaluated')}})
      const accepted=await f.first.acceptResume(resume)
      expect(accepted.reasonJson).toBeNull()
      class ResumeChoice {resumesActivityId=silence.activityId;reason=null;ignored=()=>undefined}
      expect(await f.first.acceptResume(new ResumeChoice())).toEqual(accepted)
      const sent=f.messages.length,bad={referenceTaskStartActivityId:0 as ReturnType<typeof activityId>,get reason():never {throw new Error('Reason must not precede invalid ID')}}
      await expect(f.first.acceptSilence(bad)).rejects.toThrow('Invalid activity id')
      await expect(f.first.acceptResume({resumesActivityId:silence.activityId,reason:{bad:1n} as never})).rejects.toThrow(TypeError)
      expect(f.messages).toHaveLength(sent)
    } finally {await f.close()}
  })

  it('cancels only a caller waiter while accepted input, notification, real close ACK and exit still drain',async()=>{
    const f=await fixture(),gate=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>(),abort=new AbortController()
    const hook=hookInstanceMethod(f.workers[0]!,'postMessage',{workerMessages:{beforeSend(packet){if(packet.kind==='accept-silence'){entered.resolve();return gate.promise}}}})
    f.hooks.push(hook)
    try {
      const input={reason:{message:'held accepted source'},referenceTaskStartActivityId:null},actual=f.first.acceptSilence(input)
      await entered.promise;input.reason.message='mutated after admission'
      const waited=Promise.race([actual,new Promise<never>((_,reject)=>abort.signal.addEventListener('abort',()=>reject(abort.signal.reason),{once:true}))])
      abort.abort(new Error('caller wait cancelled'));await expect(waited).rejects.toThrow('caller wait cancelled')
      let closed=false;const closing=f.first.close().then(proof=>{closed=true;return proof})
      await Promise.resolve();expect(closed).toBe(false);expect(f.changes).toEqual([])
      gate.resolve();const accepted=await actual
      expect(accepted.reasonJson).toBe('{"message":"held accepted source"}')
      expect(await closing).toEqual({release:'released',errors:[]})
      expect(f.changes).toEqual([{kind:'maintenance-instruction',activityId:accepted.activityId}])
    } finally {gate.resolve();await f.close()}
  })

  it.each(['read-only','reconstruction-source'] as const)('refuses out-of-role current envelopes while retaining a healthy %s resource',async role=>{
    const f=await fixture();await f.first.close()
    const {Worker}=await import('node:worker_threads'),worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{role,paths:f.paths,meterSignature:'protocol-meter',...(role==='reconstruction-source'?{fileRole:'database'}:{})}}),owner=ownConstructionWire(worker)
    try {
      expect(await owner.next()).toMatchObject({kind:'ready'})
      worker.postMessage({kind:'accept-silence',id:1,input:{reason:null,referenceTaskStartActivityId:null}})
      expect(await owner.next()).toMatchObject({kind:'failed',id:1,fatal:false,error:{name:'DomainCommandRejected'}})
      worker.postMessage({kind:'read-raw-refs',id:2,input:{fromSeq:rawSeq(0),toSeq:rawCut(0)}})
      expect(await owner.next()).toEqual({kind:'result',id:2,value:[]})
      expect(f.changes).toEqual([])
    } finally {const proof=await owner.close();expect(proof).toEqual({released:true,code:0,errors:[]});await f.close()}
  })

  it('rejects an old flattened envelope as an internal fault and joins actual close rather than accepting a second wire shape',async()=>{
    const f=await fixture();await f.first.close()
    const {Worker}=await import('node:worker_threads'),worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{role:'read-write',paths:f.paths,meterSignature:'protocol-meter'}}),owner=ownConstructionWire(worker)
    try {
      expect(await owner.next()).toMatchObject({kind:'ready'})
      worker.postMessage({kind:'read-raw-refs',id:1,fromSeq:0,toSeq:0})
      expect(await owner.next()).toMatchObject({kind:'failed',id:1,fatal:true,error:{name:'TypeError',message:'Invalid current session command envelope'}})
      expect(await owner.next()).toEqual({kind:'database-closed',proof:'closed'})
      expect(await owner.exit).toBe(0);expect(f.changes).toEqual([])
    } finally {expect(await owner.close()).toEqual({released:true,code:0,errors:[]});await f.close()}
  })
})

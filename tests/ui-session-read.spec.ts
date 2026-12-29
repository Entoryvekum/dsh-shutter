import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionBinding, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { apply as installRemote } from '@deepseek-ai/dsh-api-gateway/client'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { describe,expect,it,vi } from 'vitest'
import { SessionReadView } from '../src/ui/session-read.js'
import { uiContribution } from '../src/ui/protocol.js'
import type { UISnapshot } from '../src/ui/protocol.js'
import { readOverview } from '../src/storage/reads/overview.js'
import { readBlocks } from '../src/storage/reads/reads.js'
import { readSummaryTasks } from '../src/storage/reads/summary-task-reads.js'
import { readDecisionTasks } from '../src/storage/reads/decision-task-reads.js'
import { readCallDetails } from '../src/storage/reads/call-detail-reads.js'
import type { SummaryTaskSelection } from '../src/storage/reads/summary-task-reads.js'
import type { DecisionTaskSelection } from '../src/storage/reads/decision-task-reads.js'
import type { BlockPageInput } from '../src/storage/maintenance/block-types.js'
import type { CallDetailSelection } from '../src/storage/reads/call-detail-reads.js'
import { overviewFixture } from './storage/overview-fixture.js'
import { sessionEventSource } from './ui-client-event-fixture.js'

const snapshot=(published=true):UISnapshot=>({activities:[],errors:[],priceWarnings:[],footers:[],admissions:[],publishedSessionIds:published?['overview']:[]})
const untilAbort=(signal:AbortSignal)=>signal.aborted?Promise.resolve():new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))

/** Real Remote client/strict wire, installed SDK event source and actual file-backed SQL
 * writers/readers. The browser Binding/carrier is a typed counterpart: it owns no host
 * Session/SQL lifecycle and does not prove production Startup or public Guard handoff. */
async function fixture(options:{published?:boolean;empty?:boolean}={}) {
  const f=await overviewFixture(),ctx=new Context(),source=await sessionEventSource(),calls:{method:string;input:unknown}[]=[],streamSignals:AbortSignal[]=[]
  const task=f.summary(),publication=options.published??true
  if(!options.empty) source.replace(f.session.snapshotEvents().map(event=>({type:'event' as const,event})),false)
  let binding:Pick<SessionBinding, 'sessionId' | 'eventSource'>|undefined
  const first=Object.freeze({sessionId:SessionId('overview'),eventSource:source})
  binding=first
  let gate:((method:string)=>Promise<void>)|undefined,open:(signal:AbortSignal)=>AsyncIterable<unknown>=async function*(signal){yield{kind:'ready'};await untilAbort(signal)}
  new TypertRegistry(ctx)
  new TypertGatewayService(ctx,{})
  ctx.provide('sessions',{binding:()=>binding})
  ctx.provide('connection',{interactions:'answer',isLoopback:true,
    generation:{getSnapshot:()=>({host:{home:'/ui-read-test'}}),subscribe:()=>()=>{}},registerGenerationSource:()=>()=>{},start:()=>({stop(){}}),
    rpc:{call:async(_path:string,endpoint:string,payload:{args:Record<string,unknown>})=>{
      try {
      const method=endpoint.split('/')[1]!;calls.push({method,input:payload.args.input});await gate?.(method)
      let value:unknown
      if(method==='readOverview')value=readOverview(f.db)
      else if(method==='readBlocks')value=readBlocks(f.db,payload.args.input as BlockPageInput)
      else if(method==='readSummaryTasks')value=readSummaryTasks(f.db,payload.args.input as SummaryTaskSelection)
      else if(method==='readDecisionTasks')value=readDecisionTasks(f.db,payload.args.input as DecisionTaskSelection)
      else if(method==='readCallDetails')value=readCallDetails(f.db,payload.args.input as CallDetailSelection)
      else throw new Error('Unexpected method '+method)
      return {ok:true,value}
      } catch(cause) {return {ok:false,error:ctx.typertGateway.wireStream.failure(cause)}}
    },open:(_path:string,_endpoint:string,_payload:unknown,signal:AbortSignal)=>{streamSignals.push(signal);return open(signal)}}})
  installRemote(ctx);await ctx.remote.$mount(uiContribution)
  const view=new SessionReadView(ctx,first),remove=view.subscribe(()=>{})
  return {f,ctx,source,view,calls,task,streamSignals,first,
    setGate(value:typeof gate){gate=value},setStream(value:typeof open){open=value},
    start(){view.observe(snapshot(publication),true)},observe(value:UISnapshot){view.observe(value,true)},
    replaceBinding(){binding=Object.freeze({...first})},
    async close(){remove();await view.close();await ctx.fiber.dispose();await f.close()}}
}

describe('UI source subscriptions and independently selected task windows',()=>{
  it('reads overview and bounded task pages, no blocks/body until explicit modal or expansion',async()=>{
    const f=await fixture()
    try {
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      expect(f.calls.map(call=>call.method)).toEqual(['readOverview','readSummaryTasks','readDecisionTasks'])
      expect(f.view.getSnapshot().summaryTasks).toHaveLength(1)
      const selection={kind:'summary-task' as const,taskStartActivityId:f.task.task}
      const detail=await f.view.readDetails(selection,new AbortController().signal)
      expect(detail.calls[0]!.response!.streamOutcome.error).toBeDefined()
      expect(f.calls.at(-1)!.method).toBe('readCallDetails')
      const status=await f.view.readStatus(new AbortController().signal)
      expect(status.blocks.blocks).toHaveLength(1);expect(status.detail).toBeNull()
    } finally {await f.close()}
  })
  it('rebinds a same-range replacement without discarding the task selection or reopening SQL',async()=>{
    const f=await fixture()
    try {
      f.start()
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const before=f.view.getSnapshot(),calls=f.calls.length
      f.source.replace(structuredClone(f.source.getSnapshot().entries),false)
      const after=f.view.getSnapshot()
      expect(after).not.toBe(before)
      expect(after.summaryTasks).toBe(before.summaryTasks)
      expect(after.sourceSignal).toBe(before.sourceSignal)
      expect(f.calls).toHaveLength(calls)
    }finally{await f.close()}
  })
  it('loads additional block pages on demand and retires the cursor with the source', async () => {
    const f = await fixture()
    try {
      for (let i = 2; i <= 101; i++) f.f.sealed(i)
      f.start()
      await vi.waitFor(() => expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const first = await f.view.readStatus(new AbortController().signal)
      expect(first.blocks.blocks).toHaveLength(100)
      expect(f.calls.filter((c) => c.method === 'readBlocks')).toHaveLength(1)
      const next = await first.more!()
      expect(next.blocks?.blocks.map((block) => block.blockNumber)).toEqual([101])
      expect(next.more).toBeUndefined()
      expect(f.calls.at(-1)).toMatchObject({ method: 'readBlocks', input: { afterNumber: 100 } })
      f.replaceBinding()
      await expect(first.more!()).rejects.toThrow()
      expect(f.calls.filter((c) => c.method === 'readBlocks')).toHaveLength(2)
    } finally {
      await f.close()
    }
  })
  it('does not query tasks for an empty window and clips displayed synthetic future closers at SQL',async()=>{
    const f=await fixture({empty:true})
    try {
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      expect(f.calls.map(call=>call.method)).toEqual(['readOverview']);expect(f.view.getSnapshot().rawRange).toBeNull()
      const last=f.f.session.snapshotEvents().at(-1)!
      f.source.replace([{type:'event',event:last},{type:'event',event:{...last,seq:(Number(last.seq)+1) as typeof last.seq}}],true)
      await vi.waitFor(()=>expect(f.calls.filter(call=>call.method==='readDecisionTasks')).toHaveLength(1))
      expect(f.view.getSnapshot().rawRange?.toSeq).toBe(f.f.session.seq+1)
      expect(readOverview(f.f.db).acceptedRawEnd).toBe(f.f.session.seq) // UI never accepts the closer.
    } finally {await f.close()}
  })
  it('resets cursors/open IDs on the actual loaded range change and rejects a late old read',async()=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    try {
      let first=true;f.setGate(async method=>{if(method==='readOverview'&&first){first=false;entered.resolve();await release.promise}})
      f.start();await entered.promise
      const selected=f.source.getSnapshot().entries.slice(1);f.source.replace(selected,true)
      release.resolve();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const pages=f.calls.filter(call=>call.method==='readSummaryTasks')
      expect(pages).toHaveLength(1);expect(pages[0]!.input).toMatchObject({afterStartActivityId:null,openTaskStartActivityIds:[],rawRange:{fromSeq:1}})
      expect(f.view.getSnapshot().rawRange?.fromSeq).toBe(1)
    } finally {release.resolve();await f.close()}
  })
  it('reopens an ended accepted session watch and reads a fresh baseline on the same binding',async()=>{
    const f=await fixture(),end=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
    try {
      f.setStream(async function*(signal){
        if(f.streamSignals.length===1){yield{kind:'ready'};await end.promise;return}
        await resume.promise;yield{kind:'ready'};await untilAbort(signal)
      })
      f.start()
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const old=f.view.getSnapshot().sourceSignal!
      f.f.finish(f.f.fore())
      end.resolve()
      await vi.waitFor(()=>expect(f.streamSignals).toHaveLength(2))
      expect(f.view.getSnapshot()).toMatchObject({subscription:{state:'reconnecting'},overview:null})
      expect(old.aborted).toBe(true)
      expect(f.view.ownsSource(old)).toBe(false)
      resume.resolve()
      await vi.waitFor(()=>expect(f.view.getSnapshot().overview?.acceptedRawEnd).toBe(f.f.session.seq))
      expect(f.view.getSnapshot().subscription.state).toBe('ready')
      expect(f.streamSignals).toHaveLength(2)
      expect(f.calls.filter(call=>call.method==='readOverview')).toHaveLength(2)
    } finally {end.resolve();resume.resolve();await f.close()}
  })
  it('reports an empty session stream before ready without reopening or exposing any reads',async()=>{
    const f=await fixture()
    try {
      f.setStream(async function*(){return})
      f.start()
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription).toMatchObject({
        state:'failed',message:expect.stringContaining('初始状态'),
      }))
      expect(f.calls).toEqual([])
      expect(f.streamSignals).toHaveLength(1)
    } finally {await f.close()}
  })
  it('invalidates an old reader while its RPC is pending, then creates one fresh subscription without leaking old pages',async()=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),withdraw=Promise.withResolvers<void>()
    try {
      let first=true,streams=0
      f.setGate(async method=>{if(method==='readOverview'&&first){first=false;entered.resolve();await release.promise}})
      f.setStream(async function*(signal){if(++streams===1){yield{kind:'ready'};await withdraw.promise;throw new RemoteError('shutter/ui-source-changed','old reader withdrawn',{sessionId:'overview'})}yield{kind:'ready'};await untilAbort(signal)})
      f.start();await entered.promise;withdraw.resolve()
      await vi.waitFor(()=>expect(streams).toBe(2))
      expect(f.view.getSnapshot().overview).toBeNull()
      release.resolve();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      expect(f.calls.filter(call=>call.method==='readSummaryTasks')).toHaveLength(1)
      expect(f.streamSignals[0]!.aborted).toBe(true)
    } finally {withdraw.resolve();release.resolve();await f.close()}
  })
  it('waits for a new real publication baseline after explicit not-ready instead of polling',async()=>{
    const f=await fixture(),withdraw=Promise.withResolvers<void>()
    try {
      let streams=0
      f.setStream(async function*(signal){
        const next=++streams
        if(next===1){yield{kind:'ready'};await withdraw.promise;throw new RemoteError('shutter/ui-source-changed','withdrawn',{sessionId:'overview'})}
        if(next===2)throw new RemoteError('shutter/ui-not-ready','reader absent',{sessionId:'overview'})
        yield{kind:'ready'};await untilAbort(signal)
      })
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const source = f.view.getSnapshot().sourceSignal!
      expect(f.view.ownsSource(source)).toBe(true)
      withdraw.resolve()
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription).toMatchObject({state:'waiting',message:expect.stringContaining('reader absent')}))
      expect(streams).toBe(2)
      f.source.replace(f.source.getSnapshot().entries,false);await new Promise(resolve=>setImmediate(resolve));expect(streams).toBe(2)
      f.observe(snapshot());await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'));expect(streams).toBe(3)
      const next = f.view.getSnapshot().sourceSignal!
      expect(f.view.ownsSource(source)).toBe(false)
      expect(f.view.ownsSource(next)).toBe(true)
      // The old button can still be mounted before React receives the binding change.
      f.replaceBinding()
      expect(next.aborted).toBe(false)
      expect(f.view.ownsSource(next)).toBe(false)
    }finally{withdraw.resolve();await f.close()}
  })
  it('serializes independent offline scopes and UI cancellation does not retire an issued RPC',async()=>{
    const f=await fixture({published:false}),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),cancel=new AbortController()
    try {
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      expect(f.streamSignals).toHaveLength(0);expect(f.view.getSnapshot().offline).toBe(true)
      f.setGate(async method=>{if(method==='readCallDetails'){entered.resolve();await release.promise}})
      const read=f.view.readDetails({kind:'summary-task',taskStartActivityId:f.task.task},cancel.signal)
      await entered.promise;cancel.abort(new Error('collapsed'));await expect(read).rejects.toThrow('collapsed')
      const status=f.view.readStatus(new AbortController().signal),count=f.calls.length
      await new Promise(resolve=>setImmediate(resolve));expect(f.calls).toHaveLength(count)
      release.resolve();await status
      expect(f.calls.slice(count).map(call=>call.method)).toEqual(['readOverview','readBlocks','readSummaryTasks','readDecisionTasks'])
    } finally {release.resolve();await f.close()}
  })
  it('revokes data on a real Binding replacement and drains issued work before close returns',async()=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    try {
      f.setGate(async()=>{entered.resolve();await release.promise});f.start();await entered.promise
      f.replaceBinding();f.source.replace(f.source.getSnapshot().entries,false)
      let closed=false;const closing=f.view.close().then(()=>{closed=true})
      await new Promise(resolve=>setImmediate(resolve));expect(closed).toBe(false);expect(f.view.getSnapshot().overview).toBeNull()
      release.resolve();await closing;expect(f.calls.map(call=>call.method)).toEqual(['readOverview'])
    } finally {release.resolve();await f.close()}
  })
  it('joins the retired occurrence without absorbing a later subscription on the same borrowed Binding',async()=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    let detach:(()=>void)|undefined
    try {
      let first=true;f.setGate(async method=>{if(method==='readOverview'&&first){first=false;entered.resolve();await release.promise}})
      f.start();await entered.promise
      let closed=false;const closing=f.view.close().then(()=>{closed=true})
      detach=f.view.subscribe(()=>{});f.start();release.resolve()
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      await vi.waitFor(()=>expect(closed).toBe(true))
      await closing
      expect(f.streamSignals.at(-1)!.aborted).toBe(false) // New actual stream is still live.
    }finally{release.resolve();detach?.();await f.close()}
  })
  it('shows holes and strict bad DTOs as failures without a healthy empty fallback or blind retry',async()=>{
    const f=await fixture()
    try {
      f.source.replace([f.source.getSnapshot().entries[0]!,f.source.getSnapshot().entries[2]!],false);f.start()
      expect(f.view.getSnapshot().subscription).toMatchObject({state:'failed',message:expect.stringContaining('not contiguous')})
      expect(f.calls).toEqual([])
      f.source.replace([],false);f.setGate(async()=>{throw new Error('source integrity failure')})
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription).toMatchObject({state:'failed',message:expect.stringContaining('source integrity failure')}))
      const count=f.calls.length;f.observe(snapshot());await new Promise(resolve=>setImmediate(resolve));expect(f.calls).toHaveLength(count)
    } finally {await f.close()}
  })

  it('keeps one source, overview and visible tasks across ordinary raw extensions without a loading gap',async()=>{
    const f=await fixture(),states:string[]=[]
    try {
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().summaryTasks).toHaveLength(1))
      const prior=f.view.getSnapshot(),remove=f.view.subscribe(()=>states.push(f.view.getSnapshot().subscription.state))
      for(let i=0;i<3;i++) {
        const before=f.view.getSnapshot().overview
        f.f.finish(f.f.fore())
        f.source.replace(f.f.session.snapshotEvents().map(event=>({type:'event',event})),false)
        expect(f.view.getSnapshot().overview).toBe(before)
        expect(f.view.getSnapshot().summaryTasks).toHaveLength(1)
        await vi.waitFor(()=>expect(f.view.getSnapshot().overview!.acceptedRawEnd).toBe(f.f.session.seq))
      }
      remove()
      expect(states.every(state=>state==='ready')).toBe(true)
      expect(f.streamSignals).toHaveLength(1);expect(f.streamSignals[0]!.aborted).toBe(false)
      const pages=f.calls.filter(call=>call.method==='readSummaryTasks').slice(1).map(call=>call.input as SummaryTaskSelection)
      expect(pages.filter(page=>page.rawRange.fromSeq===0).every(page=>page.afterStartActivityId===f.task.task)).toBe(true)
      expect(pages.some(page=>Number(page.rawRange.fromSeq)===Number(prior.rawRange!.toSeq)&&page.afterStartActivityId===null)).toBe(true)
    } finally {await f.close()}
  })
  it.each(['details','status'] as const)('finishes selected %s across raw extension using its fixed range',async kind=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    try {
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const range=f.view.getSnapshot().rawRange
      f.setGate(async method=>{if(method===(kind==='details'?'readCallDetails':'readBlocks')){entered.resolve();await release.promise}})
      const pending=kind==='details'?f.view.readDetails({kind:'summary-task',taskStartActivityId:f.task.task},new AbortController().signal):f.view.readStatus(new AbortController().signal)
      await entered.promise
      f.f.finish(f.f.fore());f.source.replace(f.f.session.snapshotEvents().map(event=>({type:'event',event})),false)
      release.resolve();const result=await pending
      if(kind==='status')expect(result).toMatchObject({summaryTasks:{requestedRawRange:range},decisionTasks:{requestedRawRange:range}})
      else expect(result).toHaveProperty('calls')
      expect(f.streamSignals).toHaveLength(1)
    } finally {release.resolve();await f.close()}
  })
  it.each([
    ['SESSION_READ_NOT_INITIALIZED','unavailable'],['ENOENT','unavailable'],['SESSION_NEEDS_RECOVERY','unavailable'],
    ['SESSION_SOURCE_NOT_READY','waiting'],['ERR_SHUTTER_TARGET_BUSY','waiting'],
  ])('preserves expected %s as %s instead of a transport failure',async(code,state)=>{
    const f=await fixture({published:false})
    try {
      f.setGate(async()=>{throw new RemoteError(code as 'SESSION_SOURCE_NOT_READY','classified source unavailable',{sessionId:'overview'})})
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription).toMatchObject({state,message:'classified source unavailable'}))
      const count=f.calls.length;f.source.replace(f.source.getSnapshot().entries,false)
      await new Promise(resolve=>setImmediate(resolve));expect(f.calls).toHaveLength(count)
      f.setGate(undefined);f.observe(snapshot(false));await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
    } finally {await f.close()}
  })
  it.each([false,true])('retires an RPC-failed source at the same range (publication before failure: %s)',async publishBefore=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),invalidate=Promise.withResolvers<void>()
    try {
      let streams=0
      f.setStream(async function*(signal){yield{kind:'ready'};if(++streams===1){await invalidate.promise;yield{kind:'invalidated',change:{kind:'local-measurement',activityId:1}}}await untilAbort(signal)})
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      const range=f.view.getSnapshot().rawRange
      f.setGate(async method=>{if(method==='readOverview'){entered.resolve();await release.promise;throw new RemoteError('SESSION_SOURCE_NOT_READY','reader retired',{sessionId:'overview'})}})
      invalidate.resolve();await entered.promise
      if(publishBefore){f.setGate(undefined);f.observe(snapshot());release.resolve()}
      else {release.resolve();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('waiting'));f.setGate(undefined);f.observe(snapshot())}
      await vi.waitFor(()=>expect(streams).toBe(2))
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      expect(f.streamSignals[0]!.aborted).toBe(true)
      expect(f.view.getSnapshot().rawRange).toEqual(range);expect(streams).toBe(2)
    } finally {release.resolve();invalidate.resolve();await f.close()}
  })
  it('allows one new offline lookup for an explicitly changed loaded window after target busy',async()=>{
    const f=await fixture({published:false})
    try {
      f.setGate(async()=>{throw new RemoteError('ERR_SHUTTER_TARGET_BUSY','original target held',{sessionId:'overview'})})
      f.start();await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('waiting'))
      f.setGate(undefined)
      f.source.replace(f.source.getSnapshot().entries.slice(1),true)
      await vi.waitFor(()=>expect(f.view.getSnapshot().subscription.state).toBe('ready'))
      expect(f.view.getSnapshot().rawRange!.fromSeq).toBe(1)
    }finally{await f.close()}
  })
})

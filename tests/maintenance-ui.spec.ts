import { testSession } from './test-session.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it,vi } from 'vitest'
import { uiHostFixture } from './ui-host-fixture.js'
import { activityId } from '../src/storage/primitives.js'
import { ownerPeer } from './gateway-fixture.js'

describe('live maintenance observations and explicit interaction ownership',()=>{
  it('cleans only the disposed Session and never lets its late settled event erase a same-id successor',async()=>{
    const f=await uiHostFixture()
    let detachNext:(()=>void)|undefined,stop:(()=>void)|undefined
    try {
      const task=f.f.summary(),old={session:f.session,reference:{kind:'summary' as const,taskStartActivityId:task.task}}
      f.ctx.emit('shutter/maintenance-started',old)
      let successor:typeof f.session|undefined,next:typeof old|undefined
      stop=f.ctx.on('session/disposed',session=>{
        if(session!==f.session)return
        successor=testSession(SessionId(session.id));detachNext=f.ctx.sessions.enter(successor);f.ctx.sessions.announce(successor)
        next={session:successor,reference:old.reference}
        f.ctx.emit('shutter/maintenance-started',next)
        const message=createUserMessage({source:{kind:'user'},content:[{type:'text',text:'new actual input'}]})
        successor.append('user/message',message,{surfaceOp:'append'})
        f.ctx.emit('shutter/price-fallback',{session:successor,messageId:message.id,provider:'p',model:'missing'})
      },{prepend:true})
      f.detach()
      expect(f.ctx.sessions.get(f.session.id)).toBe(successor)
      expect(f.ui.snapshot().activities).toHaveLength(1);expect(f.ui.snapshot().priceWarnings).toHaveLength(1)
      f.ctx.emit('shutter/maintenance-settled',old,false)
      expect(f.ui.snapshot().activities).toHaveLength(1)
      f.ctx.emit('shutter/maintenance-settled',next!,true)
      expect(f.ui.snapshot().activities).toEqual([])
      detachNext!();expect(f.ui.snapshot().priceWarnings).toEqual([])
    }finally{stop?.();detachNext?.();await f.close()}
  })
  it('keeps the global baseline free of SQL history and uses the actual price notice message ID',async()=>{
    const f=await uiHostFixture()
    try {
      f.f.summary()
      const snapshot=f.ui.snapshot();expect(snapshot.activities).toEqual([]);expect(snapshot.footers).toEqual([])
      const input=createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual admitted input'}]})
      f.session.append('user/message',input,{surfaceOp:'append'})
      const scan=vi.spyOn(f.session,'snapshotEvents').mockImplementation(()=>{throw new Error('UI must not scan history')})
      try {
        f.ctx.emit('shutter/price-fallback',{session:f.session,messageId:input.id,provider:'p',model:'missing'})
        expect(f.ui.snapshot().priceWarnings).toMatchObject([{messageId:input.id,owner:f.session.id,provider:'p',model:'missing'}])
        f.ctx.emit('shutter/price-fallback',{session:f.session,messageId:input.id,provider:'p',model:'missing'})
        expect(f.ui.snapshot().priceWarnings).toHaveLength(1)
      }finally{scan.mockRestore()}
    }finally{await f.close()}
  })
  it('uses true task IDs for live activity and never treats settled as a completed historical row',async()=>{
    const f=await uiHostFixture()
    try {
      const task=f.f.summary(),operation={session:f.session,reference:{kind:'summary' as const,taskStartActivityId:task.task}}
      f.ctx.emit('shutter/maintenance-started',operation)
      expect(f.ui.snapshot().activities).toMatchObject([{reference:{kind:'summary',taskStartActivityId:task.task},status:'running'}])
      f.ctx.emit('shutter/maintenance-settled',operation,true)
      expect(f.ui.snapshot().activities).toEqual([])
      f.ctx.emit('shutter/maintenance-settled',operation,false)
      expect(f.ui.snapshot().footers).toEqual([]) // No failed/running state inferred from settlement.
    }finally{await f.close()}
  })
  it.each(['retry','silence'] as const)('answers %s once before publication through the actual Gateway',async choice=>{
    const f=await uiHostFixture(),cancel=new AbortController(),stream=f.ui.watch(cancel.signal)
    try {
      await stream.next()
      const result=f.ctx.waterfall('shutter/maintenance-error',{session:f.session,reference:null,stage:'summary' as const,cause:new Error('model parse failed'),signal:cancel.signal},async()=> 'silence' as const)
      await vi.waitFor(()=>expect(f.ui.snapshot().errors).toHaveLength(1))
      const error=f.ui.snapshot().errors[0]!
      expect(error).toMatchObject({stage:'summary',reference:null,message:'model parse failed'})
      expect(f.ui.snapshot().publishedSessionIds).toEqual([])
      await expect(f.ctx.typertGateway.invoke({namespace:'shutterUI',method:'respond',args:{sessionId:'foreign',id:error.id,choice},peer:ownerPeer(f.ctx)})).rejects.toThrow('stale or foreign')
      expect(await f.ctx.typertGateway.invoke({namespace:'shutterUI',method:'respond',args:{sessionId:f.session.id,id:error.id,choice},peer:ownerPeer(f.ctx)})).toBe(true)
      expect(await result).toBe(choice)
      expect(()=>f.ui.respond(f.session.id,error.id,choice)).toThrow('stale or foreign')
      expect(f.ui.snapshot().errors).toEqual([])
    }finally{cancel.abort();await stream.return();await f.close()}
  })
  it('falls through to the real outer choice when no UI watcher exists and revokes an unanswered request on cancellation',async()=>{
    const f=await uiHostFixture(),cancel=new AbortController()
    try {
      const request={session:f.session,reference:{kind:'decision' as const,taskStartActivityId:activityId(10)},cause:new Error('decision failed'),signal:cancel.signal}
      await expect(f.ctx.waterfall('shutter/maintenance-error',request,async()=> 'silence' as const)).resolves.toBe('silence')
      const stream=f.ui.watch(cancel.signal);await stream.next()
      const pending=f.ctx.waterfall('shutter/maintenance-error',request,async()=> 'silence' as const)
      await vi.waitFor(()=>expect(f.ui.snapshot().errors).toHaveLength(1))
      cancel.abort(new Error('actual execution retired'));await expect(pending).rejects.toThrow('actual execution retired')
      expect(f.ui.snapshot().errors).toEqual([]);await stream.return()
    }finally{cancel.abort();await f.close()}
  })
  it('does not republish an old retry result into a disposed and re-created real Session',async()=>{
    const f=await uiHostFixture(),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    let detachNew:(()=>void)|undefined
    try {
      f.setRetry(async()=>{started.resolve();await release.promise;return{status:'failed',message:'old occurrence failure'}})
      const retry=f.ui.retry(f.session.id);await started.promise;f.detach()
      const next=testSession(SessionId(f.session.id));detachNew=f.ctx.sessions.enter(next);f.ctx.sessions.announce(next)
      release.resolve();await expect(retry).resolves.toBe(true)
      expect(next).not.toBe(f.session);expect(JSON.stringify(f.ui.snapshot())).not.toContain('old occurrence failure')
    }finally{release.resolve();detachNew?.();await f.close()}
  })
  it('does not publish a retry failure into a newer reader occurrence on the same live Session',async()=>{
    const f=await uiHostFixture(),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    try {
      f.publish();f.setRetry(async()=>{started.resolve();await release.promise;return{status:'failed',message:'old binding failure'}})
      const retry=f.ui.retry(f.session.id);await started.promise;f.withdraw();f.publish();release.resolve();await retry
      expect(JSON.stringify(f.ui.snapshot())).not.toContain('old binding failure')
    }finally{release.resolve();await f.close()}
  })
  it('shows an original core failure as disabled, not a retryable task error or manufactured reference',async()=>{
    const f=await uiHostFixture()
    try {
      f.setFailure({cause:new Error('actual SQL source broken')})
      expect(f.ui.snapshot()).toMatchObject({errors:[],footers:[{state:'disabled',retryable:false,statistics:null,message:'actual SQL source broken'}]})
    }finally{await f.close()}
  })
})

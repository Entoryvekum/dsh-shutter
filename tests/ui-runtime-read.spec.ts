import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it,vi } from 'vitest'
import { createStartupTestContext } from './startup-context.js'
import { ownerPeer } from './gateway-fixture.js'
import { OverviewSchema,SummaryTaskPageSchema } from '../src/ui/read-codecs.js'
import { UIForkResultSchema } from '../src/ui/protocol.js'
import type { RuntimeReadChange } from '../src/runtime/runtime-read-notices.js'
import type { ShutterStartup } from '../src/runtime/startup.js'

/** Actual public Loader/Startup -> resource-owning published reader -> SQL -> Gateway.
 * StartupTestAdapter is a scripted local LLM adapter; no provider network/API is used.
 * Ordinary admission has no M2 summary/decision/retry success assertion in this fixture. */
describe('UI through the real published Runtime entry',()=>{
  it('runs the Shutter Fork RPC through the real Loader and preserves the selected message cut',async()=>{
    const host=await createStartupTestContext(true,{uiTransport:true})
    let handle:Awaited<ReturnType<typeof host.ctx.agents.create>>|undefined
    try {
      handle=await host.ctx.agents.create({sessionId:SessionId('ui-fork-source'),meta:{cwd:process.cwd()},agentOptions:{provider:'startup-test',model:'fixed'}})
      const source=handle.agent
      source.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'source for a real Shutter Fork'}]}))
      await source.whenIdle()
      await host.settleForeground(source)
      const parent=await host.ctx.sessionQuery.readSession(SessionId(source.id))
      const messageSeq=parent.events.findLastIndex(event=>event.type==='assistant/message')
      expect(messageSeq).toBeGreaterThanOrEqual(0)

      const result=UIForkResultSchema.parse(await host.ctx.typertGateway.invoke({namespace:'shutterUI',method:'forkSession',
        args:{sessionId:source.id,messageSeq},peer:ownerPeer(host.ctx)}))
      const child=await host.ctx.sessionQuery.readSession(SessionId(result.sessionId))
      expect(child.session.parentSession).toBe(source.id)
      expect(child.session.cwd).toBe(process.cwd())
      expect(Number(child.inheritedEventCount)).toBe(messageSeq+1)
      expect(child.events.slice(0,messageSeq+1)).toEqual(parent.events.slice(0,messageSeq+1))
      expect((await host.ctx.shutter.readOverview(result.sessionId)).sessionId).toBe(result.sessionId)

      const childAgent=host.ctx.agents.get(SessionId(result.sessionId))
      if(childAgent===undefined) throw new Error('Forked Agent was not published by the real Agent registry')
      childAgent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'continue from the selected answer'}]}))
      await childAgent.whenIdle()
      await host.settleForeground(childAgent)
      expect(host.adapter.requests.at(-1)?.messages.some(message=>message.role==='user'
        &&message.content.some(part=>part.type==='text'&&part.text.includes('continue from the selected answer')))).toBe(true)
    }finally{await handle?.dispose();await host.dispose()}
  })

  it('waits for publication, returns actual sections asynchronously, and withdraws the exact reader on teardown',async()=>{
    const host=await createStartupTestContext(true,{uiTransport:true}),notices:RuntimeReadChange[]=[]
    const remove=host.ctx.on('shutter/runtime-read-change',notice=>{notices.push(notice)})
    let handle:Awaited<ReturnType<typeof host.ctx.agents.create>>|undefined
    try {
      handle=await host.ctx.agents.create({sessionId:SessionId('ui-public-runtime'),agentOptions:{provider:'startup-test',model:'fixed'}})
      const {agent}=handle,startup=host.ctx.shutter as ShutterStartup
      expect(host.ctx.shutterUI.snapshot().footers).toContainEqual(expect.objectContaining({owner:agent.id,state:'waiting',statistics:null}))
      expect(startup.readRuntime(agent.id)).toBeUndefined()
      expect(()=>host.ctx.shutterUI.watchSession(agent.id,{rawRange:null})).toThrow('no published')
      agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual public runtime input'}]}));await agent.whenIdle()
      await host.settleForeground(agent)
      await vi.waitFor(()=>expect(startup.readRuntime(agent.id)).toBeDefined())
      const published=notices.find(value=>value.kind==='published'&&value.sessionId===agent.id)!
      expect(startup.readRuntime(agent.id)).toBe(published.readers)
      const overview=OverviewSchema.parse(await host.ctx.typertGateway.invoke({namespace:'shutterUI',method:'readOverview',args:{sessionId:agent.id},peer:ownerPeer(host.ctx)}))
      expect(overview.sessionId).toBe(agent.id);expect(overview.acceptedRawEnd).toBe(agent.session.seq)
      expect(overview.local.total.status).not.toBe('not-applicable');expect(overview.statistics.sealedBlocks).toBe(0)
      const selection={rawRange:{fromSeq:0,toSeq:agent.session.seq+2},afterStartActivityId:null,limit:10,openTaskStartActivityIds:[]}
      const page=SummaryTaskPageSchema.parse(await host.ctx.typertGateway.invoke({namespace:'shutterUI',method:'readSummaryTasks',args:{sessionId:agent.id,input:selection},peer:ownerPeer(host.ctx)}))
      expect(page.items).toEqual([]);expect(page.rawRange.toSeq).toBe(agent.session.seq)
      expect(host.ctx.shutterUI.snapshot().activities).toEqual([])
      await handle.dispose();handle=undefined
      expect(notices).toContainEqual(expect.objectContaining({kind:'withdrawn',readers:published.readers}))
      expect(startup.readRuntime(agent.id)).toBeUndefined()
    }finally{await handle?.dispose();remove();await host.dispose()}
  })
  it('uses the actual first input message ID for an unpriced ordinary notice before publication',async()=>{
    const host=await createStartupTestContext(true,{uiTransport:true})
    try {
      const handle=await host.ctx.agents.create({sessionId:SessionId('ui-ordinary-price'),agentOptions:{provider:'startup-test',model:'unlisted'}})
      const input=createUserMessage({source:{kind:'user'},content:[{type:'text',text:'ordinary first input'}]})
      handle.agent.followup(input)
      await vi.waitFor(()=>expect(host.ctx.shutterUI.snapshot().priceWarnings).toHaveLength(1))
      expect(host.ctx.shutterUI.snapshot().priceWarnings[0]!.messageId).toBe(input.id)
      expect(host.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(handle.agent.id)
      await handle.agent.whenIdle();await handle.dispose()
      expect(host.ctx.shutterUI.snapshot().priceWarnings).toEqual([])
    }finally{await host.dispose()}
  })
})

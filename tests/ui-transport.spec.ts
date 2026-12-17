import { describe,expect,it,vi } from 'vitest'
import { uiHostFixture } from './ui-host-fixture.js'
import { createUIRemoteClient } from './ui-remote-client-fixture.js'
import { ownerPeer } from './gateway-fixture.js'
import { rawSeq, rawCut, activityId } from '../src/storage/primitives.js'

/** Actual DSH Gateway -> carrier-safe failure -> Remote decoder. The tiny connection only
 * supplies transport; real DTO/strict argument validation and error conversion are installed. */
async function fixture(){
  const host=await uiHostFixture(),client=await createUIRemoteClient(host.ctx)
  return{host,client,async close(){await client.fiber.dispose();await host.close()}}
}

describe('actual UI Remote product boundaries',()=>{
  it('returns actual file SQL overview and bounded task rows; cold details are an addressed separate RPC',async()=>{
    const f=await fixture()
    try {
      const task=f.host.f.summary(),remote=f.client.remote.shutterUI
      const overview=await remote.readOverview('overview');expect(overview.ok).toBe(true)
      if(!overview.ok)throw overview.error
      expect(overview.value.waiting.Hkv.amount).toBe(0);expect(overview.value.provider.total.status).toBe('unknown')
      const selection={rawRange:{fromSeq:rawSeq(0),toSeq:rawCut(f.host.f.session.seq+2)},afterStartActivityId:null,limit:10,openTaskStartActivityIds:[]}
      const page=await remote.readSummaryTasks('overview',selection);expect(page.ok).toBe(true)
      if(!page.ok)throw page.error
      expect(page.value.items[0]!.startActivityId).toBe(task.task);expect(page.value.rawRange.toSeq).toBe(f.host.f.session.seq)
      expect(JSON.stringify(page.value)).not.toContain('model output rejected')
      const detail=await remote.readCallDetails('overview',{kind:'summary-task',taskStartActivityId:task.task});expect(detail.ok).toBe(true)
      if(!detail.ok)throw detail.error
      expect(detail.value.calls[0]!.response!.streamOutcome.error).toBeDefined()
    } finally{await f.close()}
  })
  it.each(['SESSION_SOURCE_NOT_READY','SESSION_NEEDS_RECOVERY','SESSION_READ_NOT_INITIALIZED','ERR_SHUTTER_TARGET_BUSY','ENOENT'] as const)('preserves %s through the actual Gateway and Remote client',async code=>{
    const f=await fixture(),original=Object.assign(new Error('actual resource category '+code),{code})
    try {
      f.host.setProductError(original)
      const result=await f.client.remote.shutterUI.readOverview('overview')
      expect(result.ok).toBe(false)
      if(result.ok)throw new Error('Unexpected healthy result')
      expect(result.error).toMatchObject({code,details:{sessionId:'overview'},message:expect.stringContaining(original.message)})
      await expect(f.host.ui.readOverview('overview')).rejects.toMatchObject({code,cause:original})
    } finally{await f.close()}
  })
  it('keeps an unknown integrity failure hard rather than classifying it as missing or unknown',async()=>{
    const f=await fixture(),original=new Error('permanent source parent broken')
    try {
      f.host.setProductError(original);await expect(f.host.ui.readOverview('overview')).rejects.toBe(original)
      const result=await f.client.remote.shutterUI.readOverview('overview');expect(result.ok).toBe(false)
      if(result.ok)throw new Error('Unexpected healthy result')
      expect(result.error.code).toBe('gateway/internal');expect(result.error.message).toContain(original.message)
    } finally{await f.close()}
  })
  it('ends an old published reader stream even when withdrawal and same-id republication coalesce globally',async()=>{
    const f=await fixture(),cancel=new AbortController()
    try {
      const old=f.host.publish(),stream=f.client.remote.$stream({name:'ui-reader',open:signal=>f.client.remote.shutterUI.watchSession('overview',{rawRange:null},signal),ended:()=>new Error('unexpected end')})
      const iterator=stream[Symbol.asyncIterator]();expect((await iterator.next()).value!.value).toEqual({kind:'ready'})
      const next=iterator.next();f.host.withdraw();const replacement=f.host.publish();expect(replacement).not.toBe(old)
      await expect(next).rejects.toMatchObject({code:'shutter/ui-source-changed'})
      await stream.dispose()
      const fresh=f.host.ui.watchSession('overview',{rawRange:null},cancel.signal)
      expect((await fresh.next()).value).toEqual({kind:'ready'});cancel.abort();await fresh.return()
    }finally{cancel.abort();await f.close()}
  })
  it('does not expose a session watcher as ready before a real publication or accept extra wire keys',async()=>{
    const f=await fixture()
    try {
      expect(()=>f.host.ui.watchSession('overview',{rawRange:null})).toThrow('no published')
      await expect(f.host.ctx.typertGateway.invoke({namespace:'shutterUI',method:'readSummaryTasks',args:{sessionId:'overview',input:{rawRange:{fromSeq:0,toSeq:1},afterStartActivityId:null,limit:2,openTaskStartActivityIds:[activityId(3),activityId(3)]}},peer:ownerPeer(f.host.ctx)})).rejects.toMatchObject({code:'gateway/input-invalid'})
      expect(f.host.ui.snapshot().publishedSessionIds).toEqual([])
    }finally{await f.close()}
  })
})

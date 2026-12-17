import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { MaintenanceUI } from '../src/ui/recording.js'
import { readOverview } from '../src/storage/reads/overview.js'
import { readBlocks,readBlock } from '../src/storage/reads/reads.js'
import { readArchiveSelection } from '../src/storage/reads/archive.js'
import { readSummaryTasks } from '../src/storage/reads/summary-task-reads.js'
import { readDecisionTasks } from '../src/storage/reads/decision-task-reads.js'
import { readCallDetails } from '../src/storage/reads/call-detail-reads.js'
import type { SessionRuntimeReaders } from '../src/storage/core/owner.js'
import type { AdmissionStatus } from '../src/runtime/startup.js'
import type { MaintenanceRetryResult } from '../src/maintenance/maintenance-events.js'
import { overviewFixture } from './storage/overview-fixture.js'

/** Real DSH Session service, Gateway/registry and file SQL readers. The public methods below
 * are an explicit public-service counterpart, not evidence that Startup/Owner/RO handoff
 * or M2 retry execution is installed. A pending answer still uses the actual event path. */
export async function uiHostFixture() {
  const f=await overviewFixture(),ctx=new Context()
  await ctx.plugin(PersistedSessionDataService);await ctx.plugin(SessionStore);new TypertRegistry(ctx);new TypertGatewayService(ctx,{})
  const session=ctx.sessions.prepare(await ctx.sessionData.create(SessionId('overview'),{}),{mode:'create'}),detach=ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  let admission:AdmissionStatus|undefined={kind:'managed'},failure:{readonly cause:unknown}|null=null,retryActive=false,retryFailure:string|null=null
  const read={readOverview:async()=>readOverview(f.db),readBlocks:async(input:Parameters<typeof readBlocks>[1])=>readBlocks(f.db,input),
    readBlock:async(input:Parameters<typeof readBlock>[1])=>readBlock(f.db,input),readArchiveSelection:async(input:Parameters<typeof readArchiveSelection>[1])=>readArchiveSelection(f.db,input),
    readSummaryTasks:async(input:Parameters<typeof readSummaryTasks>[1])=>readSummaryTasks(f.db,input),
    readDecisionTasks:async(input:Parameters<typeof readDecisionTasks>[1])=>readDecisionTasks(f.db,input),
    readCallDetails:async(input:Parameters<typeof readCallDetails>[1])=>readCallDetails(f.db,input)}
  let published:SessionRuntimeReaders|undefined
  let productError:unknown,retry:(id:string)=>Promise<MaintenanceRetryResult>=async()=>{throw new Error('No M2 work is supplied by this test counterpart')}
  const startup={readRuntime:()=>published,readAdmissionStatus:()=>admission,readExecutionStatus:()=>({failure,retryActive,retryWaitingForRequest:false,retryFailure}),
    requestUserRollover:()=>{throw new Error('This reader fixture has no maintenance runtime')},
    forkForUI:()=>Promise.reject(new Error('This reader fixture has no fork runtime')),
    requestMaintenanceRetry:(id:string)=>{const result=retry(id);void result.catch(()=>{});return{accepted:Promise.resolve(),result}},
    setAdmissionEnabled:(_session:typeof session,enabled:boolean)=>{if(admission?.kind!=='pending')throw new TypeError('Only an empty session may change intent');admission={kind:'pending',enabled};ctx.emit('shutter/maintenance-state-changed',session)}}
  ctx.provide('shutter',{...Object.fromEntries(Object.entries(read).map(([name,call])=>[name,async(_id:string,...args:unknown[])=>{
    if(productError!==undefined)throw productError
    return (call as (...args:unknown[])=>Promise<unknown>)(...args)
  }])),retryMaintenance:(id:string)=>retry(id)})
  const ui=new MaintenanceUI(ctx,startup)
  return {ctx,ui,f,session,detach,read,startup,
    setAdmission(value:AdmissionStatus|undefined){admission=value;ctx.emit('shutter/maintenance-state-changed',session)},
    setFailure(value:typeof failure){failure=value;ctx.emit('shutter/maintenance-state-changed',session)},
    setRetryFailure(value:string|null){retryFailure=value;ctx.emit('shutter/maintenance-state-changed',session)},
    setRetry(value:typeof retry){retry=value},setProductError(value:unknown){productError=value},
    // A reader occurrence is the same concrete SQL method object, not a session-id token.
    publish(){published=Object.freeze({...read}) as SessionRuntimeReaders;ctx.emit('shutter/runtime-read-change',{kind:'published',sessionId:session.id,readers:published});return published},
    withdraw(){if(published===undefined)throw new Error('No published occurrence');const prior=published;published=undefined;ctx.emit('shutter/runtime-read-change',{kind:'withdrawn',sessionId:session.id,readers:prior})},
    async close(){await ui.close();detach();await ctx.fiber.dispose();await f.close()}}
}

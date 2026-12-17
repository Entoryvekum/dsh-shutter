import { describe,expect,it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenanceInput, maintenanceReadDatabase, maintenancePublicFixture as fixture } from './maintenance-public-fixture.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { sessionPaths } from '../src/storage/core/paths.js'
import { ownerPeer } from './gateway-fixture.js'

async function silent(f:Awaited<ReturnType<typeof fixture>>) {
  await f.seed()
  const remove=f.ctx.on('shutter/maintenance-error',async()=> 'silence' as const)
  f.setHook(async(_request,kind)=>{if(kind==='preparation')throw new LlmError('Original summary unavailable','AUTH')})
  try {f.ctx.shutter.requestRollover(f.agent.session);await f.generate('actual request receives original failure')}
  finally {remove();f.setHook(undefined)}
  const instruction=(await f.overview()).maintenance.instruction!
  expect(instruction.kind).toBe('silence')
  return instruction
}
function state<T>(actual:Promise<T>) {
  const value={settled:false}
  void actual.then(()=>{value.settled=true},()=>{value.settled=true})
  return value
}

describe('maintenance intent consumed only by a real agent/request',()=>{
  it('does not acknowledge an intent whose actual Binding retires before its SQL validation returns',async test=>{
    const f=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    let stop:(()=>void)|undefined,closing:Promise<void>|undefined
    let cleanupActual:Promise<void>|undefined
    const cleanup=()=>cleanupActual??=(async()=>{
      release.resolve()
      const results=await Promise.allSettled([closing])
      stop?.()
      results.push(...await Promise.allSettled([f.dispose()]))
      const errors=[...new Set(results.flatMap(result=>result.status==='rejected'?[result.reason]:[]))]
      if(errors.length!==0)throw new AggregateError(errors,'Registration test resource cleanup failed')
    })()
    test.onTestFinished(cleanup)
    try {
      await silent(f)
      const trace=[...f.trace],owner=findStorageOwnerForAgent(f.agent)!
      let held=false
      stop=f.sql.watch({beforeSend:command=>{
        if(command.kind==='read-maintenance-mode'&&!held){held=true;entered.resolve();return release.promise}
      }})
      const attempt=f.ctx.shutterUI.retry(f.agent.id).then(value=>({value}),cause=>({cause:cause as unknown}))
      await entered.promise
      const withdrawn=Promise.withResolvers<void>(),remove=f.ctx.on('shutter/runtime-read-change',notice=>{
        if(notice.kind==='withdrawn'&&notice.sessionId===f.agent.id)withdrawn.resolve()
      })
      try {closing=f.handle.dispose();await withdrawn.promise;release.resolve();await closing}finally{remove()}
      expect(await attempt).toHaveProperty('cause')
      expect(f.trace).toEqual(trace);expect((await owner.closed).release).toBe('released')
    }finally{await cleanup()}
  })
  it('keeps an idle intent outside the lane, coalesces callers and commits resume before the next foreground send',async()=>{
    const f=await fixture({uiTransport:true}),caller=new AbortController()
    try {
      const silence=await silent(f),trace=[...f.trace]
      f.selectModel('cheap')
      const cut=f.agent.session.seq
      const waiting=f.ctx.shutter.retryMaintenance(f.agent.id,caller.signal),observed=state(waiting)
      const owned=f.ctx.shutter.retryMaintenance(f.agent.id)
      await f.overview()
      expect(f.trace).toEqual(trace);expect(f.agent.session.seq).toBe(cut)
      expect(observed.settled).toBe(false)
      expect(f.ctx.shutterUI.snapshot().footers.find(footer=>footer.owner===f.agent.id)).toMatchObject({retryActive:true,message:'已登记恢复，将在下一次请求开始时执行'})
      expect((await f.overview()).maintenance.instruction).toEqual(silence)
      // UI confirms the same already-validated intent while the public result still waits
      // for a future request. A successful acknowledgement is not a model/resume completion.
      expect(await f.ctx.typertGateway.invoke({namespace:'shutterUI',method:'retry',args:{sessionId:f.agent.id},peer:ownerPeer(f.ctx)})).toBe(true)
      expect(observed.settled).toBe(false);expect(f.trace).toEqual(trace)
      const cancellation=new Error('Only browser waiter left');caller.abort(cancellation)
      await expect(waiting).rejects.toBe(cancellation)
      let checked=false
      f.setHook(async(_request,kind)=>{
        if(kind==='foreground') {
          expect((await f.overview()).maintenance).toMatchObject({mode:'normal',instruction:{kind:'resume',resumesActivityId:silence.activityId}})
          checked=true
        }
      })
      const request=f.generate('The real next request consumes the intent')
      expect(await owned).toEqual({status:'resumed'});await request
      expect(checked).toBe(true)
      expect((await f.summaries()).filter(task=>task.endActivityId!==null)).toHaveLength(1)
      await expect(f.ctx.shutter.retryMaintenance(f.agent.id)).rejects.toThrow('silence')
      await expect(f.ctx.shutterUI.retry(f.agent.id)).rejects.toThrow('silence')
    } finally {await f.dispose()}
  })

  it('retires an idle intent on close without a future request, a model call or an unproven guard',async()=>{
    const f=await fixture()
    try {
      await silent(f)
      const trace=[...f.trace],owner=findStorageOwnerForAgent(f.agent)!
      const paths=sessionPaths(owner.canonicalRoot,f.agent.id)
      const intent=f.ctx.shutter.retryMaintenance(f.agent.id)
      const result=intent.then(value=>({value}),cause=>({cause: cause as unknown}))
      await f.overview();await f.stop()
      expect(await result).toHaveProperty('cause')
      expect(f.trace).toEqual(trace)
      expect((await owner.closed).release).toBe('released')
      const next=await tryAcquireTargetGuard(paths,true)
      expect(next).toBeDefined();await next!.release()
    } finally {await f.dispose()}
  })

  it('keeps the original silence after a real recovery failure and has no surviving privileged preparation',async()=>{
    const f=await fixture()
    try {
      const silence=await silent(f),before=f.trace.length
      f.setHook(async(_request,kind)=>{if(kind==='preparation')throw new LlmError('Still unavailable','AUTH')})
      const intent=f.ctx.shutter.retryMaintenance(f.agent.id)
      const request=f.generate('Real request drives failed recovery')
      expect(await intent).toEqual({status:'failed',message:'Still unavailable'})
      await request
      expect((await f.overview()).maintenance.instruction).toEqual(silence)
      expect(f.ctx.shutterUI.snapshot().footers.find(footer=>footer.owner===f.agent.id)?.message).toBe('Still unavailable')
      expect(f.trace.slice(before).filter(kind=>kind==='preparation')).toHaveLength(1)
      f.setHook(undefined);f.selectModel('cheap')
      const second=f.ctx.shutter.retryMaintenance(f.agent.id),next=f.generate('Fresh real request retries the same silence')
      expect(await second).toEqual({status:'resumed'});await next
      expect((await f.overview()).maintenance).toMatchObject({mode:'normal',instruction:{resumesActivityId:silence.activityId}})
      expect(JSON.stringify(f.ctx.shutterUI.snapshot())).not.toContain('Still unavailable')
    } finally {await f.dispose()}
  })

  it('publishes an already committed resume once despite a second click and cancellation, then reopens the same id', async () => {
    const f = await fixture()
    const committed = Promise.withResolvers<void>(),
      deliver = Promise.withResolvers<void>()
    const pending: Promise<unknown>[] = []
    let unwatch: (() => void) | undefined, stop: (() => void) | undefined
    try {
      const silence = await silent(f),
        id = f.agent.id
      const route = { provider: 'startup-test', model: 'fixed' }
      const other = (
        await f.ctx.agents.create({ sessionId: SessionId('resume-neighbor'), agentOptions: route })
      ).agent
      const foregrounds = () => f.adapter.requests.filter((r) => r.sessionId === id).length
      const count = foregrounds(),
        published: number[] = []
      let commandId: number | undefined
      stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
        if (
          notice.kind === 'committed' &&
          notice.sessionId === id &&
          notice.change.kind === 'maintenance-instruction'
        )
          published.push(notice.change.activityId)
      })
      // Hold only the original worker acknowledgement, after the SQL transaction
      // exits and before the owning Store can publish the committed instruction.
      unwatch = f.sql.watch({
        beforeSend(command) {
          if (command.kind === 'accept-resume') commandId = command.id
        },
        beforeMessage(packet) {
          if (packet.kind === 'result' && packet.id === commandId) {
            committed.resolve()
            return deliver.promise
          }
        },
      })
      const retry = f.ctx.shutter.retryMaintenance(id),
        observed = state(retry)
      const generation = f.generate('cancel after resume was committed')
      pending.push(retry, generation)
      await waitForExecution(committed.promise, AbortSignal.timeout(15000))
      const db = await maintenanceReadDatabase(f)
      let resume: number
      try {
        const instructions = db
          .prepare(
            'SELECT activityId,kind,resumesActivityId FROM maintenance_instructions ORDER BY activityId',
          )
          .all()
        expect(instructions.map((row) => row.kind)).toEqual(['silence', 'resume'])
        expect(instructions[1]!.resumesActivityId).toBe(BigInt(silence.activityId))
        resume = Number(instructions[1]!.activityId)
      } finally {
        db.close()
      }
      expect(await waitForExecution(f.ctx.shutterUI.retry(id), AbortSignal.timeout(5000))).toBe(
        true,
      )
      other.followup(maintenanceInput('another agent may finish while the reply is in transit'))
      await other.whenIdle()
      const unrelated = await f.settleForeground(other)
      expect(observed.settled).toBe(false)
      expect(published).toEqual([])
      expect(foregrounds()).toBe(count)
      expect(f.ctx.shutterUI.snapshot().footers.find((row) => row.owner === id)?.retryActive).toBe(
        true,
      )
      f.agent.cancel({ kind: 'user' })
      deliver.resolve()
      expect(await retry).toEqual({ status: 'resumed' })
      await generation
      expect(published).toEqual([resume])
      expect(foregrounds()).toBe(count)
      expect((await f.overview()).maintenance).toMatchObject({
        mode: 'normal',
        instruction: { kind: 'resume', activityId: resume },
      })
      unwatch()
      unwatch = undefined
      const old = f.agent.session
      await f.handle.dispose()
      const fresh = await f.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
      try {
        expect(fresh.agent.session).not.toBe(old)
        expect(() => f.ctx.shutter.requestRollover(old)).toThrow()
        await expect(f.ctx.shutterUI.retry(id)).rejects.toThrow('silence')
        const offset = f.trace.length
        for (const text of [
          'first after the cancelled request',
          'continue without another recovery',
        ]) {
          fresh.agent.followup(maintenanceInput(text))
          await fresh.agent.whenIdle()
          const view = await f.settleForeground(fresh.agent)
          expect(view.maintenance).toMatchObject({
            mode: 'normal',
            instruction: { activityId: resume },
          })
          expect(view.statistics.completedCompressions).toBe(0)
          expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain(text)
        }
        expect(f.trace.slice(offset)).toEqual(['foreground', 'foreground'])
        expect(foregrounds()).toBe(count + 2)
        expect(published).toEqual([resume])
        expect((await f.ctx.shutter.readOverview(other.id)).local).toEqual(unrelated.local)
      } finally {
        await fresh.dispose()
      }
    } finally {
      deliver.resolve()
      await Promise.allSettled(pending)
      unwatch?.()
      stop?.()
      await f.dispose()
    }
  })
})

import { describe,expect,it } from 'vitest'
import { CallDetailsSchema,CallDetailSelectionSchema } from '../src/ui/read-codecs.js'
import { formatCallDetailsMarkdown } from '../src/ui/status.js'
import { readCallDetails } from '../src/storage/reads/call-detail-reads.js'
import { activityId } from '../src/storage/primitives.js'
import { applicationsFixture } from './storage/applications-fixture.js'

/** Actual accepted SQL decision/domain sources; Native vectors and model/checkpoint IO are
 * controlled counterparts supplied by applicationsFixture, not production driver evidence. */
describe('cold addressed decision DTO wire and display',()=>{
  it('preserves original choices/hash, nullable amounts and ordered evidence without recomputation',async()=>{
    const f=await applicationsFixture()
    try {
      const complete=f.complete(),id=complete.task.started.taskStartActivityId
      const selected=CallDetailSelectionSchema.parse({kind:'decision-task',taskStartActivityId:id})
      const detail=readCallDetails(f.db,selected),wire=CallDetailsSchema.parse(structuredClone(detail))
      expect(wire).toEqual(detail);expect(wire.decision!.choices[0]!.hash).toBe(complete.input.choices[0]!.hash)
      expect(wire.decision!.amounts.Kcache).toEqual({status:'known',amount:0});expect(wire.decision!.amounts.Kcache).not.toHaveProperty('knownSubtotal')
      const text=formatCallDetailsMarkdown(wire)
      expect(text).toContain(`已接受决定 d${complete.result.acceptance.decisionActivityId}`)
      expect(text).toContain('| Kcache | known | 0 |');expect(text).toContain('不冒充真实 before/after')
      expect(text).toContain('cacheEvidence');expect(text).toContain('tierTerms');expect(text).toContain('uncachedTargets')
      const original=structuredClone(wire.decision)
      f.finish(f.foreground({...f.price,fixedCost:9}))
      expect(CallDetailsSchema.parse(readCallDetails(f.db,selected)).decision).toEqual(original)
    }finally{await f.close()}
  })
  it('supports open tasks and all-renewal NA without fabricating a decision, plan or zero vector',async()=>{
    const f=await applicationsFixture()
    try {
      const task=f.task(),open=CallDetailsSchema.parse(readCallDetails(f.db,{kind:'decision-task',taskStartActivityId:task.started.taskStartActivityId}))
      expect(open.task).toMatchObject({kind:'decision',source:{endActivityId:null}});expect(open.decision).toBeNull()
      const call=CallDetailsSchema.parse(readCallDetails(f.db,{kind:'call',startActivityId:task.call.startActivityId}))
      expect(call.task).toBeNull();expect(call.decision).toBeNull()
      const decision=f.renew(),start=activityId(Number(f.db.prepare('SELECT resultOfActivityId FROM activities WHERE activityId=?').get(decision)!.resultOfActivityId))
      const renewal=CallDetailsSchema.parse(readCallDetails(f.db,{kind:'decision-task',taskStartActivityId:start}))
      expect(renewal.decision!.plan).toBeNull();expect(Object.values(renewal.decision!.amounts).every(value=>value.status==='not-applicable'&&value.amount===null)).toBe(true)
      expect(formatCallDetailsMarkdown(renewal)).toContain('| J | not-applicable | 不适用 |')
    }finally{await f.close()}
  })
  it('keeps unknown amount NULL and rejects extra fields or incomplete hash/geometry wire shapes',async()=>{
    const f=await applicationsFixture()
    try {
      const task=f.task(undefined,undefined,{provider:'unpriced',model:'new'},true);f.completeTask(task)
      const detail=CallDetailsSchema.parse(readCallDetails(f.db,{kind:'decision-task',taskStartActivityId:task.started.taskStartActivityId}))
      expect(detail.decision!.amounts.Kcache).toEqual({status:'unknown',amount:null})
      expect(formatCallDetailsMarkdown(detail)).toContain('| Kcache | unknown | 不可用 |')
      expect(()=>CallDetailsSchema.parse({...detail,allHistory:[]})).toThrow()
      const choices=detail.decision!.choices.map(({hash:_,...choice})=>choice)
      expect(()=>CallDetailsSchema.parse({...detail,decision:{...detail.decision,choices}})).toThrow()
      expect(()=>CallDetailsSchema.parse({...detail,decision:{...detail.decision,uncachedTargets:[{blockNumber:1,classification:'unknown',rangeStart:null,rangeEnd:2}]}})).toThrow()
      expect(()=>CallDetailsSchema.parse({...detail,decision:{...detail.decision,amounts:{...detail.decision!.amounts,Kcache:{status:'unknown',amount:0}}}})).toThrow()
    }finally{await f.close()}
  })
})

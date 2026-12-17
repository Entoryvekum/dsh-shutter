import { describe,expect,it } from 'vitest'
import { readFooter } from '../src/ui/view.js'
import type { SessionReadSnapshot } from '../src/ui/view.js'
import { UIStatisticsSchema } from '../src/ui/protocol.js'
import type { UISnapshot } from '../src/ui/protocol.js'
import { readOverview } from '../src/storage/reads/overview.js'
import { overviewFixture } from './storage/overview-fixture.js'

const global=():UISnapshot=>({activities:[],errors:[],priceWarnings:[],footers:[],admissions:[],publishedSessionIds:[]})
const read=():SessionReadSnapshot=>({subscription:{state:'loading'},overview:null,rawRange:null,summaryTasks:[],decisionTasks:[],offline:false,sourceSignal:undefined})
describe('footer from independently sourced SQL and live execution observations',()=>{
  it('reports loading/reconnecting/hard errors and explicit ordinary unavailability distinctly',()=>{
    expect(readFooter(global(),{state:'loading'},'s',read()).state).toBe('loading')
    expect(readFooter(global(),{state:'reconnecting'},'s',read()).state).toBe('reconnecting')
    expect(readFooter(global(),{state:'failed',message:'transport failure'},'s',read())).toMatchObject({state:'subscription-error',message:'transport failure'})
    expect(readFooter({...global(),footers:[{owner:'s',state:'unavailable',statistics:null,stale:false,retryable:false,retryActive:false}]},{state:'ready'},'s',read()).state).toBe('unavailable')
  })
  it('uses actual SQL statistics while persistent silence and a live retry owner stay independent',async()=>{
    const f=await overviewFixture()
    try {
      f.sealed();const overview=readOverview(f.db),selected={...read(),subscription:{state:'ready' as const},overview}
      expect(readFooter(global(),{state:'ready'},'s',selected)).toMatchObject({state:'normal',statistics:{total:1,processed:0,compressions:0},retryable:false})
      const silenced={...selected,overview:{...overview,maintenance:{...overview.maintenance,mode:'silenced' as const}}}
      expect(readFooter(global(),{state:'ready'},'s',silenced)).toMatchObject({state:'silenced',retryable:true})
      const live={...global(),footers:[{owner:'s',state:'retrying' as const,statistics:null,stale:false,retryable:false,retryActive:true}]}
      expect(readFooter(live,{state:'ready'},'s',silenced)).toMatchObject({state:'retrying',retryActive:true,retryable:false})
      // A transient old retry diagnostic is not a persistent silence fact.
      expect(readFooter({...global(),footers:[{...live.footers[0]!,state:'silenced',retryActive:false,message:'old diagnostic'}]},{state:'ready'},'s',selected).state).toBe('normal')
    }finally{await f.close()}
  })
  it('keeps hard exhaustion non-retryable and does not infer it from a lower current input',async()=>{
    const f=await overviewFixture()
    try {
      const overview=readOverview(f.db),current=overview.quality.current!
      const selected={...read(),subscription:{state:'ready' as const},overview:{...overview,quality:{...overview.quality,firstExhaustion:{...current,inputTokens:896000}}}}
      expect(readFooter(global(),{state:'ready'},'s',selected)).toMatchObject({state:'silenced',retryable:false,message:'上下文管理已触顶'})
      const stale={...global(),footers:[{owner:'s',state:'retrying' as const,statistics:null,stale:false,retryable:false,retryActive:true,message:'已登记恢复，将在下一次请求开始时执行'}],
        errors:[{id:'old',owner:'s',reference:null,stage:'summary' as const,message:'old model error'}]}
      expect(readFooter(stale,{state:'ready'},'s',selected)).toMatchObject({state:'silenced',retryable:false,message:'上下文管理已触顶'})
      expect(readFooter(global(),{state:'ready'},'s',{...selected,offline:true})).toMatchObject({state:'silenced',retryable:false})
      expect(()=>UIStatisticsSchema.parse({total:1,processed:2,reduced:0,minimal:0,hidden:0,compressions:0})).toThrow()
    }finally{await f.close()}
  })
})

import { describe, expect, it } from 'vitest'
import { projectBlockLifecycle, projectStatusBlock } from '../src/ui/host-status.js'
import { formatStatusMarkdown, formatStatusSources } from '../src/ui/status.js'
import { readBlocks, captureContext } from '../src/storage/reads/reads.js'
import { readOverview } from '../src/storage/reads/overview.js'
import { readSummaryTasks } from '../src/storage/reads/summary-task-reads.js'
import { readDecisionTasks } from '../src/storage/reads/decision-task-reads.js'
import { acceptPrecheck } from '../src/storage/maintenance/precheck.js'
import { blockNumber, rawSeq, rawCut } from '../src/storage/primitives.js'
import { decisionTaskFixture } from './storage/decision-task-fixture.js'
import { overviewFixture } from './storage/overview-fixture.js'

describe('selected SQL status display', () => {
  it('keeps independent bases, raw ranges and page cursors visible without rebuilding history', async () => {
    const f = await decisionTaskFixture({count:1,retention:2})
    try {
      const overview=readOverview(f.db), blocks=readBlocks(f.db,{afterNumber:null,limit:1})
      const selection={rawRange:{fromSeq:rawSeq(0),toSeq:rawCut(f.session.seq+4)},afterStartActivityId:null,limit:1,openTaskStartActivityIds:[]}
      const summaryTasks=readSummaryTasks(f.db,selection), decisionTasks=readDecisionTasks(f.db,selection)
      const markdown=formatStatusMarkdown({overview,blocks,summaryTasks,decisionTasks,detail:null})
      const sources=formatStatusSources({blocks,summaryTasks,decisionTasks},overview)
      expect(sources).toContain(`概览记录 #${overview.basisActivityId}`)
      expect(sources).toContain(`已加载范围 [0, ${f.session.seq+4})，已保存范围内 [0, ${f.session.seq})`)
      expect(sources).toContain(blocks.blocks[0]!.hash.slice(0, 8))
      expect(sources).toContain('翻页位置')
      expect(markdown).not.toMatch(/SQL|basis|rawEnd|Hkv|Hu|provider|游标|receipt|context A|测量记录/)
      expect(markdown).toContain('保护原因')
      expect(markdown).toContain('| 1 | 是 | 原文 | L2')
      expect(markdown).toContain('| 110 | 50 | 20 |')
      expect(markdown).toContain('请勿相加');expect(markdown).toContain('调用时的价格')
      expect(markdown).not.toContain('压缩重建成本')
      expect(markdown).not.toContain('原文正文');expect(markdown).not.toContain('H_min')
    } finally {await f.close()}
  })
  it('reads the Block sample independently of volume consumption and never calls summary text a measurement',async()=>{
    const f=await overviewFixture()
    try {
      const seal=f.sealed(),capture=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
      acceptPrecheck(f.db,{context:{basisActivityId:capture.basisActivityId,dependsOnActivityId:capture.dependsOnActivityId!,controlOverrides:null,inputTokens:200},
        history:{measurementActivityId:seal.foregroundHistoryMeasurementActivityId},blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,
          rawContextTokens:80,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:100,prefixContextTokens:5}]})
      const page=readBlocks(f.db,{afterNumber:null,limit:1}),block=page.blocks[0]!
      expect(projectStatusBlock(block,page.foregroundHistory)).toMatchObject({rawTokens:-20,reducedTokens:undefined,minimalTokens:undefined})
      // Formatter-only controlled counterpart isolates NULL sample semantics; real SQL
      // consumption/cleared-pointer sources are separately protected by status-read-models.
      const prepared={...block,summary:{completionActivityId:seal.sealActivityId,reducedPayloadId:'a'.repeat(64),minimalPayloadId:'b'.repeat(64),auditPayloadId:'c'.repeat(64)},volumeMeasurementActivityId:null}
      expect(projectStatusBlock(prepared,page.foregroundHistory)).toMatchObject({prepared:true,rawTokens:-20,reducedTokens:undefined,minimalTokens:undefined,sample:block.sample})
      const display = (b: typeof block) => formatStatusMarkdown({overview:readOverview(f.db),blocks:{...page,blocks:[b]},summaryTasks:null,decisionTasks:null,detail:null})
      expect(display(block)).toContain('| -20 | 无摘要 | 无摘要 |')
      expect(display(prepared)).toContain('| -20 | 未测量 | 未测量 |')
      expect(display({...prepared,sample:null})).toContain('| 未测量 | 未测量 | 未测量 |')
      expect(projectStatusBlock({...prepared,sample:null},page.foregroundHistory)).toMatchObject({prepared:true,rawTokens:undefined,reducedTokens:undefined,minimalTokens:undefined,sample:null})
    } finally {await f.close()}
  })
  it('preserves signed four-reading differences, original rating clock and actual expiry independently',async()=>{
    const f=await decisionTaskFixture({count:1,retention:2})
    try {
      const page=readBlocks(f.db,{afterNumber:null,limit:1}),block=page.blocks[0]!,sample=block.sample!
      // Signed and nonmonotone full lengths are legitimate formatter input, with actual
      // SQL source addressing retained; this does not claim Native produced this vector.
      const projected=projectStatusBlock({...block,sample:{...sample,rawContextTokens:80,reducedContextTokens:130,minimalContextTokens:10,hiddenContextTokens:100}},page.foregroundHistory)
      expect([projected.rawTokens,projected.reducedTokens,projected.minimalTokens]).toEqual([-20,30,-90])
      const history=page.foregroundHistory!,rated=block.rating!.ratedAtTokens
      expect(projectBlockLifecycle(block,{...history,reading:{...history.reading,tokens:rated+19200}})).toEqual({level:2,remainingRatio:0.4,expired:false})
      expect(projectBlockLifecycle({...block,expiryActivityId:sample.activityId},{...history,reading:{...history.reading,tokens:rated}})).toEqual({level:2,remainingRatio:1,expired:true})
    } finally {await f.close()}
  })
  it('does not query tasks or claim empty history when there are no loaded positions',async()=>{
    const f=await overviewFixture()
    try {
      const markdown=formatStatusMarkdown({overview:readOverview(f.db),blocks:readBlocks(f.db,{afterNumber:null,limit:1}),summaryTasks:null,decisionTasks:null,detail:null})
      expect(markdown).toContain('未查询摘要任务');expect(markdown).toContain('未查询压缩决策')
      expect(markdown).toContain('不适用');expect(markdown).not.toContain('SQL')
    } finally {await f.close()}
  })
})

import type { ShutterStatus, StatusPages } from './host-status.js'
import { projectStatusBlock } from './host-status.js'
import { formatBill, formatEconomicAmount, formatSummaryCostRatio } from './host-economics.js'
import type { CallDetails } from '../storage/reads/call-detail-reads.js'
import type { HistoryAnchorReference } from '../storage/core/source-types.js'
import type { LoadedTaskRange } from '../storage/reads/loaded-task-range.js'

const cell = (value: number | string | null | undefined): string =>
  value === undefined || value === null
    ? '不可用'
    : String(value).replaceAll('|', '\\|').replaceAll('\n', ' ')
const json = (value: unknown): string => '```json\n' + JSON.stringify(value, null, 2) + '\n```'
function range(value: LoadedTaskRange): string {
  const requested = value.requestedRawRange
  const actual = value.rawRange
  return `记录 #${value.basisActivityId}，已加载范围 [${requested.fromSeq}, ${requested.toSeq})，已保存范围内 [${actual.fromSeq}, ${actual.toSeq})，已保存 ${value.acceptedRawEnd} 条事件`
}

/** Cold ONLY: callers explicitly address one task/call. Display saved source quantities,
 * diagnostics and actual four-column response without recomputing a request or token count. */
export function formatCallDetailsMarkdown(detail: CallDetails): string {
  const output = [
    '### 所选任务 / 调用详情',
    '',
    `SQL basis A${detail.basisActivityId}`,
    '',
    json(detail.task),
  ]
  for (const call of detail.calls) {
    output.push(
      '',
      `#### 调用 A${call.startActivityId}`,
      '',
      `用途 ${call.purpose}；任务 ${cell(call.taskStartActivityId)}；原价 A${call.originalPrice.activityId}；end ` +
        `${cell(call.end?.activityId)} / ${cell(call.end?.kind)}；pull ` +
        `${call.end?.pullObserved === null || call.end === null ? '未知' : String(call.end.pullObserved)}`,
      '',
      '| 本地费用 | provider 费用 | 待计量 |',
      '| :--- | :--- | :--- |',
      `| ${cell(formatBill(call.localBill))} | ${cell(formatBill(call.providerBill))} | ` +
        `${call.pendingCalculations.join(', ') || '无'} |`,
      '',
      '本地 / provider 独立已接受读数：',
      '',
      json({ local: call.local, provider: call.provider }),
      '',
      '实际输入来源地址及控制（不在此重建完整请求）：',
      '',
      json({
        generationOptions: call.generationOptions,
        inputOverridePayloadId: call.inputOverridePayloadId,
        baseCallStartActivityId: call.baseCallStartActivityId,
        parts: call.parts,
        cacheInput: call.cacheInput,
      }),
      '',
      '已记录实际响应 / 终止材料：',
      '',
      json({ response: call.response, terminal: call.terminal }),
      '',
      '逐次校验：',
      '',
      json(call.validations),
    )
  }
  if (detail.decision !== null) {
    const decision = detail.decision
    output.push(
      '',
      `#### 已接受决定 d${decision.activityId}`,
      '',
      `永久 key ${decision.decisionKey}；force ${decision.force}；容差 ${decision.lowerTolerance}；modelRule ${decision.modelRule}`,
      '',
      '| 冻结项 | 原持久状态 | 原金额 |',
      '| :--- | :--- | :--- |',
      ...(['Hkv', 'Hquality', 'J', 'Bnow', 'Kcache'] as const).map(
        (key) =>
          `| ${key} | ${decision.amounts[key].status} | ` +
          `${decision.amounts[key].status === 'not-applicable' ? '不适用' : cell(decision.amounts[key].amount)} |`,
      ),
      '',
      '原 plan 仅表示拟用输入，不冒充真实 before/after；后者沿任务中的采用 m/a 与实际 receipt/after 引用展示。',
      '',
      json({
        plan: decision.plan,
        choices: decision.choices,
        authorizedBlockNumbers: decision.authorizedBlockNumbers,
        receipts: decision.receipts,
      }),
      '',
      '已采用缓存 / 分档 / 未缓存证据（保留原 NULL 与顺序，不以当前价格或 source 重判）：',
      '',
      json({
        cacheEvidence: decision.cacheEvidence,
        tierTerms: decision.tierTerms,
        uncachedTargets: decision.uncachedTargets,
      }),
    )
  }
  if (detail.summaryResults.length !== 0)
    output.push('', '#### 已接受摘要 / 审计', '', json(detail.summaryResults))
  return output.join('\n')
}

const representation = { raw: '原文', reduced: 'reduced', minimal: 'minimal', hidden: '已隐藏' }
type Block = ShutterStatus['blocks']['blocks'][number]

function blockRow(
  block: Block,
  history: HistoryAnchorReference | null,
  correction?: number,
): string {
  const view = projectStatusBlock(block, history, correction)
  const life = view.lifecycle
  const open = block.sealActivityId === null
  const pending = open ? '未封块' : '未测量'
  const summary = view.prepared ? '未测量' : '无摘要'
  const retention = life
    ? `L${life.level}（${life.expired ? '已到期' : '剩余 ' + Math.round(life.remainingRatio * 100) + '%'}）`
    : view.representation === 'hidden'
      ? '不适用'
      : view.prepared
        ? '未知'
        : '未评级'
  const protection = [
    ...(block.protection.latestUserInputActivityId === null ? [] : ['最近一次用户输入']),
    ...(block.protection.openToolCallIds.length
      ? [`${block.protection.openToolCallIds.length} 个工具调用未结束`]
      : []),
  ].join('、')
  return `| ${view.number} | ${view.prepared ? '是' : '否'} | ${representation[view.representation]} | ${retention} | ${view.rawTokens ?? pending} | ${view.reducedTokens ?? summary} | ${view.minimalTokens ?? summary} | ${protection || '无'} |`
}

function blockSection(blocks: ShutterStatus['blocks'], continued = false) {
  return [
    continued ? '### 上下文块（续）' : '### 上下文块',
    '',
    '长度以 token 计，表示测量时该块在完整请求中占用的空间。受保护的块即使到期也会保留。',
    '',
    '| 块号 | 已摘要 | 当前内容 | 保留期 | 原文长度 | reduced 长度 | minimal 长度 | 保护原因 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ...blocks.blocks.map((block) =>
      blockRow(block, blocks.foregroundHistory, blocks.tokenCorrection),
    ),
  ]
}

/** A refreshed task supersedes its row on this page, preserving the original ordering. */
function tasks<T extends { readonly startActivityId: number }>(page: {
  readonly items: readonly T[]
  readonly refreshed: readonly T[]
}) {
  return [
    ...new Map(
      [...page.items, ...page.refreshed].map((task) => [task.startActivityId, task]),
    ).values(),
  ]
}

function summarySection(page: ShutterStatus['summaryTasks']) {
  if (!page) return ['尚未加载对话，未查询摘要任务。']
  const rows = tasks(page)
  if (!rows.length) return ['这段对话中没有摘要任务。']
  return [
    '| 摘要编号 | 涉及的块 | 摘要状态 |',
    '| :--- | :--- | :--- |',
    ...rows.map(
      (task) =>
        `| ${task.startActivityId} | ${task.blockNumbers.join('、')} | ${task.endActivityId === null ? '未完成' : '已完成'} |`,
    ),
    ...(page.hasMore ? ['', '还有更多摘要任务。'] : []),
  ]
}

function decisionSection(page: ShutterStatus['decisionTasks']) {
  if (!page) return ['尚未加载对话，未查询压缩决策。']
  const rows = tasks(page)
  if (!rows.length) return ['这段对话中没有压缩决策。']
  return [
    '| 决策编号 | 执行状态 | 已替换块数 | 压缩前长度 | 压缩后长度 |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...rows.map((task) => {
      const applied = task.compression
      const result = !applied
        ? task.endActivityId === null
          ? '决策未完成'
          : '未执行压缩'
        : applied.completion
          ? '压缩完成'
          : '压缩未完成'
      const progress = applied ? `${applied.receivedTargets} / ${applied.authorizedTargets}` : '—'
      return `| ${task.startActivityId} | ${result} | ${progress} | ${applied?.before?.inputTokens ?? '—'} | ${applied?.completion?.inputTokens ?? '—'} |`
    }),
    ...(page.hasMore ? ['', '还有更多压缩决策。'] : []),
  ]
}

/** Preserve the independent reading positions for inspection without crowding the report. */
export function formatStatusSources(
  { blocks, summaryTasks, decisionTasks }: StatusPages,
  overview?: ShutterStatus['overview'],
) {
  const lines: string[] = []
  if (overview)
    lines.push(
      `概览记录 #${overview.basisActivityId}，原文计量记录 ${cell(overview.foregroundHistory?.activityId)}`,
      '',
    )
  if (blocks)
    lines.push(
      `上下文块记录 #${blocks.basisActivityId}，原文计量记录 ${cell(blocks.foregroundHistory?.activityId)}，累计 ${cell(blocks.foregroundHistory?.reading.tokens)} token`,
      '',
      '| 块号 | 标识 | 标签范围 | 计龄起点 | 测量记录 | 请求记录 | 依据记录 |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      ...blocks.blocks.map(
        (b) =>
          `| ${b.blockNumber} | ${b.hash.slice(0, 8)} | ${b.startTagSeq} 至 ${b.endTagSeq ?? '当前'} | ${b.rating?.ratedAtTokens ?? '—'} | ${b.sample?.activityId ?? '—'} | ${b.sample?.contextMeasurementActivityId ?? '—'} | ${b.sample?.basisActivityId ?? '—'} |`,
      ),
      '',
    )
  if (summaryTasks)
    lines.push(
      `摘要${range(summaryTasks)}，翻页位置 ${summaryTasks.nextCursor ?? '无'}`,
      '',
      ...tasks(summaryTasks).map(
        (t) =>
          `- 摘要 #${t.startActivityId}，封块记录 ${t.sourceEndActivityId}，完成记录 ${t.endActivityId ?? '无'}`,
      ),
      '',
    )
  if (decisionTasks)
    lines.push(
      `决策${range(decisionTasks)}，翻页位置 ${decisionTasks.nextCursor ?? '无'}`,
      '',
      ...tasks(decisionTasks).map(
        (t) =>
          `- 决策 #${t.startActivityId}，请求记录 ${t.contextMeasurementActivityId}，决策结果 ${t.endActivityId ?? '无'}，压缩前测量 ${t.compression?.before?.measurementActivityId ?? '无'}，采用记录 ${t.compression?.before?.adoptionActivityId ?? '无'}，压缩后测量 ${t.compression?.completion?.afterMeasurementActivityId ?? '无'}`,
      ),
    )
  return lines.join('\n')
}

export function formatStatusContinuation(page: StatusPages): string {
  return [
    ...(page.blocks ? blockSection(page.blocks, true) : []),
    ...(page.summaryTasks
      ? ['', '### 摘要任务（续）', '', ...summarySection(page.summaryTasks)]
      : []),
    ...(page.decisionTasks
      ? ['', '### 压缩决策（续）', '', ...decisionSection(page.decisionTasks)]
      : []),
  ].join('\n')
}

export function formatStatusMarkdown(status: ShutterStatus): string {
  const { overview, blocks, summaryTasks, decisionTasks, detail } = status
  const price = (amount: Parameters<typeof formatBill>[0]) => cell(formatBill(amount))
  const purposes = { foreground: '主对话', summary: '摘要', decision: '压缩决策' }
  return [
    '### 当前概览',
    '',
    `已保存 ${overview.acceptedRawEnd} 条事件，原文累计长度 ${overview.foregroundHistory ? overview.foregroundHistory.reading.tokens + ' token' : '未测量'}。`,
    '',
    '| 本地累计费用 | 供应商累计费用 | 摘要费用占比（本地） |',
    '| :--- | :--- | :--- |',
    `| ${price(overview.local.total)} | ${price(overview.provider.total)} | ${formatSummaryCostRatio(overview)} |`,
    '',
    '两列费用都按调用时的价格计算，分别来自本地计量和供应商用量，请勿相加。',
    '',
    '| 用途 | 本地费用 | 供应商费用 |',
    '| :--- | :--- | :--- |',
    ...(['foreground', 'summary', 'decision'] as const).map(
      (p) =>
        `| ${purposes[p]} | ${price(overview.local.purposes[p])} | ${price(overview.provider.purposes[p])} |`,
    ),
    '',
    ...blockSection(blocks),
    '',
    '### 等待摘要与压缩',
    '',
    `待摘要的块已测得 ${overview.volume.pendingTokens} token，另有 ${overview.volume.pendingMeasurements} 块未测量。其中参与等待估算的内容为 ${overview.statistics.unpreparedWaitingTokens} token。`,
    '',
    `已到期块的等待成本为 ${formatEconomicAmount(overview.waiting.Hkv)}，待摘要块的预计等待成本为 ${formatEconomicAmount(overview.waiting.Hu)}。这两项用于估计压缩收益，不额外收费。`,
    '',
    '### 当前对话范围内的摘要任务',
    '',
    ...summarySection(summaryTasks),
    '',
    '### 当前对话范围内的压缩决策',
    '',
    ...decisionSection(decisionTasks),
    ...(detail === null ? [] : ['', formatCallDetailsMarkdown(detail)]),
  ].join('\n')
}

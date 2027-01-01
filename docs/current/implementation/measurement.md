# 实际调用、计量与原价：底层合同

承接 [计量模块](../modules/measurement.md)。代码主要位于 `src/measurement/`、`src/call/`、`src/storage/accounting/`；调用执行由 runtime/maintenance/source 负责。计数器不制造模型发送或业务完成。

读数用途、缓存估算、原价与费用规则见中层；本篇说明实际输入codec、来源与差异字段、调用与测量对象的接线及接受合同。原文时钟及双指针增量算法见[计量中层§6](../modules/measurement.md#6-前台累计token的双指针增量计算)，Block 各表示的定义见[Block中层](../modules/context-blocks.md)。

## 1. 五种读数及采用

固定检查输入时把拟用路由的 `tokenCorrection` 随上下文控制差异保存，默认值 1 可省略。该字段只供 Shutter 解释本地计量，不传给 Native 或模型。实际替换后的 after 沿本批已采用的 before 读取系数。真实调用另按 start 前最后一次价格采用确定系数，迟到计量和重建均使用该次原价。调用控制差异不能另行指定系数。

| 对象 | 输入/固定点 | 输出/用途 |
| --- | --- | --- |
| 原始历史读数 | 固定原文来源，不采用压缩 carrier 副本 | foreground_history_measurements，评级时钟与历史覆盖 |
| 普通 context | 固定 I、完整消息/工具/recipe/控制、basis | local_measurements(kind=context)，实际完整长度；未采用的读数可没有质量/历史采用引用 |
| 块样本 | 同一个普通 context 内切换指定块表示 | 各表示的完整上下文长度及 prefixContextTokens。未摘要时测 raw 和 hidden，摘要后增加 reduced 和 minimal。distilled 读数另关联具体决策选择 |
| 真实 call | 实际发送参数及准确 start/end | kind=call，local输入/输出、独立provider用量及两套费用 |
| plan / after | task固定I上的完整choices；或最后receipt后的实际prefix+原before控制 | plan证明net；after证明真实整批压缩读数并作为新质量基线，二者不能互换 |

没有完整输入测量包装、observation、持久snapshot或额外完成壳。相同计算可复用编码，新的真实调用、区间、采用仍需自己的事实身份。非call测量复用必须核 kind、来源、basis、控制、plan/质量及依赖关系，不能只比token数相同。

## 2. 固定实际输入与编码

实际 `llm/stream` 接口同步复制 route、消息、工具/顺序、toolHistory、generationOptions、reasoning/recipe以及必要覆盖；首await前脱离输入。header继承与显式覆盖由唯一控制codec解释，字段省略、空数组、空对象、已知零不能混同。

`fixed-context-readings.ts`/`context-meter.ts` 通过唯一转换进入Native。热输入沿真实surface和窄元数据，冷输入沿start/basis、原文及必要payload重建。source range错误、错tag/hash/carrier不能用空消息或默认0兜底。

完整请求、前缀、原文片段和批量比较都把arguments字符串原样交给V4.1 recipe。无法解析成对象时，recipe把原文作为名为arguments的一个字符串参数渲染。这个表示只用于编码，不回写消息。工具声明保留参数对象及键序，计量器不编译或执行JSON Schema。

摘要定位使用原生 `source` 请求，输入原文字符串 `text` 与是否切分的布尔值 `split`。按普通文本编码，不添加模板或特殊标记。响应 `units` 逐段给出原文的 UTF-16 长度与定位摘录。调用方核对分段覆盖完整原串、字符边界及摘录位置。该读数只用于[摘要定位](../modules/maintenance.md#31-给模型的原文与定位)，不改变计龄、费用或上下文读数。分词和等待退出都在会话短队列外完成。

单份输入的工具身份冲突由Native返回仅含非空字符串inputError的一行。整批比较只返回一次拒绝，不交付部分结果。队列校验完回复后结束该项的实际IO责任，即使等待者已取消也不能提前让出位置。hash不接受这种回复。协议、内部编码或进程故障仍使共享计量器明确失败，详见[进程协议](../../../native/context-meter/README.md)。

独立测量块前缀时，按保留的 developer 消息身份裁剪 toolHistory.updates，再由原版 DSH 投影声明。后续才添加的工具不进入早期前缀。完整请求仍采用原有工具历史。

**推理档位。** 插件加载时校验可选的 `reasoningEffortMapping`。从 DSH 取得的 `reasoningEffort` 仍按原值校验、传递和重建。仅在固定本地编码输入时，按[推理档位的本地计量](../modules/measurement.md#21-推理档位的本地计量)匹配一次。目标直接交给编码器，不递归映射。缺省、显式 `none` 和合法但未识别的字符串要区分，非法输入不能按 `high` 接受。

经济计量与实际调用分别按各自固定的路由和控制取值。同一固定输入派生的块样本、替换计划和前缀比较沿用它的计量档位。复用编码结果时必须核对计量档位，原始选项相同不足以证明编码相同。

前台和维护调用的实际计量档位随各自的 start 同事务保存，保留省略状态。非调用测量需要重建时，从该次固定输入的控制记录取得计量档位。只有计量档位与请求原值不同时，才在控制差异中写入 `meterEffort`。调用使用 `generationOptionsJson.scalarOverrides`，普通上下文测量使用 `controlOverridesJson`。没有差异时沿用请求原值及其省略状态。无需复制整份配置。迟到结算、重开和 Fork 按各自历史记录重建，缓存比较两侧分别取值。

原始位置以稳定K1/K2及offset解释；独立prefix编码长度不是完整编码中的缓存坐标。块从表示s到t的固定差额 `x=sample[s]−sample[t]`，未摘要体量 `d=raw−hidden` 保留符号；Rfixed来自原样本 sourceFull−prefix。

提炼沿用决策任务固定的普通 context 及其控制。该 context 的 inputTokens 已包含目标块的 minimal，直接复用为源长度。逐块只替换该块并测量 distilled 对应的完整长度，另取同一输入下的 hidden 长度供详情计算占用。已有同源读数时复用。决策指令、目标清单和补交消息均不参与这些测量，无需重建候选进入等待时的输入。

整批 plan 在本次固定输入上同时应用全部实际降级选择。已采用 distilled 的块日后成为候选时，用实际采用的正文建立新周期的源样本。

动态工具集合必须反映实际固定前缀，不能把未来更新工具计入前缀。

### 2.1 历史输入重建与差异字段

为本地缓存比较及重启后的未完成计量取回历史输入，依据原调用采用的历史范围、管理事实和控制设置重建，不用当前上下文代替。basisActivityId表示测量采用的管理事实截止位置，原始事件序号则确定原文范围；两者不能互相替代。

历史输入只取本次切点以前的公开事件。用 DSH 的 `checkSessionLog` 校验这段前缀、同源会话头及截至切点的继承数量，再用 `ArraySessionData` 和本次捕获的 `sessionData` 服务重放宿主登记的请求头与工具历史规则。`Session.fromData` 同时接收本次固定的消息投影定义。重放用独立的内存数组，创建时追加的种子标记只留在临时数组中，不写回原文，不读取当前会话的工具状态。维护调用从同一段历史取得输入消息和已记录的控制设置。

例如，DSH 因图片超预算追加 `image/offload` 后，首次尝试仍按原图计量，重试和此后的摘要按各自发送时的省略结果计量。重开时保留原始图片记录和省略事件，按每次调用的原文范围恢复当时的输入。

如果中间件确实修改了日志不能还原的内容，只保存必要差异，保证重建出的仍是实际发送输入：

| 位置 | 保存什么 | 原因 |
| --- | --- | --- |
| foreground_requests.inputBasisActivityId | 该次前台输入使用的历史位置 | 不能用结束时的当前上下文代替 |
| foreground_requests.generationOptionsJson | 历史没有表达的实际生成选项差异 | 后来改配置不影响旧调用 |
| foreground_requests.inputOverridePayloadId | 消息、工具等无法由固定日志恢复的差异 | 保留中间件的实际修改 |
| maintenance_input_parts | 本次维护调用新增的有序输入片段 | 还原指令、反馈和修复过程 |
| local_measurements.controlOverridesJson | 非调用测量所需的控制差异 | 解释该次固定测量 |

前台tools/toolHistory的差异归inputOverridePayloadId，维护调用的同类差异归generationOptionsJson.controlOverrides，普通context测量归controlOverridesJson。历史本来就能恢复的默认值不重复存成工具表。

维护调用可以引用同任务早先调用的固定输入，再按ordinal追加片段。完全相同的发送重试可以共用输入来源；实际删改过消息，就不能强行记成只追加。每次真实调用仍分别记录自己的start/end及费用，不因共用输入来源合并身份。

每个片段只选择一种来源：真实原事件、局部保存的文本payload或真实历史响应。不从最终摘要倒推修复请求，也不为每次追加再保存整份累积列表。

### 2.2 实时投影的来源校验

实时读取沿DSH公开surface和窄边界信息核对来源。surface是宿主当前消息投影；普通空投影、真实块标签和hidden替换载体分别识别，不调用已废弃的同步历史接口，也不为热投影读取文件或缓存全部原文。

## 3. start、发送、end和后处理

开始记录必须在允许下游读取模型流前保存，因为发出请求后就可能发生外部执行和费用。执行顺序为：

1. 同步固定实际输入和调用归属，短捕获取得原价采用和缓存参考的窄读集。
2. 离开OrderedSession队列，恢复来源、编码并执行Native比较。
3. 接受位置重核必要条件；同事务写真实call start与call_cache_inputs。
4. start提交后，才允许第一次读取下游模型流；等待网络时不占数据库队列。
5. 响应通知同步绑定准确调用。前台committed结算沿真实assistant/message或attempt接受，abandoned与维护end各沿真实终止材料；end与必要response、endPullObserved及local/provider后处理pending同事务保存。
6. 后处理计算在队列外进行，各套有效entry、前缀及本套完整性同事务接受；前台local结果同时更新所属质量期，provider结果不更新质量费用。

开始提交和第一次流读取之间仍有间隙，所以start只证明发送意图。流接口的next表示拉取下一项，第一次next称为首pull；它只证明本地实际调用，不证明供应商收到请求、收费或命中缓存。

endPullObserved保存本地证据：0表示真实结束已确认没有首pull，1表示已经调用过下游next，NULL表示无法证明。start尚未end时保持NULL，取消和error本身不能推出no-pull。

同step多request/重试是不同start/end。响应通知发生时就绑定准确调用，不能到异步保存时才按时间、路由或“最近start”猜归属。

### 3.1 发送前保存缓存比较证据

缓存比较依赖以前的输入，调用发出后这些来源可能退出或在Fork中被舍弃。因此比较结果要随本次start同事务、首pull前保存：

| 字段组 | 保存内容 |
| --- | --- |
| callStartActivityId | 本次真实调用归属 |
| referenceStatus | none、observed或intent-assumed，区分无参考、已观察参与、假设参与 |
| referenceInputHash、sharedPrefixTokens | 参考完整输入的身份及实际公共前缀；不是Block hash |
| estimationRule | 固定ideal-prefix-v1，说明采用哪种缓存模型 |
| hotStatus及hotReferenceInputHash、hotReferenceInputTokens、normalMissTokens | 仅前台使用，保存分档修正所需的正常追加比较；维护行为空 |

none时参考hash为空、公共前缀为零；observed须有合法hash和前缀；intent-assumed可比较时保存读数，不能比较时保留未知。

分档修正还需要比较前后两次主对话输入，以计算正常新增量。它与可能采用维护输入的账单缓存参考分开；只有证明前一完整编码是后一编码的前缀，才保存正常新增量。资格、状态和字段约束见[经济底层](economics.md#5-完整编码与几何合同)。

同一次编码可以复用，但不另建完整输入测量活动。Fork保留某次修复调用而舍弃它的参考调用时，仍沿已固定证据解释旧费用，不改用子会话的新参考。

### 3.2 响应材料与供应商用量来源

本地输出将实际接收的推理与可见内容分开编码。可见内容按响应顺序拼接正文、工具名和参数原串。两份文本分别交给 Native 的 output 操作，不添加消息包装，空串计零，证据不足保留未知。重启补算沿绑定的取消信号停止排队工作，已发送的计量仍等实际退出。

本地观测收尾时，若已确认首 pull 且未收到任何内容块，响应正文和工具调用均为空集合。只有 usage、只有错误终止、首个 next 抛错或取消后空流退出都适用。前台即时结算与重启补算沿同一结束记录的 endPullObserved 和响应材料判断。维护调用在结束时保存这两个空集合，补算沿已存列读取。错误仍保留，不能生成可回放的成功回复。仅有调用开始记录或无法证明拉流时，不能仅凭没有内容推断零输出。

前台本地输出优先沿DSH已接收并持久保存的assistant/message或assistant/attempt重建。公开next已经返回但原文尚未保存的差异，可保存在endPayloadId承载的responseDifference中，用于本地计量和审计，不回灌可见消息或原文时钟，也不能据此补造前台provider usage。

维护调用没有对应前台日志，maintenance_responses分别保存：

| 列 | 表达什么 |
| --- | --- |
| streamOutcomeJson | 真实结束、用量和错误情况 |
| assembledResponseJson | 供校验处理的实际组装响应 |
| replayMessageJson | 后续补交能够真正回放的消息 |
| retainedToolCallsJson | 已恢复的可读工具提交 |

NULL表示未取得，已知空集合仍保存空集合。有end不代表响应完整；截断或错误中保留下来的内容可以计量，但不因此成为完整摘要或决策。

供应商用量沿原版DSH公开结果取得：前台先取assistant/message顶层usage，缺失才取该消息或attempt内嵌流的最后一份usage；维护取本次公开流最后一份usage。没有样本时保留未知，不穿过中间件另取适配器副本。撤销的cleanup/lineage双槽、providerUsageDifference及额外清理或来源追踪通道不再生效。

合法usage省略cacheReadTokens或cacheWriteTokens时，分别按零解释；显式零保留。整份usage缺失不能造全零账单，显式非法值在入口拒绝。outputTokens已经包含reasoning，不再额外加本地reasoning。

本地计量的cacheRead取本次调用保存的共享前缀长度；cacheWrite取完整输入减去cacheRead。共享前缀不可知时，cacheRead与cacheWrite都保留NULL。生成本地计价向量时，uncachedInput固定为0，未命中输入只记入cacheWrite一次；因此不改变既定未命中价金额。provider用量继续按其独立返回口径保存和计价。

取消后只排空Shutter已经发出的流读取/归还、计量、SQL和来源操作，不为追账再拉流或新发请求。自有资源退出责任见[宿主设计](../modules/host-lifecycle.md)。

## 4. 原价、账单和未知

价格采用记录fixedCost和完整tiers，首档边界0，边界严格增；价格有限非负、miss≥hit。跨档使用同一原规则的对应档，不重新采用价格；A→B→A是三次真实采用。start之前本route最后采用价是历史依据，迟到entry不能取返回时新价。

用量向量记为uncached/read/write/output，金额为 `(uncached+write)·miss+read·hit+output·outputPrice`。DSH outputTokens已含reasoning，不能再相加；cache字段省略而其他有效时按公开契约为0，整份缺usage仍未知。两套计量各自独立，不拿provider补local或反过来。

有真实start关联才可采用其原价/档。未关联结算即使usage完整，price/tier仍NULL、费用不完整、质量未决；连续性证明只补已有start，不造start、不近邻猜配。

未关联结算没有调用开始记录可挂接后处理待办。在线摄取和启动补收共用原文接受事务，按同一份响应核对计费证据，同时写入原文引用、结算和 provider_measurements。缺用量时保留全 NULL 的观测，明确零用量则保存零。任何一项失败都回滚。重复提交核对原结算和用量，已接受的观测缺失或冲突时直接报错。

local/provider有效entry及原价组prefix保存同一套事实。明确no-pull结束可解除两套incomplete，不造provider零usage；有usage但无价仍不能进有金额的prefix。晚entry归原期/原组，旧期结果不扣新质量期。普通费用枚举G个原价档组尾，未知计数/小计同时显示。

### 4.1 费用前缀接受与读取合同

local_prefixes、provider_prefixes以本套entryActivityId为主键和来源，保留routeId及三用途各四个整数累计。`expectedPrefix`沿有效单次计量的原价格、价档和接受活动号找到前驱，`acceptPrefix`只追加本次累计。有效计量、prefix、本套完整性计数及待办移除同事务接受；重复接受核对原结果和原前驱累计，不与后来组尾比较，也不再累加。

call_accounting_counts按路由和用途保存calls、openCalls、localIncompleteCalls和providerIncompleteCalls。开始记录增加调用、开放和两套不完整计数；真实结束减少开放计数；某套完整且可计价的结果接受后，才解除该套不完整。明确没有首pull的真实结束可结清两套不完整，不创建计费entry或伪造供应商零usage。

未关联结算另存数量unassociatedSettlements和最近来源，不解除某个旧start的未知，也不增加开放数。总调用统计包含已登记尝试和这些额外结算，不能宣称是供应商精确去重的请求数。

调用已经结束却没有usage时，接受缺失结果、结束这项计量待办，同时保留账单不完整。只有尚未接受且证据齐全的计量才在恢复时补算，不重发模型请求来补用量。

普通读取先枚举已采用价格及档位，再沿有效单次计量索引读取组尾、按主键取prefix。组内没有有效entry是已知空集合；有entry却缺对应累计，则是内部损坏。摘要开销比沿本地口径计算，分母为零时不可定义，证据不足时标明小计或不可用。Fork按目标保留的有效计量重建前缀，不复制父最终累计。

## 5. 质量与恢复

普通未采用context保留真实测量，不自动移动质量基线。最后完整replacement的after建立新基线；实际采用硬上限事实不可通过压缩下降或retry撤销。质量组按真实原调用/结算归属，缺原价独立NULL组；重复end/entry只扣一次。

质量费用A的用量和价档采用前台local entry及其原价格，质量汇总随本地结果同事务更新。明确no-pull仍沿真实end解除相应未决；provider entry只推进其独立账单，不解除本地质量未决。计算费用所必需的本地输出、缓存比较或原价格证据缺失时保留未知，不能用完整provider usage替代。重建时使用同一条本地计量投影路径。

重启补计量沿已存start、真实end和call_cache_inputs，不重选参照/原价；无end不重发旧调用。fork合法补repair时可不保留其参考调用，但须有窄比较证据和原价闭包；不足保unknown，不补无关任务。

验收需覆盖省略/零/null、无start完整usage、迟到旧价/档、实际Source→raw→唯一reader→费用/H→冷读、动态工具前缀对拍及输出正文独立口径。质量A另核跨生成模型的统一本地基准、local/provider单独缺失、旧期迟到和Fork本地费用重建。Native签名变化不能静默解释成旧读数同源。普通真实调用当前可能全前缀冷重建，成本分原文IO/输入重建/编码分别记录。

# 宿主入口、运行时与资源退出合同

承接[宿主接入与会话生命周期设计](../modules/host-lifecycle.md)。中层说明纳管条件、介入时机、卸载重挂和关闭的行为及取舍；本篇承接具体对象、公开hook、固定输入、有序执行和资源退出接线。

## 1. 对象与状态所有权

### 1.1 业务编排与执行对象

| 对象 | 输入、输出与状态责任 | 完成与退出依据 |
| --- | --- | --- |
| ShutterStartup | 实际Agent/Session、配置和同步通知→准入、初始化及runtime | occurrence绑定实际对象，不能按同ID关闭后继 |
| ManagedSessionRuntime | Binding、Source、Store、模型和计量→请求准备与维护协调 | 持真实执行引用，业务完成查持久事实 |
| RuntimeBlockBoundary / RuntimeSourceWindow | 增量原文、工具和窄分类→合法边界、固定capture | 管理来源及窗口，不复制权威历史 |
| PrecheckCoordinator | 固定输入→队列外读数→接受重核→摘要、决策 | 按当前队列占用范围排除重复目标；采用位置核对相关当前状态 |
| ManualMaintenanceRecovery | 真实silence、用户意图→登记确认、请求头执行及终局 | requested不是resume，所有恢复子执行归同一owner |
| ForegroundSourceOwner / MaintenanceCallSender | 准确调用→公开next/return、响应与end | actual加入自己已发操作，不等待未来SDK内部关闭 |
| OrderedSession / worker | 必要捕获、接受→一致事务与通知 | 队列动作结束不是业务完成，COMMIT不是资源关闭 |

对应路径为src/runtime/、src/source/、src/maintenance/和src/storage/。公开Shutter读口见[查询合同](queries-ui.md)，不直接向UI交出这些对象。

### 1.2 长期归属与一次挂载

| 对象 | 状态与职责 | 结束或交接条件 |
| --- | --- | --- |
| OwnerCoordinator | 具体Agent、Session、物理root及persistence关系下的长期Shutter责任，持TargetGuard | 真正Agent作用域退出，当前及退出中挂载和自有操作已结清 |
| Binding | 一次挂载的入口、Store、Source、runtime和reader | 关闭所属入口，排空自身操作，取得SQL真实关闭结果，按精确token解除绑定 |
| TargetGuard | 同目标创建、恢复、文件交接的排他保护 | 合法交接给后继，或所有者完成退出后释放 |
| SourcePin | 任务对固定原文来源的有限借用 | 使用来源的实际操作结束后归还 |

Owner可以跨插件重挂存在，Binding只属于一次挂载。TargetGuard不锁住全部DSH原文，SourcePin不建立持久snapshot，也不授予关闭父Agent的权力。

绑定token、执行槽及同步来源标识只管理瞬时归属。持久完成由真实调用、指令、评级和替换确认记录证明，不另存running阶段或持久版本计数器。

## 2. 安装、数据根与首次纳管

### 2.1 同步安装与准入

使用官方原版DSH公开接口，不修改宿主、全局安装或node_modules，不以compat fallback恢复已经撤销的私有SDK合同。

原生自动压缩的隔离依赖 Cordis 4.3.0 的 `internal/listener` 和 Loader 的 Fiber 生命周期。按模块导出与注册回调的对象身份识别官方 BasicCompactionEngine，在原预设作用域内过滤其 `agent/pre-step` 和 `agent/request-finish` 两处监听。后者处理上下文超限和输出上限调整后截断的恢复。切换模型的压力检查也走 `agent/pre-step`。每次取事件中 Agent 的真实 Session 查纳管结论。普通会话执行原监听，其余会话调用 `next()` 继续后续处理。安装时重启已有的自动后端使监听生效，后加载的后端在注册时生效。卸载时先撤销过滤，再按当前配置重启仍在运行的自动后端。全程不写配置，不重启仅手动的实例。此处是宿主版本耦合点，升级时须核对注册接口、监听范围和生命周期。

DSH 0.4 通过 `dsh-session-store` 提供 sessions，通过 `dsh-session-data-persisted` 提供 sessionData。Agent Loop 忽略旧的 `agents` 配置，调用方通过 `ctx.agents.create` 和 `ctx.agents.resume` 启动或恢复会话。

维护调用的 `max-tokens` 结束原因允许携带正安全整数 `maxTokens`，原样保留。它不改变内容轮次和重试上限。

服务端检查及构建只豁免锁定版 `dsh-llm` 声明入口重复导出 `MessageSourceMap` 的 TS2308，核对包版本、路径、导出语句和完整诊断。其余依赖声明照常检查。

Cordis 等待 dshHomePath 服务就绪。首次异步安装前固定 dshHomePath('shutter') 返回的数据根，按存储合同规范为物理根。之后改变工作目录、安装目录或目录解析服务，不改变本次接入使用的根。

入口只接受 ui、meter、search、reasoningEffortMapping、rolloverPrices 和 rolloverTolerance。先核对宿主目录，再校验配置和原生程序路径字段。rolloverTolerance 只接受 upper，值须为有限非负数，省略整项时默认为 0.1。未知字段在安装资源前报错，包括 storageRoot。

先同步安装请求barriers及Session通知，再枚举现有Agent。同步通知立即绑定具体Session、原seq、首输入及实际调用来源，异步接受不得按ID或“最近调用”补猜。

新空会话只保留瞬时启用意愿，不预建管理库。首条合格输入固定意愿、路由和价格资格。普通旧历史、用户关闭、首次缺价或窗口不合格时旁路，真实Shutter标签却无权威管理记录时明确失败。标签验证须核结构化来源，具体规则见[Block合同](context-blocks.md)。

新会话只在观察到非空的 agent/inbox/spliced 时登记首输入。此时 DSH 还没有写入这条用户消息，pre-step 能把 start1 放在它前面。若接入前缀或接入期间的通知已经包含实际对话（包括直接追加的非空 user/message），普通会话保持普通，后续排队不会追溯纳管。探测尚未完成时，仍须先核对已有管理事实。

### 2.2 首轮工具和初始化

首条合格输入到来时，通过 Agent 的 `runMaintenance` 在宿主收集工具前保留空闲阶段。已有 Shutter 接入操作持有该阶段时沿用它。DSH 串行公告 Agent 创建期间已经占用维护阶段。为允许后续创建监听器同步排入首输入，Shutter 在交还创建回调前读取待接管路由的窗口声明，限同一实例、同一路由、此次创建期间使用，到达空闲即丢弃。按首输入固定的路由调用 `ctx.llm.resolveModelInfo`，检查 `context.contextWindow`。未声明或小于 1,000,000 时走普通会话，提示实际原因。查得合格结果后安装管理工具与系统提示，启动 enrollment IO，随即交还空闲阶段。受管会话在 pre-step 用本步选择检查窗口，再进入请求准备。宿主在 `agent/pre-step` 之前通过 `ToolStep.capture` 固定本步工具，并交给 `systemPrompt.assemble` 组装系统提示，不能等初始化写盘后才注册；注册成功也不证明初始化完成。

TargetGuard下核对实际身份、同次固定持久前缀、live尾部及期间同步通知，提交完整enrollment、原文映射、采用价格及等待/费用初始零组。只有完整目标才能进入管理；DDL空壳不发布。失败时关闭请求门禁，撤回临时注册，不提前发模型。

公开setup与agent/created加入同一次初始化。agent/created不能反等正在等它返回的外层fork创建函数。

### 2.3 pre-step与首个开始标签

agent/pre-step等待真实初始化后，返回start1和原输入，由宿主按正常流程append。原输入身份、来源、正文和顺序不变，真实start事件到来后再接受块身份。

pre-step不能等待这个尚未append的start1，否则形成回调返回与宿主追加互等。实际调用start和缓存窄证据仍在流入口保存，不加首标签发送前的另一轮审批。

已有受管会话沿[恢复合同](recovery-fork.md)核对原文及合法事实，不走首次纳管来覆盖旧记录。

## 3. 公开事件与请求接线

### 3.1 入口职责

| 入口或时机 | 首次异步让出前固定 | 后续完成 |
| --- | --- | --- |
| Session创建、原事件通知 | 具体Session、seq、首输入和准确调用关系 | 顺序接受原文映射与派生 |
| Agent创建、公开setup | 具体Agent、Session及本次创建归属 | 加入同一次初始化 |
| agent/pre-step | 本轮模型设置与输入范围 | 等初始化，返回start1和原输入 |
| agent/request | 活动step中的本次请求身份 | 收尾旧工作、应用已有授权、边界、恢复意图和经济计量 |
| llm/stream | 实际调用参数、路由及模型流 | 提交真实start与窄证据，再读响应、接受end及费用 |
| Agent作用域清理回调 | 停止新claim与挂载 | 排空Shutter自有操作，结算长期持有 |

同步捕获、外部操作发生、业务接受、持久提交、reader发布和资源实际退出分别证明，不能互相替代。

### 3.2 agent/request顺序

DSH 0.4.0-rc.1 仍在 `step/start` 后、`llm.prepareCall` 前调用公开的 `agent/request`。宿主已标记该入口为弃用，升级时须复核逐次请求的检查时机。本次请求依次完成：

1. 显式join前一次前台Source及已取消任务的实际退出。
2. 补收已存在replacement，完成原永久授权的剩余pending。
3. 接收前台结算，更新原文时钟，补齐必要seal/start。
4. 消费显式恢复意图。若原摘要失败，先重试原批次。随后沿[静默期间的历史](../modules/maintenance-recovery.md)逐批补写摘要，收完本批再向后推进。快进阶段不进入决策或替换。
5. 固定普通预检输入，分别选择[缺少首次计量的块](../modules/context-blocks.md#74-计算与复用)和经济等待、候选所需的块。按块号合并同源测量，接受时核对到期和保护，只有符合条件的样本才进入相应经济区间。
6. 先按固定体量为剩余待摘要块排队，再独立判断已准备候选的决策与实际应用。静默前失败的决策也只在此处按当前条件判断一次。
7. 交回生成，真实stream另行固定发送输入。

整体业务流程见[上层§4](../design.md#4-shutter的运行流程)。输入固定后到达的消息和摘要留给后续判断，固定经济输入不能冒充真实发送参数。

同step失败重试也要join前Source.actual。即使释放回调有真实异步等待，也不能依赖微任务恰好跑赢worker IPC来清空前台槽。

健康后台摘要可以继续，不等待它的未来结果；force等待同一个后台位置的规则见[维护合同](maintenance.md)。手动压缩、静默恢复先登记，下一真实request执行，空闲意图不占住产生该请求所必需的通道。

### 3.3 实际调用边界

真实llm/stream在首pull前提交自己的start及call_cache_inputs。每次request、重试和实际维护调用分别有身份，不因输入相同合并。

准确Source在同步通知时绑定响应，end沿真实原文或公开终止材料接受。start不证明供应商收到，首pull也不单独证明远端执行或收费。计量及原价合同见[measurement](measurement.md)。

前台流自然结束时，在向DSH交付结束信号前，用公开的assembleAssistantStream取得本次可执行的工具调用。沿用DSH对截断的取舍和已有的错误、取消结果。工具名和ID必须非空，ID不能在同一响应或该会话的原始调用中重复。冲突时抛出本次流错误，由DSH保存assistant/attempt，不执行工具。已交付的响应和用量照常结算。

RuntimeSourceWindow从原始追加事件重建调用ID索引。结果到来后只保留已用ID，正文按原有封块窗口释放。失败尝试不占用ID，实际调用与结果的持久关联仍由原文摄取事务写入tool_calls。

## 4. 固定、计算与接受的等待协议

### 4.1 选择输入与固定授权

需要重新选择当前上下文、保护或候选时，先接收本轮范围内已经交付的前序事实，在同一有序位置固定来源及当前窄读集。固定后到达的事实不回填原输入。

任务输入或永久授权已经固定时，只等完成该任务所必需的依据。后续要读的当前保护、体量或执行槽另行核对，不能以“只依赖旧授权”省略这些依赖。

### 4.2 短有序动作与队列外工作

~~~text
同步固定入口与实际身份
→ 短有序捕获basis、来源和当前窄读集
→ 队列外原文IO、Native或网络
→ 接受位置重核相关条件，短事务提交
→ 提交通知与reader发布
~~~

计算期间允许无关后台和原文提交。来源和完整输入一致时可以复用纯计算结果；当前统计、体量、保护和执行槽在采用位置读取，不能旧volume配新background，或用旧汇总覆盖新累计。

旧结果不再适用时不授权。合法迟到测量可以保留事实而不安装当前引用，不复活已经退出的成员，也不加持久版本号代替读集核对。普通reader读已提交状态，不等无关长计算。

### 4.3 checkpoint及反向依赖

checkpoint是DSH原文持久化确认，在Ordered/SQL外等待。seal接受等自己的end耐久，receipt接受等自己的replacement耐久；checkpoint不能反等其后的SQL接受。

plan依据真实任务、响应和完整选择计算，不能反等尚不存在的decisions行。恢复意图不能阻止它所等待的首次request发生。封块、授权、逐块receipt和最后after的事务分别见[存储](storage.md)与[维护](maintenance.md)。

## 5. 挂载身份与reader发布

取得绑定归属后，初始化可以使用自己的Store和来源；完成原文、既存结果及待办核对后，才对普通服务发布reader。初始化不为执行pending伪造活动step，尚未实际发生的替换留到下一真实请求。

旧Binding开始退出时，先封闭入口和新pin、撤回普通reader。已经发出的操作仍持旧Binding收尾，不能按sessionId找到后继Store继续写，旧token也不能向新挂载发布结果。

同ID换Session实例时，旧初始化、旧dispose和旧UI结果不影响后继。调用方只借只读能力或来源，不取得Owner/Store关闭权。reader生命周期及浏览器撤回见[查询合同](queries-ui.md)。

## 6. 取消与执行退出

调用者取消只结束自己的等待或借用资格，不自动取消独立后台任务。执行取消停止新的pull、continuation、重试和目标；已发next/return、Native、SQL、文件及来源操作仍由真实执行owner观察并join。

公开return fulfilled、SDK terminal、外层done或SQL close，只证明各自操作，不单独证明其他本地工作已退出。旧start没有end，不在关闭时补假end，也不为清pending新开模型或步骤。

只排空Shutter沿公开接口已发出的操作，不订阅额外SDK清理输出、不证明适配器及HTTP内部整棵网络树。不为补追费用继续pull或新发请求，公开未交付材料不补造。只有DSH内部网络仍清理，不足以要求已退出的Shutter永久持guard。

任务错误和资源退出分别结算。独立错误聚合保留原对象，不按异常文本或共同取消原因丢掉不同错误。恢复失败释放前台通道前，也须收完归本次恢复owner的子执行，不能遗留带临时恢复权限的后台任务；维护终局合同见[maintenance](maintenance.md)。

## 7. Binding卸载与重新挂载

### 7.1 旧挂载排空

Binding drain按以下顺序：

1. 关入口、新pin和reader发布，通知普通读取来源撤回。
2. 取消所属执行及等待者，加入已发next/return、Native、SQL、文件、来源和仍会访问旧资源的回调。
3. 等pin归还，关闭SQL并取得实际关闭结果。
4. 按精确绑定token解除本次Binding。

reader撤回与最终资源关闭分开。工具未来的step/end不是Shutter卸载必须等待的IO；真实已捕获事件仍顺序接受。插件不关闭Agent或外部工具。

### 7.2 后继认领

插件卸载只排空Binding；当前宿主进程中仍存活Agent的Owner继续持guard，其他进程通过Shutter离线读取仍可能busy。Agent完成关闭后释放guard，宿主进程退出时系统锁也随之失效；重启后重新取得guard并按恢复流程核验目标。

同模块或跨模块重挂，先在维护屏障之外等待旧drain，再在runMaintenance内核对实际Agent、Session、物理root和persistence。沿真实agent.ctx的隔离服务认领新token，重新恢复和发布，不搬旧UI或业务缓存。

不能占住旧挂载退出所必需的通道，也不能在旧操作尚未结清时创建平行写入者。

## 8. 真正Agent退出与创建者责任

真实Agent scope effect/disposer先停止新claim，加入当前及退出中Binding和自有文件/来源，再释放guard并返回。

不能反等只有scope disposer返回后DSH才会发出的closed、disposed或handle关闭结果，避免形成关闭环。不向原版SDK增加私有退出证明。

公开AgentHandle只由实际创建者dispose，旁观或借用已有Agent的插件不关闭它。Fork创建失败或取消后，等本次setup、原文、SQL和文件操作退出，才结算创建结果；迟到交付的handle也由原创建者处置。

成功交付后旧取消不能回头关闭已交付Agent。失败保留同一目标，下一次按[目标协议](recovery-fork.md)核验接续，不删除重建、不因取消抢放guard。未交付目标的受控resume、文件交接和所有权转移沿同一协议。

## 9. 未证明退出时的故障责任

自有资源退出未证或关闭失败，保留原始错误，由固定进程锚点强持Owner、Guard及异常拒绝路径的相关资源。诊断只读，不以新的阶段或业务完成壳替代责任。

released表示已经确认退出，正常released不进入故障保留；unproven表示本地退出未证。仅缺SDK内部网络证明不构成unproven，已撤销的下游SDK责任不重新引入。

没有合法退出证明时允许保留到进程退出，接受连带持有较大会话对象的内存代价。不增加keepalive、自动重试、清除或强制释放入口；故障锚点不继续运行模型。

## 10. 验收范围与已有缺口

验收从真实公开入口覆盖：

- 同步barrier与首输入捕获、首轮工具/提示、完整初始化、start1和首次实际调用。
- setup/agent-created加入同一次初始化，已有会话挂载与恢复门禁，无反向等待。
- 同step重试真实退出屏障，释放回调含真实异步时仍保持前台排他。
- 固定输入期间后台完成，当前依赖在采用位置重核，长计算中普通reader仍可读取。
- 空闲force/恢复意图不阻塞请求，不伪造step或恢复完成。
- 取消后已发工作排空，热卸载不等待未来工具事件、不关闭Agent。
- 同/跨模块重绑、旧回调与旧token隔离，真正scope退出无关闭环。
- 创建失败、取消后迟到handle、同目标接续及成功交接后旧取消失效。
- 实际guard竞争、GC故障强引用、跨模块/host root及进程退出后的接管。

Linux、Windows、官方包身份、模块单实例、隔离安装以及SQL/guard/Binding真实组合分别记录，不能相互背书。外部宿主显式装配，不修改当前宿主，不以compat fallback或空reader临时通路回避缺口。

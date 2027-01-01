# 查询接口、Remote与浏览器状态合同

承接[状态、统计与历史检索设计](../modules/queries-ui.md)。中层定义产品规则和统计口径；本篇负责只读来源、接口、字段、分页、订阅和实际消费者接线。Core事实、宿主瞬时观察、客户端查询状态和用户选择分别归属，不把浏览器副本作为持久权威。

以下是目标合同。本次文档分层不修改接口或实现，也不代表完成新的验收。

## 1. 读取来源与公共接口

### 1.1 固定真实来源

每次查询固定具体Session、一次挂载Binding和已发布reader，或一次离线读取scope。开始异步等待前就确定来源，后续不按同一个sessionId另找新对象继续读取，不向消费者交出Store写入、Owner或close权。

在线使用已发布reader。初始化、恢复、退出或活Owner没有健康Binding时返回not-ready，不能投机转离线。确实没有在线来源，才通过existingOnly TargetGuard、只读SQL和DSH公开persistence核对同一次持久前缀及其关系。

DSH Web打开历史时，页面可能先查离线概览，同一会话随即开始恢复。Startup按会话跟踪本实例已发出的离线查询、Fork来源和原始种子读取。DSH登记Session后拒绝新的离线读，初始化撤销该会话尚未完成的离线读，等原读取者结清已发I/O并释放保护后再尝试取得TargetGuard。原调用者仍收到自己的读取或取消结果。其他会话不等这一批读取，外部占用和无法证明已释放的保护仍按原有规则处理。

离线不启动Agent、不初始化空库、不补写管理事实、不执行pending。raw或文件权威需要补收、重建时返回needs-recovery；普通未管理历史或没有目标则不可用，不创建空库或假footer。

普通查询读取一致的已提交视图，不排在无关Native计算之后。每次结果携带实际basis/cut和完整性；不同RPC不保证原子snapshot。详情正文沿固定地址冷取；调用方取消后，scope仍须结清已发读取，下一次离线读取不能越过它抢占同一目标。

### 1.2 Core异步读口

ShutterService提供七个按会话ID选择的异步读取，列表、概览和正文详情分别取数：

| 接口 | 输入选择 | 结果与消费者 |
| --- | --- | --- |
| readOverview | 实际会话来源 | 当前计数、维护、质量、等待、体量及两套费用完整性 |
| readBlocks | afterNumber、limit | CurrentBlock页及nextAfterNumber |
| readBlock | 块号、完整或短hash | 一个块的当前属性与测量 |
| readArchiveSelection | 已封块身份及所需表示 | 固定归档身份、原文或摘要引用，供fetch读取 |
| readSummaryTasks | rawRange、游标、需刷新ID | 摘要任务页 |
| readDecisionTasks | 同类范围与决策游标 | 决策、授权和应用进度页 |
| readCallDetails | 精确调用或摘要/决策任务ID | 实际输入、响应、校验、原价、计量及经济依据 |

readOverview不返回全量重建事实数组，不重建模型输入或重新编码。正文、审计和原文在展开明确对象后读取。

## 2. DTO与只读投影

### 2.1 概览与宿主观察

Overview用sessionId、enrollmentActivityId、basisActivityId和acceptedRawEnd说明会话身份、纳管事实、管理视图截止及已接受原文范围。持久数据按以下来源读取：

| 数据 | 来源 |
| --- | --- |
| 封块、摘要、当前表示及压缩次数 | session_statistics及相应完整来源事务 |
| 表示、评级、到期与保护 | blocks、真实评级、用户与工具关系 |
| 待摘要体量及等待 | preparation_volume、当前区间及原价格组尾 |
| 静默与质量 | maintenance_instructions、实际采用的测量及基线 |
| 两套费用及完整性 | local/provider各自有效entry、原价组prefix和call_accounting_counts |
| 摘要与决策详情 | 任务、真实调用、响应、校验、选择、授权与replacement_receipts |

当前属性与使其成立的事实同事务更新。通知只要求刷新，不额外证明提交；缺派生行或坏统计直接报错，不能返回空会话或零统计。

活跃图标、待答错误、首轮开关意愿、窗口和价格提示取宿主观察。任务没有end只表示尚未完整接受，不能反推出running。历史决策沿原经济依据展示；没有固定plan就不生成即时经济数字。

### 2.2 CurrentBlock与样本选择

CurrentBlock保留块身份、真实start/end/seal、当前表示、摘要、评级、到期、保护、各用途引用和独立测量样本。样本读取优先使用完整四档样本；没有完整样本时，再选合法Raw样本。晚接受但测量basis较早的未摘要样本不能遮掉已有完整样本。

Raw样本独立于blocks当前candidate/waiting/volume引用。摘要完成后清除某项统计引用，不删除测量，也不使Raw展示失效。

Raw/reduced/minimal占用从同份样本的对应完整长度减hidden取得，保留符号和来源。无四档时reduced/minimal不可用，真正无任何样本时Raw不可用；不填零，不临时编码局部正文来补数。计量定义见[Block中层§7](../modules/context-blocks.md#7-不同表示的token计量与数据归属)。

当前表示统计只计已确认应用的 distilled。块页沿提炼回执取得原决策任务编号、正文引用及测量，按同源完整长度减 hidden 展示。用户展开该块的 distilled 时，沿原任务编号调用 readCallDetails，核对块号和替换回执后以纯文本显示该选择的正文。即使该块后来已隐藏，仍沿原提炼回执读取。未提炼、已提炼但缺读数和真实零值分别表达。

### 2.3 费用与详情

local/provider分别返回已知小计和完整性，不相加，不拿一套补另一套。失败调用已有费用仍保留。完整账单仍使用 readOverview 的 summaryCostRatio，分母为零时为 not-applicable。该读数为 unknown 且同一概览的 local.total.knownSubtotal 大于零时，详情和复制文本展示 local.purposes.summary.knownSubtotal 除以该小计的百分比，注明“按已知费用”。其余 unknown 仍显示未知。展示不写回账单，也不改变调度依据。

readCallDetails沿明确task/call查询输入、响应、validation、原价、两套计量和经济证据。当前属性与历史决策不可互相覆盖，详情读取不重判授权或重算历史费用。

## 3. 分页、任务窗口与聊天定位

### 3.1 块页

readBlocks以afterNumber和limit分页，返回basis、blocks和nextAfterNumber。普通块页可以包含开放块；fetch的已封档案筛选不能复用一个未经相应筛选的普通块页。详情状态首次读取最多展示100个Block。仍有后续时，用户主动选择“加载更多”才沿本次来源继续读取；各页保留各自basis，不声称跨页属于同一数据库快照。游标必须前进，换来源后旧游标失效。

### 3.2 任务查询

聊天任务列表只查询宿主已经加载的连续原文窗口。rawRange采用[fromSeq,toSeq)，含fromSeq、不含toSeq；摘要与决策分别维护游标，不按activities建立通用历史分页。

| 字段 | 责任 |
| --- | --- |
| rawRange | 宿主实际加载的连续原文范围 |
| afterStartActivityId | 本次摘要或决策领域已经查询到的开始游标 |
| limit | 单页数量 |
| openTaskStartActivityIds | 已展开或未完成任务的定点刷新ID |

结果返回items、refreshed、nextCursor、hasMore及本次视图、范围。游标只证明已经查询过相应范围；扩展到更早聊天时，不能沿旧游标跳过尚未查询部分。

摘要的 anchor 指向本批最后目标封块，决策的 anchor 指向固定输入。两者始终保留原文依据。任务页按展示位置选取记录，来源已在已加载窗口之前的任务仍可按开始编号展开。endActivityId 为空不证明任务仍执行。

- 摘要未完成时按封块位置查询进度。完成后，displayAnchor 取完成活动之前最近的已接受原文事件。若当时有前台调用尚未结束，awaitingForeground 为真，任务继续定点刷新，暂不插入聊天行。调用结清或放弃后改用截至该调用结束时的最近原文事件。前台调用串行，窗口两端只需检查各自之前的最后一个调用是否跨越边界。
- 决策按固定输入位置显示，获准后的替换进度归入同一行。整批完成后由最后一条回执确定展示位置。决策页保留授权数、已接受数、实际 before 和整批完成依据。展开选择跟随当前读来源和任务开始编号，位置变更后重读详情。
- 浏览器通过 uiConversation.events 和 conversation.chat.node 将任务挂在当前 Binding 窗口内的真实事件之后。DSH 可能在请求准备结束后才追加该步的用户消息，此时保留原事件身份，只把准备期间的维护行排在该输入之后，不跨越助手回复或步骤边界。同一位置按活动顺序展示多条记录。缺少对应事件时不借用其他轮次或瞬时流片段，重新打开时仍按相同事实定位。维护行不改变助手消息的分支切点。

扩窗补入新anchor，缩窗移除范围外列表；已经证明覆盖的范围和游标可以复用。任务状态变化按已知ID刷新，不因每条聊天事件从头拉取或卸载仍有效的展开行。

### 3.3 原生聊天中的块标签

DSH 0.3 按真实消息来源将独立的 `shutter-block-start`、`shutter-block-end` 归为上下文注入。生成中可看到注入行，完成后随执行过程折叠。用户展开可查看标签正文、块号、完整哈希和表示。Shutter 沿用宿主的展示与折叠行为，不额外渲染或隐藏标签。展开只读取已有消息，不请求模型或取回块原文。用户输入的相似文字仍作为普通用户消息展示。

## 4. Remote协议与订阅

### 4.1 严格描述与方法

MaintenanceUI位于src/ui/recording.ts，注册全局watch、会话watchSession、五个实际UI读口及respond/retry/requestRollover/setEnabled。UI读口为readOverview、readBlocks、readSummaryTasks、readDecisionTasks、readCallDetails。Core的readBlock和归档选择不为形式对称增加无用途Remote包装。

宿主与浏览器共用严格codec，非法字段、错误任务身份和旧格式明确拒绝，不加兼容别名。全局UISnapshot包含activities、errors、priceWarnings、footers、admissions和publishedSessionIds；无项目时返回空集合，不省略必填字段，不把历史SQL数组塞进快照。

publishedSessionIds表示实际已发布reader。协议owner区分发布归属，不能代替Session/Binding实例身份。摘要和决策错误使用真实taskStartActivityId，压缩运行活动还带decisionActivityId；交互id只定位当前应答，不能充作真实任务引用。

### 4.2 全局流与会话流

全局watch发布宿主当前观察和读取入口发布情况，不轮询历史事实。watchSession绑定实际reader occurrence，发送ready说明可读，带真实提交依据的invalidated要求刷新。

底栏的本地长度取自 readOverview 的 quality.current。context 和 after 都按该读数的 tokenCorrection 修正完整 inputTokens。正常预检使用 decisionThreshold 同时得到实际比较的收益、本轮实际门槛（普通成本或含上容差的重试成本）和严格比较结果。通过 shutter/decision-threshold 将 contextMeasurementActivityId、benefit 和 threshold 交给 MaintenanceUI，缺证的金额为 null。按已发布 reader 实例保留当前观察，全局 watch 通过可选的 footers[].comparison 发布。没有正常比较或收到首条替换回执时撤下。客户端只在在线正常或维护中、且当前 context 的 activityId 相符时展示。该观察不落库，不触发计量，不参与授权。

rawRange只控制任务查询范围，不决定watchSession寿命。来自同一条订阅的各次RPC结果，仍分别解释其basis、范围和完整性，不合成为未经保证的全量snapshot。

watch 接受全局快照、watchSession 接受 ready 后，各自的流意外结束由客户端按 gateway/carrier-lost 交给 DSH RemoteStream 接续。全局失联立即撤回快照、待答入口及各会话旧读源，单个会话失联只撤回该读源。即使同一连接和会话仍在，新订阅也须重新接受初始状态。首项前空流、协议错误和宿主返回的业务错误不按断流重试。主动释放沿用正常取消。

浏览器断连只结束它的订阅和等待。已经发出的命令、SQL及读取仍由原所有者收尾，不以客户端流结束证明插件卸载或Agent退出。

## 5. SessionReadView与组件寿命

浏览器分别管理来源、任务窗口和用户选择：

| 对象 | 变化及处理 | 禁止混用 |
| --- | --- | --- |
| 来源：真实reader/Binding/在线状态 | 退休旧window/stream，拒绝迟到回复，沿真实新来源接续 | 同sessionId继续使用旧详情或旧操作能力 |
| 任务窗口：已加载rawRange | 扩窗补anchor和游标，缩窗移出外部任务，定点刷新 | 每条聊天事件拆流、清overview或折叠展开行 |
| 用户选择：块/任务/状态详情 | 绑定选择来源和独立取消；关闭或真实来源失效时撤销 | 无业务用途的signal变化触发取消和重拉 |

step/header和新消息推进原文，不因此拆watchSession、清零任务、取消有效详情或关闭弹窗。真实任务进展可刷新有关详情；source真正换代时，即使sessionId相同，也要撤销旧选择。

ready后readOverview或任务RPC先失败时，必须退休并清除失败window；不能只abort流、却留下阻止同范围重连的对象。消费流的取消处理与来源接续分别负责，来源撤回通知和全局snapshot的两种到达次序都必须成立。

详细状态分别列出本地与供应商费用、块的当前内容与各档长度、保留期及保护原因、等待成本和已加载对话中的任务。底栏和详情保留 reduced、minimal、distilled 原名，详情表格的表头和内容统一左对齐。长度列区分未封块、无摘要、未测量和真实数值。数据来源默认折叠，可查看各页的记录位置、测量依据、查询范围和任务记录。

详细状态的概览、Block和任务各自读取分页结果。弹窗保留已显示内容，加载下一页失败时展示本次错误并允许重试；复制按钮复制已加载各页及数据来源的完整Markdown。展开的状态只属于产生它的reader occurrence，真实reader撤回或同ID换Binding时关闭并清除旧内容，前台消息更新和任务窗口扩展本身不撤销用户当前阅读。停用状态显示核心故障原文，不展示依赖健康reader的统计或详情入口。

按业务含义分类Remote错误：

| 错误或结果 | 展示与客户端处理 |
| --- | --- |
| SESSION_READ_NOT_INITIALIZED、ENOENT | 普通未管理或目标不存在，不可用及原因 |
| SESSION_SOURCE_NOT_READY、shutter/ui-not-ready | 初始化、恢复或来源未就绪，等待，不闪红故障 |
| SESSION_NEEDS_RECOVERY | 只读材料需要恢复，不隐式写入 |
| ERR_SHUTTER_TARGET_BUSY | 合法目标占用 |
| shutter/ui-source-changed | 退休旧来源，沿实际发布接续 |
| 未分类错误、损坏或硬故障 | failed及原错误，不转空列表或未初始化 |

不通过盲轮询、无限重试未知损坏或每条消息拆流掩盖失败。普通未管理历史不得误走红色“状态订阅失败”。

## 6. 用户动作、确认与通知

setEnabled只操作真实Session的首次纳管意愿，确认发布后UI采用；按钮不等待enrollment，不创建管理库。首次价格提示绑定真实messageId，普通旧对话不因此报警。过期Session的点击不修改后继。

维护错误面板展示真实任务reference、阶段和原错误。respond只回答当前交互，拒绝重复、过期及跨会话应答；关闭面板、断连和取消等待不代替静默选择。

底部状态面板只在在线受管会话正常运行或正在维护时提供“手动压缩”，与“详细状态”并排，登记结果另起一行。Remote 的 requestRollover 按会话 ID 找到实际 Session。宿主提供 commands 服务时，Shutter 在受管 Agent 作用域注册无参数的 `/compact`，覆盖该 Agent 继承的同名命令。卸载时撤销注册。普通 Agent 沿用宿主命令。直接调用原生压缩服务不经过此入口。

两条入口按同一 Session 和 Binding 核对已发布的读取服务，在会话队列内读取耗尽和静默事实，再核对当前实例、待答错误与恢复状态。静默、耗尽、待答或恢复期间拒绝登记。其余情况按[手动强制压缩](../modules/maintenance.md#7-手动强制压缩)合并登记。关闭面板或撤回来源会结束界面等待，已登记的意图由下一次真实请求处理。

有待答面板时重试先respond；没有面板且已静默时，retry登记唯一恢复意图。Remote取得登记确认后返回，实际执行在下一真实请求，终局沿同次核心执行结算；空闲时不能让一元RPC一直挂住。

Footer的维护模式取Overview，活硬故障和retryActive取Startup。exhausted原因优先于旧observed/pending消息；disabled展示真实故障，按钮与实际reader能力一致，离线不提供retry。

首次开关与维护应答都以宿主发布的状态为准。只有网关明确拒绝请求（`gateway/bad-request`、`remote-access/denied`）时才显示“操作未提交”及原因。过期或跨会话的应答在接受前返回 `gateway/bad-request`。断连、取消等待和 `gateway/internal` 都不能证明操作未提交，界面显示“操作结果尚未确认”，不自动重发。开关选择变更、待答撤回或来源更换时，旧操作的提示随之撤销。

分支按钮在发起请求和收到结果时都要核对原按钮仍挂载、选中的消息未变、读源和 SessionBinding 仍有效。只有同一次点击还属于当前页面，才可打开子会话或显示错误。切换聊天或断线重连后，已创建的子会话保留在工作区，迟到的回执不能改变下一条消息的去向。

session/disposed、maintenance-settled、retry结果、priceWarnings和running清理均核对真实实例。旧同ID会话的迟到通知不能删除新实例状态；同ID更换Binding也不能沿旧详情或能力发布。

## 7. fetch/search与索引

fetch_block沿readArchiveSelection固定已封块身份、完整hash、表示和原成员。块号、8位前缀、完整hash同时给出时须一致；前缀歧义只检查已封档案，不纳入开放块。

选择与正文在同次固定来源读取。raw去管理载体，保留真实原消息、reasoning和工具关系；reduced/minimal 沿已接受摘要引用读取。distilled 只沿实际提炼回执取对应正文，未采用时沿用缺少指定表示的处理。hidden允许召回，缺摘要不即时生成，不要求所读表示与当前表示相同。读取不执行工具、不改评级或原地恢复旧表示，结果进入前台后是新的普通原文。

search_block按实际已转为 reduced/minimal/distilled/hidden的块构建Tantivy会话corpus。仍raw的已准备块不入索引；同会话以稳定块号幂等更新，再降级不重复新增同块。

结果带块身份、完整minimal、最多50个Unicode字符的原文窗口及位置。附件只用已有名称和引用，不运行OCR或读取任意文件全文。索引可重建，不是SQL或原文恢复权威；父子会话的同号块独立，跨来源/重挂后不沿旧缓存发布正文。

## 8. 读取成本与验收接缝

概览读取当前标量、原价档组尾和完整性，不读全历史正文或运行Native。块/任务沿索引分页，展开详情才读取调用链和审计。费用查询随价格档组数量增长，正文与索引按实际材料规模增长；离线JSONL仍可能全前缀IO。

验证应记录RPC/SQL读取规模、输入重建与编码次数、实际来源持有及退出时间。取消等待不等于读取已退出，短会话耗时也不能证明规模边界。

正式验收覆盖：

- 已加载和正在加载的详情，在连续聊天、扩窗/缩窗、定点刷新时保持正确。
- 同ID换Session/Binding、旧结果和旧dispose，不影响后继状态。
- 普通未管理、初始化、离线需要恢复、占用、损坏的准确分类。
- ready后RPC先失败、失败window清除、两种source撤回通知次序及合法接续。
- setEnabled确认发布、错误应答、恢复登记确认与真实终局分开。
- Raw独立样本及四档优先、local/provider完整性分离、历史费用与决策不重判。
- fetch的已封筛选、hidden召回、原文工具关系，以及search的实际降级筛选、去重和来源隔离。

受控DOM/状态机、真实Remote与实际浏览器链路分别报告。不因间歇全局断流未再现就宣称同因已修，也不以专用服务测试代替宿主入口验收。

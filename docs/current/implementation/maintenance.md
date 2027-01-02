# 摘要、决策与应用：底层执行合同

承接 [模块设计](../modules/maintenance.md)。`MaintenanceRunner` 负责模型任务，`MaintenanceCallSender` 负责每次真实调用，领域命令负责原子接受，`ApplicationDriver` 负责实际外部替换；谁都不能代其他对象宣告完成。

模型记录、关键表和授权条件见中层；本篇承接具体调用者、接受命令、实际替换和IO接缝，展开测量、事务、发布及中断接续的实现合同。

## 1. 摘要任务与真实调用链

`PrecheckCoordinator → MaintenanceExecution → MaintenanceRunner.runSummary → MaintenanceCallSender`。普通预检和恢复共用 [分批选择](../../../src/runtime/summary-batches.ts)。按已接受的普通上下文限定封块范围，排除运行中及队尾已占用的封块前缀。入队保留目标编号、末块封口、依据位置和请求设置，原文读取句柄不跨批借用。

队列只属于当前会话实例。实际启动时登记唯一后台槽并复核静默及耗尽，沿已有事务写入 summary_batches 和 summary_targets。只有上一批完整接受、执行和来源都退出后才能接续。排队不写任务开始或费用，不持久化队列游标。取消、静默、耗尽和卸载后，未开始的批次不再由该次执行接续。

输入沿固定原事件拆source_units，reasoning、工具调用、工具结果、附件元信息各按既定来源规则组织；历史工具不能执行。网络错误重试、MAX续写、JSON修复和整批redo均有各自真实call start/end及费用，不按同一个step或task合并。

计量器按分词器给出的原文 UTF-8 字节范围切分长文本。判断切点两侧的标点和空白时，左右两侧共用同一个已验证的原文绝对字节位置。返回给 JavaScript 的单元长度按 UTF-16 码元计算。

`readPreparationSources` 对历史工具调用的参数原串做严格 JSON 解析，按原文键序对顶层字符串的解码值取分词窗口。含多个非空段的参数在调用的 `arguments` 中各占一组，例如 `["content",["7.3","首段开头","首段结尾"],["7.4","次段开头","次段结尾"]]`。各组共用调用头，段号沿用块内连续的单元编号，不给调用头另编号。嵌套值不递归展开。没有长参数、原串不是合法对象、键重复或待索引字符串含无效 Unicode 时，整次调用用 `source` 和 `arguments_excerpt` 定位。参数解析只用于生成索引，不改变工具历史或实际计量。提示词和响应核验共用同一份单元清单。

摘要和决策各自按任务计轮。每轮调用 `request`，内部按 `providerRetryPolicy` 重试可重试的错误，成功返回后才交给对应收集器验证。轮数耗尽走 `MaintenanceTaskFailure`，沿当前任务编号进入既有错误交互，不产生额外调用或批次完成记录。用户选择重试时新建任务，重新建立收集器，历史调用仍归原任务。

`startSummary`启动后台执行时，固定MaintenanceCallSettings中的route（服务商和模型）、price和controls；`MaintenanceRunner.runSummary`在首个异步操作前复制、校验并冻结这些设置。同一次执行中的补交、MAX续写、整批redo及供应商错误重试，都沿用这份设置。即使用户在摘要响应返回后、错误部分重写前切换了主对话模型，修复仍使用启动时的模型，不在各次调用之间重新读取当前模型。

`runSummaryCalls`尚未退出、用户在错误交互中选择retry时，也沿用原call设置。重试产生新的摘要任务编号，不等于重新选择模型；目标、原文来源和共同计龄起点仍按原摘要重试规则保持。设置复用不合并真实调用，各次调用仍分别记录输入、响应、原价和费用。静默后重新启动恢复的边界见第4节。

维护响应保存streamOutcome、assembledResponse、replayMessage、retainedToolCalls，只保存自己公开收到的材料。校验依真实call end，部分、拒绝和重批次记录都不表示完整摘要。单元编号和覆盖偏差只记诊断。普通补交缺少真实回放时，保留校验后报告任务失败。

[摘要解析器](../../../src/maintenance/preparation-json.ts) 对完整回复先做词法检查和严格 JSON 解析。受损回复保留诊断，用容器栈区分 records、单条记录、entries 和单个条目。只有直接子对象能成为记录或条目，嵌套元数据不参与拼接。局部闭合符有误时只检查相邻对象的直接字段。正文含未转义换行、字段值受损或同一对象内重名字段有歧义时，将对应值留作不可读，交给原有核验流程。解析不修改原始响应。

[记录核验](../../../src/maintenance/preparation-records.ts)按真实回复划分轮次。同一回复内先按原有规则解析每块记录，保留同一 entries 数组内的重复编号。跨轮只用本轮可读值填补上轮的空缺。已有可读的 minimal、评级及条目原样保留。整条 reduced 缺失时接受对应记录，部分正文损坏时按 source 逐个填入同号缺口。编号也被截断时须由模型同时提供新编号和正文，不能用已保留编号的重发结果补位。

[补交提示](../../../src/maintenance/preparation-prompt.ts)从合并后的任务内结果生成。普通补交回放真实回复，截断续写回到固定输入并告知已保留的条目编号。新取得可读条目、minimal、评级或完整块才算进展。已保留值的改写不推动续写，整批重做清空任务内结果。每次校验、原始回复和费用独立保留。

原版 DSH 可能在信号取消时将独立供应商错误也包装成 aborted。只有本地信号已经取消、结束原因为 aborted 且错误码为 ABORTED（不区分大小写），这条结束消息才不另记为模型失败。已发出的迭代和归还仍须完成，独立异常仍然报告。

严重跨块重复的配对、阈值及整批重做规则统一见[中层§4](../modules/maintenance.md#4-回复不完整时的处理)。收集器执行该判定，原调用与费用保留。

模型只提供块号。程序从固定目标取得8位hash前缀，写入审计首条记录。审计载荷严格按 `reduced`、`minimal`、`rating` 保存三条记录，三者块号一致。正文接受、重建与 Fork 共用同一校验，按保存的条目顺序重放并核对结果和目标身份。数据库表结构不变，旧审计格式不再接受。

完整结果必须覆盖固定目标，reduced/minimal/审核材料、初次评级、验证引用、summary end在同一接受事务落地；同时扣首次固定体量或缺测数、更新块/计数。晚到旧测量保留事实而不重装已经退出的成员。部分结果不能让一个块先宣布完成。

## 2. 决策固定点与授权

`PrecheckCoordinator → MaintenanceRunner.runDecision/collectDecision → decision-tasks/decisions`。决策输出是普通JSON，由专用解码器提取`decisions`数组，再由运行器逐项核验并放入任务内暂存；不将JSON条目伪装成真实工具调用。

遇到格式错误或截断JSON时，仅从已完整闭合的数组项恢复可解析条目，供同一任务暂存；残缺项不补造。已接受项保持不变，下一请求只要求缺失或被拒绝的选择。同一任务累积的选择覆盖全部目标后才进入完整选择接受。PTC返回`run_code`等真实工具调用时，保存其原始响应事实但不执行；本轮已解码的有效JSON项仍按自身结构核验，修复请求回到固定根输入，不把程序调用回放成决策。

决策 start 固定本轮上下文、当前完整合法目标及其原样本。`readDecisionPreparationTargets` 核对原评级与样本的关联，沿原始捕获或晚到摘要的不可变载荷读取 minimal 并验证哈希。模型收到 `id`、8 位前缀 `hash`、`representation` 和 `minimal`，不接收原评级。`openBlock` 取固定 rawEnd 内的开放块，`latestUserBlock` 取同一切点内最后一条 user_inputs 经 raw_events、block_sources 对应的块。无对应位置时传 null。

自动和手动决策共用[表示转换表](../design.md#6-生命周期)。新选项沿用 `representation` 和 `rating`，进入或续期 distilled 只接受 L4。hidden 禁止携带 rating，L0 仅用于初次 raw 评级。

`decisionPrompt` 从同一份固定目标索引生成含 minimal 的 JSON 和末尾的逐块清单。每行用块号、当前表示和 hash 前缀对应原目标。可选项与回复核验共用表示转换规则、最低评级和正文要求。清单只供模型阅读，程序仍按固定目标逐项核验回复。

从 minimal 降为 distilled 时必须提交 `text`，值为非空、非纯空白的合法 Unicode 字符串。其他操作禁止携带该字段，包括 distilled 续期。下面的选择把第 50 块从 minimal 降为 distilled。

```json
{"id":50,"hash":"IjKl9012","representation":"distilled","rating":{"retentionLevel":4},"text":"本项目的检查脚本按指定顺序编译。依赖尚未纳入默认构建时，把它列在引用它的模块之前。"}
```

正文与目标身份作为一个选择暂存和补交。程序校验结构与来源，知识是否忠实、条件是否完整由提示词约束并通过样例评估。

`readDecisionRepresentation` 在暂存前逐项核验，违规时反馈块号和可选范围。`readDecisionTaskSource` 在经济计算和新决策接受前，以固定样本的源表示复核同一套转换与评级规则。已完成决策的幂等重放、授权接续、历史读取及重建沿用原选择和真实评级，不按当前规则重判。

全续期D为空只提交完整choices和续期/区间退出，经济not-applicable；不要求plan/before/pending/completion。D非空时在同一固定上下文构造完整plan，实际net必须严格为正；沿最终D重算H、共同区间J、B/K和质量，决策调用带来的缓存预热也纳入接受位置的证据。

plan依task、真实响应end和choices，不反等尚未存在的decisions行。plan、choices、原经济证据、续期、永久authorized_applications与pending_applications一笔接受。经济拒绝仍保留模型结果，不产生永久授权或假pending。force未知K不填0、不新增手动拒绝门槛，其他硬资格/耗尽/net保持。

新提炼正文和对应测量随完整决策原子接受。重放同一决策须核对正文一致。应用时沿授权的决策和块定位正文，核对替换载体中的表示、正文与授权一致后接受回执。续期只追加评级，沿用上次实际采用的内容。

同一块有待应用授权时，不能再通过新决策续期或二次授权。经济选块从 pending_applications 排除这些块，原等待区间仍由实际替换确认结束。开始任务和接受新结果时各自核对当前待办，防止两个已开始的任务先后提交重叠选择。重放已完成的决策直接核对原记录。重建则按原活动顺序投影，遇到与当时未完成授权冲突的决策即拒绝构造目标。

## 3. 实际替换与整批完成

### 3.1 首次固定替换前参照

`ApplicationDriver.consumePending`沿永久授权处理待办。第一次真正替换前，固定一份真实的替换前上下文，称为before，使部分替换中断后仍能沿同一参照接续。它必须在授权成立之后取得，不能直接使用决策任务原来那份输入。

记授权活动编号为 $d$ ，新上下文测量活动编号为 $m$ ，采用这份测量作为before的活动编号为 $a$ ，严格满足：

$$
d<m<a
$$

测量采用的事实范围必须覆盖授权，即m.basis≥d。同事务接受也必须保留三个不同活动身份；编码计算可以复用，相同token数本身不能证明来源相同。

decisions.beforeMeasurementActivityId和beforeAdoptionActivityId成对首次填写，采用两列和活动a同事务接受；重复接受核对原事实。此后部分应用、重启和Fork都沿原before继续，不重选或倒算。

### 3.2 逐块替换与确认

DSH原文中证明某次替换已经发生的事件称为替换载体；Shutter接受它后保存替换确认记录，称为replacement receipt。DSH确认原文持久保存的操作称为checkpoint。

`ApplicationDriver.consumePending`按以下顺序处理：

1. 沿原永久授权、before和准确来源固定待替换目标；尚未采用before时，先完成第3.1节的测量与采用。
2. 在真实活动step中，以稳定decisionKey和块身份发出replacement，载体记录实际写入者。SSI同步捕获准确事件，不再走普通raw重复接受。
3. 等待DSH对真实载体的checkpoint，不占着OrderedSession或SQL事务等待。
4. 短事务接受原事件、替换确认、当前表示与评级、等待退出、计数及待办移除。
5. 每块事务提交后发布该块变化；最后一个目标在同笔事务接受替换后测量、整批完成及质量基线，再一并发布。

replacement_receipts以真实原事件活动为身份，对“决策＋块”唯一。compression_completions只允许每次决策一份，引用最后一次替换确认和替换后测量；压缩次数到整批完成时才增加一次。

### 3.3 替换后测量与中断接续

整批最后修改后的完整输入称为after，沿原before的模型控制解释，不混入后来header中的配置。控制引用经 `after→receipt→decision→before` 取得，不能把NULL覆盖误解为采用后来header；原始历史计量与模型after独立。即使全部hidden，也按recipe真实计量，不能预设为零。

after在接受事务外计算，与最后一条替换确认和整批完成同事务接受、发布，并建立新的质量基线。构造实际after时可以包含尚未入SQL的末载体，但不能伪造其未来活动编号，SQL接受时分配真实父活动。

载体已经发生、数据库尚未接受时，恢复只补收原载体，不重发替换。已确认部分保留，剩余待办在下一真实请求沿原授权和before继续。多目标共用一份固定公开原文读取和同步尾部，不为每块重读全历史。

取消停止后续新目标，已发替换、持久化确认和接受操作仍由原执行者收尾。初始化不为执行待办伪造活动step，也不等后台未来结果才发布已完成的块。

## 4. 静默、错误交互和显式恢复

明确模型任务失败交 `shutter/maintenance-error`，面板响应owner绑定真实任务。新前台等实际选择/结果，既有工作可收尾；关闭面板或取消等待不等于silence。原始SQL/Native/来源损坏不进入模型重试。

silence先checkpoint再提交maintenance指令。提交后撤销等待中的手动意图，停止本次维护。等待者收尾时不能重新登记已撤销的意图。重开和Fork在发布前按最后生效的维护指令恢复这一限制。只有已提交的resume才能重新允许登记。恢复登记是瞬时意图，不在空闲占foreground lane，不写resume或发调用。下次真实agent/request已具step/start后先结算pending/边界，再消费意图。快进完成后，当前请求只做一次正常调度。

maintenance_instructions 记录指令的 activityId、kind、可选的 referenceTaskStartActivityId 和 reasonJson。resume 通过 resumesActivityId 指向原 silence，部分唯一约束防止重复解除。原始静默记录保留，不新增 DSH 事件。

恢复依据 silence 的 referenceTaskStartActivityId 读取失败任务类型。原摘要尚未完成时沿原目标和来源重新启动执行，恢复入口取得并固定本次模型及调用设置。因此，用户从A切到B后再恢复，可以使用B处理原摘要目标；历史调用的模型、采用价格和费用保留，不改写成B。本次恢复启动后，其内部补交和重试再按第1节固定设置。

快进按[中层分批规则](../modules/maintenance-recovery.md#3-快进时的摘要批次)限定历史范围，再选择目标。恢复时可读到更晚的封块，不能一次把当前全部待摘要块交给历史批次。快进只执行必要测量和摘要，无须为旧请求重发前台调用、重写结算或补造旧授权。每批完整接受后才能向后推进。再次恢复要核对原目标已接受的成果，不能只看原失败任务本身是否有结束记录。

恢复读取以本次已采用的完整上下文为上界，按块号遍历未完成摘要的封块。首次批次取有待摘要块且达到门槛的最早已采用上下文。后续各批只从 blocks.volumeMeasurementActivityId 指向的首次测量取带符号差额。缺测时，按封块顺序和 local_measurements 的原输入位置同步推进，选取封块后第一份覆盖该块的已采用普通上下文。按它的原文切点和控制参数还原输入，复核完整长度，沿用该上下文与原文时钟，按实际接受顺序追加测量。

体量达标时以末块封块为来源终点，计龄沿用该封块的原文时钟。每批借用同一份受保护的原文，完成后才开始下一批的补测。恢复逐批等待实际执行退出，包括调用收尾和来源释放，不持久化游标。重开后根据已完成摘要和每块首测重新选择。

追赶到当前时，本次封块范围内已没有待处理的完整批次。若原失败任务为决策，本轮只做一次正常的候选选择、经济计量和授权判断，不另开尾批摘要。若比较期间缓存参考已经改变，旧证据不能授权，保留模型调用和费用，下次请求重新判断。

恢复临时准入仅归本次执行。所有离开路径都要等它启动的后台任务退出。恢复成功后先确认原文持久化，再提交引用原 silence 的唯一 resume 并发布。失败保留 silence 和中间合法事实，耗尽不解除。UI 只等登记确认，终局由真实执行结算。

## 5. 必须一起验证的接缝

输入固定、start先于首pull、部分结果不完成、真实错误usage、正常取消不变模型失败；双准入summary/decision失败收尾；静默正常跳过与意外缺task区分；严格d<m<a、部分receipt原before、checkpoint/SQL失败及冷补收；最后after与普通reader同事务可见。

模型切换需覆盖：在摘要响应已返回、下一次补交尚未发出的位置从A切到B，断言原执行仍用A；MAX续写、整批redo和错误交互retry保持同一边界。静默后显式恢复可以取得B，但目标、原文来源及共同计龄起点保持，历史调用记录不变。用受控adapter的明确时序屏障验证，不靠sleep碰交错。

模型/Native读数可用明确受控adapter，但Source、checkpoint、真实SQL/Owner及取消退出不可用直接领域函数替代完整入口。模型输出、授权、before采用和业务completion必须能各自指出事实依据。

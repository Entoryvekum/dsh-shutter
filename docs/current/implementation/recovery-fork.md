# 恢复、fork与目标构造

承接 [模块设计](../modules/storage-recovery.md)，与 [生命周期](runtime-lifecycle.md) 是同一协议的数据视图和资源视图。普通恢复补事实，fork选择合法事实重建；两者都不重跑旧模型或按新价重判授权。

S/C/T、合法摘要闭包、根例外及文件权威的完整设计见中层；本文给出初始化、选择器、校验器与Handoff的具体协作和验收接缝。

## 1. 普通打开的完整链路

`ShutterStartup.initialize → initializeSessionStorage/session-target-recovery → SessionSourceIntake → runtime publication`。

取得真实DSH owner和目标guard，先处理文件权威，再核会话身份、计量签名、合法关系和同次持久原文D。公开persistence read才是持久依据；sessionQuery为了展示合成的closer不登记为raw。该次D之后已经真实到达的通知尾部也须接收，不能只构造文件便发布。

对齐使用seq及完整规范JSON SHA-256，优先真实随机Shutter身份锚点，之后顺序比较；普通确定性同消息不能单独证明未分叉。对象键按UTF-16序、数组保序、所有持久字段参与hash；非法JSON/非有限数拒绝。

| 情况 | 处理 |
| --- | --- |
| 原文与SQL原尾一致 | 加载当前窄投影、成员、汇总和pending，不重放所有事实 |
| 原文更多 | 沿同一摄取入口快进，准确接受真实结算/原价未知和必要后处理 |
| SQL原尾更多或分歧 | 依存活原文固定切点重建，不能把普通本地活动晚于raw误判丢尾 |
| 承诺关系/身份/结构损坏 | 直接失败，不称正常丢尾或返回空状态 |

门禁内核对已发生replacement并补receipt、必要调用计量、合法seal/start。end-only可补缺，非法gap不可修。合法尚未执行授权保pending，初始化不发新replacement；下次真实agent/request先处理，再预检/发送。最后以实际Binding发布readers，取消/关闭先排空自己的操作。

## 2. 结算关联与R02

只有无分歧前缀、唯一最后未结束start、紧随其后的首条旧持久assistant结算、持续受协议控制且无另一start/abandoned时，连续性证明才能把真实end补到该已有start。新resume closer不是旧结算，不按同route/时间/最后一条猜配。

无法关联则原start未知、真实结算单独保留；即使usage完整也必须price/tier=NULL，provider只保用量不造费用，质量保持未决。不能从附近价格或新配置补start/原价。已承诺的受管start原价缺链是损坏，不能借该例外降格unknown。

## 3. S/C/T与合法闭包

短暂停父接受、排必要前驱、固定S活动上限/C原文独占尾/T第一条被排除原文活动之前的位置；无排除原文则T=S。取来源文件保护后立即放父；不等未来摘要或复制父最新整行。

先选≤T合法事实，再补start≤T摘要任务截至S的真实调用、响应、校验、计量、费用、完整摘要及必要依据。普通调用start保留而end>T只保start。完整摘要不能拆半；start>T即使总结旧块也不能补。所有保留call，包括补入且尚无end的repair，都沿父S内真实start前价格补完整route/tiers闭包。

缓存只保原窄比较，不为参考FK拉入被排除调用。before两列按采用活动a是否合法裁剪，不能因m旧/d保留就复制父最新a；保receipt必有原授权和合法m/a。新活动>S，保空洞，不造假活动填号。

**同会话T<原enrollment的窄例外：**只在固定S内保留真实原enrollment、最早真实原价及route/完整tiers必要闭包，先核原初始化零组证据。原编号和价格不变、不改S/C/T/raw、不补其他排除业务；保留前缀仍是纳管前原文。坏根直接失败；不扩为新child继承未来根。

## 4. 目标由事实重建

`target-reconstruction-selection` 及 selection/fact-closure 负责选择；validate-raw/tasks/measurements/decisions核来源；target-reconstruction/installation构造目标。

块身份/seal来自真实边界，表示来自receipt，评级/到期来自对应事实；被舍弃工具结果不能解除保护。当前interval的exit按其事实裁剪，补摘要只退出目标中对应未知区间。Q/U、P/V、结算序数、双费用前缀、质量期、统计/体量和pending由选中事实重建，不复制父最终状态。

已接受原读数/决定金额按原依据保留，不重tokenizer；目标当前J使用目标合法结算序数，旧决定term仍解释历史采用，两者不混。R01 unknown真实边界保行和NULL；无end不授予重发旧模型资格。

源按批短事务读，每批释放游标/事务后才await目标写入。目标事实、全部派生和pending在一笔完整事务构造；半目标不发布。fork允许随继承规模遍历，正常恢复不应每次复制这种成本。

重建时从真实响应重新核对结算的 hasBillingEvidence。迟到且未采用的 context 允许同时缺少历史引用和质量基线引用，保留原测量且不移动基线。只缺其中一个引用属于损坏。整批完成后的 after 仍必须引用真实历史并以自身建立基线。

## 5. 文件权威和创建交接

有recovery始终以它为权威，正式库可能是半产物。开始重建须先排空旧写者，在原路径完成hot journal恢复并关闭，再rename为recovery并同步目录；不能只搬主文件。正式目标完整提交、校验及落盘后删除recovery并同步，失败不放行。无new/fork_inputs/fork_acceptances/child_creation_completions协议，也不失败删库重选父。

显式创建先guard再判目标/DSH存在性：DSH不存在才用 `sessionData.create` 写入原文种子并交给 `agents.createFromData` 接管，已有身份走同目标受控resume；已健康live owner复用，不能再建一个Agent。mode明确的Handoff沿公开setup固定精确Agent/Session/root/token及取消，不二次抢guard、不重选S。setup和agent/created加入同一次初始化，成功结果且未取消后才发布并唯一移交guard责任。

`forkAgent` 通过调用方传入的 `ownerCtx.agents` 创建或重开子 Agent，生命周期由该 Context 持有。DSH 0.3 已移除运行时父实例选项和相应查询，Shutter 在读取来源或操作目标前拒绝包含 `parentAgent` 的选项。借用已有实例时，原创建方保留关闭权。借用方须核对真实 Agent 实例、持久化服务、目标锁与管理库，结合会话头的 `parentSession`、继承长度和子库继承记录确认父来源与切点。借用失败仅拒绝本次操作。

失败保同目标。已发setup/SQL/文件/来源实际退出后才向外结算取消，迟到handle仍由真实创建者dispose；已交付后旧取消不回溯关闭。源材料读完即还pin，不锁父到子生命周期结束。

### 原生子代理的建库入口

`agent/created` 的 startup 和 resume 读取已持久化原文。要求 `origin=subagent`、`isSeeded`、不同于自身的 `parentSession` 和正继承长度。按 DSH 的 `buildForkSeed` 核对继承边界上的 `session/end-seed` 和宿主为未结束的步骤、轮次生成的收尾事件。只在其后识别本次可继续的 `subagent/descriptor`、模型选择及设置事件。重开增加的非继承结束标记不表示任务已经执行。独立输入或业务事件排除这条补建路径。

继承管理标签时，在目标锁内先分类。已有库走同会话恢复。仅缺初始化目标时读取父来源，核对 C 和每条规范原文后复用 Fork 构造事务，落盘后从 C 接收尾部。前缀只有收件箱等启动材料时，核对父来源后仅在首次纳管资格检查中排除继承部分，入库仍接收完整原文。来源矛盾只阻断该子会话。

### 工作区删除

`workspace/session-stop` 仅释放自有资源。收到 `workspace/session-deleted` 后按 ID 串行处理重复通知，取得已有目标锁，复查持久原文及活跃 Session 和 Agent。确认缺失后检查正式库、恢复库及各自的 journal、WAL、SHM，逐文件核实身份后删除并同步目录。保留锁文件以避免并发打开不同锁对象。遇到异类文件拒绝删除，释放无法证实时保留实际资源。

## 6. 验收与已知入口限制

必须从真实公开入口验证同次D尾接收、费用、必要seal/start、pending请求头应用、reader发布和资源退出；文件构造/Store ready/直接调用领域函数只证明子合同。包括丢尾/快进/分歧、同会话根例外、repair补入参考舍弃、无start完整usage、取消后迟到setup/handle、创建竞争和失败同目标接续。

原版 DSH 0.4.0-rc.1 的内置网页 Fork 由 session controller 读取父会话并自行创建子 Agent。通过 `source.data.fork` 和 `agents.createFromData` 交接子会话。普通分支的会话头仍未传 `parentSession`，创建通知也不携带原始 Remote 请求。侧对话会记录父会话 ID，但也没有经过 Shutter 的子库构造和目标锁交接。仅凭继承内容无法确认应借用哪个父库，所以这个内置入口不能绕过 Shutter 的目标校验。

客户端在公开 `conversation.chat.assistant-actions` 插槽增加 Shutter Fork 按钮，复用 DSH 的消息操作布局、分支图标、Tooltip 和 Workspace 导航。插槽给出 `messageId`；客户端据此定位对应的 `turn-tail`，读取最后 assistant 消息的 `finalNode.seq` 作为真实切点。`turn-tail` 自身的结束序号是 `turn/end`，不是目标构造要求的消息边界。按钮调用 Host `shutterUI/forkSession`，Host 固定读取源会话元数据，再用 Shutter 受保护的 Fork 目标构造路径建立子库、恢复合法事实和发布 Runtime；创建时沿 DSH 当前默认模型选择、会话 preset 投影和 model-selection setup 初始化子 Agent，保留源 `cwd`，完成后把子会话附加到源会话所属 Workspace。原版内置按钮仍存在且未被替换；受管会话应使用 Shutter 按钮。

验收时从已完成的前台调用经 Shutter 按钮 RPC，核对精确切点、继承前缀、子库/reader发布及子会话续跑。工作区附加由真实 Workspace Registry 与浏览器分支场景验证。

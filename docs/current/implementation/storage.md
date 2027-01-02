# 存储事实、命令与事务

承接 [存储模块](../modules/storage-recovery.md)。本文件定义事实所有权与普通写读协议，目标重建见 [恢复/fork](recovery-fork.md)，资源退出见 [生命周期](runtime-lifecycle.md)。

核心表、关键字段、事实选择与发布顺序的完整设计在中层；下文按实现关系、命令门面、SQL约束和查询合同展开，不新增另一套事实或文件协议。

## 1. 三种顺序和依赖

价格采用保存可选的 `tokenCorrection`。上下文测量的 `contextTokenCorrection` 是 SQLite 从控制差异生成的存储列，供高频读取使用，不能单独写入。接受质量测量时由经济模块判断是否耗尽，同一事务在首次耗尽时向 `quality_measurement_references` 写入该测量的唯一引用。裁剪与 Fork 按保留的测量重新生成引用。SQL 只约束来源和唯一性，窗口、计龄、摘要和耗尽门槛由相应业务模块定义。本次格式变更不提供旧库迁移。

raw seq 从0递增，rawEnd 是独占尾 C；activityId 是单库事实接受顺序 A，不能代替原文位置。basis 是计算采用的事实切点，dependsOn 是已有真实父引用；二者不要求同一个值。fork 可留下合法编号空洞，新 A 仍大于来源 S。

activities.kind 是封闭枚举。真实调用/任务 end 的 resultOf 指其真实 start；测量、采用、receipt 和业务完成各自证明自己的工作，不能用“检查完成”、阶段号、版本计数器或持久 running 替代。m 计量和 a 采用即使同事务也分配不同活动。

## 2. 持久格式与事实读取者

| 事实/派生关系 | 持久位置 | 原子写入与主要读者 |
| --- | --- | --- |
| 会话身份、纳管、原文引用与继承所有权 | session_metadata、enrollments、raw_events、inheritance_owners | 初始化/原文接受；所有写者与恢复核对 |
| 冻结价格、路由、必要控制/正文 | routes、price_adoptions及tiers、request_payloads | 真实采用及必要来源事务；调用、经济、历史详情 |
| 前台/维护真实调用 | foreground_requests、maintenance_calls、maintenance_input_parts、maintenance_responses | start/窄比较同事务；end/真实响应/后处理pending同事务；计费及恢复 |
| 完整摘要、验证、评级 | summary_batches/targets/results、实际验证和评级关系 | 完整接受同时改 blocks、等待、体量和统计；模型响应不是完成 |
| 测量与样本 | local_measurements、provider_measurements、foreground_history_measurements、block_measurements | 真实来源、控制及必要采用关系；计龄/调度/费用/块详情 |
| 等待与全部体量 | economic_intervals、foreground_settlements、foreground_waiting_history、preparation_volume | 来源变更时同步补扣，不独立重放一份业务日志 |
| 经济证据与授权 | decision_tasks/decision_task_targets、decisions/decision_choices、decision_cache_evidence/decision_tier_terms/decision_uncached_targets、authorized_applications、pending_applications | 完整决定事务；应用读永久授权，不能重问模型或按新价重判 |
| 实际替换 | replacement_receipts、compression_completions、before引用、after | checkpoint后receipt事务，末笔after/completion/质量基线同事务 |
| 当前读数与统计 | blocks、context/quality当前引用、quality_usage_totals、八维统计、账单前缀和完整性 | 与来源事实同事务；普通消费者不重扫历史 |
| 静默与恢复 | maintenance 指令及唯一 resumesActivityId | checkpoint后完整指令事务；UNIQUE保证同一silence仅一次成功resume |

提炼正文沿 `decision_choices.distilledPayloadId` 引用不可变正文载荷，身份由决策和块共同确定。`distilledContextTokens` 和 `distilledHiddenTokens` 分别记录该块改为提炼正文和隐藏时的完整输入长度。这三列只在 minimal 降为 distilled 时一起写入，原样续期时均为空。对应的[单块测量](measurement.md#2-固定实际输入与编码)引用该次决策固定的普通 context，与正文同事务接受。未授权的提案也保留原依据。`summary_results` 仍只保存后台生成的两档正文及其审计。读取已采用的 distilled 时，沿该块对应的 `replacement_receipts` 追溯实际应用的选择，不按块号取最近一次提案。提炼与其他降级共用授权、待办、替换及统计事务。

精确列/外键/部分索引的实现落点是 `src/storage/core/schema.ts`、`schema-business.ts`，DTO按 accounting/maintenance/reconstruction/reads 归属。表名清单是关系导航，不能免除对应模块的来源规则；派生引用清除不删除不可变样本或历史账单。块 Raw 的展示不借用等待/体量指针。

## 3. 文件身份与打开模式

根目录来自宿主 dshHomePath 下 Shutter 目录；用户无 storageRoot 配置。路径先做物理根规范化。sessionId 必须非空、无非法代理项，以 UTF-8 小写十六进制可逆编码；不规范化 Unicode、不截断/哈希冒充身份。

正式文件为 `s<hex>.sqlite`，恢复权威为 `s<hex>-recovery.sqlite`，创建锁为 `s<hex>.create.lock`，SQLite伴随名与其他角色不碰撞。没有 currentFile/catalog/new 文件协议。普通未纳管读取只探测，不创建空库或锁。

SQLite在worker中运行，foreign_keys=ON、journal_mode=DELETE、synchronous=FULL。守卫先于目标SQL；域命令使用短事务。身份错误、部分损坏、矛盾父引用不能解释成“空目标”；合法空壳也需明确创建/首次纳管授权才能非破坏性初始化。

仅在文件检查中识别已知旧格式。排除 SQLite 内部对象后，按名称排列全部对象的类型、名称和建库 SQL，核对完整结构指纹。已知范围为 0.1.0、0.1.1 和引入 distilled 前的上一种开发格式。还须核对会话身份、计量签名、纳管事实及统计和体量单行，检查 SQLite 完整性与外键。检查范围不包括重演旧版业务规则。

只有重开带 Shutter 来源的会话且权威文件为正式库时，才可在检查和锁释放成功后按普通会话继续。旧库不能充当空库、恢复或分支构造目标，也不向读写服务发布。未知结构、缺失资料、身份错配、文件损坏和释放失败仍按故障处理。现行库继续走原有检查，不增加全库扫描。

## 4. 命令、顺序和发布

`src/storage/session-store.ts` 是写门面；`session-product-reader.ts` 是产品只读面；`core/command-protocol.ts`、`command-handlers.ts` 统一命令类型、角色和派发。worker负责数据库和响应，不自主调度业务。入口纯prepare在首await前校验、脱离输入；领域函数持唯一短事务。

`OrderedSession.captureCurrent/reserve` 只保护捕获与结果接受的顺序。Native、来源IO、网络及checkpoint不占队列等待。接受处核对计算依赖的窄读集；固定任务 I 不变，合法后台提交不能被旧结果覆盖。普通读取选已发布的一致SQL视图，固定内部cut读取只等自己的必要前驱。

新提交后返回实际 commit 事实并发领域通知；重放、回滚、拒绝不通知。内存 reader 或统计不先于 SQL 发布。外部替换/seal必须先flush/checkpoint再接受SQL，SQL失败保留真实外部事件供补收，不倒删原文。

幂等不是重跑后内容“差不多”：以真实seq/hash、start/end、摘要完成、授权、receipt或唯一指令键核对同源；同键异内容直接失败。调用者取消等待不撤回worker已发命令，close加入实际请求并等待native close和worker exit。

## 5. 查询成本与验收

普通概览从当前标量、必要块索引和原价档组尾读取；详情按真实身份展开，分页不拉全事实数组。费用按价格组枚举，不沿全历史DISTINCT或再次tokenizer。缺价例外、候选入退、目标展开分别计增长维度，见 [经济合同](economics.md)。

必须验证FK/CHECK/唯一约束、同silence唯一resume、commit前后可见性、提交失败零通知、取消等待后实际提交/退出、cold reopen同事实、普通读取规模。基础DDL库不能发布为完整纳管目标；SDK单独通过也不证明SQL/Guard/Binding组合。

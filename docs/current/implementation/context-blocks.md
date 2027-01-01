# 原文、边界与 Block：对象和调用流程

承接 [模块设计](../modules/context-blocks.md)。以下是当前生效的职责与顺序。本文不恢复 C03 撤销的 gap 接收和 start 前移。

标签格式与插入、评级计龄及各表示的 token 读数的详细设计在Block中层的[§2](../modules/context-blocks.md#2-块身份标签格式与插入位置)、[§5](../modules/context-blocks.md#5-前台累计token与计龄)、[§7](../modules/context-blocks.md#7-不同表示的token计量与数据归属)；K1/K2双指针增量算法见[计量中层§6](../modules/measurement.md#6-前台累计token的双指针增量计算)。本文件将这些设计映射到具体对象、来源约束和调用流程。

## 1. 数据归属

| 数据 | 唯一来源/写入者 | 读取与完成依据 |
| --- | --- | --- |
| 原事件正文 | DSH persistence；同步 session/event 捕获真实通知 | SessionSourceIntake 固定一次有效原文前缀；SQLite 只有 seq/type/hash 引用 |
| 纳管边界 | 真实 enrollment 及 firstManagedRawBoundary | 纳管前前缀不变成受管 gap；seed 展示 closer 不冒充持久事实 |
| 块身份 | 真实 start 的块号/hash/startSeq | 原始 seq 和完整 hash 验证；不得用尚未追加的 proposed 身份 |
| 原文闭区间的独占尾 | end 事件及 seal 的 rawEnd | start/end 标签不是原内容；实际成员按固定原文及合法边界决定 |
| seal | SQL block-seal 活动 | checkpoint 只证明 end 耐久，不能替代 seal |
| 当前表示/评级/到期/保护 | blocks 当前列，来源是摘要完成、决定、receipt、工具原事件及测量事实 | 同事务更新计数和等待引用；派生列不是独立事实 |

`src/source/session-source-intake.ts` 负责真实来源衔接；`src/runtime/block-boundary.ts` 决定何时封；`src/storage/core/raw.ts`、`maintenance/seal.ts`、`block-protection.ts` 接受事实；`src/source/model-context.ts`、`shutter-context-projection.ts` 解释实际公开投影。它们不能各自定义另一套成员范围。

块链身份使用Native BLAKE3，规范字节由block-tag.ts的header/原消息编码固定：首块以sessionId建立根，后续链接前块完整hash与相应原始内容；管理标签不作为原内容重复计入。结构化来源保存43字符无填充base64url完整hash，模型标签只显示前8位，end复制对应start身份。它与raw_events完整事件的SHA-256不是同一个hash；仿写标签文本、短前缀相同或展示投影相似均不能证明真实来源。

## 2. 同步捕获与固定读取

初始化先装监听，再读取持久原文及已存在的 live 尾部；期间通知按 seq 固定并核对重叠。相同 seq 必须同 type/hash；不能按事件类型去重真实不同 marker。后续通知在同步边界绑定事件、调用与 Binding，异步接受不能再去找“最近事件”。

热投影使用原版 `session.surface.nodes`、`deriveMessages()` 与真实边界事件的 `deriveEventMessage()`。初始化固定前缀和后续同步事件维护窄分类元数据，校验 tag/carrier、块身份和来源。普通 `message === null` 不等于 hidden carrier；不能据此开启 gap 或移动 start1。固定 capture 使用脱离 live Map 的来源读取能力，后续裁剪不令旧 capture 失效。

禁止热路径 `eventAt/snapshotEvents/ownEvents`、文件冷读、新持久 snapshot 或全原文常驻缓存。需要正文的冷操作沿本次固定 cut 读取，Raw 读、摘要输入、检索和 replacement 的源范围必须可互相核对。

## 3. 封块顺序

`agent/request → PrecheckCoordinator.prepareBoundary → RuntimeBlockBoundary` 检查合法原文推进和工具状态。每次请求前，对当前开放块的原始正文消息单独计量；块标签不计入门槛，也不把其他块借入的工具闭合材料计入长度。按当前路由修正后严格大于6000才封，等于不封；普通未完成工具阻止封块，既定 reasoning 特例保留跨块工具保护。此门槛不是累计原文时钟，也不是上次检查后新增内容的长度。封块接受时另保存真实结束位置的原文历史读数，供后续评级计龄和到期使用。

1. 固定本次内容和工具状态，追加真实 end。
2. 等该 end 的 DSH checkpoint；队列和 SQL 事务不占着等 checkpoint。
3. 短事务接受 raw 映射、seal、原始历史、工具范围、统计和缺体积样本计数。
4. 若仍在正常执行，追加下一真实 start，checkpoint 后接受其身份，再放行请求。

end 后到 start 前任何 append-origin 消息均非法，包含 null、工具错误和各角色。补来的 start 不修复过去的非法历史；保留证据并明确失败。仅 end 后没有新消息的合法尾部可在恢复中补 seal/start。关闭不为凑完整边界而继续发新 start。

普通请求预检从未摘要块的体量缺测索引选择首次原文测量。对已有摘要的块，沿未到期索引及已到期但尚无候选样本的索引，按块号查完整四档样本是否存在。只为尚未测齐的块读取原文并测量。候选样本须包含实际源表示的读数。已提炼块还要沿实际替换引用取得对应的 distilled 正文，测量该表示和 hidden。重开、分支和重建沿用各自保留的测量事实，不另存测量进度。静默和硬耗尽沿原有预检边界处理。

seal 幂等依真实 end/seal 来源，重放核同源；没有四档块样本也能完成 seal。DSH 0.3 更新完整系统提示词时可追加一条新消息，按实际 append 位置接收并计龄。重建系统前缀时仍可替换已有节点。普通 SDK replacement 只有 raw 来源变化，不增加原文计龄或保护，不生成 Shutter receipt。

## 4. 评级与计龄

初次完整摘要可将当前 raw 评级定为 L0—L4；新决策中的 raw 只能取 L1—L4，reduced 取 L2—L4，minimal 取 L3—L4，distilled 固定 L4，hidden 无评级。各级时限为0、4K、32K、128K、384K原始历史 token。表示和评级的生效事实不同：完整摘要产生评级，决定可续期，实际 receipt 才采用降级表示及对应评级。

原始历史不受压缩回退影响。初次摘要计龄点固定最后目标 seal 的共同历史源，重试仍用原源；决定沿任务固定 I 的历史源。首次到期记录保留历史事实，当前周期引用在续期/应用等真实操作中退出；不能按摘要返回时的新长度补算旧年龄。

用户最近输入和真实工具调用/结果形成保护。工具状态从真实原事件更新并延伸至必要块，不能从模型投影猜执行完成。等待区间在保护进入时退出，解除后重新进入时使用新测量身份，不接回旧连续区间。

## 5. 恢复、成本与验收

恢复在同次固定原文中先核对 seq/hash 和真实边界，再补合法 seal/start；不能用文件构造成功或 Store ready 代替尾部接收和实际 Binding 发布。fork 原始范围不扩大，纳管前保留前缀不变成 gap。

普通事件增量更新窄元数据和必要工具/窗口；封块成本随本次原文内容、工具范围增长。冷原文读取可能受 JSONL 全前缀物理读取限制；普通状态不走该路径。应保护普通 null、hidden、start1 前缀、非法 gap、end-only 恢复、冷热一致、错误来源拒绝、固定 capture 后元数据裁剪等行为。

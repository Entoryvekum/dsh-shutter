# 生效语义与边界索引

本页用于快速核对硬约束，不替代整体和模块设计。批准、实现和能力验证分别记录；未知问题不能由此页的简写自行补完。抽象原则留待本轮整理结束后与用户共同制定。

| 主题 | 当前约束及适用范围 | 详细规范落点 |
| --- | --- | --- |
| 文档权威 | 用户明确确认及其局部修订优先；原记录中的助手建议、候选稿、研究和测试通过不自动成为要求 | [阅读顺序](../README.md) |
| 宿主 | 官方原版 DSH 0.4.0-rc.1；不修改 DSH、全局安装或 node_modules，不恢复五包修订/私有能力协议 | [宿主/退出](implementation/runtime-lifecycle.md) |
| 模型窗口 | DSH 声明至少 1,000,000 token。缺失或不足时首输入旁路，受管会话拒绝当次请求 | [会话准入](modules/host-lifecycle.md) |
| 计量修正 | 路由级 tokenCorrection 只修正本地估算，原始测量、供应商用量与宿主窗口保持原值 | [计量](modules/measurement.md) |
| 数据根 | 宿主 dshHomePath('shutter') 固定数据根；Config 不再要求 storageRoot | [存储与恢复](modules/storage-recovery.md) |
| 预检 | 只向前看检查时已知、已处理并固定的 I；后来消息不补入本次判断，不要求未来发送 hook 或再次审批 | [宿主与会话生命周期](modules/host-lifecycle.md) |
| 真实调用 | actual 输入独立于 I；同一步多 request/重试各有真实 call start/end；no-pull、unknown 与实际发出不能混同 | [计量与价格](modules/measurement.md) |
| 推理档位 | 映射只影响本地计量。未配置且本地不认识的合法档位按 `high` 计量。历史调用保留当时的计量档位 | [推理档位的本地计量](modules/measurement.md#21-推理档位的本地计量) |
| 原文与块 | DSH 原文为权威；开放块原文经路由修正后严格超过 6,000 token 且工具边界允许才封块；真实 start 建立不可变块身份；end 不证明 seal，start/end 不合并 | [原文、Block与生命周期](modules/context-blocks.md) |
| end/start 间隙 | 当前拒绝 end 后、下一真实 start 前任何角色的 append-origin 正文；迟到 start 不修复。合法 end-only 可补既定 seal/start | [原文、Block与生命周期](modules/context-blocks.md) |
| 评级 | 初次 raw L0—L4；决策按选定表示核验，raw L1—L4、reduced L2—L4、minimal L3—L4、distilled 固定 L4、hidden 无评级。期限 0/4K/32K/128K/384K | [原文、Block与生命周期](modules/context-blocks.md) |
| 提炼 | 只有已采用的 minimal 可在决策中降为 distilled，也可续期或直接隐藏。distilled 只能原样续期或隐藏，每块最多实际采用一次提炼结果 | [压缩决策](modules/maintenance.md#5-压缩决策的完整选择) |
| 时钟与保护 | 年龄沿原始前台历史，不沿 active 长度；到期不因小幅回落撤销。最近真实用户块与未闭工具范围分别保护 | [原文、Block与生命周期](modules/context-blocks.md) |
| 样本 | 完整输入下测各表示差额；有符号贡献不截零。统计成员引用不是 Block 测量存在的依据；摘要后测四档，提炼回收量按写出正文时的决策固定输入测定，缺样本保持未知 | [Block计量](modules/context-blocks.md#7-不同表示的token计量与数据归属)；[详情展示](modules/queries-ui.md#3-block详情) |
| U1-V | 全部待摘要体量用每块首次固定未摘要样本的有符号 raw−hidden 总和，含保护块、缺测先补；允许负贡献推迟准入 | [经济调度与成本模型](modules/economics.md) |
| 准备准入 | 首次完整输入≥64K，后续按封块顺序累计本批体量≥64K。含保护块，整块入队，单会话串行接续 | [经济调度与成本模型](modules/economics.md) |
| 经济阈值 | 自动预检与最终授权均要求收益严格超过成本。正净缩减的自动方案经济否决后，仅预检增加上容差，整批压缩完成后恢复，健康摘要不阻止已有候选决策 | [经济调度与成本模型](modules/economics.md) |
| 价格与费用 | 采用原价是历史事实；local/provider 独立，未知不填零，不按新价重算历史；无真实 start 关联不能证明原价 | [计量与价格](modules/measurement.md) |
| provider usage | 前台沿 DSH raw 顶层 usage，缺失才沿内嵌流最后 usage；维护沿公开流最后 usage；合法 usage 的省略 cache 字段为0，整份缺失仍未知 | [计量与价格](modules/measurement.md) |
| H/J/B/K | H 不随更深选择追溯放大；J 用共同支持区间，真实 receipt 重置J周期，不清其它合法H；B保留，K只计本次拟用路由，明确无缓存时损失项为零、固定费仍保留。各路由独立保存参考，切回重算，不加其他路由潜在损失 | [经济调度与成本模型](modules/economics.md) |
| J未知边界 | 已证明首次上跨但热参照不可恢复仍保留 unknown 边界及 G=NULL；不能丢为不适用。未来 O 未知不借旧输出；可证明非负的未知项允许省略 | [经济调度与成本模型](modules/economics.md) |
| 质量 | A采用前台本地计量费用，与H同一DeepSeek基准；provider账单独立。固定256K平台、896K耗尽及既定连续质量近似；不是模型contextWindow配置。首次采用耗尽事实永久禁止新维护 | [经济调度与成本模型](modules/economics.md) |
| force | 不增加未知K的手动拒绝条件；不绕过到期、保护、硬耗尽、完整选择及实际整批net>0，不强迫降级 | [摘要、决策与实际替换](modules/maintenance.md) |
| 决定与应用 | 完整choices→plan/net及经济采用→授权d→真实before测量m→独立采用a，严格d<m<a；部分应用不重选before | [摘要、决策与实际替换](modules/maintenance.md) |
| 提交与发布 | 外部replacement→真实checkpoint→raw/receipt/当前属性同事务→发布；最后receipt与after/completion同事务。通知不证明完成 | [摘要、决策与实际替换](modules/maintenance.md) |
| 队列 | 短有序捕获→队列外计算/IO→短采用重核；普通读不等无关纯计算，不覆盖或复活变化后的当前状态 | [宿主与会话生命周期](modules/host-lifecycle.md) |
| 维护轮数 | 每次摘要或决策最多8轮，可提前失败。用户重试重新计轮，每轮网络重试独立采用DSH供应商策略 | [维护失败与重试](modules/maintenance.md#81-错误交互与重试) |
| 静默与恢复 | 静默取消未执行的手动压缩。恢复先登记，下一真实请求按历史顺序分批补写摘要。快进期间不决策、不压缩，追赶到当前再正常调度 | [静默与恢复](modules/maintenance-recovery.md) |
| 普通恢复 | 不问旧模型、不按新价重判授权；补已发生事实及必要本地计算，保留合法未执行pending | [存储与恢复](modules/storage-recovery.md) |
| fork | 固定S/C/T、合法事实及摘要闭包重建；不复制父最终状态，不恢复fork_inputs/acceptances/创建完成壳、new库或失败删除重建 | [存储与恢复](modules/storage-recovery.md) |
| 原生子代理 | 受管父会话的 `subagent_fork` 验证继承前缀后接续管理。尚无对话正文时从子代理首条任务纳管 | [存储与恢复](modules/storage-recovery.md) |
| 会话删除 | 归档和停止保留管理库。仅清理工作区确认已删除且未重建的 ID，保留空锁文件 | [宿主与会话生命周期](modules/host-lifecycle.md) |
| 同会话早切点 | 仅同session T<原enrollment时保真实根及首价必要闭包，验证原零组；不增raw、不造根、不扩大为新child通例 | [存储与恢复](modules/storage-recovery.md) |
| 取消与关闭 | 取消等待不等于实际IO退出；只排空自己已发操作，不推进未发调用或新continuation，不要求SDK内部网络退出证明 | [宿主与会话生命周期](modules/host-lifecycle.md) |
| 所有权 | 热卸载只退Binding；真实Agent作用域退出才结束Owner。未证明本地资源释放时保错误及保护，不新增强制释放/重试清除入口 | [宿主与会话生命周期](modules/host-lifecycle.md) |
| 查询/UI | 当前SQL投影与来源同事务，正文按需读；任务范围不拥有reader寿命，真实来源撤回拒绝旧回复；离线读不隐式恢复 | [状态、统计与历史检索](modules/queries-ui.md) |
| 检索 | fetch只读已封块原文/已存表示；search只索引实际已降级块；不执行归档工具，不原地恢复旧详细表示 | [状态、统计与历史检索](modules/queries-ui.md) |
| 格式 | 只支持当前格式和接口，不加旧兼容、双写、迁移框架、阶段/版本计数器或独立snapshot/observation完成壳 | [事实与格式](implementation/storage.md) |

完整业务流程与取舍见[整体设计](design.md)。

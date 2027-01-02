# dsh-shutter

Shutter 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的长对话上下文管理插件。它在后台准备摘要，按需压缩历史，并让模型在需要时查回原文。

排查一个棘手的故障时，模型可能读了几万行日志。到了写修复代码的阶段，它只需要记住复现条件、排除过的原因和待验证的假设。等测试再次失败，它又需要回头核对最初那条报错。

Shutter 可以让旧日志逐步退出模型的输入，同时保留最近的讨论和正在进行的工具调用。**DSH 始终保存原文**。你可以直接让模型查找那条报错，继续在同一段对话里工作。

[安装](#安装与宿主) · [配置价格](#配置与数据目录) · [使用](#在对话中使用) · [工作原理](#何时摘要何时压缩) · [开发与测试](#开发与测试)

> **使用前请留意**　摘要和压缩决策会额外调用模型，可能将包含工具结果的历史内容再次发送给模型服务商，也会产生费用。实际能否节省费用取决于对话长度、缓存命中情况和模型价格。建议先在新会话中试用。

## 安装与宿主

Shutter `0.2.1` 适配官方 **DSH `0.4.0-rc.1`** 和 Cordis `4.3.0`。以下步骤使用 Web 界面，无需修改 DSH。

**模型要求**　DSH 适配器声明的上下文窗口至少为 1,000,000 token。请核对所用模型的实际容量，尤其是使用中转或适配器默认配置时。这个门槛不保证每次请求都有足够的输出空间。

**升级提醒**　从 0.2.0 升级后，Shutter 会继续管理原有受管会话。

本版不迁移 0.1.0 或 0.1.1 的管理库。识别出这些旧库时，底栏会显示“数据库版本不匹配，Shutter已禁用”。可以继续用 DSH 聊天，原有压缩结果仍生效。若要使用 Shutter 的上下文管理和历史检索，请新建会话。

### 1. 从源码构建

建议使用 Node.js `26.13.1`、npm `10.9.8`，并安装 pnpm 和 rustup。[Rust 工具链](rust-toolchain.toml)固定为 `1.90.0`。下载或克隆本仓库后，在仓库根目录运行以下命令。

```sh
npm ci --include=dev
```

安装时的 `prepare` 会构建插件、浏览器客户端，以及用于计量和搜索的两个 Rust 程序。首次构建需要一些时间。如果安装时跳过了脚本，请再执行 `npm run build`。

### 2. 安装到 DSH Web

先停止正在运行的 DSH。下面使用上一步安装的官方 CLI，避免全局版本不同。命令适用于 Bash 和 PowerShell，请在仓库根目录运行。

```sh
node node_modules/@deepseek-ai/dsh/lib/bin.js plugin --profile web add "$PWD"
```

这会把本地目录链接到 DSH 的 `web` 配置。请保留这个目录。**更新、重新构建或运行测试前请先停止 DSH**。构建会先清空 `dist/`，此时新会话可能找不到 `dist/storage/worker.js`。升级后重启 DSH 并刷新浏览器。

### 3. 核对价格并启动

插件随附的[默认配置](cordis.patch.yml)只包含 `deepseek-flash`，不会自动同步服务商报价。请先按[下节](#配置与数据目录)核对模型 ID 和价格，再启动 DSH。模型接入和 API 密钥由 DSH 管理。

```sh
node node_modules/@deepseek-ai/dsh/lib/bin.js --profile web
```

打开 Web 页面，新建对话。第一条消息发送前应能看到 **dsh-shutter** 开关，默认开启。发送后，点击底部的 Shutter 状态栏即可查看统计。

如果已安装相同版本的全局 CLI，可将以上命令中的 `node node_modules/@deepseek-ai/dsh/lib/bin.js` 换成 `dsh`。两种启动方式都使用当前的 DSH 数据目录。

## 配置与数据目录

编辑 `$DSH_HOME/profiles/web/cordis.patch.yml`。未设置 `DSH_HOME` 时，默认位置是用户主目录下的 `.dsh/profiles/web/cordis.patch.yml`。

若文件只有空列表 `[]`，用下面的示例替换它。已有其他配置时，将 `- id: shutter` 这一项合并到列表中。Shutter 的 `config` 会整体替换默认配置，请写全要使用的模型。

### 模型价格

用 DSH 中的实际模型 ID 替换 `your-model-id`。所有模型使用同一种货币，**单价按每个 token 填写**。例如每百万 token 收费 1 元，配置值为 `0.000001`。下面的数字仅演示格式。

```yaml
- id: shutter
  config:
    rolloverPrices:
      models:
        your-model-id:
          fixedCost: 0
          tokenCorrection: 1
          tiers:
            - tierOrdinal: 0
              lowerBoundTokens: 0
              hitPrice: 0.0000001
              missPrice: 0.000001
              outputPrice: 0.000002
```

| 字段 | 含义 |
| --- | --- |
| `hitPrice` | 缓存命中的输入单价 |
| `missPrice` | 缓存未命中的输入单价，应大于或等于命中价 |
| `outputPrice` | 输出单价 |
| `tokenCorrection` | 可选，正的有限数，默认 1。目标模型与本地计量器对同一内容的 token 数之比 |
| `fixedCost` | 每批压缩的预估固定开销，仅用于判断压缩时机，不会加到账单里 |
| `tiers` | 按整次请求的输入长度选档。首档编号和下界均为 0，后续编号连续、下界递增 |

同一模型在不同服务商处的价格不同时，优先使用 `rolloverPrices.providers.<供应商 ID>.<模型 ID>`，找不到时再使用 `rolloverPrices.models.<模型 ID>`。修改价格不会重算历史费用。

例如，目标模型平均使用 12,000 token 表示本地分词器计为 10,000 token 的内容，可填 `tokenCorrection: 1.2`。Shutter 据此估算分块、摘要、保留期、压缩收益和本地费用。原始读数、缓存匹配位置、供应商用量和窗口声明不变。比例换算只能近似反映不同分词器的差异。

**首次输入时缺价、窗口不足或没有窗口信息**，页面会说明原因，本次对话按普通会话继续。补齐配置后请新建对话。**已由 Shutter 管理的会话**切换到这些模型时，只拒绝当次请求。切回符合条件的模型即可继续。

<details>
<summary>可选设置与自定义推理档位</summary>

以下字段与 `rolloverPrices` 同级，放在上例的 `config` 下。

```yaml
    reasoningEffortMapping:
      models:
        your-model-id:
          extended: max
      providers:
        your-provider-id:
          your-model-id:
            extended: low
    rolloverTolerance:
      upper: 0.1
```

- `reasoningEffortMapping` 只影响本地计量。上例中，`extended` 在指定服务商下按 `low` 计量，在其他服务商下按 `max` 计量。实际发送的档位仍为 `extended`。未映射的自定义档位按 `high` 计量。可用目标见[推理档位说明](docs/current/modules/measurement.md#21-推理档位的本地计量)。
- `rolloverTolerance.upper` 控制经济否决后再次请求决策的上容差，默认为 `0.1`，须为有限非负数。首次自动决策要求收益严格超过成本。若实际方案能缩短上下文但未通过经济复核，后续预检要求收益超过成本的 110%（默认值），直到整批压缩完成。设为 `0` 可关闭这项加成。最终授权和摘要分批不使用容差。
- `ui: false` 关闭 Shutter 界面，后台维护和计量仍然运行。
- 默认使用随包构建的原生程序。自定义部署可同时指定 `meter.executablePath` 和 `meter.tokenizerPath`，也可单独指定 `search.executablePath`。

插件会拒绝未声明的配置项。完整字段见[配置定义](src/plugin-config.ts)。

</details>

### 保存与备份

DSH 保存对话原文。Shutter 在 `$DSH_HOME/shutter/` 下为每个受管会话单独保存 SQLite 数据库，记录摘要、块状态、调用费用和替换结果。更换工作目录不会移动这些数据。插件不接受 `storageRoot` 配置项。

备份或迁移时，请先停止 DSH，同时保留会话原文和 Shutter 目录。两者都可能包含敏感内容。不要让独立的 DSH 实例共用同一份 Shutter 数据。

## 在对话中使用

| 想做的事 | 操作 |
| --- | --- |
| 保持普通对话 | 在首条输入前关闭 Shutter。已有普通对话不会中途接管，仍使用 DSH 原生压缩。 |
| 查看上下文和费用 | 点击底部 Shutter 状态栏，打开 **详细状态**。可查看各块长度、摘要和压缩记录，以及主对话和维护任务各自的费用。 |
| 手动压缩 | 点击 **手动压缩** 或发送 `/compact`，下一次请求前执行检查。连续点击合并为一次，重启后未执行的请求不保留。 |
| 找回细节 | 直接告诉模型要找什么，例如“查一下最早那次构建失败的完整报错，再和刚才的结果比较”。 |
| 从之前的回复分支 | 在回复下方点击 **Shutter · 在新对话中分支**。受管会话请使用此入口，DSH 内置分支不会携带 Shutter 管理记录。 |

**如何读懂聊天记录？** 生成时看到的 `shutter-block-start` 和 `shutter-block-end` 是块边界，DSH 会把它们收在“已完成”里的“已注入上下文”中。后台摘要完成后立即生效。如果此时模型还在输出，聊天里的完成记录会等本次回复结束再出现。决策与压缩共用一行，展开即可查看选择和实际替换结果。

**两列费用要相加吗？** 不用。本地费用按 DeepSeek V4.1 模板计量，缓存命中量按前缀复用估算。供应商费用按服务商返回的用量和配置价格计算。两列是同一组调用的不同统计口径，缺少用量时会标明未知。

**维护失败怎么办？** 选择“重试”会重新执行失败的任务。选择“静默”会暂停新维护，取消尚未执行的手动压缩，聊天、计量和检索继续。点击底栏的静默状态请求恢复，Shutter 会在下一次模型请求前处理积压的摘要。

## 何时摘要，何时压缩

**摘要完成时，上下文长度可以保持不变。** 提前整理历史能减少压缩时的等待，而每次改写历史都可能让后面的缓存失效。Shutter 分开判断这两个时机。

1. **分块。** 一块可以跨多轮对话。开放块的原始内容经本地计量修正后严格超过 6,000 token 时，Shutter 在合适的请求边界封块。最近的用户输入和仍在进行的工具调用会保护相关块。
2. **准备摘要。** 首批看完整上下文，达到 64,000 token 且已有封块就排入后台。之后按新增封块的体量，每累积到 64,000 token 再排一批。此时模型仍然看到原文。
3. **选择保留程度。** 到了保留期限、保护已经解除，且预计值得压缩时，模型才会为候选块选择保留当前内容或降低细节。一次压缩可以使用多批摘要。
4. **核对后替换。** Shutter 计算完整方案实际能减少多少 token，并权衡重复输入费用、价格分档、上下文增长和缓存重建开销。通过检查后，在下一次生成开始前替换模型可见的内容。

| 表示 | 模型在后续请求中看到的内容 |
| --- | --- |
| `raw` | 原文 |
| `reduced` | 较详细的摘要，保留工作过程和关键依据 |
| `minimal` | 简短的历史记忆 |
| `distilled` | 从历史记忆中提炼的长期约束、经验和关键结论 |
| `hidden` | 该块退出常驻上下文，仍可检索 |

每块首次压缩只能从 `raw` 变为 `reduced`。等保留期结束后，若只需记住结论和约束，可以再转为 `minimal`。当经历本身已不再重要时，可以把 `minimal` 提炼为 `distilled`，保留知识及适用条件。每块最多实际提炼一次，之后只可原样续期或隐藏。若内容已几乎没有价值，或其余上下文已覆盖有用信息，`reduced`、`minimal` 和 `distilled` 都可以直接转为 `hidden`。手动压缩也遵守这些规则。

模型可用 `search_block` 搜索已经压缩过的块，用 `fetch_block` 按块读取已封存的原文、已有摘要或实际采用过的 `distilled`。即使块已隐藏，仍能在详细状态中展开它的提炼正文。查回原文不会重新执行历史工具，也不会永久恢复该块的显示级别。

**为什么手动压缩后长度没变？** 手动请求可以提前准备摘要、跳过经济门槛，但仍遵守保护和保留期限。如果没有合格的块、模型选择全部保留，或整批替换无法缩短上下文，就不会压缩。

**长会话边界。** 当 Shutter 用于质量判断的上下文长度首次达到 896,000 token，该会话将永久停止启动新的摘要和压缩决策。普通对话仍可继续，实际可用长度受模型窗口限制。手动压缩和恢复都无法解除这一状态。

详细设计见[整体流程](docs/current/design.md)、[分块与保护](docs/current/modules/context-blocks.md)和[压缩时机的计算](docs/current/modules/economics.md)。

## 开发与测试

在已执行 `npm ci --include=dev` 的源码目录中运行。常规回归使用可控的模型响应，无需配置真实 API 密钥。

| 命令 | 范围 |
| --- | --- |
| `npm run check` | 文档、格式、类型、构建、质量检查、Rust 测试、宿主自检和全量 Vitest |
| `npm run test:flows` | 从真实 DSH 入口运行宿主流程测试 |
| `npm run test:browser` | 启动 DSH Web，用 Chromium 验证页面交互，需先[准备浏览器环境](tests/browser/README.md) |
| `npm run check:full` | 常规检查加浏览器诊断和页面测试 |

<details>
<summary>宿主集成与隔离安装检查</summary>

插件包声明支持 Node.js `^22.19.0 || >=24.0.0`。锁定的开发依赖中，DSH CLI 要求 `^24.22.3 || >=26.13.1`。Node 22 只验证了生产包运行。

官方 `subagent_fork` 从受管对话分出子代理时，Shutter 会依据继承的历史建立独立管理库。若父对话在第一步就委派任务，子代理还没有继承对话正文，会从自己的首条任务开始管理。普通对话分出的子代理仍按普通对话运行。

归档保留管理数据。工作区确认会话已删除后，运行中的插件异步清理对应管理库，保留空锁文件。插件离线期间错过的删除通知不会触发事后扫盘。

自定义宿主应与插件共享 DSH 的 Agent、Session 和 LLM 实例。通过 `ctx.plugin` 直接挂载 `BasicCompactionEngine` 时请设置 `auto: false`。其他插件也应避免在受管会话直接调用原生压缩服务，否则可能破坏块边界。通过 `forkAgent` 创建或重开分支时，由调用方的 Context 管理生命周期，DSH 0.3 已移除 `parentAgent` 选项。

隔离安装检查使用 npm 10，生产包打包步骤另需 npm 11。参数见[安装检查脚本](scripts/check-dsh-installation.mjs)。

```sh
npm run check:dsh-installation -- --mode development
npm run check:dsh-installation -- --mode host --pack-cli /absolute/path/to/npm11/npm-cli.js
```

</details>

- [文档导航](docs/README.md) · [测试规范](docs/current/testing.md) · [贡献约束](AGENTS.md)
- [计量与检索程序](native/context-meter/README.md) · [DeepSeek 编码实现及来源](native/recipe-encoding/README.md) · [第三方声明](NOTICE-RECIPE.txt)

## 许可证

Shutter 的原创代码和文档采用 [Apache License 2.0](LICENSE)。

随项目分发的 DeepSeek [编码实现](native/recipe-encoding/LICENSE) 和 [分词器](native/context-meter/data/LICENSE) 沿用各自的 MIT 许可。来源与修改说明见[第三方声明](NOTICE-RECIPE.txt)。

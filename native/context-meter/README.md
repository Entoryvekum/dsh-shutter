# Rust 上下文计量

本程序为所有生成模型提供同一个 DeepSeek V4.1 内部长度基准。调用方不指定 provider 或 model。JSONL 继续使用既有 Responses 内容词汇，但程序直接构造官方内部 `Conversation`／`InputMessage`，再用官方 encoding 和固定 tokenizer 计算 token 数，不经过 API 请求转换器。输入不是用于发送模型请求的完整 API 参数；不写业务请求记录或 session 事实，仅保留下述有明确边界的进程内纯编码缓存。

当前实现文本、明文 reasoning、function call/result、function 工具声明、固定 DeepSeek 图片视觉计量、完整编码比较与来源覆盖，以及独立的 BLAKE3 段 hash。完整上下文计量包含 DeepSeek 的模板包装、工具提示和生成前缀；内容范围结果只保留传入消息及其包装，不等于逐条长度之和。TypeScript 提供 `countRequest()`／`countPrefix()`／`countRange()`／`countOutput()`／`sourceWindows()`／`hash()`／`inspect()` 和共用的单进程 JSONL 通信，见[计量调用与证据合同](../../docs/current/implementation/measurement.md)。范围计量已接入未压缩历史原文位置。DSH 文件引用在 TypeScript 入口通过绑定的 `ctx.llm.fileRequestText()` 转成普通文本，Rust 无需读取或解析附件；独立 ContextMeter 使用文件输入时须提供同样的解析函数。

## 运行和 JSONL

从仓库根目录执行 `npm run build:rust` 后：

```sh
native/context-meter/target/release/shutter-context-meter --version
native/context-meter/target/release/shutter-context-meter \
  --tokenizer native/context-meter/data/deepseek-v41-tokenizer.json <<'JSONL'
{"input":"Hello"}
{"input":"Hello","reasoning":{"effort":"none"}}
{"input":"Hello","scope":"content"}
JSONL
```

三个计量输入的输出依次为：

```jsonl
{"tokens":31}
{"tokens":5}
{"tokens":2}
```

配置只有 `--version` 或 `--tokenizer PATH`，不能混用；路径必须显式提供。启动读取文件并与编译时嵌入的基准字节完整比较，通过后只加载一次 tokenizer。文件缺失、损坏或不是已固定的版本时失败，没有自动下载、模型识别或默认路径。

摘要定位请求 `{"op":"source","text":"hello","split":true}` 返回 `{"units":[[5,["hello"]]]}`。每段给出含原空白的 UTF-16 长度和去掉两端空白后的定位摘录。长段取首尾各至多 8 token，短段只返回一次。`split: false` 只提取定位信息，保留整段为一个单元。

每行必须是完整 JSON 对象，一行表示一次独立计算。计量成功后立即向 stdout 写一行 `{"tokens":非负整数}`，hash 成功后写一行 `{"hash":"64位小写十六进制"}`，均立即 flush，不等待 stdin 关闭，不累计之前的行。EOF 正常退出。

工具名为空、同一组声明重名、调用或结果身份为空或冲突时，计量和 inspect 只返回 `{"inputError":"具体原因"}`，接着处理下一行。hash 无此返回。非法命令行参数、协议损坏、内部编码或 IO 错误写入 stderr 并以退出码 2 结束。此前成功的行保留，错误行和后续行不输出结果。空行是非法 JSON，不充当结束标记。

## 完整编码批量比较

`countPrefix(context, signal?)` 专门返回独立完整前缀长度，其 JSONL 为
`{"op":"prefix","context":{"input":[],"tools":[]}}`，响应仍为 `{"tokens":非负整数}`。
空消息前缀也通过同一官方 renderer 和有限编码缓存，保留 BOS、全局 tools、effort 及生成尾部；不填零，也不剥离 content scaffold。
非空前缀与同控制的 `countRequest` 编码相同。普通实际请求和 `inspect` 继续拒绝空消息；未知缓存参考不能借此伪装为空参考。
此读数只服务独立 `prefixContextTokens`，既不是块覆盖起点，也不是 I/plan 的首差 p；它不建立调用或测量事实。

本地输出正文使用 `{"op":"output","text":"ok"}`，返回 `{"tokens":1}`。直接编码收到的字符串，不拼接消息模板，也不指定特殊控制符范围。独立块前缀只保留对应 developer 消息已引入的工具更新。

`ContextMeter.inspect(request, signal?)` 与 count/hash 共用同一 FIFO。调用时同步复制完整消息、tools/toolHistory、effort、文件 handle 文本、图片身份及块成员，再发一条 `op=inspect` JSONL。示例：

```jsonl
{"op":"inspect","inputs":[{"id":"I","context":{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"Hello"}]}],"tools":[]},"messageIndices":[0],"messageCount":1,"blocks":[{"id":"block","messageIndices":[0]},{"id":"hidden","messageIndices":[]}]}],"comparisons":[{"id":"self","left":"I","right":"I"}]}
```

完整 wire 结构如下。所有对象拒绝未声明字段，所有 id 非空且在所属集合内唯一；数值位置必须是非负安全整数。

| 字段 | 当前合同 |
|---|---|
| `inputs` | 非空数组，每项含 `id`、`context` 或 `prefix` 两者恰一、`messageIndices`、`messageCount`、`blocks`。两字段混用（即使其中为 null）或缺失均拒绝。 |
| `context` / `prefix` | 完整计量输入字典；`input` 必须为 item 数组，不能带 `scope`。`context` 必须非空；明确的独立 `prefix` 可为空，仍保全部 tools/history/effort 和生成尾脚手架。两者共用完整编码轴/hash/有限纯编码缓存，不用 content scope 冒作位置。 |
| `messageIndices` | 与所选 context.input／prefix.input 的 item 一一平行，映射到调用方原 DSH messages 数组位置；assistant 的多个 item 可以同源，工具过滤可以留下位置空洞。不是 Message.id 或排序后的下标。 |
| `messageCount` | 原 messages 数组长度，为上述原位置提供界限。相同 Message 对象在多个位置出现仍是多个来源位置。 |
| `blocks` | 每项 `{id,messageIndices}` 选择原 messages 位置；成员不得越界或重复，同一原消息不归两个请求块。明确 hidden／已过滤来源可以给空成员；缺证据不能伪装为空。 |
| `comparisons` | 数组，每项 `{id,left,right}` 引用本批具名输入，可自比较，可为空；账单 M／正常热 A／实际 B 或 I／plan 在同一批表达。 |

TypeScript 的 `MeterInspectionInput` 同样是 `{id,context,blocks}`／`{id,prefix,blocks}` 封闭联合。隐藏唯一块后的空消息 plan 用显式 `prefix` 输入参与真实完整比较；其长度包含剩余脚手架，实际首差 p 仍来自两次完整编码的 LCP，不由长度、空数组或单块覆盖推断。未知参考仍须保持未知，不能伪装为空 prefix。

`MeterContext.system` 是调用方实际 one-shot system 控制，完整 context/prefix 将它映射到既有 `instructions`，在 messages 前参与同一次完整渲染、hash 和 token 坐标。它没有原 messages 下标或 raw seq，不能加入任何块的来源；原 `messageIndices`／`messageCount` 不偏移。显式空 system 沿 native instructions 的既有规则不添加正文，字段存在性仍由业务 controls codec 保存。仅有 system、messages=[] 的普通 context 仍拒绝，显式 prefix 可为空。content 范围不发送 instructions，也不计这项 one-shot 控制。

完整 context/prefix 的工具投影始终使用公开 `projectToolUpdates` 的固定 addition-only 路由规则：省略 toolHistory 时使用当前完整工具声明并移除所有 developer 消息；有合法同前缀 history 时按其 series 与 update 身份处理。原文 content 计龄独立保留实际追加的 developer 文本，只排除 schema-only 工具变更，不把真实请求的过滤规则套到原文。

成功只发一条含 `inputs` 和 `comparisons` 的完整响应；任何输入、来源、范围或编码错误都没有半批结果。

| 响应字段 | 语义 |
|---|---|
| `inputs[].id/inputHash/inputTokens` | 对应输入、规范输入 BLAKE3、完整视觉展开长度。native hash 是64位小写十六进制，TypeScript 返回43字符 base64url。hash 包含固定 recipe/cache/视觉规则签名、完整渲染与显式 special 分区、图片内容身份及几何，不混入块选择或业务调用身份。 |
| `inputs[].blocks[]` | `{id,ranges:[{start,end}],start,end}`；每个 range 为完整编码轴上的独占覆盖区间。空来源 ranges=[] 且 start/end 同为 null；有来源时总边界取首尾，不能伪造0位置。工具重排后可能有多段。 |
| `comparisons[]` | `{id,sharedPrefixTokens,leftIsPrefix,rightIsPrefix,firstDifferenceTokens}`；完整 IDs 与视觉身份的公共前缀，包含完整前缀关系。实际 I/plan 首差 p 就是 firstDifferenceTokens；完全相等时 p=L，一方完整为另一方前缀时 p 为短者长度。 |

三种读数必须分开：provenance 是同一次渲染的源字节段；B 的块覆盖取所有相交完整 token，相邻块可以共享跨边界 BPE token，覆盖宽度不可相加当占用；p 来自完整 I/plan 比较。`prefixContextTokens` 仍由相同控制下的独立完整前缀 count 取得，服务固定 R，不是 B 的起点，也不是 p。占用及切换差额应沿完整四档读数相减，保留符号。

相同固定 source（含原分段及 item→messages 映射）在一批只转换／渲染一次；相同规范模型输入可共享一次昂贵编码，但各自保留来源并按各自块成员求覆盖。同 prompt/token 的不同分段不能借另一份 provenance。source／批内去重缓存于该次操作返回时销毁；另有进程内最多两个最近完整编码的有限缓存，供 countRequest/inspect 复用，其键包含完整规范内容及规则签名，不保存跨请求来源、原文历史数组、任务或完成事实。重新核对输入仍有转换／渲染／hash 的长度成本，缓存命中不等于业务事实已接受。content 范围保留独立计量语义。

native 启动先与编译时嵌入的固定 tokenizer 字节逐字节比较，之后才读任何 JSONL；`--tokenizer` 是定位该固定文件，不是允许选择另一 tokenizer。因此当前固定规则签名不会把任意 tokenizer 的不同编码混为同一 hash。文件 SHA 及修改文件拒绝由正式测试保护。

取消仅结束等待；已发送行继续占槽至真实响应或进程退出。迟到响应仍严格验证，畸形比较会令整个共享进程失败，不能因等待者已取消而忽略损坏。start／窄比较证据的持久接受、真实 end 计量以及恢复/fork 的历史采用归业务层；这个只读计算接口不提供这些完成证明。

## BLAKE3 hash 输入

hash 操作严格只接受两个字段：

```jsonl
{"op":"blake3","parts":["a","bc"]}
```

Rust 按数组顺序吸收每个字符串的 UTF-8 字节，不添加分隔符或固定填充，使用官方 `blake3 = 1.8.2` 的默认 32 字节 digest。上例返回：

```jsonl
{"hash":"6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85"}
```

`parts: []` 可以计算 BLAKE3 的空输入 digest；Shutter 的标记入口另行保证 start/end 之间有合法上下文，禁止关闭空段，不用 RPC 校验代替该规则。TypeScript 将当前编号、上一段完整 base64url hash 的固定 JSON 头及上一段 canonical 消息依次传入；end 复制 start 身份，不另算 hash。Rust 每行独立，不保存 session、段状态或上次 digest。未知操作、非字符串 part、额外字段或混入计量字段直接失败。

`ContextMeter.hash(parts, signal?)` 固定输入后加入同一 FIFO，返回完整的无填充 base64url 字符串。计量与 hash 交错调用时仍只有一条在途输入，严格按当前操作校验回复类型。取消立即拒绝调用者，已发送回复继续读取并丢弃；进程／协议失败同时拒绝所有操作，不重启进程。

所有 TypeScript 计量／hash／inspect 方法返回 `MeterOperation<T> extends Promise<T>`，可直接等待结果；它还有运行时只读且不可替换的 `actual: Promise<void>`。该窄 Promise 只管理本次瞬时 native IO：输入转换失败、预先取消或从队列移除时完成，证明未发送；已发送操作在完整合法回复被读取后完成，即使结果等待者早已取消。已发送操作发生协议／管道／进程错误或被 `dispose()` 终止时，结果先拒绝，`actual` 等真实 child `close` 后才以同一原始错误拒绝。`kill()` 返回不是退出证明；未发送的排队操作无需等待别人的进程退出。它不表示 SQLite 接受、业务测量完成或结果发布。

资源所有者应在同一同步 `Binding.run`／`SourcePin.run` 回调内创建操作并登记其 `actual`，调用者单独等待结果。取消信号仍传给计量入口以撤销未发队列项，不向 `actual` 附加取消竞速；任务退出和资源排空先等待已登记的真实 IO。不能把取消后的结果 Promise 当成实际退出证明，也不能为了单个会话排空调用全局计量器的 `dispose()`。

正式测试使用 [BLAKE3 1.8.2 官方向量](https://github.com/BLAKE3-team/BLAKE3/blob/1.8.2/test_vectors/test_vectors.json)中 UTF-8 可表示的字节样例验证空输入、64 字节块边界和默认 digest；长 Unicode 样例的固定 digest 由独立读取 raw stdin 的官方 Rust crate 参考程序准备，验证多块／树块和 Unicode 编码。参考准备程序不进入主线，固定值与实际 Rust JSONL／TypeScript 混合队列测试进入主线。

## 输入字段

计量输入顶层只接受下列字段，与上述 hash 操作分开校验。未知字段直接拒绝，不能用完整请求中多余的字段换取被静默忽略的计量。

| 字段 | 含义与形状 |
|---|---|
| `scope` | 可选 `context`（默认）或 `content`；两者共用内部消息转换和官方渲染。 |
| `input` | 必需；字符串，或有序 item 数组。`context` 数组非空；`content` 空数组长度为零。 |
| `instructions` | 可选系统提示字符串，作为内部 system 消息加入上下文。 |
| `tools` | 可选 function 工具数组；每项只接受 `type: "function"`、`name`、`description`、`parameters`、`strict`、`defer_loading`。`parameters` 必须显式提供 JSON 对象。 |
| `reasoning` | 可选 `{ "effort": ... }`；接受 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，沿用固定基准映射。缺省采用 DeepSeek thinking 模式；`none` 关闭 thinking。 |
| `tool_choice` | 可选官方字符串选择，或 `{ "type": "function", "name": ... }`。thinking 模式不支持强制调用，按官方规则拒绝。 |
| `text` | 可选 `{ "format": { "type": "text" 或 "json_object" } }`。JSON 模式的提示要求由官方规则校验；不支持 `json_schema`。 |

`input` 数组仅接受以下 item：

| item | 字段与内容 |
|---|---|
| message | `type` 可省略或为 `message`；`role`、`content`。content 为字符串，或由 `input_text`／`output_text` 的 `{type,text}` 组成的数组。user 还可包含 `{type:"input_image",width,height,identity}`，identity 必须是非空的不可变附件内容身份。接受 system／developer／user／assistant；developer 与 system 均映射为内部 System；这两种消息可用 `tools` 数组在历史位置新增声明。 |
| reasoning | `type: "reasoning"`、`content`；content 必须是明文数组，每项 `{ "text": ... }` 或 `{ "type": "reasoning_text", "text": ... }`。不接受加密内容或无明文的 reasoning item。 |
| function call | `type: "function_call"`、`call_id`、`name`、`arguments`。arguments 原样交给官方 recipe，无法解析为对象的字符串按单个 arguments 参数渲染。 |
| function result | `type: "function_call_output"`、`call_id`、`output`；output 为字符串或 `input_text`／`input_image` 的数组。call id 必须非空，不允许重复调用／结果身份。 |

不要求范围内 call/result 闭合：单独 call、单独 result 和部分结果都可以计量，没有伪造结果或隐式消息补齐。完整 pair 的文本连接、reasoning 合并和 call-id 排序与旧基准一致；非法结构仍在入口拒绝。计量不替代实际模型请求的协议合法性检查。

`scope: "content"` 不接受 `instructions`、`tool_choice`、`text` 或非空工具声明，因为这些属于请求外围。内容模式使用内部空 system scaffold 提供 thinking 渲染位置，再严格校验并移除 scaffold 前缀和官方生成后缀；只对剩余文本及其显式控制 token 范围分词。recipe 0.2.0 在没有工具提示时省略历史 reasoning；内容 scaffold 使用一个不计入结果的 deferred 声明来保留原始 reasoning，因此前台计龄不受生成路由是否有工具影响。scaffold 不输出、不保存。该范围是独立渲染的消息列表，首条 reasoning 不会因为缺少范围外的历史而丢失；不是另一份完整上下文中的 token 切片。

不接受 `model`、`provider`、远端会话引用、请求采样／传输参数或未列出的输入类别。工具 schema 内部的属性内容保留原样；JSON 对象顺序由 `serde_json` 的 `preserve_order` 保留，避免改变官方工具模板的序列化。

图片必须同时提供归一化尺寸和不可变内容身份，例如：

```jsonl
{"scope":"content","input":[{"role":"user","content":[{"type":"input_image","width":640,"height":480,"identity":"example-immutable-attachment-id"}]}]}
```

该例输出 `{"tokens":207}`：1 个 user 包装 token 加 206 个视觉 token。width/height 必须是正 u32 整数；identity 是附件存储提供的非空内容身份（TypeScript 使用 DSH attachmentId），只作为不透明身份比较，不作为路径、URL 或图片字节解析。不接受 image_url、base64、detail 或额外字段，也不保留缺 identity 的旧图片格式。Rust 在原位置放入一个官方图片占位符，对整个消息范围共同分词，然后加 `Σ(ImageTokenSpec::v41().calc_token_count(width,height)−1)`，扣除已经计入文本的占位符。图片数与渲染占位符数必须一致。保留多图和工具结果的排列及既有 call-id 排序；纯文本中的控制 token 字样按普通字符编码，只有结构化图片产生视觉占位符。没有读取像素、下载图片或新增图像处理依赖。完整比较把每个占位符展开到同一视觉 slot 轴，以内容身份及图内 slot 次序比较：同尺寸异图在首个视觉 slot 就不相等；身份和几何随工具结果一起重排。同一批次的相同不可变身份不能提供矛盾尺寸。

所有生成路由使用同一固定基准，从 DSH 不可变归一化附件尺寸计量，不调用生成路由的 imageRequestPricing。已 offload 的图片在 TypeScript 中复用 DSH offloadedImageText 和可用的只读路径，计量文字占位。原始文件引用由绑定的 DSH fileRequestText 转为文本；Rust 不接受原始文件内容。生命周期历史读取原始事件，offload 不反向改写其计龄；经济采样读取当前投影。

## 历史工具计量

TypeScript `MeterContext.toolHistory` 使用对应切点的 DSH `ToolHistory`，完整上下文按固定 DeepSeek 的 `addition-only` 能力调用 DSH `projectToolUpdates`：新工具在头部延迟声明，在历史 developer 消息处加载；重复加载不会重复计费。移除工具从有效声明集合中删除，同时不保留其历史加载；不编造 recipe 不支持的移除提示。相同名字重定义、更新消息被上下文替换去掉时的声明重置，沿用 DSH 投影规则。所有 provider 都使用这套固定计量，不按生成模型切换。

`countRange(messages, signal?)` 只计量独立消息范围，忽略纯工具增删块，仍保留 developer 中真正的文本。历史工具声明由完整请求计量的 `toolHistory` 提供，不向范围接口传递完整上下文。分支快照和恢复均读取历史切点自己的请求头与工具历史。`countRange()` 使用独立范围脚手架，不表示完整 active request 中的绝对位置；完整请求统一使用 `countRequest()`。

0.2.0 的正式基准已由独立官方转换／编码程序复核（保留输入 schema 键顺序，不采用 API strict-schema 重写）。原有十个样例中八个长度不变：无工具声明的 reasoning/call/result 从 107 变为 101，多角色 developer 样例从 51 变为 50。tokenizer 文件不变。前者是完整上下文的官方渲染变化，不能用来省略原始历史时钟中的 reasoning。

## 固定依赖与验证范围

- `blake3`：官方 crate `1.8.2`，使用默认 unkeyed、32 字节 digest；新增传递依赖由 `Cargo.lock` 固定，没有新增 JavaScript hash 依赖。
- `deepseek-recipe-core`：官方 0.2.0，完整 revision `93b0fd229cc9ffa6b1a8c63d42b0bf741bbec170`。生产 encoding 以 path 引用 `native/recipe-encoding`：同一上游原始基线，窄改只补 provenance 与 byte offsets，不另写模板。MIT、逐文件原始摘要及修改范围见该目录 README。test-only upstream-recipe-encoding alias 锁同一 revision，用于独立 oracle；生产没有旧实现回退路径。全部使用当前这一份 Cargo.lock。
- `tokenizers` 使用 `0.23.2`，`serde_json` 使用 `1.0.145`。计量器按原样编码工具声明，不编译参数 schema。全部传递依赖由 `Cargo.lock` 固定。
- tokenizer：随仓库保存本地文件及 MIT notice；来源、SHA-256 和当前正式模型文件对照见[基准说明](data/README.md)。

早期接口探索、官方 API 转换器参考程序及手动 API 验证保留在 `test/deepseek-meter` 分支。保护当前实现的正式单元／集成回归和必要 fixtures 随实现进入主线，覆盖固定 recipe 基准、文本／多角色／reasoning／call/result／工具 schema、整体范围计量、逐行 flush、无累计状态、首个错误终止、非法输入／文件拒绝及取消；不按创建时间划分测试归属。固定基准 fixtures 保存 revision、tokenizer hash、参考 token 数及 ID 数组 hash；count 行仍只输出长度；hash／inspect 返回各自的窄结果，不输出 token 流。旧转换器迁移对照的分支归属见下一段。

第 3c 批先新增内部消息路径并保留旧源码，通过对照后才删除旧生产实现。`test/unified-meter` 保留旧 CLI 参考程序和独立原始文本 tokenizer 参考程序；`deepseek-recipe` 只作为该分支的 dev dependency。10 个既有官方基准、189 个多角色／reasoning／多工具上下文、4 个工具选择及 1 个不透明身份用例一致；内容包装以独立给定的文本验证，覆盖未闭合调用、单独结果、部分结果、范围整体分词、两种 scope 共用队列及取消。删除前、删除后完整检查均通过 178 项测试；未访问模型 API。

这些离线检查验证固定官方 recipe 的本地转换与分词结果。随后于 2026-10-07 使用用户授权的临时 key 做了 39 次真实 DeepSeek prefill 请求：37 次取得 usage、2 次验证缺少必要 reasoning 时的 400 拒绝；每次输出上限 1 token，实际输入最大 2804 token。

成功请求中 24 个长度相同、13 个有偏差。对照表明，无生效工具声明（包括 `tools=[]`、`tool_choice=none`）的 thinking 历史中，recipe 保留了 API 省去的历史 assistant 推理正文及一个包装 token；有生效工具声明或关闭 thinking 的已测样例相同。用户随后确认接受这些差异，不为此调整 recipe 或自行拼接模板。内部长度继续严格按固定 recipe／tokenizer 计算，API usage 是对照证据，不要求逐 token 相等；已确认差异不再阻塞后续计龄实现。原始验证记录保留，不将数值不同改报为完全一致，不删除请求中的必要 reasoning。

独立参考程序加官方视觉公式的 5 个图片样例与 API 一致，包括 3 个 original、2 个 low；这 5 项现已整理为正式固定夹具并由生产计量通过；低清样例使用其 512 长边缩放后的尺寸。全部合成输入、结果和手动复现程序保留在 `test/deepseek-meter` 分支，不包含 key。尚未验证 DSH 最终请求组装、文件引用、多图片或动态图。其他生成模型始终沿用同一个 DS 基准，不要求它们的服务端 usage 与该长度一致。

## 独立 Tantivy 搜索程序

同一 Rust 工程新增 `src/bin/shutter-search.rs`，正常构建同时产生 `shutter-search`。它不更改上面的计量／hash 协议，不加载 tokenizer，不调用模型。Tantivy 固定为 `0.26.2`，关闭默认特性；协议使用已在依赖图中的 `serde 1.0.229`，新增为直接依赖并启用 derive。传递依赖由 Cargo.lock 固定，无旧格式兼容。

搜索是独立进程的 JSONL 协议，每行同步文档并查询：

```jsonl
{"sessionId":"example","documents":[{"number":1,"text":"needle evidence","spans":[{"seq":10,"start":0,"end":15}]}],"query":"needle","limit":5}
{"sessionId":"example","documents":[],"query":"evidence","limit":5}
```

成功输出形如：

```jsonl
{"hits":[{"number":1,"window":{"text":"needle evidence","sourceSeqs":[10]}}]}
```

spans 使用 Unicode 字符偏移，连续覆盖原文，seq 保留原始消息位置。窗口总计最多 50 字符，按实际相交的 span 返回来源。英文词与代码标识符保留为词项，中文／日文／韩文字符保留位置，可用引号做短语查询；这不是生成模型的 token 长度算法。query 默认 AND，只允许内容词项／短语，不开放索引内部字段或 match-all。查询错误返回 `{"error":"..."}`，不终止进程；输入协议、索引或内部不变量错误写 stderr 并非零退出，不返回空命中掩盖失败。

同一进程按 session 分别持有 RAM 索引，先选择当前 session 的语料，再评分和取 top-k；BM25 统计也不使用其他 session。同步时短暂创建单 writer 线程，按 `(sessionId, block number)` 幂等加入不可变文档，提交并释放 writer 后 reload 再查询；等分按 block number 排序。没有索引目录、持久化进度或 Shutter 完成记录。TS 在首次查询时启动子进程，后续仅传入未确认索引的压缩块；已发送请求在调用者取消后仍排空回复，再接纳下一行。

已通过两个 Rust 产物的构建、fmt 和 clippy（警告视为错误）。正式检索用例使用真实 `shutter-search` 进程，覆盖词项／短语、中文、50 字符窗口及来源、session 评分隔离、幂等同步、查询错误、取消后的 FIFO 归属，以及销毁进程后由原始文档重建相同结果；另外通过本地 DSH 工具调用与结果落盘验证。未调用模型 API。

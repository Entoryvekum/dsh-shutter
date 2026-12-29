# DSH Web 浏览器回归

这组测试从新建工作区开始，在 Chromium 里操作官方 DSH Web 和仓库构建出的 Shutter。每个用例使用独立的临时 DSH_HOME、空工作区和随机回环端口。重启场景复用这个目录并更换浏览器上下文。测试结束后关闭子进程、浏览器并清除临时目录。

先在仓库执行 `npm ci`。浏览器测试另需 Playwright 及匹配版本的 Chromium 和系统运行库。验证环境为 Linux、Node 26、Playwright 1.61.1、Chromium 149。测试适配器通过 Node 直接加载 TypeScript 测试夹具。

已有可解析的 `playwright` 时可直接运行 `npm run test:browser`。也可独立安装测试工具，不改变插件依赖或锁文件。以下为 Linux 示例。

```sh
tools_dir="$HOME/.local/share/shutter-browser"
npm install --prefix "$tools_dir" playwright@1.61.1
"$tools_dir/node_modules/.bin/playwright" install chromium --only-shell
export SHUTTER_PLAYWRIGHT="$tools_dir/node_modules/playwright/index.mjs"
npm run test:browser
```

`npm run check:full` 先执行完整常规门禁，再对同一构建运行本组测试。缺少浏览器工具时浏览器命令会失败。定向排查时可复用刚完成的构建，例如 `node --test --test-name-pattern='WebSocket' tests/browser/web.test.mjs`。构建会清理 dist，运行期间请勿并发构建。

夹具回归与产品场景一同运行：`node --test tests/browser/*.test.mjs`。`harness.test.mjs` 不需要浏览器，使用真实 Node 子进程验证启动失败、超时、运行中退出和关闭，并核对浏览器错误收集规则；`diagnostics.test.mjs` 使用真实 Chromium 验证页面异常、控制台错误、HTTP 5xx 和重复 DOM 会被识别。两者保护测试基础设施本身，不增加产品流程覆盖。

每个场景收集自己的页面异常、控制台 error、HTTP 5xx 和请求传输失败。主动断开 Gateway 仍透传真实消息，不屏蔽页面错误。分页和丢失回执的测试只在指定操作期间接受一次精确 URL 和 `net::ERR_FAILED`，以及该请求的一条资源控制台错误；其他错误继续使场景失败。通用按钮和文本定位保留 Playwright 的唯一匹配要求，宿主确有同名操作时在场景中指定容器或可见文本。

宿主启动或清理失败保留原始错误和输出；运行中退出（包括状态码 0 或非预期信号）立即退休所属浏览器上下文，使页面等待尽快失败。清理会尝试全部资源并保留各项失败，重启前后观察到的异常都会保留到场景结束。

## 验证边界

- 官方 CLI 启动原版 Web 服务、Loader、Gateway、会话持久化和工具执行器。页面使用真实输入框、按钮和弹窗。测试检查用户可见结果、实际模型请求、工作区记录和只读 SQLite 查询。
- 专用本地模型按请求提供可重复的文本、摘要、决策、工具调用、失败和中断时机。保留官方 Web 默认插件组合，包括自动生成标题和图片省略。适配器按公开 purpose 单独记录标题请求，验证两类会话生成的标题和受管首轮调用数。启用插件本身不证明已触发图片省略。模型没有外部凭据。断连测试透传真实 WebSocket，在阅读详情和错误待答时分别断开。分页测试通过真实重试创建 101 条任务，暂时阻断第二页的读取，再恢复请求，核对已显示内容与实际任务编号。
- 压力场景沿用官方 standard 预设的插件和隔离组，只在临时配置里将原生压缩的 headroom 调到窗口减 20,000 token，并将摘要和近期对话引用分别限制为 4,096 和 4,000 token。DSH 0.4 的压力预算不再扣除输出预留。对照受管、普通和窗口不足回退的会话。普通手动压缩保留默认配置，核对检查点中的近期摘录和原消息替换。
- 开关与维护应答测试在宿主返回成功后丢弃 HTTP 回执，暂缓真实推送，再核对页面恢复及下一轮请求。分支测试覆盖 Shutter 分支成功、切换会话或重连后旧回执到达，以及受管会话使用 DSH 内置入口被拒。真实供应商的生成质量、其他浏览器和桌面端留作独立验证。

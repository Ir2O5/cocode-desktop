# Gemini 原生工具集

Gemini 模型可以改用 Gemini CLI 的原生工具集运行。它通过 ACP（Agent Client
Protocol，`gemini --acp`）接入，只对 `familyOf(model) === 'gemini'` 的模型
生效；Claude 仍走自己的 opencode 引擎，其他模型继续走 codex。

## 为什么

codex 给模型的是 OpenAI 形状的工具：`exec_command{cmd}`、`write_stdin`、
自由文本 `apply_patch`。Gemini 训练时熟悉的是 `run_shell_command{command}`、
`read_file{file_path}`、`write_file`、`replace`、`google_web_search`。
换到原生引擎后，工具名、参数和失败语义都对上，模型不需要先翻译一遍。

## 内置与自动切换

- Gemini CLI 随安装包内置：打包时把 `native-tools/out/manifest.json` 和
  `native-tools/out/gemini-cli/` 放进 `resources/engines/`（见 `package.json`
  的 `extraResources`）。
- 应用启动几秒后在后台把内置包解压到 `~/.codex-agent/tools/gemini-cli/`
  （`NativeTools.ensureEngine`，校验 sha256）；已安装的版本和 revision 与内置包
  一致时跳过。没有内置包的构建在第一次用 Gemini 时从工具服务器下载。
- 新对话选 Gemini 模型就自动走原生引擎，没有开关，也不再弹安装提示；
  「设置 › 原生智能体」不再列出 Gemini CLI，只显示「已内置」。
- 启动失败时这条消息退回通用工具（codex），不阻塞发送。

## 运行方式

`src/main/gemini-engine/index.cjs` 启动 Gemini CLI（Electron 自带 Node，
`ELECTRON_RUN_AS_NODE=1`），把 ACP 事件翻译成 app-server 方言：

| ACP | app-server |
| --- | --- |
| `session/new` / `session/load` | `thread/start` / `thread/resume` |
| `session/fork`（按原生消息 ID 截断） | `thread/fork` |
| `session/prompt` | `turn/start` |
| `session/cancel` | `turn/interrupt` |
| `session/update` 的文本块 | `item/agentMessage/delta`、`item/reasoning/summaryTextDelta` |
| `tool_call` / `tool_call_update` | `commandExecution`、`fileChange`、`webSearch`、`dynamicToolCall` |
| `session/request_permission` | 现有审批 UI |
| `session/set_mode` | 三档权限都用 `default`，审批由 CoCode 按权限规则代答（见下） |

## 隔离与沙箱

- `GEMINI_CLI_HOME` 指向 `~/.codex-agent/engines/gemini/home`，不读取也不改写
  用户自己的 `~/.gemini` OAuth 与设置。
- 认证固定走 ACP 的 `gateway`：启动时用 `authenticate` 把本机网关地址与临时密钥
  交给 CLI（账号模式）或用户自己的 endpoint（API 模式）。不能用 `gemini-api-key`：
  该分支会忽略 `GOOGLE_GEMINI_BASE_URL`、直接请求 Google，导致 401 并要求登录。
  Gemini 原生 `/v1beta` 由 `gateway-proxy.cjs` 转发。
- 只读/默认权限下，PATH 最前面放一个 `bash` 包装脚本，所有
  `run_shell_command` 都经 `codex sandbox` 执行：只读 = 全盘可读、不可写
  （仅后台任务目录和临时目录可写），默认 = 项目内可写；两档联网都跟随
  「允许智能体联网」。完全访问不包装，与 codex 的完全访问一致。
- 审批代答（`permissionVerdict`）：只读/默认下 shell 命令由沙箱把关，直接放行；
  完全访问只有危险命令（递归删除、强制推送、`sudo` 等，见
  `dangerous-commands.cjs`）询问。文件编辑：只读拒绝，默认在项目和额外文件夹内
  放行、其他位置询问，完全访问放行。
- 从内置 CLI 修订 `cocode-acp-inject-11` 起，三档权限的 shell 命令都先按原权限准备好，再交给 CoCode 托管。普通命令约 120 秒未结束会返回 `bg-…` 任务号；显式 `is_background` 使用 CLI 的 `delay_ms` 提前交接。任务归属当前桌面对话，可用后台面板或 `bgjob output` / `bgjob kill` 管理；短命令仍直接返回输出和退出码。
- 全局 `GEMINI.md` 只放用户自定义指令与思考语言；内置 Gemini 系统提示词
  保持不变，项目 `AGENTS.md` 通过 `context.fileName` 一起加载。
- 项目级 `.gemini/settings.json` 由 Gemini CLI 在 `session/new` 之前自行加载，且
  CoCode 为无对话框的 ACP 会话设置了 `GEMINI_CLI_TRUST_WORKSPACE=true`，因此不能
  依赖官方的「未信任工作区安全模式」。原生引擎改为写入最高优先级的系统设置
  （`GEMINI_CLI_SYSTEM_SETTINGS_PATH`）：关闭 `hooksConfig.enabled`、关闭扩展、
  固定认证为 `gateway`，并钉住工具沙箱与排除列表。钩子只在同一项目首次检测到时提示
  「不会加载这些配置，对话将继续」，重启应用后也不重复提示；认证方式、工具设置和扩展仍按对话提醒。
  项目级 MCP 服务器和 `.gemini/.env` 仍会拒绝原生引擎并回退到 codex，因为屏蔽它们
  会同时丢掉 CoCode 自己经 ACP 注入的 MCP，或无法在信任工作区时忽略 `.env`。

## 模型名与辅助调用

- CoCode 的模型 id 是大写开头的 `Gemini-3.8-flash`，CLI 的 `getToolFamily` 只认小写
  `gemini-3`，于是一直发旧版工具定义。补丁（`toolFamily: 1`，revision
  `cocode-acp-inject-4` 起）只把工具族判断改成不分大小写，模型路由和回退链不变。
- CLI 的辅助调用（`replace` 失败后的自动修正、历史压缩、web_fetch、循环检测、子代理）
  写死了 `gemini-3-flash-preview` / `flash-lite` / `gemini-2.5-*`，网关一律 400。
  `settings.json` 的 `modelConfigs.customOverrides` 把这些 id 换成当前对话模型，
  各辅助调用自己的配置（JSON schema、温度）保留。
- 思考等级挂在 `chat-base` 上而不是 `base`：辅助调用继承 `base` 并自带 `thinkingBudget`，
  两个参数同时出现时 Gemini API 会拒绝。

### Gemini 4 参数与缓存（2026-12-09）

- `thinking_level` 取 LOW / MEDIUM / HIGH；Neon、Hydrogen 另有 XHIGH。Carbon、Argon 默认 MEDIUM，Neon、Hydrogen 默认 HIGH。`thinking_budget` 和 `MINIMAL` 在 4 系列是 400。
- `temperature`、`top_p`、`top_k` 被接受但忽略（Gemini 3 起已如此）；结构化输出用 `response_schema`。
- 只支持隐式缓存：≥4,096 token 的共享前缀自动命中，默认持久；不支持显式 `cached_content`。静态内容放最前，稳定前缀不要逐轮改写。
- 输入输出共享 1,048,576 token；输出含思考。流式默认 65,536，Carbon / Argon 非流式直接 HTTP 为 32,768；超出用 `continuation_token` 或 `background=true`。
- 预填模型回合返回 400；格式要求放 system instruction、user turn 或 structured output。
- 档位权威链路：`gemini-effort.cjs` 的 `--cocode-effort-*` 后缀 → `cocode-server` 的 `split_native_effort` / `select_variant`；命中路由时 `clear_effort` 会清掉 body 里的 thinking 配置。`chat-base` 的 `thinkingLevel: 'HIGH'` 只是无路由名称的兜底。
- `chat-base` 仍发 `temperature: 1, topP: 0.95, topK: 64`；Gemini 3/4 忽略，2.5 仍有效，所以不能在共享 alias 上直接删，清理时要按模型族条件化。

## 分支、运行中插入、回退与压缩

> 同轮注入依赖 `native-tools/tools.json` 里的 Gemini CLI revision
> `cocode-acp-inject-2`；`native-tools/patch-gemini-acp.cjs` 在打包时给
> `gemini-*.js` 打补丁，安装页用 revision 判断是否需要更新。

- **分支**（内置 CLI 修订 `cocode-acp-inject-12` 起）：引擎必须在 `initialize` 的 `agentCapabilities.sessionCapabilities.fork`
  下声明 `_meta.cocodeForkAfter: true`。每轮完成时，适配器将 `session/prompt`
  返回的 `_meta.cocodeForkAfter`（原生末条消息 ID，空历史为 `null`）与界面轮次一起持久化。
  从某轮分支时，`session/fork` 按此 ID **包含该消息、排除后文**，复制到独立的原生会话；
  该 ID 对应原生 JSONL 中的轮末标记；只重放标记之前的日志（包括当时的工具结果），不复制父会话后续的消息修订、摘要或记忆草稿。分支可以继续对话、再分支，均不会改写父会话。
  回退或压缩之前的边界仍指向当时的原生记录；选在重建边界时，只携带所保留前缀的摘要。
- **运行中插入**：CoCode 在 Gemini CLI 的 bundle 上打了一个很小的 ACP 补丁
  （`native-tools/patch-gemini-acp.cjs`）：新增 `session/inject`，把文本追加到
  正在运行的 `Session.prompt` 的 `pendingHints`；Gemini 在下一次模型调用前
  会把它作为用户引导读入。这就是原生的「工具执行中继续纠正」体验，不会 abort
  当前轮。带图片的引导无法插入流中，老版本 CLI 不支持 `session/inject`，这两种
  情况才退回「本轮结束后立即发送」。
- **回退**：`thread/revert` 保留被编辑消息之前的轮次，新建一个 ACP session，
  把保留内容的有界摘要带到下一条用户消息前。公开 thread id 不变，所以界面
  不会换会话；被删轮次不再进入模型上下文。
- **压缩**：`thread/compact/start` 用同样的方式重建 session，摘要上限 16k
  字符，并插入 `contextCompaction` 分隔条。它不是 Gemini CLI 内部的分词级
  压缩，但能把上下文从数百 k 降到摘要大小，之后仍由 Gemini 的自动压缩兜底。

## 已知限制

1. 未声明精确分支能力的旧 CLI 需要更新。升级前没有保存原生边界的旧轮次，
   只支持从会话当前末尾分支。原生记录被清理、轮次没有有效边界或原生任务仍在运行时，
   不会退回复制整段历史。
2. token 用量来自 ACP 的 `usage_update` 与 prompt 结果；没有像 opencode
   那样从本地 sqlite 精确回读。
3. Windows 的只读 / 默认权限依赖带补丁的 Gemini CLI（`cocode-patches.json`
   里 `winSandbox >= 1`，revision `cocode-acp-inject-2` 起）。补丁在
   `ShellExecutionService` 真正 spawn 之前，把 PowerShell 包进
   `codex sandbox -c windows.sandbox="unelevated" ... --`（环境变量
   `COCODE_WIN_SANDBOX`；格式错误时 shell 工具直接报错，不会无沙箱执行）。
   `unelevated` 是受限令牌 + ACL，不需要管理员权限，也不创建系统账户。
   Windows 11 ARM64 实测：只读拒绝工作区内外写入；默认只能写工作目录，
   其他目录和网络被拒。没有补丁的旧版 CLI 在这两档仍回退 codex，设置页
   提示更新。Gemini 自带的 `windows-native` 沙箱依赖 `GeminiSandbox.exe`
   并用 `icacls` 持久修改完整性级别，与 CoCode 的三档权限不是同一套
   保证，仍不使用。

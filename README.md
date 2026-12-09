本仓库按桌面版发布源码快照；完整开发历史保留在私有仓库中。

<div align="center">
  <img src="build/icon.png" width="108" height="108" alt="CoCode Desktop" />
  <h1>CoCode Desktop</h1>
  <p>跨平台桌面 AI 编程与办公客户端</p>
  <p><strong>客户端免费 · 支持自带第三方 API Key，也可使用 CoCode 额度</strong></p>
  <p>
    <a href="https://github.com/Ir2O5/cocode-desktop/releases/latest"><strong>下载最新版</strong></a>
    ·
    <a href="#开始使用">首次启动：用 API Key</a>
  </p>
  <p>简体中文 | <a href="README.en.md">English</a></p>
  <p>
    <a href="#界面预览">界面预览</a> ·
    <a href="#主要功能">主要功能</a> ·
    <a href="#架构说明">架构说明</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#目录结构">目录结构</a> ·
    <a href="#当前限制">当前限制</a> ·
    <a href="#许可与致谢">许可与致谢</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-informational?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Electron-43-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 43" />
    <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/License-Source--Available-lightgrey?style=flat-square" alt="Source-Available" />
    <img src="https://img.shields.io/badge/BYOK-supported-2ea44f?style=flat-square" alt="Bring your own API key" />
  </p>
</div>

CoCode 是一个基于 Electron 的桌面智能体客户端。它把 Codex、Claude、Gemini 等命令行智能体引擎、跨平台权限沙箱、代码与办公文档预览、内置浏览器以及多角色协作（CoBot）集成到同一个窗口里，减少在终端、编辑器和文档工具之间频繁切换的成本。

## 开始使用

1. 从 [Releases](https://github.com/Ir2O5/cocode-desktop/releases/latest) 下载对应平台的安装包（macOS / Windows / Linux）。
2. 安装并打开 CoCode。首次启动的欢迎页有「账号登录 / API Key」两个标签；选择 **API Key**，填入自己的 API 地址、Key 和模型即可开始，也可以登录使用 CoCode 额度。

> 想从源码构建？见 [快速开始](#快速开始)。

## 界面预览

> 以下截图均来自真实客户端渲染，所示项目与对话为演示数据。

<img width="100%" alt="项目与会话窗口" src="docs/screenshots/conversation.png">

左侧按项目归类会话，右侧保留当前对话流；查看代码、文档或网页时在侧边标签页打开，不打断当前工作区上下文。

<img width="100%" alt="右侧文件树与本地预览" src="docs/screenshots/file-preview.png">

工作区文件树直接嵌在右侧面板中，支持原地预览代码与常见文档，也可以在同一行完成编辑、定位文件夹或用系统默认应用打开。

<img width="100%" alt="本轮产物自动归档" src="docs/screenshots/outputs.png">

每轮对话新建或修改的文件会自动归入「成果」列表并标注状态，长会话中不需要向上翻找路径即可查看、预览或批注。

<img width="100%" alt="按家族分组的模型选择器" src="docs/screenshots/model-families.png">

模型按所属家族（Claude、GPT、Gemini、DeepSeek、Qwen、Kimi、GLM、MiniMax）分组展示，选定模型后可在同一面板调整推理强度。

<img width="100%" alt="按模型家族分别配置提示词" src="docs/screenshots/prompts.png">

系统规则由所有模型共用，针对不同模型家族的工作流与工具习惯可以分别挂载独立的 Markdown 提示词，修改保存后在新对话中生效。

<img width="100%" alt="上下文占用与缓存命中率" src="docs/screenshots/cache-hit.png">

状态环用于查看当前上下文窗口占用、构成比例以及会话缓存命中情况；上游接口未返回缓存统计时保持空置，不以 0% 填充。压缩阈值支持按对话单独设置。

<img width="100%" alt="CoBot 独立工作台" src="docs/screenshots/cobot.png">

CoBot 支持独立配置人设、头像、工作目录与权限范围，既可单独对话也可以在群聊中协同处理任务；耗时较长的任务可以转入后台运行，不阻塞主会话。

---

## 动画演示

> 浅色主题预览，录制自客户端真实 renderer；点击任意动图查看全尺寸，完整素材见 [动画演示](docs/animations/README.md)。

<table>
<tr>
<td width="50%" align="center"><a href="docs/animations/full/light/new-message.gif"><img src="docs/animations/preview/light/new-message.gif" width="100%" alt="浅色 · 新消息气泡"></a><br><sub>新消息气泡</sub></td>
<td width="50%" align="center"><a href="docs/animations/full/light/streaming.gif"><img src="docs/animations/preview/light/streaming.gif" width="100%" alt="浅色 · 流式回复"></a><br><sub>流式回复</sub></td>
</tr>
<tr>
<td width="50%" align="center"><a href="docs/animations/full/light/panel-sidebar.gif"><img src="docs/animations/preview/light/panel-sidebar.gif" width="100%" alt="浅色 · 右侧面板与项目文件"></a><br><sub>右侧面板与项目文件</sub></td>
<td width="50%" align="center"><a href="docs/animations/full/light/scroll-to-latest.gif"><img src="docs/animations/preview/light/scroll-to-latest.gif" width="100%" alt="浅色 · 回到最新消息"></a><br><sub>回到最新消息</sub></td>
</tr>
<tr>
<td width="50%" align="center"><a href="docs/animations/full/light/glow-rainbow.gif"><img src="docs/animations/preview/light/glow-rainbow.gif" width="100%" alt="浅色 · 屏幕光晕彩虹"></a><br><sub>屏幕光晕 · 彩虹 · <a href="docs/animations/full/light/glow-rainbow.mp4">MP4</a></sub></td>
<td width="50%" align="center"><a href="docs/animations/full/light/glow-orange.gif"><img src="docs/animations/preview/light/glow-orange.gif" width="100%" alt="浅色 · 屏幕光晕琥珀"></a><br><sub>屏幕光晕 · 琥珀 · <a href="docs/animations/full/light/glow-orange.mp4">MP4</a></sub></td>
</tr>
</table>

---

## 主要功能

### 多引擎接入与会话切换

不同模型对工具调用格式和上下文结构有各自习惯，CoCode 按模型家族接入对应的原生运行时，并在切换引擎时自动处理衔接：

- **Codex 通道**：基于 [Codex](https://github.com/openai/codex) `app-server`，支持思考过程流式展示、工作区 Diff 面板、单轮文件改动追踪、推理强度调节和 GPT Fast 模式。
- **Claude 原生通道**：通过 ACP 接入适配后的 [opencode](https://github.com/anomalyco/opencode)，直连 `/v1/messages` 接口，保留提示词缓存、工具调用间的思考链以及 Claude 原生工具参数语义。
- **Gemini 原生通道**：通过 ACP 接入打了补丁的 [Gemini CLI](https://github.com/google-gemini/gemini-cli)，保留原生文件读写与搜索语义，并补充了运行中流式插入指令（`session/inject`）与按轮次边界分叉（`session/fork`）。
- **家族适配与跨引擎交接**：启动前按模型家族追加适配提示词、剔除不兼容的请求参数并维护上下文窗口与压缩阈值；在对话中途切换到其他引擎的模型时，会自动提取前序对话摘要和涉及的文件清单，直接在新引擎会话中继续。

### 沙箱边界与运行期保护

- **统一的三档权限沙箱**：无论是 Codex、Claude 还是 Gemini 通道，命令行执行最终都收口到 Codex 跨平台沙箱（macOS / Windows / Linux），提供「只读」、「默认权限」（仅当前工作区可写，默认关闭网络）和「完全访问」三档策略；高危命令和工作区外修改需要经过用户确认。
- **异常流与循环保护**：本地运行时会持续监测模型输出状态——遇到短语或句式复读循环时及时止损，回复因网络波动中断时自动接续；限制只读空转和同一报错工具的连续重试；在上游长时间静默无响应时触发超时中止（执行长耗时本地命令期间会自动避让）。
- **窗口上限学习与代理容错**：当第三方接口返回上下文超限错误时，记录实际可用上限并在允许范围内按家族策略压缩后重试一次；本地代理同时会对响应首块异常泄露的推理片段进行拦截与重发。

### 开发辅助与文档处理

- **Git Worktree 隔离**：支持为单个会话分配独立的 `git worktree` 目录和 `cocode/…` 分支（并同步本地 `.env` 等环境文件），方便同时推进多个改动而互不干扰。
- **跨会话全文检索**：在独立进程中为各引擎历史会话建立索引，自动过滤工具调用日志与系统指令，快速定位过往问答。
- **内置办公与基础命令行**：利用随附的 Electron 运行时提供纯 JS `office-runtime`（读写 Word / Excel / PPT / PDF）、HTML 转 PDF 渲染队列，以及 `websearch`、`webfetch`、`ocr`、`edit`、`bgjob` 等基础工具，不要求用户本机预先安装 Python、Node.js 或 Office 套件；耗时命令可直接转入后台查看输出。
- **多格式预览与框选批注**：右侧面板与全窗视图内置 CodeMirror 6（含 Diff 对比）、PDF.js 分页渲染、PPT 版式还原、Word / Excel / Markdown 渲染及离线 KaTeX 公式。在文档或本地网页预览中按住快捷键拖拽框选区域，即可将裁切截图、页码与页内相对坐标附带到下一条指令中。
- **内置浏览器标签页**：支持桌面视口与 390px 移动视口切换。经用户首次确认后，智能体可通过 `cocode_browser` 工具在内置标签页里访问页面、读取可交互元素并执行点击、输入、滚动和截图；后台标签页在超出内存预算时自动休眠，切回时恢复现场。

### 协作、定时任务与本地扩展

- **子智能体与自定义角色**：内置 `quick` / `standard` / `deep` 三档跨通道模型路由；支持在 `~/.codex-agent/agents/*.md` 中编写自定义角色（格式兼容 Claude Code 与 Gemini CLI），并在系统层限制为单层委派，防止递归派生失控。
- **CoBot 与本地定时调度**：支持创建多个互不干扰的 CoBot，各自维护人设、可回溯记忆、工作目录和 `cobot-policy.json` 运行审批策略；支持群聊协同、带身份校验的私聊单次咨询，以及定时任务调度（应用退出期间错过的任务，在 6 小时内重启会自动补跑）。
- **外部连接器与插件**：支持本地 stdio 或 Streamable HTTP 协议的 MCP 服务器热加载、基于 `@wecom/cli` 的企业微信扫码接入，以及沙箱隔离的 DeepSeek Harness 插件运行宿主。
- **本地语音与可选桌面操控**：集成基于 `whisper-tiny` + Transformers.js + ONNX Runtime Web 的纯离线语音输入和 WordNet 派生词库本地记忆检索。在「完全访问」模式下经用户二次确认，可开启受限白名单的 [Cua Driver](https://github.com/trycua/cua) 后台桌面操控，并支持随时通过全局 `Esc` 键中止执行。

---

## 架构说明

在实现上有几项核心取舍：

1. **保留各家原生引擎，不在外部强行统一 Tool Schema**
   不同家族模型在训练阶段依赖的工具定义与推理格式差异明显，强行用单一适配层做双向转换往往会导致工具调用准确率下降。因此 CoCode 选择分别维护 Codex、opencode 和 Gemini CLI 三个贴近原生的执行通道，只在切换模型时由摘要交接层传递上下文。
2. **所有通道的 Shell 执行统一进入 Codex 沙箱**
   各类开源 CLI 本身在不同操作系统上的权限隔离程度参差不齐。CoCode 将外部引擎的命令执行统一封装进 Codex 沙箱原语（macOS Seatbelt、Linux 命名空间及 Windows 受限令牌），确保三端在只读与工作区隔离上的行为一致。
3. **随客户端内置基础命令行运行时**
   在受限沙箱或部分 Windows 环境下，外部脚本和系统工具常会因 TLS 栈或权限不足而失败。基于内置 Electron Node 环境提供 `office`、`webfetch`、`edit`、`bgjob` 等基础命令，可以减少环境依赖，避免工具在沙箱内频繁报错。
4. **将预览、框选与修改放在同一工作流内**
   文档排版和前端页面调试通常需要反复确认视觉细节，比起在阅读器、浏览器和终端之间反复截图粘贴，直接在同一窗口内完成渲染预览、局部框选和坐标回传更为高效。

---

## 快速开始

### 环境要求

- **Node.js**：22.x
- **包管理器**：`pnpm`（锁文件基于 `12.21.0`）
- **操作系统**：macOS（arm64 / x64）、Windows（x64 / arm64）、Linux（x64 / arm64）

### 从源码运行

```sh
# 1. 安装依赖
pnpm install --frozen-lockfile

# 2. 准备内置 CodeMirror 编辑器资源
pnpm editor:prepare

# 3. 运行核心冒烟测试
pnpm test:smoke

# 4. 启动应用
pnpm start
```

### 可选准备与完整测试

```sh
pnpm office:install    # 安装纯 JS 办公文档依赖（exceljs / docx / pdf-lib / pptxgenjs 等）
pnpm voice:prepare     # 下载并校验离线语音模型（whisper-tiny）与运行时
pnpm test              # 运行完整 Node 测试集（部分平台用例需本地二进制或对应系统环境）
```

> [!IMPORTANT]
> **对话运行前提**：`pnpm start` 可以启动界面和配置管理，但要正常发起对话，需要在 `bin/<os>-<arch>/` 或系统 `PATH` 中准备兼容版本的 `codex` 可执行文件（或配置对应原生引擎），并在应用内登录账号或配置 API Key。
> 开发调试期间建议通过环境变量 `CODEX_AGENT_HOME` 指定单独的数据目录，以免影响日常使用的 `~/.codex-agent`。

---

## 目录结构

```text
src/
├── main.cjs                 # Electron 主进程入口：窗口、菜单与生命周期
├── preload.cjs              # 主进程与渲染层 IPC 通信桥接
├── main/
│   ├── engine.cjs           # Codex app-server 进程管理
│   ├── claude-engine/       # Claude 原生通道（opencode ACP 与沙箱封装）
│   ├── gemini-engine/       # Gemini 原生通道（Gemini CLI ACP 与沙箱封装）
│   ├── account/             # 账号协议、本地网关代理及流式兼容层
│   ├── *-guard.cjs          # 复读、空转、静默超时与上下文溢出保护
│   ├── worktree.cjs         # Git Worktree 会话隔离
│   ├── thread-search.cjs    # 独立进程跨对话全文检索
│   ├── cobot*.cjs           # CoBot 人设、记忆、群聊协同、策略与调度
│   ├── automations.cjs      # 本机定时任务调度器
│   ├── custom-agents.cjs    # 跨引擎自定义子智能体
│   ├── browser-agent.cjs    # 内置浏览器控制后端
│   ├── outputs.cjs          # 产物扫描、预览与局部批注
│   ├── plugin-*.cjs         # DeepSeek Harness 插件宿主与安装管理
│   ├── memory*.cjs          # 分层本地记忆与离线词库检索
│   ├── wecom.cjs            # 企业微信 CLI 扫码连接
│   ├── esc-watch.cjs        # 全局 Esc 急停监听
│   └── screen-control.cjs   # Cua Driver 屏幕操控接入与工具白名单
├── renderer/                # 聊天界面、标签页、编辑器、文档预览与语音输入
├── plugin-host/             # 插件隔离运行入口
├── plugin-stage/            # 插件前端沙箱容器
└── shared/                  # 主进程与渲染进程共享工具及协议定义
tools/                       # 随包提供的命令行工具（websearch, webfetch, ocr, edit, bgjob, dsh）
hooks/                       # 工具调用前后钩子
office-runtime/              # 纯 JS 办公文档读写运行时
skills/                      # 内置技能包
native-tools/                # 原生 CLI 补丁与构建清单
scripts/release/             # 资源构建、隐私检查与打包脚本
test/                        # Node 单元测试与 Electron 集成测试
licenses/                    # 第三方组件许可与声明清单
```

---

## 当前限制

- **Claude 原生通道**：暂不支持在生成过程中插入补充指令（`turn/steer`）、编辑已发送的历史消息或引擎侧原生分叉（目前分支操作会复制本地历史记录）；使用自定义 API Key 时，服务端点需支持 `/v1/messages`，否则可在设置中关闭「Claude 原生引擎」以回退到通用通道。
- **屏幕操控**：目前为实验性能力，仅限「完全访问」模式下经二次确认后开启，切出该模式时会自动关闭；高危工具（终止进程、读取剪贴板、本地文件传输、执行任意脚本等）均不在开放列表中。
- **OCR 识别**：macOS 与 Windows 直接调用系统原生能力，Linux 环境需要自行安装 `tesseract`。
- **源码仓库与正式安装包**：`dist:*` 打包脚本需要对应平台的签名引擎归档、辅助二进制与模型清单，在纯源码仓库中直接执行会被校验步骤拦截。

---

## 许可与致谢

CoCode 桌面端以源码可见（source-available）形式发布，不是 OSI 开源项目。本仓库不包含服务端代码、账号数据、模型权重及预编译引擎二进制。

客户端可免费用于个人和商业项目，支持填写自有第三方 API Key，不要求购买平台额度。未经书面许可，不得再分发、白标贴牌，或移除品牌与版权标识。完整条款见 [LICENSE.md](LICENSE.md)。

CoCode 桌面端由自研代码和以下开源项目共同支撑：

- [openai/codex](https://github.com/openai/codex)（Apache-2.0）— 智能体核心运行时与跨平台沙箱
- [anomalyco/opencode](https://github.com/anomalyco/opencode)（MIT）— Claude 原生通道的 ACP 基础引擎
- [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)（Apache-2.0）— Gemini 原生通道的 ACP 基础引擎
- [trycua/cua](https://github.com/trycua/cua)（MIT）— 可选的后台桌面操控能力
- [WecomTeam/wecom-cli](https://github.com/WecomTeam/wecom-cli)（MIT）— 企业微信连接工具
- [Transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0）& [ONNX Runtime](https://github.com/microsoft/onnxruntime)（MIT）— 本地离线语音转写
- [PDF.js](https://github.com/mozilla/pdf.js)、[CodeMirror 6](https://codemirror.net/)、[KaTeX](https://katex.org/)、[office-runtime](office-runtime/package.json) 相关开源库，以及界面交互上参考了 [CherryHQ/cherry-studio](https://github.com/CherryHQ/cherry-studio) 的部分设计。

所有第三方组件的版本信息、来源与完整许可文本详见 [licenses/NOTICE.md](licenses/NOTICE.md)；CoCode 原创代码的使用与分发条款见 [LICENSE.md](LICENSE.md)。

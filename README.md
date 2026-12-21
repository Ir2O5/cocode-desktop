<div align="center">
  <img src="build/icon.png" width="108" height="108" alt="CoCode Desktop" />
  <h1>CoCode Desktop</h1>
  <p>面向软件开发与日常办公的跨平台桌面智能体工作台</p>
  <p>简体中文 | <a href="README.en.md">English</a></p>
  <p>
    <a href="#动画演示">动画演示</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#核心能力">核心能力</a> ·
    <a href="#设计取舍">设计取舍</a> ·
    <a href="#源码导航">源码导航</a> ·
    <a href="#已知边界">已知边界</a> ·
    <a href="#许可与致谢">许可与致谢</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-informational?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Electron-43-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 43" />
    <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/License-Source--Available-lightgrey?style=flat-square" alt="Source-Available" />
  </p>
</div>

<p align="center">
  <a href="docs/animations/full/light/panel-sidebar.gif"><img src="docs/animations/full/light/panel-sidebar.gif" width="100%" alt="在 CoCode 工作台核对销售汇总，同时浏览右侧项目文件中的月度报表"></a>
</p>

CoCode 是一个基于 Electron 构建的桌面智能体应用（独立产品，并非任何模型提供方的官方客户端）。它把多模型原生内核适配、三平台沙箱隔离、代码与办公文档预览、内置浏览器以及多角色协作（CoBot）整合到同一个工作台内。

> [!NOTE]
> **授权与仓库边界**：本仓库为 CoCode 桌面端的**源码可见（Source-Available）发布候选**，不含服务端、账号数据、模型权重及预编译引擎二进制文件。
> 官方桌面客户端免费供个人与企业用于日常工作和商业项目交付，支持在设置中使用自有第三方 API Key，不要求购买平台额度；未经权利人事先书面授权，不得商业分发、白标贴牌，或移除/替换官方商业入口、品牌与版权标识后再向第三方分发。详见 [LICENSE.md](LICENSE.md) 与 [licenses/NOTICE.md](licenses/NOTICE.md)。

## 动画演示

以下动图录自 CoCode 浅色界面，项目和对话均使用演示数据。点击预览可查看原尺寸 GIF。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/new-message.gif"><img src="docs/animations/preview/light/new-message.gif" width="100%" alt="用户发送消息后，新气泡进入对话"></a><br>
      <strong>发送消息</strong>
    </td>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/streaming.gif"><img src="docs/animations/preview/light/streaming.gif" width="100%" alt="CoCode 核对销售数据，逐步显示结果"></a><br>
      <strong>流式回复</strong>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/panel-sidebar.gif"><img src="docs/animations/preview/light/panel-sidebar.gif" width="100%" alt="在对话旁展开项目文件，查看每月的销售表"></a><br>
      <strong>浏览项目文件</strong>
    </td>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/scroll-to-latest.gif"><img src="docs/animations/preview/light/scroll-to-latest.gif" width="100%" alt="从较早的对话平滑滚动到最新回复"></a><br>
      <strong>回到最新消息</strong>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/glow-rainbow.gif"><img src="docs/animations/preview/light/glow-rainbow.gif" width="100%" alt="屏幕操作时，彩色光带沿屏幕边缘流动"></a><br>
      <strong>彩虹光晕</strong> · <a href="docs/animations/full/light/glow-rainbow.mp4">高清视频 (MP4)</a>
    </td>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/glow-orange.gif"><img src="docs/animations/preview/light/glow-orange.gif" width="100%" alt="屏幕操作时，琥珀色光晕沿屏幕边缘明暗变化"></a><br>
      <strong>琥珀光晕</strong> · <a href="docs/animations/full/light/glow-orange.mp4">高清视频 (MP4)</a>
    </td>
  </tr>
</table>

**界面截图**　[会话](docs/screenshots/conversation.png) · [文件预览](docs/screenshots/file-preview.png) · [成果面板](docs/screenshots/outputs.png) · [模型选择](docs/screenshots/model-families.png) · [提示词](docs/screenshots/prompts.png) · [缓存用量](docs/screenshots/cache-hit.png) · [CoBot](docs/screenshots/cobot.png)

---

## 核心能力

### 多引擎原生适配与平滑交接

- **Codex 通用通道**：基于 [Codex](https://github.com/openai/codex) `app-server`，支持流式思考展示、工作区 Diff 面板、单轮文件改动追踪、推理强度调节与 GPT 快速模式切换。
- **Claude 原生通道**：通过 ACP 接入定制适配版 [opencode](https://github.com/anomalyco/opencode)，直连 `/v1/messages` 接口，支持提示词缓存、工具调用间思考链保留及 Claude 风格工具参数映射。
- **Gemini 原生通道**：通过 ACP 接入补丁版 [Gemini CLI](https://github.com/google-gemini/gemini-cli)，保留原生文件读写与搜索工具语义，并支持运行中流式插入引导（`session/inject`）与按轮次边界精确分支（`session/fork`）。
- **跨引擎交接与模型家族调优**：按模型家族自动注入适配提示词、过滤不兼容参数、动态维护上下文窗口与压缩阈值；对话中途切换不同引擎的模型时，自动携带前序对话摘要与改动文件清单创建新引擎会话。

### 沙箱隔离与运行稳定性

- **统一三档权限沙箱**：三个引擎通道的命令行执行统一收口至 Codex 跨平台沙箱（macOS / Windows / Linux），提供**只读**、**默认权限**（工作区可写、默认关闭沙箱联网）与**完全访问**三档边界，并对危险命令与工作区外修改保留交互式审批。
- **运行期容错护栏**：
  - **流式复读与断流续写**（`repeat-guard` + `auto-continue`）：检测到短词或句式变体复读循环，或回复途中网络中断截断时，可自动触发断点续写；
  - **空转与报错循环拦截**（`explore-guard` + `account/loop-guard`）：限制只读不产出的无效探索和同一报错工具的重复重试；
  - **静默看门狗**（`stall-guard`）：上游流无报错长时间静默时自动中止（长耗时构建或命令运行期间自动避让）；
  - **窗口学习与溢出恢复**（`context-guard` + `overflow`）：记录第三方服务商实际上下文上限，遇超限报错时按家族策略压缩后重试一次；本地网关同时对首块异常推理泄露片段做嗅探拦截与重试。

### 工程工作流与办公文档工作台

- **Git Worktree 隔离开发**：单个会话可在独立的 `git worktree` 副本与 `cocode/…` 分支上运行（同步带上 `.env` 等本地启动配置），便于多任务并行修改同一仓库而不影响主工作区。
- **跨对话全文检索**：在独立进程中索引各引擎历史对话，剥离工具日志与系统指令，快速检索历史问答。
- **免额外环境的办公运行时**：依托内置 Electron 运行时提供纯 JS `office-runtime`（Word / Excel / PPT / PDF 读写）、主进程 HTML 转 PDF 渲染队列，以及 `websearch`、`webfetch`、`ocr`、`edit`、`bgjob` 等跨平台命令，不强依赖本机 Python、Node.js 或 Office。
- **多格式预览与框选批注**：每轮自动追踪工作区产物，侧边标签页与全窗视图支持 CodeMirror 6（含 Diff）、PDF.js 逐页渲染、PPT 版式还原、Word / Excel / Markdown 与 KaTeX 离线公式；按住快捷键在文档或本地网页中拖拽框选区域，即可自动附加裁切截图、页码与页内百分比坐标发给模型修改。
- **内置浏览器标签页**：支持桌面与手机视口（390px + 移动 UA）切换；经用户确认后，智能体可通过内置 `cocode_browser` 工具在标签页内打开、读取结构与操作网页，后台标签按内存预算自动休眠并在切回时恢复。

### 协作、自动化与本地扩展

- **子智能体与自定义角色**：内置「快速 / 标准 / 深度」跨通道三档路由，兼容 `~/.codex-agent/agents/*.md` 格式定义自定义子智能体，并强制限制为单层委派以防止递归失控。
- **CoBot 独立工作台**：支持创建多个拥有独立头像、人设、可回溯版本记忆、工作区与权限边界的 CoBot；支持群聊协同、运行时校验身份的单次私聊咨询、`cobot-policy.json` 启动前审批以及本机定时调度（重启按 6 小时窗口自动补跑）。
- **连接器与插件**：支持本地 / Streamable HTTP MCP 服务器热加载、基于 `@wecom/cli` 的企业微信一键扫码接入，以及沙箱化运行的 DeepSeek Harness 插件宿主。
- **本地隐私与可选桌面辅助**：支持基于 `SenseVoice-Small` + sherpa-onnx WASM 的纯本地离线语音输入（中文、英文、日文、韩文、粤语）、基于 WordNet 派生词库的分层本地记忆检索；在「完全访问」下经二次确认可开启受限白名单的 [Cua Driver](https://github.com/trycua/cua) 后台屏幕操控，并配合非侵入式全局 `Esc` 键监听实现随时急停。

---

## 设计取舍

CoCode 在架构上做了几项明确的权衡，以适应多模型混用与桌面端复合场景：

1. **按家族接入原生内核，而非单一协议抹平**：不同模型在训练时习惯的工具签名差异较大，让不同引擎各自处理自己熟悉的 tool schema 与上下文格式，比用单一壳层强行转换更容易保持稳定；切换模型时的上下文衔接则通过摘要交接层完成。
2. **命令行执行统一收口进 Codex 沙箱**：ACP / 开源 CLI 自身的隔离能力在不同操作系统上并不一致，因此 CoCode 将外部引擎的 shell 工具统一包装进 Codex 的跨平台沙箱（macOS Seatbelt / Linux / Windows 受限令牌），尽量保持三端权限语义统一。
3. **随包内置基础工具与运行时**：在受限沙箱环境下，系统自带的联网或脚本工具常会因权限或 TLS 栈限制而失效（例如 Windows 受限环境中部分原生网络请求），因此通过内置 Electron Node 运行时提供 `office`、`webfetch`、`edit`、`bgjob` 等基础命令行，降低环境依赖。
4. **把“看、圈、改”收进同一窗口**：相比让用户在终端、PDF 阅读器和浏览器之间来回切换、截图粘贴，把多格式渲染和局部坐标回传做进工作台，更适合高频的文档修改与前端页面调试。

---

## 快速开始

### 环境要求

- **Node.js**：22.x
- **包管理器**：`pnpm`（锁文件基于 pnpm 12.21.0）
- **支持平台**：macOS（arm64 / x64）、Windows（x64 / arm64）、Linux（x64 / arm64）

### 从源码运行

```sh
# 1. 安装依赖（保留锁文件）
pnpm install --frozen-lockfile

# 2. 构建内置 CodeMirror 编辑器资源
pnpm editor:prepare

# 3. 运行核心冒烟测试
pnpm test:smoke

# 4. 启动桌面窗口
pnpm start
```

### 可选准备与完整测试

```sh
pnpm office:install    # 安装纯 JS 办公文档处理依赖（exceljs / docx / pdf-lib / pptxgenjs 等）
pnpm voice:prepare     # 联网下载并校验离线语音识别运行时与 SenseVoice-Small 模型
pnpm test              # 运行桌面端 Node 测试（部分平台用例依赖外部二进制或完整环境）
```

> [!IMPORTANT]
> **运行对话前提**：`pnpm start` 可启动界面与本地配置，但发起实际对话还需在 `bin/<os>-<arch>/` 或 `PATH` 中提供兼容的 `codex` 可执行文件（或配置对应原生引擎），并在应用内登录或填写可用的 API Key。
> 开发调试时建议通过环境变量 `CODEX_AGENT_HOME` 指定独立数据目录，避免与日常 `~/.codex-agent` 数据混淆。

---

## 源码导航

```text
src/
├── main.cjs                 # Electron 入口：窗口、菜单与生命周期
├── preload.cjs              # 主进程与渲染层 IPC 桥接
├── main/
│   ├── engine.cjs           # Codex app-server 生命周期管理
│   ├── claude-engine/       # Claude 原生通道（opencode ACP + 沙箱包装）
│   ├── gemini-engine/       # Gemini 原生通道（Gemini CLI ACP + 沙箱包装）
│   ├── account/             # 账号接口、本地网关代理与流式/循环兼容层
│   ├── *-guard.cjs          # 复读、空转、静默看门狗与上下文恢复护栏
│   ├── worktree.cjs         # Git Worktree 会话隔离管理
│   ├── thread-search.cjs    # 独立进程跨会话全文检索
│   ├── cobot*.cjs           # CoBot 人设、记忆、群聊、策略与运行调度
│   ├── automations.cjs      # 本机定时任务调度器
│   ├── custom-agents.cjs    # 跨通道自定义子智能体
│   ├── browser-agent.cjs    # 内置浏览器智能体后端
│   ├── outputs.cjs          # 工作区产物扫描、预览与标注
│   ├── plugin-*.cjs         # DeepSeek Harness 插件宿主与安装器
│   ├── memory*.cjs          # 分层本地记忆与离线检索
│   ├── wecom.cjs            # 企业微信 CLI 一键扫码连接
│   ├── esc-watch.cjs        # 非侵入式全局 Esc 监听
│   └── screen-control.cjs   # Cua Driver 屏幕操控集成与工具白名单
├── renderer/                # 聊天界面、标签面板、编辑器、预览与语音输入
├── plugin-host/             # 插件隔离执行入口
├── plugin-stage/            # 插件前端隔离容器
└── shared/                  # 主/渲染进程共享工具与协议定义
tools/                       # 随附命令（websearch, webfetch, ocr, edit, bgjob, dsh）
hooks/                       # 工具执行前后钩子
office-runtime/              # 纯 JS 办公文档读写运行时
skills/                      # 内置技能包
native-tools/                # 原生 CLI 补丁与清单
scripts/release/             # 资源准备、隐私与打包校验脚本
test/                        # Node 单元测试与 Electron 集成测试
licenses/                    # 第三方组件许可与台账
```

---

## 已知边界

- **Claude 原生通道限制**：暂不支持在运行中向当前轮次追加引导（`turn/steer`）、编辑已发送消息或执行引擎侧原生会话分叉（分支仅复制本地历史）；自带 API Key 模式下需所填端点支持 `/v1/messages`，否则可在设置中关闭「Claude 原生引擎」回退至通用通道。
- **屏幕操控实验性边界**：仅在「完全访问」权限下经二次确认才可开启，离开该权限档位会自动关闭；已禁用结束进程、读取剪贴板、文件传输等高危工具。
- **平台 OCR 依赖**：macOS 与 Windows 使用系统/内置 OCR 组件；Linux 需本机安装 `tesseract`。
- **源码与安装包差异**：`dist:*` 打包流程依赖各平台已校验的引擎归档、辅助程序与模型清单，在缺少这些二进制产物的纯源码仓库中，打包校验会按预期拦截。

---

## 许可与致谢

CoCode 桌面端由原创代码与多家优秀的开源组件共同构成：

- [openai/codex](https://github.com/openai/codex)（Apache-2.0）— 智能体内核与跨平台沙箱基础
- [anomalyco/opencode](https://github.com/anomalyco/opencode)（MIT）— Claude 原生通道的 ACP 引擎基础
- [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)（Apache-2.0）— Gemini 原生通道的 ACP 引擎基础
- [trycua/cua](https://github.com/trycua/cua)（MIT）— 可选后台屏幕操控能力
- [WecomTeam/wecom-cli](https://github.com/WecomTeam/wecom-cli)（MIT）— 企业微信连接器
- [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)（Apache-2.0）& [SenseVoice-Small](https://github.com/FunAudioLLM/SenseVoice)（FunASR 模型开源协议）— 纯本地离线语音转写
- [Noto Sans SC](https://github.com/notofonts/noto-cjk)（SIL OFL 1.1）— Windows 与 Linux 的内置界面字体，macOS 保留系统原生苹方
- [PDF.js](https://github.com/mozilla/pdf.js)、[CodeMirror 6](https://codemirror.net/)、[KaTeX](https://katex.org/)、[office-runtime](office-runtime/package.json) 生态组件，以及 [CherryHQ/cherry-studio](https://github.com/CherryHQ/cherry-studio) 提供的部分界面交互设计参考。

所有第三方组件的版本、来源与完整许可文本均记录于 [licenses/NOTICE.md](licenses/NOTICE.md)；CoCode 原创代码与分发边界见 [LICENSE.md](LICENSE.md)。

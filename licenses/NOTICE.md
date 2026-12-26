# CoCode 桌面端第三方声明 / Third-party notices

本文件说明第三方作品及其适用范围，**不是 CoCode 原创代码的授权书**。许可原文及版权行以所列文件为准；“调用某项服务”和“重新分发其实现”不是同一件事。以下区分 GitHub 桌面源码候选与正式安装包。补充到源码树的材料不会自动修复已经分发的旧安装包。

## 离线记忆检索词库

`src/main/memory-lexicon.tsv` 是从 Chinese Open WordNet（Francis Bond、Shan Wang）与 Princeton WordNet 3.0 的同义词集筛选并合并的派生数据；不包含用户记忆。版权声明与许可原文分别见 `chinese-wordnet-LICENSE.txt`、`princeton-wordnet-LICENSE.txt`。`scripts/release/prepare-memory-lexicon.py` 记录来源版本、校验值及生成步骤。

## Codex（内核）

CoCode 基于 Codex 开源项目构建，随应用分发其 `codex` 可执行程序（app-server），用作智能体内核。

- 项目地址：https://github.com/openai/codex
- 许可证：Apache License 2.0（[全文](codex-LICENSE.txt)、[上游 NOTICE](codex-NOTICE.txt)；其中归属的 [Ratatui MIT 原文](engines/ratatui-LICENSE.txt)）。公开源码不含 Codex 可执行文件。
- `skills/.system/` 中的五组技能（不含安装标记）与 `openai/codex` 标签 `rust-v0.162.0-alpha.17.2` 下 `codex-rs/skills/src/assets/samples/` 对应文件一致。保留目录自带的许可证；`review-agent` 见 Codex 根许可。这个溯源版本不代表当前可执行文件的版本。

## opencode（Claude 原生通道）

「Claude 原生」通道通过 ACP 调用 opencode。公开源码包含兼容层和 `src/main/claude-engine/opencode/` 中的补丁，不含可执行文件。桌面打包流程则将修改过的目标平台引擎归档复制进安装包，并非只在首次使用时下载。已核对的版本为 `v1.19.3`；该集成不是 Anthropic 的官方 CLI。

- 项目地址：https://github.com/anomalyco/opencode（原 sst/opencode）
- 许可证：[MIT（含上游版权行）](engines/opencode-LICENSE.txt)

## Gemini CLI

桌面源码含 CoCode 的 ACP、会话和 shell 作业适配脚本（`native-tools/`）；安装包还会分发修改后的 Google Gemini CLI 归档。`v0.65.0` 上游采用 [Apache-2.0](engines/gemini-cli-LICENSE.txt)；其[随包第三方声明](engines/gemini-cli-bundled-THIRD_PARTY_NOTICES.txt)另行保留，不应改标为 CoCode 原创。项目：https://github.com/google-gemini/gemini-cli 。构建时须记录实际补丁修订，并在改过的上游文件内保留变更说明。

## Cocode-cua（屏幕操作组件，基于 Cua Driver 开源项目改造）

CoCode 的「屏幕操作」组件名为 **Cocode-cua**：它在 [Cua Driver](https://github.com/trycua/cua) 开源项目基础上修改而来，由 CoCode 分发与维护，上游版权与 MIT 许可继续保留。智能体通过它读取窗口内容、在后台点击和输入；安装包内置目标平台的压缩归档，首次使用时在本机解压。macOS 使用嵌入模式，系统权限由 CoCode 统一申请。

- 上游项目地址：https://github.com/trycua/cua
- 许可证：MIT，Copyright (c) 2025 Cua AI, Inc.（全文见 `cua-driver-LICENSE.txt`）
- 内置浏览器的智能体光标改编自 Cua Driver 0.73.7 的 `cua.default` 主题和会话配色，Copyright (c) 2026 Cua AI, Inc.（[MIT 许可全文](desktop-2.3.1/cua-0.73.7-LICENSE.md)）。
- `cua-driver-rs-v0.38.0` 的 [Rust 第三方声明](engines/cua-driver-Rust-THIRD_PARTY_NOTICES.md) 也需保留。Node 兼容模块含 MPL-2.0 组件，见[组件声明](engines/cua-driver-node-runtime-NOTICE.md)和[许可全文](engines/MPL-2.0.txt)。对应上游版本与构建脚本：https://github.com/trycua/cua/tree/cua-driver-rs-v0.38.0 。源码候选不含该归档。

## 本地语音输入

语音输入通过 sherpa-onnx 的 WebAssembly 运行时与 SenseVoice-Small 模型在本机运行。识别模型随安装包分发（构建时由 `scripts/release/prepare-voice.cjs` 下载官方 v2.0.4 WASM 归档并校验 SHA-256），转录过程完全离线，录音不会上传。

- sherpa-onnx 2.0.4：Apache-2.0（全文见 `frontend/sherpa-onnx-LICENSE.txt`），其 WASM 运行时内含 ONNX Runtime（MIT，全文见 `onnxruntime-LICENSE.txt`）。
- SenseVoice-Small int8 模型权重：FunASR 模型开源协议 v1.1（全文见 `frontend/sensevoice-MODEL_LICENSE.txt`），模型由 FunAudioLLM（阿里 FunASR）发布，模型名 SenseVoiceSmall。模型卡：https://huggingface.co/FunAudioLLM/SenseVoiceSmall 。CoCode 分发的是 k2-fsa/sherpa-onnx 发布的 `sherpa-onnx-wasm-2.0.4-vad-asr-sense-voice-int8-silero-vad` 官方 WASM 构建。
- Silero VAD v4：MIT（全文见 `frontend/silero-vad-LICENSE.txt`），随上述官方 WASM 归档打包；CoCode 当前只使用其中的语音识别能力，不启用 VAD。
- OpenCC 繁简字表：Apache-2.0，用于将本地转写中的繁体字形归一为简体（`src/shared/voice-simplify.js`，字表取自 OpenCC `TSCharacters.txt`；全文见 `opencc-LICENSE.txt`）。

## 企业微信 CLI（企业微信连接器）

「企业微信」连接器使用企业微信官方开源的 wecom-cli 完成扫码授权并调用日程、会议、文档、表格、待办等能力。它不随安装包分发，首次连接时按需下载。

- 项目地址：https://github.com/WecomTeam/wecom-cli
- 许可证：MIT，Copyright (c) 2026 WeCom（全文见 `wecom-cli-LICENSE.txt`）

## new-api（服务器网关）

CoCode 账号服务的 AI 调用经由部署在 CoCode 服务器上的 new-api 完成，由它负责模型路由、渠道管理与用量计费。new-api 只运行在服务器端，不包含在客户端中。

- 项目地址：https://github.com/QuantumNous/new-api
- 许可证：AGPL-3.0

此项仅说明托管服务架构。源码候选不含 `new-api`；不据此推断整个桌面仓库适用 AGPL。服务器自身的网络服务和修改版义务需另行核对。

## 界面设计参考

部分交互设计（状态提示的最短显示时长、思考过程滚动预览、通知堆叠、侧边面板）参考了 Cherry Studio 的设计思路。

- 项目地址：https://github.com/CherryHQ/cherry-studio

## 第三方组件

| 组件 | 用途 | 许可证 |
| --- | --- | --- |
| Electron / Chromium | 桌面运行时 | Electron 为 MIT，Chromium 及其所带组件有独立条款；分平台保留发行版的 `LICENSE` 与 `LICENSES.chromium.html` |
| Zod | 桌面生产依赖 | MIT；见下方锁文件台账 |
| KaTeX | 离线数学公式渲染（MathML） | MIT（全文见 `katex-LICENSE.txt`） |
| CodeMirror / Lezer | 内置代码编辑器、语法高亮与行差异 | MIT（随编辑器资源提供的 `LICENSES.txt`） |
| React / React DOM 18.3.1 | 插件舞台：运行 DeepSeek Harness 插件的界面代码（只在隔离的插件页面里加载） | MIT（全文见 `react-LICENSE.txt`） |
| exceljs | Excel 读写 | MIT |
| docx | Word 生成 | MIT |
| mammoth | Word 预览 | BSD-2-Clause |
| pdf-lib | PDF 处理 | MIT |
| pdfjs-dist | PDF 文本提取 | Apache-2.0 |
| pptxgenjs | PPT 生成 | MIT |
| jszip | 压缩包读写 | MIT（双许可，选用 MIT） |
| cfb | Office 旧格式复合文件 | Apache-2.0 |
| qrcode-generator 1.4.4 | 本地二维码生成 | [MIT](frontend/qrcode-generator-LICENSE.txt) |
| PDF.js 4.10.38、core-js、OpenJPEG | 前端内置 PDF 阅读器与图像解码器 | PDF.js 为 Apache-2.0；core-js 为 MIT；OpenJPEG 及 Mozilla 包装器各自为 BSD-2-Clause，[分项原文与出处](frontend/SOURCES.md) |
| Adobe CMap、Foxit/PDFium、Liberation Sans | 阅读器字符映射与替代字体 | 分别保留 `src/renderer/vendor/pdfjs/cmaps/LICENSE`、`standard_fonts/LICENSE_FOXIT`、`standard_fonts/LICENSE_LIBERATION`（Liberation 为 OFL-1.1） |
| Noto Sans SC（SIL OFL 1.1） | Windows / Linux 内置界面字体；macOS 保留系统原生苹方 | SIL OFL 1.1，[全文](frontend/noto-sans-sc-OFL.txt) |

锁定版本、传递依赖、来源、完整条款与仍缺证明的项目见 [Node / Office 许可台账](node-office/NODE-OFFICE-INVENTORY.md)。不要用包名及许可证标识替代版权行和上游原文。[引擎来源与校验值](engines/SOURCES.tsv)和[前端来源与校验值](frontend/SOURCES.md)分别记录非 npm 材料。

## 二进制与标识

`pycdc`、`pycdas` 来自 [Decompyle++](https://github.com/zrax/pycdc)，受 GPLv3 约束；已核对的 2.2.8 macOS arm64 安装包带有这两个程序，**源码候选不带它们**。重新分发该二进制之前，须明确对应源代码、构建信息和交付方式，或从拟分发的包中排除并验包。并非仅写进本表就已完成。

第三方商标、项目名称、模型及托管 API 不因本文件获得额外授权。源码候选的模型选择器用字母标识，应用图标亦与品牌版分开。上游技能中保留的上游标识不表示合作或背书。

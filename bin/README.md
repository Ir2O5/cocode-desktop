# Codex 引擎二进制

打包时 `bin/<os>-<arch>/` 会被复制到应用的 `resources/bin/`。每个目标平台都需要放入对应的 codex 可执行文件（来自 openai/codex 的 release）：

| 目录 | 文件 | 对应 release 资产 |
|---|---|---|
| `mac-arm64/` | `codex`、`codex-code-mode-host`、`codex-exec-server`、`codex-path/rg` | `codex-package-aarch64-apple-darwin.tar.gz` |
| `mac-x64/` | `codex`、`codex-code-mode-host`、`codex-exec-server`、`codex-path/rg` | `codex-package-x86_64-apple-darwin.tar.gz` |
| `win-x64/` | 官方 `bin/`、`codex-resources/`、`codex-path/` 布局 | `codex-package-x86_64-pc-windows-msvc.tar.gz` |
| `win-arm64/` | 官方 `bin/`、`codex-resources/`、`codex-path/` 布局 | `codex-package-aarch64-pc-windows-msvc.tar.gz` |
| `linux-x64/` | 官方 `bin/`、`codex-resources/`、`codex-path/` 布局 | `codex-package-x86_64-unknown-linux-musl.tar.gz` |
| `linux-arm64/` | 官方 `bin/`、`codex-resources/`、`codex-path/` 布局 | `codex-package-aarch64-unknown-linux-musl.tar.gz` |

`codex-code-mode-host` 是 Code Mode 的必需宿主，缺失时 codex 会提示 `Code mode is unavailable ... fail closed`。`codex-path/rg` 是官方随包 ripgrep，缺失时模型会退化为系统搜索命令。

各平台二进制应使用与目标桌面版本匹配的同一引擎构建，以保证 app-server 协议一致。源码仓库不提供预编译引擎；不要用本文件推断某一安装包的实际版本。macOS / Linux 文件需要可执行权限（`chmod +x`）。

开发运行（`npm start`）时使用当前机器对应的目录；找不到时回退到 PATH 中的 `codex`。`scripts/release/fetch-codex.sh` 下载官方包，`scripts/release/codex-stage.py stage <target>` 负责放入 `bin/<target>/`。

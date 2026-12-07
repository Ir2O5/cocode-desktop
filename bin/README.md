# Codex 引擎二进制

打包时 `bin/<os>-<arch>/` 会被复制到应用的 `resources/bin/`。每个目标平台都需要放入对应的 codex 可执行文件（来自 openai/codex 的 release）：

| 目录 | 文件 | 对应 release 资产 |
|---|---|---|
| `mac-arm64/` | `codex` | `codex-aarch64-apple-darwin` |
| `mac-x64/` | `codex` | `codex-x86_64-apple-darwin` |
| `win-x64/` | `codex.exe` | `codex-x86_64-pc-windows-msvc.exe` |
| `win-arm64/` | `codex.exe` | `codex-aarch64-pc-windows-msvc.exe` |
| `linux-x64/` | `codex` | `codex-x86_64-unknown-linux-musl` |
| `linux-arm64/` | `codex` | `codex-aarch64-unknown-linux-musl` |

各平台二进制应使用与目标桌面版本匹配的同一引擎构建，以保证 app-server 协议一致。源码仓库不提供预编译引擎；不要用本文件推断某一安装包的实际版本。macOS / Linux 文件需要可执行权限（`chmod +x`）。

开发运行（`npm start`）时使用当前机器对应的目录；找不到时回退到 PATH 中的 `codex`。

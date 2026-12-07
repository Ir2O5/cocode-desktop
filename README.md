# CoCode Desktop

CoCode 是一个 Electron 桌面智能体：在项目目录中对话、编辑文件、预览文档，也可以在用户授权后调用本机工具。它是独立的桌面应用，不是模型提供方的官方客户端。

本仓库是桌面端**源码候选**，不含服务端、移动端、账号数据、预编译引擎或安装包。项目原创部分的许可尚待权利人确认；不要把第三方许可证当作整个项目的许可证。第三方组件、来源和分发边界见 [第三方声明](licenses/NOTICE.md)。

## 从源码运行

开发环境使用 Node.js 22 和 pnpm。项目的已有开发依赖使用 pnpm 12.21.0；安装时保留锁文件。

```sh
pnpm install --frozen-lockfile
pnpm editor:prepare
pnpm test:smoke
pnpm start
```

`start` 会生成编辑器资源并打开 Electron。**打开界面不等于能发起模型对话**：需要兼容的 Codex app-server（开发时可放入 `bin/<平台>-<架构>/`，或放在 `PATH` 中）及可用的服务配置。测试开发时用单独的 `CODEX_AGENT_HOME`，避免读写日常账户。请勿将登录信息提交到 Git。

```sh
pnpm office:install    # 可选：安装文档读写依赖
pnpm voice:prepare     # 可选：联网准备语音运行时与模型
pnpm test             # 本仓库提供的 Node 测试；完整验证还需要相关引擎及平台资源
```

## 源码导航

| 目录 | 从这里看什么 |
| --- | --- |
| `src/main.cjs`、`src/main/` | Electron 主进程、引擎适配、会话与本地权限 |
| `src/preload.cjs`、`src/renderer/` | IPC 接口、聊天界面、文件与编辑器预览 |
| `src/plugin-host/`、`src/plugin-stage/` | 插件执行和隔离的界面 |
| `tools/`、`hooks/`、`office-runtime/`、`skills/` | 命令包装器、工具钩子、文档处理、随附技能 |
| `native-tools/`、`scripts/release/` | 引擎补丁、资源准备、打包校验；不含私有部署流程 |
| `test/`、`licenses/` | 桌面端测试、组件声明与上游许可证 |

## 分发边界

此源码树不等于官方安装包的可重现构建。`dist:*` 还需要与目标平台匹配并校验过的引擎、辅助程序、模型和清单；只有源码和 npm 依赖时，缺少这些输入会使打包校验失败。为避免把品牌美术误作可再许可素材，此版本使用中性应用图标和模型字母标识。账户服务、托管 API、第三方模型和产品名称不随桌面源代码一并授权。

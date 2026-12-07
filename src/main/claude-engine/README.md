# Claude 通道

Claude 模型只有一条运行路径：魔改的 opencode v1.19.3（ACP over
`index.cjs`）。官方 Agent SDK 通道已移除，依赖里也不再包含
`@anthropic-ai/claude-agent-sdk`。

| 项目 | 说明 |
| :--- | :--- |
| 工具名 | opencode 的 `bash` / `read` / `edit` / `write` / `grep` / `glob` / `todowrite` / `task` |
| 工具参数 | Claude Code 的 snake_case（`file_path`、`old_string`、`replace_all`），由内核补丁映射回 opencode 内部拼写 |
| 沙箱 | 命令经 codex 沙箱执行；macOS/Linux 用 `bash` 包装，Windows 由兼容插件把命令写入脚本后经 `codex sandbox -c windows.sandbox="unelevated" -- powershell -File` 执行；三个系统都支持只读、默认、完全访问 |
| 认证 | CoCode 账号（本地 gateway proxy）或用户自己的 API key |
| 事件映射 | opencode 的 ACP 事件在 `index.cjs` 里翻译成 app-server 方言 |

参数兼容补丁与重建步骤见 `opencode/README.md`。

## 权限：两层

- opencode 的 `permission` 配置：文件编辑、外部目录、技能。
- codex 沙箱：只读 / 默认（工作区可写、默认无外网）/ 完全访问。

不可逆命令由 `compat/plugin.mjs` 在工具执行前拦截；审批 UI 走 ACP 的
permission 请求。

## 会话

- thread id 由本地生成，opencode 的 session id 存在 `sessions` 映射里。
- 历史保存在 `engines/opencode/threads.json` 和 `turns/<id>.json`，渲染层
  不需要重放整个会话。
- 引擎进程空闲 15 分钟后回收；正在跑的 turn、审批或后台任务不会被回收。

## 验证

```bash
# 纯函数与协议测试
node test/run.cjs

# 参数兼容补丁的端到端 schema 检查
# （起本地假 Anthropic 端点，捕获 /v1/messages 的 tools 字段）
```

## 后台进程

`bash_background` 启动的脚本不会随这一轮结束：插件把任务写入
`engines/opencode/background/jobs.json`，主进程的 `BackgroundShells`
读取并检查 PID，渲染层在顶栏保留「N 个进程运行中」入口，点开可以看命令、
运行时长、输出末尾并停止。应用重启后，只要子进程还活着，旧任务仍会显示；
新引擎进程通过 `jobFor()` 懒加载旧记录，`bash_output` / `bash_kill` 仍然可用。
codex 通道的 `bgjob` CLI 暂未接入这同一个面板。

## 压缩与循环诊断

- opencode 自带的压缩模板已经是结构化的（Objective / Important Details /
  Work State / Next Move / Relevant Files）。`compat/plugin.mjs` 通过
  `experimental.session.compacting` 只往 `context` 追加内容，不替换模板：
  一段保留要求（逐字保留用户的指令与纠正、记录遇到的错误及修复），以及插件
  在本会话里确定性记录的 `<work-state>`：改过的文件、最近 8 条非检查类命令及
  退出码（密钥参数会打码）、最新 todo 列表。状态只存在引擎进程内，进程回收后
  只注入保留要求。
- `tool_loop` 停止时，错误的 `additionalDetails` 会列出最近 6 次调用（连续重复
  会折叠成 `×N`），方便看出卡在哪个文件或关键词。
- 端到端验证方法：起假 Anthropic 端点，用隔离的 XDG 目录跑 `opencode serve`，
  发一条会触发 `write` 的消息，再调 `/session/:id/summarize`，检查无 `tools`
  的那次请求里是否同时包含 `## Objective` 和 `<work-state>`。2026-11-04 实测通过。

## 已知限制

1. opencode 的上下文压缩与 Claude Code 的 microcompact 不是同一实现。
2. `turn/steer`（运行中追加消息）未实现。
3. `thread/fork` 只复制本地历史，不 fork opencode 侧会话。

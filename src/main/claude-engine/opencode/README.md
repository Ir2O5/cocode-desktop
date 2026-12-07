# opencode 内核补丁（Claude 工具参数）

CoCode 的兼容版 Claude 通道跑在 opencode v1.19.3 上。opencode 的工具参数是
camelCase，而 Claude 模型训练时用的是 snake_case（`file_path`、`old_string`、
`replace_all`）。模型每次调用都要翻译一次，既多花 token，也会产生被拒绝的调用。

`claude-compat.ts` + `tools.patch` 只改模型看到的那一层：

- 工具 id、权限键、插件钩子、UI 事件保持 opencode 的内部名（`read`、`edit`…），
  所以现有 ACP/UI/权限逻辑不需要改。
- 发给模型的 JSON Schema 顶层参数改成 snake_case，执行前再映射回 camelCase。
- `todowrite` 的 `activeForm` 会被丢弃，避免 opencode 的 todo 模型拒绝整次调用。
- 由 `COCODE_CLAUDE_COMPAT=1` 开关；CoCode 在 `runtime.cjs` 里为引擎子进程设置。

## 重建

需要 Bun 1.3.14：

```bash
git clone --depth 1 --branch v1.19.3 https://github.com/anomalyco/opencode.git
cd opencode
git apply /path/to/tools.patch
cp /path/to/claude-compat.ts packages/opencode/src/tool/claude-compat.ts
bun install
bun run --cwd packages/opencode build --single --skip-install
```

产物：`packages/opencode/dist/opencode-<os>-<arch>/bin/opencode`。

Windows / Linux 需要在对应平台构建，或不带 `--single` 做交叉构建（会下载各平台
Bun 运行时）。补丁只改 TypeScript，不依赖平台。

## 替换本机引擎

```bash
mv ~/.codex-agent/tools/opencode/v1.19.3/opencode ~/.codex-agent/tools/opencode/v1.19.3/opencode.bak
mv packages/opencode/dist/opencode-darwin-arm64/bin/opencode ~/.codex-agent/tools/opencode/v1.19.3/opencode
chmod +x ~/.codex-agent/tools/opencode/v1.19.3/opencode
```

必须用 `mv` 替换，不要用 `cp` 覆盖旧文件。macOS 会保留目标 inode 的扩展属性，
覆盖后的二进制会以 `SIGKILL`（退出码 137）启动失败；`mv` 换的是新 inode。

## 验证

`--version` 能启动只是冒烟。真正要确认的是发给 provider 的 schema：

1. 起一个本地 HTTP server，记录 `POST /v1/messages` 的 body。
2. 用 `OPENCODE_CONFIG_CONTENT` 把 anthropic baseURL 指向它。
3. 分别带/不带 `COCODE_CLAUDE_COMPAT=1` 跑 `opencode run hello`。
4. 检查 `tools[].input_schema.properties`：开启时应为 `file_path` /
   `old_string` / `new_string` / `replace_all`，关闭时为 camelCase。

2026-11-03 实测结果与上述一致。

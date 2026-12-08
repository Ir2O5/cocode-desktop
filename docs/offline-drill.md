# 账号服务断服演练

目标：确认 `cocode.one` 账号服务不可达时，桌面端的本地能力仍然可用，而不是像 cocode.agency 那样整客户端一起失效。

## 范围

| 能力 | 断服后的预期 |
| --- | --- |
| 本地会话、文件、终端、预览、Git | 正常 |
| BYOK（自带 API Key） | 正常 |
| 账号登录、额度、托管模型 | 失败，但要有可读提示，不能卡死 |
| 移动端同步 / 手机中继 | 失败，属预期（这条链路本来就依赖服务器） |

## 自动检查

```bash
node test/account-offline.test.cjs
```

覆盖两点：API Key 配置只读本地文件；账号接口连不上时在 3 秒内抛出 `network` 错误，而不是挂起。

## 手动 GUI 演练

1. 备份配置：`cp -R ~/.codex-agent ~/.codex-agent.bak`
2. 把 `~/.codex-agent/config.json` 里的 `account.serverUrl` 临时改成 `http://127.0.0.1:9`（必然连接失败）。
3. 用 API Key 模式启动应用，确认：
   - 主界面能打开，不弹登录墙；
   - 能新建会话、发消息（走 BYOK）；
   - 文件树、预览、终端可用。
4. 切到账号模式，确认：
   - 顶部/设置页给出网络错误提示；
   - 应用不冻结，可以切回 API Key 模式。
5. 打开移动端入口，确认失败提示清晰（预期失败）。
6. 恢复：`rm -rf ~/.codex-agent && mv ~/.codex-agent.bak ~/.codex-agent`

## 通过标准

- 第 3 步全部可用；
- 第 4 步 5 秒内出现错误提示，UI 仍可操作；
- 没有未捕获异常或白屏。

## 失败时优先看

- `src/main/account/http-provider.cjs` 的超时与错误映射；
- `src/main/auth.cjs` 的模式切换；
- 渲染层是否在启动时等待账号状态（应当不等待）。

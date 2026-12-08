# macOS 签名与公证

macOS 的 Gatekeeper 对下载来的应用有两条要求：代码签名使用 **Developer ID Application** 证书，且安装包经过 Apple 公证（notarization）。缺任何一条，用户首次打开都会看到「无法验证开发者」，需要手动去系统设置里放行。

## 当前状态

- 构建脚本会自动签名：`scripts/after-pack.cjs` 在钥匙串里找 `Developer ID Application`，找到就用它签，找不到就退回 ad-hoc。
- 这台机器目前只有一张 `iPhone Distribution` 证书，不能给 Mac 应用做分发签名，所以实际产物是 ad-hoc。
- 公证步骤已经接好（`scripts/release/notarize-artifacts.cjs`），但没有 `cocode-notary` 凭据，默认跳过。

## 一次性准备

1. **确认账号**：需要付费的 Apple Developer Program 账号，记下 Team ID（开发者后台 Membership 页）。
2. **生成证书**：Xcode → Settings → Accounts → 选中团队 → Manage Certificates → 左下角 `+` → **Developer ID Application**。也可以在 developer.apple.com 的 Certificates 页生成后导入钥匙串。
3. **验证证书**：

   ```bash
   security find-identity -v -p codesigning | grep "Developer ID Application"
   ```

   应该看到 `Developer ID Application: <公司名> (<TEAMID>)`。
4. **生成专用密码**：登录 [appleid.apple.com](https://appleid.apple.com) → 登录与安全 → App 专用密码，生成一个给 `notarytool` 用。
5. **保存公证凭据**（只存在本机钥匙串，不写入仓库）：

   ```bash
   xcrun notarytool store-credentials cocode-notary \
     --apple-id "你的 Apple ID" \
     --team-id "TEAMID" \
     --password "App 专用密码"
   ```

## 构建与公证

```bash
COCODE_NOTARY_PROFILE=cocode-notary \
COCODE_NOTARY_REQUIRED=1 \
npm run dist:mac-arm64
```

`COCODE_NOTARY_REQUIRED=1` 让缺少凭据时直接失败，避免悄悄发出未公证的包。本地调试可以不带这两个变量，构建会跳过公证。

## 验证

```bash
# 1. 签名信息：应显示 Developer ID Application、Runtime 和 Timestamp
codesign -dv --verbose=4 "dist/mac-arm64/CoCode.app"

# 2. Gatekeeper 评估：应输出 accepted / Notarized Developer ID
spctl -a -vvv -t install dist/*.dmg

# 3. 公证票据已装订
xcrun stapler validate dist/*.dmg
```

## 实现位置

| 文件 | 作用 |
| --- | --- |
| `build/entitlements.mac.plist` | Hardened Runtime 需要的 JIT、原生模块、麦克风、Apple Events 权限 |
| `scripts/after-pack.cjs` | 选择 Developer ID 证书，带 `--options runtime --timestamp` 签名 |
| `scripts/release/notarize-artifacts.cjs` | `notarytool submit --wait`、`stapler staple`、`stapler validate` |
| `package.json` → `build.mac` | `hardenedRuntime: true` 与 entitlements 路径 |

## CI 注意

GitHub Actions 上没有钥匙串里的证书和凭据。发布构建时通过 Secrets 注入证书（`.p12` + 密码）、Team ID 和 App 专用密码，在 job 里临时 `security import` 并 `notarytool store-credentials`，构建结束后删除临时钥匙串。不要把证书或密码提交进仓库。

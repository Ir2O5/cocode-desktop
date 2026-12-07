# CoCode 桌面端 Node 与 Office 依赖许可核对

**核对对象：CoCode 2.2.8 的指定锁文件及本地安装树。** 这是包级证据及已识别的嵌入声明，不是对整个产品的授权结论。

按同一名称与版本汇总；npm 重复安装路径全部保留在证据索引。所谓“有包级条款原文”只表示已找到并保存与声明相符的包级授权文本，不代表已排除包内所有独立版权、资源或转换来源。未从其他版本、通用模板或作者字段推定授权。

- [原文合集](NODE-OFFICE-LICENSES.txt)：逐字节保留上游版权、免责条款和附加声明；相同内容按 SHA-256 去重。
- [证据索引](NODE-OFFICE-EVIDENCE.json)：锁文件/材料哈希、安装路径、来源、局部原文范围标识和合集内字节偏移。
- [生成工具](generate_node_office_inventory.py)：需 Python 3.9+、PyYAML 与匹配的安装树。`python3 generate_node_office_inventory.py --root <项目根目录> --out-dir <新目录> --registry`；只读取缺全文的精确 npm 锁定 tarball，验证完整性，不执行依赖脚本。去掉 `--registry` 可完全离线，未恢复的原文将列为缺口。

## 覆盖与边界

- 桌面根生产入口 1 个，锁定依赖闭包 1 个；编辑器 20 个直接开发依赖的保守闭包 41 个。编辑器构建脚本按 esbuild 实际输入另外生成 `src/renderer/vendor/text-editor/LICENSES.txt`；闭包含可能被 tree-shaking 去除的项目，不等同于实际 bundle 组成。
- Office 有 8 个直接依赖、223 个必需锁路径（206 种名称/版本）、12 个可选锁路径。本地实测有 223 个必需、0 个可选路径；未发现锁外安装包。`office:install` 使用 `--omit=optional`。台账证明的是本地安装树，不是签名安装包的文件清单。
- `electron` 虽列于开发依赖，实际分发的 Electron/Chromium 二进制另有其许可证；本表仅归档 Electron npm/本机发行版 MIT 文本，不把 Chromium 算为 MIT。esbuild 和 electron-builder 作为构建工具，不作为已分发的 JS 组件纳入。
- 此清单不覆盖其他编程语言、按需下载、语音模型、手工 vendoring、账号/服务端、平台签名包或整个 Electron 装载链。对真实发行包仍须独立复核，不能凭开发机文件推定发行内容。

## 需处理的缺口

- `binary@0.3.0` — 仅声明、缺全文（MIT）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。
- `buffers@0.1.1` — 未找到授权声明或全文（无声明）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。
- `chainsaw@0.1.0` — 仅声明、缺全文（MIT/X11）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。
- `https@1.0.0` — 仅声明、缺全文（ISC）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。
- `saxes@5.0.1` — 仅声明、缺全文（ISC）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。
- `undici-types@5.26.5` — 仅声明、缺全文（MIT）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。

元数据声明不替代上游版权行或授权文本。`buffers` 不能因同一作者的其他模块使用 MIT 就推定为 MIT。即使包内只剩元数据（如 `https` 和嵌套的旧版 `undici-types`），是否确实不分发其实现仍需按最终工件判定。

## 特殊条款与修订

- `jszip` 的上游整份 MIT/GPL 双许可文本均保留；当前项目 NOTICE 已选择 MIT，不因此将整套产品描述为 GPL。其 `vendor/FileSaver.js` 另含 X11/MIT 及 Eli Grey 署名，并指向单独的 LICENSE.md；本表仅收录该头部，**未把 JSZip 自己的 MIT 文本冒充该文件的完整授权**。
- `pako` 声明 **MIT AND Zlib**，不是二选一；根 LICENSE 只含 MIT，本合集还收录 `lib/zlib/*.js` 内带署名、三项限制的 Zlib 头部。保留源代码里的原声明。
- `pdfjs-dist` 包级 Apache-2.0 并不覆盖所有资源。保留 `cmaps/LICENSE`（Adobe）、`standard_fonts/LICENSE_FOXIT`（PDFium）、`standard_fonts/LICENSE_LIBERATION`（SIL OFL 1.1，含保留字体名）、Mozilla 文件头。不能用一行“Apache-2.0”统括字库。
- `duck` 的 manifest 只写 BSD，但包内原文列出两条再分发条件；清单沿用上游原始声明。`big-integer` 声明 Unlicense、`tslib` 声明 0BSD，后者另有 `CopyrightNotice.txt`；均逐字保留。
- `pptxgenjs` 另含 Microsoft 声明及 OfficeGen/Ziv Barber 的署名与许可；`@pdf-lib/standard-fonts` 的 base64-arraybuffer 辅助代码有独立 MIT 署名，当前只有来源头、没有该嵌入版本的单独权利人全文。docx 的浏览器 buffer 头部亦保留。建议继续逐份核查预捆绑模块、字体与资产变体，勿只按 package.json 判断。
- cfb（Apache-2.0）及 zod（MIT）分别是 Office 和桌面的直接依赖。许可证标识不代表裁剪后的每个包目录都有完整条款；README-only 许可证和独立版权行也应保留。
- Office 裁剪会去掉顶层 `@types` 和部分构建目录；本次调整保留常规 README、许可文件。旧安装树不因脚本调整而恢复原文。若未来导入 canvas 可选依赖，必须另审对应平台二进制和原生随附材料。

## Electron 平台复核

本机 macOS 发行目录已核到 `dist/LICENSE` 及 `dist/LICENSES.chromium.html`；Chromium 清单为 9,170,910 字节，SHA-256 `c6080d60736384a4a8fdd23404d59ae2d939e5124d80df89f8fd4e450bb9bd6f`。本合集不复制整份 HTML。对每个实际分发平台和架构，应保留其**自身发行包**的 Chromium attribution 清单和 Electron LICENSE，并核验最终安装包。

## 锁定组件

| 范围 | 组件及锁定版本 | 原始声明 | 路径数 | 结论 |
|---|---|---|---:|---|
| 桌面生产 | `zod@4.6.7` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/autocomplete@6.20.4` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/commands@6.11.1` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-cpp@6.0.3` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-css@6.3.1` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-html@6.4.12` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-java@6.0.2` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-javascript@6.2.5` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-json@6.0.2` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-markdown@6.5.2` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-python@6.2.1` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-rust@6.0.2` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-sql@6.10.0` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-xml@6.1.0` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lang-yaml@6.1.3` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/language@6.13.1` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/legacy-modes@6.5.5` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/lint@6.9.8` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/merge@6.12.3` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/search@6.7.2` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/state@6.7.6` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/streamparser@6.0.0` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@codemirror/view@6.43.15` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/common@1.5.5` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/cpp@1.1.6` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/css@1.3.9` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/highlight@1.2.5` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/html@1.3.13` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/java@1.1.5` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/javascript@1.5.6` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/json@1.0.3` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/lr@1.4.12` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/markdown@1.8.1` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/python@1.1.19` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/rust@1.0.3` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/xml@1.0.6` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@lezer/yaml@1.0.4` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `@marijn/find-cluster-break@1.0.4` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `codemirror@6.0.2` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `crelt@1.0.7` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `style-mod@4.1.5` | MIT | 1 | 有包级条款原文 |
| 编辑器候选 | `w3c-keyname@2.2.8` | MIT | 1 | 有包级条款原文 |
| Electron | `electron@33.4.11` | MIT | 1 | 有包级条款原文 |
| Office | `@fast-csv/format@4.3.5` | MIT | 1 | 有包级条款原文 |
| Office | `@fast-csv/parse@4.3.6` | MIT | 1 | 有包级条款原文 |
| Office 可选 | `@napi-rs/canvas@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-android-arm64@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-darwin-arm64@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-darwin-x64@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-linux-arm-gnueabihf@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-linux-arm64-gnu@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-linux-arm64-musl@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-linux-riscv64-gnu@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-linux-x64-gnu@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-linux-x64-musl@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-win32-arm64-msvc@0.1.100` | MIT | 1 | 可选、未安装 |
| Office 可选 | `@napi-rs/canvas-win32-x64-msvc@0.1.100` | MIT | 1 | 可选、未安装 |
| Office | `@pdf-lib/standard-fonts@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `@pdf-lib/upng@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `@types/node@14.18.63` | MIT | 2 | 有包级条款原文 |
| Office | `@types/node@18.19.130` | MIT | 1 | 有包级条款原文 |
| Office | `@types/node@26.6.5` | MIT | 1 | 有包级条款原文 |
| Office | `@xmldom/xmldom@0.8.15` | MIT | 1 | 有包级条款原文 |
| Office | `adler-32@1.3.1` | Apache-2.0 | 1 | 有包级条款原文 |
| Office | `archiver@5.3.2` | MIT | 1 | 有包级条款原文 |
| Office | `archiver-utils@2.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `archiver-utils@3.0.4` | MIT | 1 | 有包级条款原文 |
| Office | `argparse@1.0.10` | MIT | 1 | 有包级条款原文 |
| Office | `array-buffer-byte-length@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `arraybuffer.prototype.slice@1.0.4` | MIT | 1 | 有包级条款原文 |
| Office | `async@3.2.6` | MIT | 1 | 有包级条款原文 |
| Office | `async-function@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `available-typed-arrays@1.0.7` | MIT | 1 | 有包级条款原文 |
| Office | `balanced-match@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `base64-js@1.5.1` | MIT | 1 | 有包级条款原文 |
| Office | `big-integer@1.6.52` | Unlicense | 1 | 有包级条款原文 |
| Office | `binary@0.3.0` | MIT | 1 | 仅声明、缺全文 |
| Office | `bl@4.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `bluebird@3.4.7` | MIT | 1 | 有包级条款原文 |
| Office | `brace-expansion@1.1.21` | MIT | 1 | 有包级条款原文 |
| Office | `brace-expansion@2.1.7` | MIT | 1 | 有包级条款原文 |
| Office | `buffer@5.7.1` | MIT | 1 | 有包级条款原文 |
| Office | `buffer-crc32@0.2.13` | MIT | 1 | 有包级条款原文 |
| Office | `buffer-indexof-polyfill@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `buffers@0.1.1` | — | 1 | 未找到授权声明或全文 |
| Office | `call-bind@1.0.9` | MIT | 1 | 有包级条款原文 |
| Office | `call-bind-apply-helpers@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `call-bound@1.0.4` | MIT | 1 | 有包级条款原文 |
| Office（直接） | `cfb@1.2.2` | Apache-2.0 | 1 | 有包级条款原文 |
| Office | `chainsaw@0.1.0` | MIT/X11 | 1 | 仅声明、缺全文 |
| Office | `compress-commons@4.1.2` | MIT | 1 | 有包级条款原文 |
| Office | `concat-map@0.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `core-util-is@1.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `crc-32@1.2.2` | Apache-2.0 | 1 | 有包级条款原文 |
| Office | `crc32-stream@4.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `data-view-buffer@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `data-view-byte-length@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `data-view-byte-offset@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `dayjs@1.11.23` | MIT | 1 | 有包级条款原文 |
| Office | `define-data-property@1.1.4` | MIT | 1 | 有包级条款原文 |
| Office | `define-properties@1.2.1` | MIT | 1 | 有包级条款原文 |
| Office | `dingbat-to-unicode@1.0.2` | BSD-2-Clause | 1 | 有包级条款原文 |
| Office（直接） | `docx@9.13.0` | MIT | 1 | 有包级条款原文 |
| Office | `duck@0.1.12` | BSD | 1 | 有包级条款原文 |
| Office | `dunder-proto@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `duplexer2@0.1.4` | BSD-3-Clause | 1 | 有包级条款原文 |
| Office | `end-of-stream@1.4.5` | MIT | 1 | 有包级条款原文 |
| Office | `es-abstract@1.24.2` | MIT | 1 | 有包级条款原文 |
| Office | `es-abstract-get@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `es-define-property@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `es-errors@1.3.0` | MIT | 1 | 有包级条款原文 |
| Office | `es-object-atoms@1.1.2` | MIT | 1 | 有包级条款原文 |
| Office | `es-set-tostringtag@2.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `es-to-primitive@1.3.4` | MIT | 1 | 有包级条款原文 |
| Office（直接） | `exceljs@4.4.0` | MIT | 1 | 有包级条款原文 |
| Office | `fast-csv@4.3.6` | MIT | 1 | 有包级条款原文 |
| Office | `for-each@0.3.5` | MIT | 1 | 有包级条款原文 |
| Office | `fs-constants@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `fs.realpath@1.0.0` | ISC | 1 | 有包级条款原文 |
| Office | `fstream@1.0.12` | ISC | 1 | 有包级条款原文 |
| Office | `function-bind@1.1.2` | MIT | 1 | 有包级条款原文 |
| Office | `function.prototype.name@1.2.0` | MIT | 1 | 有包级条款原文 |
| Office | `functions-have-names@1.2.3` | MIT | 1 | 有包级条款原文 |
| Office | `generator-function@2.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `get-intrinsic@1.3.0` | MIT | 1 | 有包级条款原文 |
| Office | `get-proto@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `get-symbol-description@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `glob@7.2.3` | ISC | 1 | 有包级条款原文 |
| Office | `globalthis@1.0.4` | MIT | 1 | 有包级条款原文 |
| Office | `gopd@1.2.0` | MIT | 1 | 有包级条款原文 |
| Office | `graceful-fs@4.2.11` | ISC | 1 | 有包级条款原文 |
| Office | `has-bigints@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `has-property-descriptors@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `has-proto@1.2.0` | MIT | 1 | 有包级条款原文 |
| Office | `has-symbols@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `has-tostringtag@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `hash.js@1.1.7` | MIT | 1 | 有包级条款原文 |
| Office | `hasown@2.0.4` | MIT | 1 | 有包级条款原文 |
| Office | `https@1.0.0` | ISC | 1 | 仅声明、缺全文 |
| Office | `ieee754@1.2.1` | BSD-3-Clause | 1 | 有包级条款原文 |
| Office | `image-size@1.2.1` | MIT | 1 | 有包级条款原文 |
| Office | `immediate@3.0.6` | MIT | 1 | 有包级条款原文 |
| Office | `inflight@1.0.6` | ISC | 1 | 有包级条款原文 |
| Office | `inherits@2.0.4` | ISC | 1 | 有包级条款原文 |
| Office | `internal-slot@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `is-array-buffer@3.0.5` | MIT | 1 | 有包级条款原文 |
| Office | `is-async-function@2.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-bigint@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `is-boolean-object@1.2.2` | MIT | 1 | 有包级条款原文 |
| Office | `is-callable@1.2.7` | MIT | 1 | 有包级条款原文 |
| Office | `is-data-view@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `is-date-object@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `is-document.all@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `is-finalizationregistry@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-generator-function@1.1.2` | MIT | 1 | 有包级条款原文 |
| Office | `is-map@2.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `is-negative-zero@2.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `is-number-object@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-regex@1.2.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-set@2.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `is-shared-array-buffer@1.0.4` | MIT | 1 | 有包级条款原文 |
| Office | `is-string@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-symbol@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-typed-array@1.1.15` | MIT | 1 | 有包级条款原文 |
| Office | `is-weakmap@2.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `is-weakref@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `is-weakset@2.0.4` | MIT | 1 | 有包级条款原文 |
| Office | `isarray@1.0.0` | MIT | 5 | 有包级条款原文 |
| Office | `isarray@2.0.5` | MIT | 1 | 有包级条款原文 |
| Office（直接） | `jszip@3.10.2` | (MIT OR GPL-3.0-or-later) | 1 | 有包级条款原文 |
| Office | `lazystream@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `lie@3.3.0` | MIT | 1 | 有包级条款原文 |
| Office | `listenercount@1.0.1` | ISC | 1 | 有包级条款原文 |
| Office | `lodash.defaults@4.2.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.difference@4.5.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.escaperegexp@4.1.2` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.flatten@4.4.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.groupby@4.6.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.isboolean@3.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.isequal@4.5.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.isfunction@3.0.9` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.isnil@4.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.isplainobject@4.0.6` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.isundefined@3.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.union@4.6.0` | MIT | 1 | 有包级条款原文 |
| Office | `lodash.uniq@4.5.0` | MIT | 1 | 有包级条款原文 |
| Office | `lop@0.4.2` | BSD-2-Clause | 1 | 有包级条款原文 |
| Office（直接） | `mammoth@1.13.0` | BSD-2-Clause | 1 | 有包级条款原文 |
| Office | `math-intrinsics@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `minimalistic-assert@1.0.1` | ISC | 1 | 有包级条款原文 |
| Office | `minimatch@3.1.5` | ISC | 1 | 有包级条款原文 |
| Office | `minimatch@5.1.9` | ISC | 1 | 有包级条款原文 |
| Office | `minimist@1.2.8` | MIT | 1 | 有包级条款原文 |
| Office | `mkdirp@0.5.6` | MIT | 1 | 有包级条款原文 |
| Office | `nanoid@6.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `normalize-path@3.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `object-inspect@1.13.4` | MIT | 1 | 有包级条款原文 |
| Office | `object-keys@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `object.assign@4.1.7` | MIT | 1 | 有包级条款原文 |
| Office | `once@1.4.0` | ISC | 1 | 有包级条款原文 |
| Office | `option@0.2.4` | BSD-2-Clause | 1 | 有包级条款原文 |
| Office | `own-keys@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `pako@1.0.11` | (MIT AND Zlib) | 1 | 有包级条款原文 |
| Office | `path-is-absolute@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office（直接） | `pdf-lib@1.17.1` | MIT | 1 | 有包级条款原文 |
| Office（直接） | `pdfjs-dist@4.10.38` | Apache-2.0 | 1 | 有包级条款原文 |
| Office | `possible-typed-array-names@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office（直接） | `pptxgenjs@3.12.0` | MIT | 1 | 有包级条款原文 |
| Office | `process-nextick-args@2.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `queue@6.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `readable-stream@2.3.8` | MIT | 5 | 有包级条款原文 |
| Office | `readable-stream@3.6.2` | MIT | 1 | 有包级条款原文 |
| Office | `readdir-glob@1.1.3` | Apache-2.0 | 1 | 有包级条款原文 |
| Office | `reflect.getprototypeof@1.0.10` | MIT | 1 | 有包级条款原文 |
| Office | `regexp.prototype.flags@1.5.4` | MIT | 1 | 有包级条款原文 |
| Office | `rimraf@2.7.1` | ISC | 1 | 有包级条款原文 |
| Office | `safe-array-concat@1.1.4` | MIT | 1 | 有包级条款原文 |
| Office | `safe-buffer@5.1.2` | MIT | 5 | 有包级条款原文 |
| Office | `safe-buffer@5.2.1` | MIT | 1 | 有包级条款原文 |
| Office | `safe-push-apply@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `safe-regex-test@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `saxes@5.0.1` | ISC | 1 | 仅声明、缺全文 |
| Office | `set-function-length@1.2.2` | MIT | 1 | 有包级条款原文 |
| Office | `set-function-name@2.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `set-proto@1.0.0` | MIT | 1 | 有包级条款原文 |
| Office | `setimmediate@1.0.5` | MIT | 1 | 有包级条款原文 |
| Office | `side-channel@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `side-channel-list@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `side-channel-map@1.0.1` | MIT | 1 | 有包级条款原文 |
| Office | `side-channel-weakmap@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `sprintf-js@1.0.3` | BSD-3-Clause | 1 | 有包级条款原文 |
| Office | `stop-iteration-iterator@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `string.prototype.trim@1.2.11` | MIT | 1 | 有包级条款原文 |
| Office | `string.prototype.trimend@1.0.10` | MIT | 1 | 有包级条款原文 |
| Office | `string.prototype.trimstart@1.0.8` | MIT | 1 | 有包级条款原文 |
| Office | `string_decoder@1.1.1` | MIT | 5 | 有包级条款原文 |
| Office | `string_decoder@1.3.0` | MIT | 1 | 有包级条款原文 |
| Office | `tar-stream@2.2.0` | MIT | 1 | 有包级条款原文 |
| Office | `tmp@0.2.7` | MIT | 1 | 有包级条款原文 |
| Office | `traverse@0.3.10` | MIT | 1 | 有包级条款原文 |
| Office | `tslib@1.14.1` | 0BSD | 1 | 有包级条款原文 |
| Office | `typed-array-buffer@1.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `typed-array-byte-length@1.0.3` | MIT | 1 | 有包级条款原文 |
| Office | `typed-array-byte-offset@1.0.5` | MIT | 1 | 有包级条款原文 |
| Office | `typed-array-length@1.0.8` | MIT | 1 | 有包级条款原文 |
| Office | `typedarray.prototype.slice@1.0.6` | MIT | 1 | 有包级条款原文 |
| Office | `unbox-primitive@1.1.0` | MIT | 1 | 有包级条款原文 |
| Office | `underscore@1.13.8` | MIT | 1 | 有包级条款原文 |
| Office | `undici-types@5.26.5` | MIT | 1 | 仅声明、缺全文 |
| Office | `undici-types@8.9.0` | MIT | 1 | 有包级条款原文 |
| Office | `unzipper@0.10.14` | MIT | 1 | 有包级条款原文 |
| Office | `util-deprecate@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `uuid@8.3.2` | MIT | 1 | 有包级条款原文 |
| Office | `which-boxed-primitive@1.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `which-builtin-type@1.2.1` | MIT | 1 | 有包级条款原文 |
| Office | `which-collection@1.0.2` | MIT | 1 | 有包级条款原文 |
| Office | `which-typed-array@1.1.24` | MIT | 1 | 有包级条款原文 |
| Office | `wrappy@1.0.2` | ISC | 1 | 有包级条款原文 |
| Office | `xmlbuilder@10.1.1` | MIT | 1 | 有包级条款原文 |
| Office | `xmlchars@2.2.0` | MIT | 1 | 有包级条款原文 |
| Office | `zip-stream@4.1.1` | MIT | 1 | 有包级条款原文 |

## 输入校验

| 文件 | SHA-256 |
|---|---|
| `package.json` | `56c9c45ba201de1ea8a008691a1bba2dcb208c929edf4badbb783d4190bd1dab` |
| `pnpm-lock.yaml` | `0796e85dd0712e8238c20c4fca74a57b258233e22ccc66cfb91b993a228f4d56` |
| `office-runtime/package.json` | `5dc1ca5949aac70742149bb34a34a4ad41fdd59c4265f845b328942eb632e97f` |
| `office-runtime/package-lock.json` | `c51f27acc63342ad4682c460203ec98f8fe0f78dbf2426173e856d515c18c933` |
| `office-runtime/prune.cjs` | `c7a1500e098cfbf8fea285fefab01d26bfcdf8535f79cc6a6b8427992aa3f13c` |
| `scripts/release/prepare-editor.cjs` | `5283bb1c5521fa05ba24b0bc31355f29967daca726816b627a48f047f28672d3` |
| `licenses/NOTICE.md` | `4c72866eb6a1c2d49eebbb5a3865d089d3a4effc569e636c4c0718a292313b88` |

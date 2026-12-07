# 已核对的分发许可原文

核对日期：2026-12-07。原文按字节保存；下方 SHA-256 对应输出文件，非父级压缩包。

| 本地文件 | 上游及版本 / 精确快照 | 许可证 | 对应项目文件 | 范围 | 下载地址 | SHA-256 |
| --- | --- | --- | --- | --- | --- | --- |
| `qrcode-generator-LICENSE.txt` | qrcode-generator 1.4.4 (js1.4.4) / `9bd2163ddc1628d1ec8ff22ea288a747275ef442` | MIT | `src/renderer/vendor/qrcode.js` | 源仓与含此文件的应用 | https://raw.githubusercontent.com/kazuhikoarase/qrcode-generator/9bd2163ddc1628d1ec8ff22ea288a747275ef442/LICENSE | `3a850fa5f08101db6f40676c2786e10bd2cd5fff7b12ffdf1e0c434d4e49d90c` |
| `pdfjs-openjpeg-wrapper-LICENSE.txt` | Mozilla pdf.js.openjpeg (OpenJPEG 2.5.3 update) / `154e3b397c5b4f22d4f93e3cd8bacde090d6e453` | BSD-2-Clause | `src/renderer/vendor/pdfjs/pdf.worker.mjs > external/openjpeg/openjpeg.js` | 源仓与含 PDF Worker 的应用 | https://raw.githubusercontent.com/mozilla/pdf.js.openjpeg/154e3b397c5b4f22d4f93e3cd8bacde090d6e453/LICENSE | `717fc62da03292dbb4dd0c8280bd4ce7bb8550dcf31d772bc93455fb50313425` |
| `openjpeg-LICENSE.txt` | OpenJPEG v2.5.3 / `210a8a5690d0da66f02d49420d7176a21ef409dc` | BSD-2-Clause | `src/renderer/vendor/pdfjs/pdf.worker.mjs > external/openjpeg/openjpeg.js > OpenJPEG` | 源仓与含 PDF Worker 的应用 | https://raw.githubusercontent.com/uclouvain/openjpeg/210a8a5690d0da66f02d49420d7176a21ef409dc/LICENSE | `a6af136f3e15038a666b61f376612a07d9a4e48cb7c01adbf3e33b3f14ab49b6` |
| `core-js-LICENSE.txt` | core-js 3.39.0 / `fe6d2d6910f460630dd016163d0d5c8e4c2eaa22` | MIT | `src/renderer/vendor/pdfjs/{pdf.mjs,pdf.worker.mjs} > core-js` | 源仓与含 PDF.js 的应用 | https://raw.githubusercontent.com/zloirock/core-js/fe6d2d6910f460630dd016163d0d5c8e4c2eaa22/LICENSE | `51aff0fa92ac49e01ce6ba0fed992b0a34f8afe15203dd5f38c43f9e88b0167b` |
| `huggingface-jinja-LICENSE.txt` | @huggingface/jinja 0.5.3 / `npm 0.5.3; tar package/LICENSE` | MIT | `src/renderer/vendor/voice-runtime/transformers.min.js > @huggingface/jinja/dist/index.js` | 构建产物；将许可随发布脚本纳入源仓可保证安装包带上 | https://registry.npmjs.org/@huggingface/jinja/-/jinja-0.5.3.tgz | `d6e7b19451c1b3d1d66353bb4b1274138953b3bfd9ae60c56e77b1f548796982` |
| `whisper-upstream-LICENSE.txt` | OpenAI original Whisper code and model weights / `86098128c0b4f24f0e2aa2994de830614b474227` | MIT | `src/renderer/vendor/voice-runtime/models/Xenova/whisper-tiny/{onnx/*,tokenizer assets}: original upstream model (not a relicense of the conversion)` | 含模型构建产物：保留原始模型 MIT 与转换卡的 Apache-2.0 两层记录 | https://raw.githubusercontent.com/openai/whisper/86098128c0b4f24f0e2aa2994de830614b474227/LICENSE | `b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d` |

## 版本与许可归属依据

- 二维码：npm `https://registry.npmjs.org/qrcode-generator/-/qrcode-generator-1.4.4.tgz` 内 `package/qrcode.js` 与项目原件逐字节相同；npm 归档无 LICENSE，而同版本 Git 标签有完整许可。
- PDF.js：本地两个文件内自报 `4.10.38` / `f9bea397f` 和 core-js `3.39.0`。Mozilla 对 OpenJPEG BSD 两层许可的说明： https://github.com/mozilla/pdf.js/blob/f9bea397f817100a186d0ced2aa3d4b85813b637/external/openjpeg/README.md ；该版所用 OpenJPEG 更新：https://github.com/mozilla/pdf.js/commit/19ea64c6d747bdb4aba6e3be751f193d5d312e0d 。
- 语音：构建脚本固定 Transformers.js 3.8.1，分发文件内有 `@huggingface/jinja/dist/index.js` 模块；上游锁文件 https://github.com/huggingface/transformers.js/blob/3.8.1/package-lock.json 给出的 jinja 0.5.3 压缩包 SHA-512（SRI）与本次 tar 完全一致。
- Whisper：两份 Hugging Face 卡 https://huggingface.co/Xenova/whisper-tiny 和 https://huggingface.co/openai/whisper-tiny 均标注 Apache-2.0；OpenAI 原始权重与代码的 MIT 说明见 https://github.com/openai/whisper/blob/86098128c0b4f24f0e2aa2994de830614b474227/README.md#license 。这不等于将转换产物全部改标 MIT。转换卡和 Apache-2.0 全文也应保留。
- 现有本地 PDF.js 主许可、Adobe CMap 许可、PDFium/Foxit 与 Liberation 字体许可均在 `src/renderer/vendor/pdfjs/`；保留而非用上述文件覆盖。其他二进制、依赖与商标仍需单独审核，本快照不表明现有安装包已包含这些新增文件。

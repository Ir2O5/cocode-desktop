---
name: office-govdoc
description: Typeset official Chinese government documents strictly following the GB/T 9704-2012 standard (《党政机关公文格式》): 红头文件, 发文字号, 主送机关, 3号仿宋正文, fixed page grid (22 lines/page, 28 characters/line), 成文日期, 发文机关署名, and distribution range. Use when the user mentions 公文, 红头文件, 党政公文, 请示, 函, 通知, or official government document formatting.
---

# Official Government Document Typesetter (GB/T 9704-2012 Standard) / 党政机关公文排版

Strictly implements the national standard **GB/T 9704-2012《党政机关公文格式》**, producing standardized `.docx` or `.pdf` documents fully compatible with WPS Office and Microsoft Word. Tailored for government agencies, public institutions (事业单位), university administrative offices, and state-owned enterprise secretariats.

## Core Layout & Typography Specifications (GB/T 9704-2012)

1. **Page Layout & Character Grid (版心与行列规范)**:
   - Paper Size: Standard A4 (210mm × 297mm);
   - Print Area Margins (版心尺寸): Top margin (天头) 37mm ± 1mm, Bottom margin (地脚) 35mm ± 1mm, Binding edge / Left (订口) 28mm ± 1mm, Cutting edge / Right (切口) 26mm ± 1mm;
   - **Fixed Grid**: 22 lines per page, 28 Chinese characters per line; standard letter spacing, fixed line pitch of 28.9 pt.
2. **Font & Size Hierarchy (字号与字体阶梯)**:
   - **Document Number (发文字号)**: Size 3 FangSong (三号仿宋体), centered or right-aligned (e.g., `×发〔2026〕12号`, year enclosed in hexagonal brackets `〔〕`);
   - **Document Title (公文标题)**: Size 2 XiaoBiaoSong (二号小标宋体), centered in 1 or more lines, breaking lines by complete semantic units;
   - **Primary Recipient (主送机关)**: Size 3 KaiTi (三号楷体_GB2312), flush left, followed by a full-width colon `:`;
   - **Body Text (公文正文)**: Size 3 FangSong (三号仿宋_GB2312), first line indent of 2 characters for each paragraph;
   - **Structural Numbering Hierarchy (层次序数)**:
     - Level 1: "一、" (Size 3 HeiTi / 三号黑体);
     - Level 2: "（一）" (Size 3 KaiTi / 三号楷体_GB2312);
     - Level 3: "1." (Size 3 FangSong Bold / 三号仿宋加粗);
     - Level 4: "（1）" (Size 3 FangSong / 三号仿宋体).
3. **Red Header & Divider Line (红头与红色分隔线)**:
   - Centered red agency banner; red horizontal dividing line placed 1 character space above the first line of body text.
4. **Official Date & Issuing Authority Signature (成文日期与发文机关署名)**:
   - Official Date (成文日期): Written in complete Arabic numerals for year, month, and day (e.g. `2026年10月21日`), indented 4 characters from the right margin;
   - Issuing Authority Signature (发文机关署名): Centered above the official date; the official seal (印章) is stamped centrally over the date adhering strictly to the official rule: "上不压正文，下要骑年盖月" (do not overlap body text above, span across the year and month below).

## Quick Generation Commands

```bash
# Generate standardized document typeset in SimSun / FangSong
office word from-md 公文初稿.md 公文_标准排版.docx --font song

# Convert to high-quality official PDF ready for distribution and printing
office word to-pdf 公文_标准排版.docx 公文_正式下发版.pdf
```

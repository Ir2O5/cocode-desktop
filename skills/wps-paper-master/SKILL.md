---
name: wps-paper-master
description: Academic paper and graduation thesis formatting (compatible with WPS / Word): academic three-line tables (三线表), GB/T 7714 citation bibliography validation, Chinese & English abstracts, odd/even headers and footers, formula/figure lists. Use when the user mentions 毕业论文, 论文排版, 三线表, 参考文献标注, 开题报告, 答辩终稿, or thesis formatting.
---

# Academic Thesis & Paper Formatting Master (WPS / Word Compatible) / 论文与学术排版大师

Engineered for undergraduate, master's, and doctoral students as well as researchers. Strictly adheres to Chinese nationwide university thesis standards (《学位论文编写规则》) and academic journal conventions. Generated via bundled `office` and `office-node` commands, fully compatible with both WPS Office and Microsoft Word.

## Core Formatting Standards & Specifications

1. **Academic Three-Line Table Specification (学术三线表规范)**:
   - Grid tables with full vertical lines are strictly prohibited in university blind reviews (盲审) and oral defenses (答辩);
   - Top line (顶线): 1.5 pt (thick line); Bottom line (底线): 1.5 pt (thick line); Column header line (栏目线): 0.75 pt (thin line);
   - Zero vertical lines inside the table. If necessary for clarity, thin horizontal divider lines may be added, but three-line clarity must be preserved.
2. **Citation Standards (GB/T 7714-2015 顺序编码制)**:
   - **Numeric Order System (顺序编码制)**: Citations in the body text must appear as bracketed superscripts in order of appearance (e.g. `...机器学习方法[1]...`);
   - Every citation in the text MUST correspond 1:1 with the final bibliography list (参考文献), matching number, author, article title, journal/publisher, year, volume/issue, and page numbers with zero missing or extra entries;
   - Standard reference format examples:
     - Journal: `[1] 崔文瑞, 李明. 基于大语言模型的智能办公自动化研究[J]. 计算机学报, 2026, 49(5): 102-110.`
     - Monograph: `[2] 陆汝钤. 人工智能[M]. 北京: 科学出版社, 2020: 45-48.`
     - Dissertation: `[3] 张华. 基于深度学习的代码生成技术[D]. 北京: 清华大学, 2025.`
3. **Bilingual Figure & Table Captions (图表双语标题与编号)**:
   - Table captions are placed **above** the table, centered (e.g.: `表 2.1 数据集统计与分布 / Table 2.1 Dataset statistics`);
   - Figure captions are placed **below** the figure, centered (e.g.: `图 3.4 模型架构示意图 / Figure 3.4 Architecture diagram`).
4. **Pagination & Header/Footer Structure (分节与页码体系)**:
   - Cover page and Originality Statement (独创性声明): Unnumbered;
   - Chinese & English Abstracts (中英文摘要), Table of Contents (目录): Roman numerals (`I, II, III...`);
   - Main Body (from Chapter 1 onward) through References and Appendix: Arabic numerals starting afresh from `1`;
   - Odd/Even Page Headers (奇偶页眉): Odd pages display the current chapter title (e.g. "第一章 绪论"), even pages display the general thesis title.

## Standard Workflow

1. **Clarify Guidelines**: Confirm degree level (undergraduate, master's, doctoral) and university/journal guidelines. Default to standard national standard GB/T 7714.
2. **Text Cleaning & Audit**: Read the user's draft or Markdown, audit citation-to-reference matching, and convert standard tables to three-line format.
3. **Compile & Generate**:
   - Primary: `office word from-md input.md output.docx --font song` (exports in standard SimSun typography);
   - Complex layouts: utilize `office-node` with the `docx` library to construct sectioned documents with custom three-line table borders and odd/even headers.

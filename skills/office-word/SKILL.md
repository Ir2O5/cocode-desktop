---
name: office-word
description: Read and write Word documents (.docx and Word 97–2003 .doc): course papers, lab reports, reading notes, notices, work summaries, resumes, with heading hierarchy, tables, lists, page numbers, and PDF export. Use when the user mentions Word, doc, docx, 文档, 报告, 论文排版, or document writing.
---

# Word Documents (.docx / .doc)

Accomplish tasks using the app's bundled `office` commands. Zero external installation of Microsoft Office, Python, or additional runtimes is required.

## Reading Existing Documents

```bash
office word text document.docx              # Print plain text to console
office word text document.doc               # Same command for Word 97–2003 binary .doc files
office read document.docm                   # Also reads macro-enabled documents without running macros
office word text document.docx --out text.txt # For long documents, export to text first for chunked reading
```

Try the original `.doc` first; do not ask for a conversion just because of its extension. The modern Word reader preserves table columns (tab-separated), common native equations, headers, footers and referenced notes. It does not recover images or reproduce exact placement of floating objects or pages; inspect the original when those matter.

## Authoring New Documents (Recommended Workflow)

1. Clarify core requirements first: title, target word count, formatting specifications (e.g. university template, fonts and sizes), intended use and deadline. When requirements are clear, proceed directly without redundant questions.
2. Author content in structured Markdown adhering to these structural rules:
   - First `# Title` serves as the main document title (centered)
   - `##` and `###` serve as Level 1 and Level 2 section headings
   - Regular paragraphs automatically indent by 2 characters
   - Supports tables, ordered/unordered lists (nested), `**bold**`, `> blockquotes`, code blocks
   - Single line `<!-- pagebreak -->` indicates a manual page break
3. Compile to Word:
   ```bash
   office word from-md report.md report.docx               # Body in SimSun (宋体), headings in SimHei (黑体) - ideal for papers/reports
   office word from-md report.md report.docx --font hei    # All text in Microsoft YaHei (微软雅黑) - ideal for notices/resumes
   ```
   Generated documents automatically include page numbers, standard A4 margins, and 1.5x line spacing.
4. When PDF is requested: `office word to-pdf report.docx report.pdf`.
5. Inform the user of the output path and summarize structure (sections, approximate word count). Rough Chinese character count can be verified with: `office word text report.docx | wc -m`.

## Quality Standards

- Factual accuracy: cited data, references, and quotes must be authentic; flag unverified items for user review, and NEVER fabricate academic citations.
- Student coursework: prioritize concept clarification and structured reasoning, adapting to the user's requested tone and academic level.
- Target length: keep final word count within ±10% of requested length.

## Modifying Existing Documents

The `docx` generation engine creates fresh documents and does not preserve existing complex styling. Recommended practices:

- For small text replacements (typos, names, dates), replace text in `word/document.xml` directly via script to keep original formatting 100% intact:
  ```js
  // replace.cjs —— Run: office-node replace.cjs
  const fs = require('fs');
  const JSZip = require('jszip');
  (async () => {
    const zip = await JSZip.loadAsync(fs.readFileSync('original.docx'));
    let xml = await zip.file('word/document.xml').async('string');
    xml = xml.split('OLD_TEXT').join('NEW_TEXT');
    zip.file('word/document.xml', xml);
    fs.writeFileSync('original_modified.docx', await zip.generateAsync({ type: 'nodebuffer' }));
  })();
  ```
  Check with `rg` beforehand to ensure the target text is contiguous within a single XML run.
- For major rewrites: extract text, rewrite into structured Markdown per user instructions, generate a new `.docx`, and notify the user that original custom styles are refreshed.

## Advanced Styling

For complex layouts (custom headers/footers, multi-column layouts, tables of contents, image positioning), write an `office-node` script and `require('docx')` (docx library v9 API).

## Rules

- Never overwrite original files; save results with suffixes like `_modified`.
- The Markdown draft serves as an intermediate file; preserve it in the same directory for convenient follow-up adjustments.

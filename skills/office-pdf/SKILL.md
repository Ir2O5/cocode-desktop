---
name: office-pdf
description: Process PDF documents: text extraction, paper/document summarization, merge, split, page extraction, rotation, images to PDF, Markdown/Word to PDF, form filling. Use when the user mentions PDF, 论文, 扫描件, 讲义, 电子书, or PDF operations.
---

# PDF Processing

Accomplish routine operations using the app's bundled `office` commands with zero setup. When encountering specialized tasks beyond native capabilities (such as OCR for scanned documents), install appropriate tools. All paths are relative to the current working directory.

## Reading & Summarization

1. Inspect metadata: `office pdf info document.pdf`
2. Extract text: `office read document.pdf` (equivalent to `office pdf text document.pdf`; append `--pages 1-5` to extract specific pages)
3. For long documents (exceeding ~20 pages), write text to a file first and read in sections instead of dumping the entire document to the console:
   ```bash
   office pdf text document.pdf --out document_text.txt
   ```
   Then inspect specific sections with `rg -n "keyword" document_text.txt` or line ranges.
4. When summarizing, cite page numbers explicitly (the output includes `--- 第 N 页 ---` markers) to allow user verification. Quote source text accurately without hallucination.
5. **Windows:** `office pdf text` automatically OCRs selected pages without usable text. A readable heading does not mean the page's handwritten or drawn content was extracted. For a mixed page, use `office pdf text document.pdf --ocr --pages 2,4` to supplement its existing text layer with a separate whole-page OCR result. Use `--no-ocr` for text-layer-only extraction or `--lang zh-Hans` for an installed Windows OCR language.
6. **Verify exact formulas, handwriting, diagrams and unclear OCR against the page image before answering.** Use `office pdf images document.pdf page_images --pages 2,4`, then inspect the PNGs with the channel's image tool (e.g. `view_image` in Codex or `read` in Claude). If page-scale detail is insufficient, inspect a crop instead. Do not guess unreadable symbols or ask the user to retype before trying the original page.
7. Page export is built in on Windows and macOS; on Linux it requires `pdftoppm`. If a necessary renderer or image tool is unavailable, report the specific limitation. Use `ocr` on exported images as supporting text, not proof of exact math.

## Editing & Conversion

| Task | Command |
|---|---|
| Merge multiple PDFs | `office pdf merge merged.pdf a.pdf b.pdf c.pdf` |
| Extract specific pages | `office pdf pages source.pdf 1-3,5 output.pdf` |
| Split each page into separate files | `office pdf split source.pdf output_dir/` |
| Rotate pages | `office pdf rotate source.pdf 90 output.pdf --pages 2,4` |
| Combine images into PDF | `office pdf from-images output.pdf img1.jpg img2.png` (in given order) |
| Typeset Markdown to PDF | `office md to-pdf document.md document.pdf` |
| Convert Word to PDF | `office word to-pdf document.docx document.pdf` |

When authoring a new PDF document from scratch (reports, handouts, resumes): write the content in structured Markdown (`#` title, `##` sections, tables, lists), then compile with `office md to-pdf`. Chinese typography is rendered via the built-in browser engine.

## Advanced: Scripting with Node.js

For PDF form filling, watermarking, and metadata editing, run scripts with `office-node` and require `pdf-lib`:

```js
// fill-form.cjs —— Run: office-node fill-form.cjs
const fs = require('fs');
const { PDFDocument } = require('pdf-lib');
(async () => {
  const doc = await PDFDocument.load(fs.readFileSync('form.pdf'));
  const form = doc.getForm();
  console.log(form.getFields().map((f) => f.getName())); // Inspect field names
  // form.getTextField('姓名').setText('张三');
  fs.writeFileSync('form_filled.pdf', await doc.save());
})();
```

Note: Built-in fonts in `pdf-lib` do not include Chinese glyphs. To output Chinese text into PDF, author in Markdown/HTML and render via `office md to-pdf`.

## Rules

- Never overwrite original files; save outputs with distinct suffixes (e.g. `_merged`, `_pages1-3`).
- Always report the output file path and page count to the user upon completion.

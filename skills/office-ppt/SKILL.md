---
name: office-ppt
description: Read PowerPoint presentations (.pptx and PowerPoint 97–2003 .ppt) and generate .pptx files. Use when the user mentions PPT, 幻灯片, 演示文稿, 答辩, 汇报, or courseware.
---

# PowerPoint Presentations (PPT 演示文稿)

Accomplish tasks using the app's bundled `office` and `office-node` commands. Zero external installation of Microsoft PowerPoint, Python, or additional runtimes is required.

## Read Existing Presentations

```bash
office ppt text courseware.pptx    # Outputs text slide-by-slide, including speaker notes
office ppt text courseware.ppt     # Same command for PowerPoint 97–2003 binary files
office read courseware.pptm --pages 2-4  # Same reader, selecting slides in presentation order
```

Try the original `.ppt` first; do not ask for a conversion just because of its extension. For `.pptx`, the command also extracts common native equations (e.g. fractions, scripts, roots and sums) in LaTeX-style notation and flags unsupported structures or slides with images or embedded objects. It does not transcribe equations stored as pictures or OLE objects, old `.ppt` embedded equations, or every chart label. When such content matters, inspect the original slides visually before giving an exact transcription. A missing equation in the text output does not mean the slide has none.

## Create New Presentations (Recommended Workflow)

1. Confirm topic, target audience (teachers, classmates, executives), and slide count or duration. If slide count is unspecified, estimate 1 slide per minute of speaking time, typically 8–15 slides.
2. Author outline in Markdown following these rules:
   - `# Title` followed by paragraph text → Cover slide (Title + Subtitle, e.g. "Presenter: Zhang San · October 2026")
   - Each `## Slide Title` → New slide
   - Slide body: bulleted lists (supports nesting), 3–6 items per slide, max 20 Chinese characters or 12 words per bullet
   - `> 备注：……` → Speaker notes for this slide (visible in presenter view, hidden on slide canvas)
   - Tables are converted into native PowerPoint tables
3. Generate PPT:
   ```bash
   office ppt from-md outline.md presentation.pptx --theme light   # Themes: light, blue, dark
   ```
4. Verify slide contents with `office ppt text presentation.pptx`, then report the output file path, slide count, and an overview of the slide structure to the user.

Content standards: One core idea per slide; conclusion first; cite data sources; conclude with a summary or thank-you slide. Always provide speaker notes to assist the user's oral presentation.

## Advanced: Charts, Images, and Custom Layouts

Run scripts via `office-node` requiring `pptxgenjs`:

```js
// chart.cjs —— Run: office-node chart.cjs
const PptxGenJS = require('pptxgenjs');
const pptx = new PptxGenJS();
pptx.layout = 'LAYOUT_WIDE';
const slide = pptx.addSlide();
slide.addText('各班平均分', { x: 0.6, y: 0.4, w: 12, h: 0.8, fontSize: 28, bold: true, fontFace: 'Microsoft YaHei' });
slide.addChart(pptx.ChartType.bar, [{ name: '平均分', labels: ['一班', '二班', '三班'], values: [86.5, 82.1, 88.9] }], {
  x: 0.8, y: 1.4, w: 11.5, h: 5.5, showValue: true, chartColors: ['2563EB'], catAxisLabelFontFace: 'Microsoft YaHei'
});
slide.addImage({ path: 'logo.png', x: 11.6, y: 0.3, w: 1.2, h: 0.6 }); // Insert image when file exists
pptx.writeFile({ fileName: 'chart.pptx' }).then(() => console.log('done'));
```

Supported chart types: `bar`, `line`, `pie`, `doughnut`, `area`, `scatter`. Generated charts remain natively editable in PowerPoint and WPS Office.

## Rules

- Never overwrite original files; save updates as new files.
- Standardize on `Microsoft YaHei` (微软雅黑) font (bundled by default across Windows and WPS Office) to guarantee flawless cross-platform rendering on classroom and corporate presentation computers.

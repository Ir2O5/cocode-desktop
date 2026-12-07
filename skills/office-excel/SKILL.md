---
name: office-excel
description: Process Excel spreadsheets (.xlsx / .xls / .csv): inspect content, statistical analysis (grades, bills, surveys, sales data), data cleaning, pivot summaries, formatted workbook generation, formulas. Use when the user mentions Excel, 表格, xlsx, xls, csv, 统计, 汇总, or data analysis.
---

# Excel Spreadsheets

Accomplish tasks using the app's bundled `office` and `office-node` commands. Zero external installation of Microsoft Excel, Python, or additional runtimes is required.

## Inspect Data First

```bash
office excel info "数据.xlsx"                     # Inspect sheet names and row/column counts (.xlsx / .xls / .csv)
office excel preview "数据.xls" --rows 20         # Preview legacy Excel 97–2003 .xls directly
office excel preview "数据.xlsx" --sheet "2月"      # Specify sheet by name or 1-based index
office read "数据.xlsm" --sheet "明细" --start 50 --rows 20 --cols 10 # Page through the original
```

The same reader accepts `.xls`, `.xlsx`, `.xlsm`, `.csv`, and `.tsv`. CSV and TSV previews preserve text identifiers and leading zeros. Preview uses saved formula results, flags missing results without recalculating, and indicates when rows or columns are omitted. Use `--start-col` for wide sheets and `office-node` for typed, full-workbook analysis.

Try the original `.xls` directly with `office excel info` / `preview` / `to-csv`; do not ask the user to convert it first. Before performing analysis or calculations, provide the user with a concise briefing of the discovered structure (column headers, row counts, and noticeable anomalies like missing values, duplicates, or format inconsistencies).

Use only the inspections needed for the task; `info` and `preview` are options, not mandatory separate rounds. Batch independent inspections. For routine cleanup, inspect once, then process and reopen the new workbook in one foreground `office-node` script. A briefing is a progress update, not a request to pause for approval unless a risky or ambiguous change actually requires it.

## Recovery

- `office-node` runs CoCode's bundled runtime. Missing system `node` or Python is not a blocker, and neither needs to be installed.
- Empty stdout is not a timeout. Check completion status, exit code, stderr and the expected file. Do not start a second copy while the first is still running.
- If needed, use one grouped diagnostic: locate `office`/`office-node`, run `office help`, and run `office-node -e "console.log(typeof require('exceljs').Workbook)"`. On Windows use `Get-Command`; capture each `.cmd` exit code with `$LASTEXITCODE` immediately. Do not dump the environment or bypass a permission denial.
- If the runtime and library work, use an `exceljs` script for operations the CLI cannot express. If they fail, report the actual error and use only a fallback justified by that evidence. Do not search every runtime or rewrite ZIP/XML merely because a command printed nothing.

## Analysis & Calculation

Execute scripts with `office-node`, directly requiring `exceljs`. Standard data reading pattern:

```js
// analyze.cjs —— Run: office-node analyze.cjs
const ExcelJS = require('exceljs');
const val = (v) => (v && typeof v === 'object' ? (v.result ?? v.text ?? v.richText?.map((t) => t.text).join('') ?? '') : v ?? '');
(async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile('数据.xlsx');
  const ws = wb.worksheets[0];
  const header = ws.getRow(1).values.slice(1).map(val);
  const rows = [];
  ws.eachRow((row, i) => {
    if (i === 1) return;
    rows.push(Object.fromEntries(header.map((h, c) => [h, val(row.getCell(c + 1).value)])));
  });
  // Example: Calculate class average scores
  const groups = {};
  for (const r of rows) (groups[r['班级']] ??= []).push(Number(r['分数']) || 0);
  for (const [k, list] of Object.entries(groups)) {
    console.log(k, (list.reduce((a, b) => a + b, 0) / list.length).toFixed(1));
  }
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
```

- Always print calculation results to standard output for user review before writing them to files.
- All numbers MUST be computed from real data; never estimate or fabricate statistics.
- Reading CSV files: `await wb.csv.readFile('数据.csv')`.

## Verify Before Delivery

- Save to a new path, await the write, then reopen it with `exceljs`. Check the requested edits and reconcile record counts, including records moved to another sheet. File existence alone does not prove correctness.
- Preserve formulas, cell types, styles and unrelated sheets when the task requires them; do not round-trip through CSV for format-preserving cleanup. Do not split incomplete records, remove filters or change unrelated data unless requested or agreed.
- Print a concise verification summary. Retain the original unchanged and report any preservation limit instead of claiming complete fidelity without checking it.

## Generating Formatted Spreadsheets

- For simple tables: write CSV (UTF-8), then generate a styled Excel workbook in one command (bold colored headers, frozen top row, filter buttons, auto column widths):
  ```bash
  office excel from-csv 结果.csv 结果.xlsx --sheet 汇总
  ```
- For multi-sheet workbooks, formulas, number formats, or conditional formatting, write an `exceljs` script:
  ```js
  const ws = wb.addWorksheet('汇总', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [{ header: '姓名', key: 'name', width: 12 }, { header: '总分', key: 'total', width: 10 }];
  ws.addRow({ name: '张三', total: { formula: 'SUM(Sheet1!B2:D2)' } });
  ws.getRow(1).font = { bold: true };
  ws.getColumn('total').numFmt = '0.0';
  await wb.xlsx.writeFile('汇总.xlsx');
  ```
- Exporting CSV: `office excel to-csv 数据.xlsx 数据.csv` (includes UTF-8 BOM so Chinese text renders cleanly without garbled characters in Windows Excel).

## Charts

`exceljs` cannot render native Excel charts. When the user requests charts:

- Preferred: Use `pptxgenjs` to generate a PPT deck with native editable charts (see `office-ppt` skill examples); charts remain fully editable in PowerPoint and WPS Office;
- Alternatively: Keep the cleaned and aggregated data in Excel, and guide the user to select the data range and click "Insert → Chart" in Excel/WPS.

## Safety Rules

- Never overwrite original files; save results as a new file (e.g. `成绩_统计结果.xlsx`).
- Before performing destructive data cleaning (deduplication, deleting rows, format transformations), explain exactly what changes will occur and the count of affected rows.
- Upon completion, announce the output file path and key summary insights (e.g. average, min/max, outliers).

---
name: wps-jsa-macro
description: Write and debug WPS JSA (JavaScript API for Office) macro automation scripts: batch splitting workbooks, consolidating multi-sheet data, conditional formatting & auto-highlighting, data cleaning, generating charts, and exporting PDF. Use when the user mentions WPS 宏, JSA, WPS JavaScript, WPS 表格自动化, 宏脚本, or batch splitting spreadsheets.
---

# WPS JSA Macro & Automation Assistant (WPS JSA 宏与自动化)

WPS Office fully promotes **JSA (JavaScript API for Office)** across Personal, Professional, and Educational editions, completely replacing outdated Microsoft VBA. Produce clean, modern JavaScript macro code ready for immediate execution in WPS.

## Common Scenarios & High-Frequency Use Cases

1. **Batch Splitting Workbooks & Worksheets (工作簿与工作表批量拆分)**:
   - Split a master table containing tens of thousands of records by columns such as "Department", "Branch", or "Class" into independent `.xlsx` files.
2. **Consolidating Multiple Workbooks & Folders (多工作簿汇总合并)**:
   - Traverse all `.xlsx` / `.et` files in a designated folder, extract data rows, and append them into a master sheet while automatically skipping duplicate headers.
3. **Data Cleaning & Anomaly Highlighting (数据清洗与标色)**:
   - Strip invisible whitespace, format dates to `YYYY-MM-DD`, mask mobile phone numbers;
   - Automatically highlight cells violating thresholds (e.g. failing grades, over-budget expenses) and append review comments.
4. **Automated Visualization & PDF Export (一键图表与导出交付)**:
   - Calculate summary KPIs, insert bar/line charts, and invoke `ExportAsFixedFormat` to batch export watermarked PDF reports.

## Execution Guide for Users (向用户说明的操作指引)

When delivering JSA macro code, always provide clear execution instructions:

1. **Open Macro Editor**:
   In WPS Spreadsheets (WPS 表格), click the top ribbon tab 「**开发工具**」›「**WPS 宏编辑器**」 (or press `Alt + F11`);
2. **Paste Script Code**:
   In the left Project Explorer (工程资源管理器), double-click the current module (e.g. `Module1`), and paste the generated JavaScript code into the editor pane;
3. **Run Safely**:
   - Advise the user to **save a backup copy of the workbook first** (macro mutations in WPS cannot be undone with Ctrl+Z);
   - Click the green triangle 「**运行**」 button on the toolbar (or press `F5`) to execute.

## Production JSA Code Templates

### Template A: Batch Split Master Table by Column

```javascript
function 拆分总表() {
    let app = Application;
    app.ScreenUpdating = false; // Disable screen updating for accelerated execution
    let srcSheet = ActiveSheet;
    let lastRow = srcSheet.Cells.SpecialCells(xlCellTypeLastCell).Row;
    let splitCol = 2; // Column index to split by (e.g. Column B: Department / Class)
    
    let dict = {};
    for (let i = 2; i <= lastRow; i++) {
        let key = srcSheet.Cells(i, splitCol).Text.trim();
        if (!key) continue;
        if (!dict[key]) dict[key] = [];
        dict[key].push(i);
    }
    
    let savePath = ActiveWorkbook.Path + "\\";
    for (let name in dict) {
        let newWb = Workbooks.Add();
        let targetSheet = newWb.Sheets(1);
        srcSheet.Rows(1).Copy(targetSheet.Rows(1)); // Copy header
        
        let rows = dict[name];
        for (let idx = 0; idx < rows.length; idx++) {
            srcSheet.Rows(rows[idx]).Copy(targetSheet.Rows(idx + 2));
        }
        newWb.SaveAs(savePath + name + ".xlsx");
        newWb.Close(false);
    }
    app.ScreenUpdating = true;
    MsgBox("Successfully split into " + Object.keys(dict).length + " workbooks!", 0, "Completed");
}
```

### Template B: Highlight Duplicate Names and Summarize

```javascript
function 高亮重复姓名() {
    let sheet = ActiveSheet;
    let lastRow = sheet.UsedRange.Rows.Count;
    let col = 1; // Inspect column 1 (Names)
    let counts = {};
    
    for (let r = 2; r <= lastRow; r++) {
        let val = sheet.Cells(r, col).Text.trim();
        counts[val] = (counts[val] || 0) + 1;
    }
    
    for (let r = 2; r <= lastRow; r++) {
        let val = sheet.Cells(r, col).Text.trim();
        if (counts[val] > 1) {
            sheet.Cells(r, col).Interior.Color = 0xC6EFCE; // Soft highlight color
        }
    }
    MsgBox("Duplicate values highlighted successfully!", 0, "Notice");
}
```

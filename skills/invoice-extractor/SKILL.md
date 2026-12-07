---
name: invoice-extractor
description: Batch extract Chinese VAT electronic invoices (增值税电子发票 in PDF/OFD): extract invoice number, billing date, buyer/seller name and tax ID, goods/services name, amount, tax, total amount (价税合计), deduplicate, and generate standard reimbursement spreadsheets (.xlsx). Use when the user mentions 发票, 报销, 发票查重, 开票信息, 整理发票, or converting invoices to Excel.
---

# Chinese VAT Invoices & Expense Reimbursement Organizer (增值税发票与费用报销整理)

Specifically engineered for business travel expense claims, procurement reconciliation, accounting bookkeeping, and reimbursement auditing. Built directly on the app's bundled `office pdf text` and pure JavaScript text parsing. **Runs 100% locally and offline without requiring commercial OCR APIs**, fully safeguarding corporate and personal financial privacy.

## Core Extraction Schema & Domestic Terminology

1. **Invoice Identification**:
   - Invoice Type: 增值税专用发票 (VAT Special Invoice), 增值税普通发票 (VAT Regular Invoice), 增值税电子普通发票, 电子发票（普通/专用）, or 数电票 (Digital Electronic Invoice);
   - Invoice Code (发票代码, 10 or 12 digits) and Invoice Number (发票号码, 8-digit traditional or 20-digit 数电票 number);
   - Billing Date (开票日期, normalized to `YYYY-MM-DD`).
2. **Transaction Parties**:
   - Buyer: 购买方名称 and 纳税人识别号 / 统一社会信用代码 (Taxpayer ID / Social Credit Code);
   - Seller: 销售方名称 and 统一社会信用代码.
3. **Line Items & Financial Calculation**:
   - Goods / Taxable Services: 货物或应税劳务、服务名称 (e.g., "*餐饮服务*餐饮费", "*信息技术服务*云服务费");
   - Amount: 金额 (excluding tax), Tax Rate (税率, e.g., 6%, 9%, 13%, 免税), and Tax Amount (税额);
   - **Total Amount Including Tax**: 价税合计 (both numeric amount and Chinese uppercase characters 中文大写金额).
4. **Deduplication & Validation**:
   - Automatically deduplicate invoices using the tuple `(发票号码, 价税合计)` to identify duplicate downloads or repeated expense submissions, flagging anomalies with high-visibility warnings.

## Standard Operating Workflow

1. **Identify Target Folder**:
   Confirm the folder where invoice PDFs are stored. List all discovered PDF files first (e.g., "Discovered 15 invoice files").
2. **Extract Textual Data**:
   Extract text per invoice:
   ```bash
   office pdf text "发票A.pdf" --out "temp_invoice.txt"
   ```
   Parse the required fields using regular expressions and anchor keywords.
3. **Compile & Generate Reimbursement Spreadsheet**:
   Use bundled `exceljs` via `office-node` to generate a polished 《发票报销明细汇总表_日期.xlsx》:
   - Header columns: 序号, 发票号码, 开票日期, 服务项目, 销售方, 购买方, 金额(不含税), 税额, 价税合计, 文件原名, 备注;
   - Append bottom summary row with native `SUM()` formulas calculating the total reimbursement amount.
4. **Data Safety**:
   Only read and extract text needed for expense claims. Never overwrite or alter the original invoice PDF files.

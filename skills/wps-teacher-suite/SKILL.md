---
name: wps-teacher-suite
description: Teacher courseware and exam management assistant (compatible with WPS / Word): standardized exam paper formatting (double-column layout, binding seal line 装订密封线, candidate info area, score summary table, reference answers), bulk honor certificates and admission tickets (mail merge), class grade analysis (score distribution & GPA). Use when the user mentions 试卷, 教案, 出卷子, 做试卷, 荣誉证书批量制作, 准考证打印, 班级成绩分析, or teacher exam prep.
---

# Teacher Exam & Courseware Suite (WPS / Word Compatible) / 教师考务助手

Custom-built for primary, secondary, and higher-education teachers, headteachers, and academic administrators. Solves complex exam paper layout formatting, bulk certificate issuance, and student score statistical analysis with bundled tools and zero external hurdles.

## Core Capabilities & Standards

### 1. Standardized Exam Paper Formatting (标准试卷排版)
- **Exam Header Area (试卷头部)**:
  - School name, academic year & semester, course name, exam type (open-book/closed-book), duration (e.g. 120 minutes);
  - **Score Summary Table (总分与得分汇总表)**: Centered table at the top of the exam paper containing question numbers (一、二、三...), max points, reviewer signature row (评卷人), and student score row (得分).
- **Left Binding Seal Line (左侧装订密封线)**:
  - Dashed binding line with the strict caution: 「装订线内不要答题」 (Do not write inside the binding line);
  - Candidate information fill-in fields: 姓名 (Name), 学号/考号 (Student/Candidate ID), 学院/班级 (College/Class), 专业 (Major).
- **Page Layout**:
  - Supports A4 single-column or A3/A4 double-column layout (双栏拼版), with automated footer page numbering: 「第 X 页 共 Y 页」.
- **Question Formatting**:
  - Each major section includes a score badge (e.g. "得分 / 阅卷人");
  - Multiple-choice options formatted with aligned widths (4 options on 1 line, 2 lines, or 4 stacked rows);
  - Fill-in-the-blank questions with aligned underline blanks;
  - Appendices or separate files generating 《参考答案与评分细则》 (Reference Answers and Scoring Rubric).

### 2. Bulk Certificates & Admission Tickets (荣誉证书 / 准考证批量套打)
- **Use Cases**: Term honors, academic competitions, graduation/completion certificates, standardized exam admission tickets.
- **Workflow**:
  1. Receive student roster spreadsheet (`.xlsx` containing: 姓名, 班级, 学号, 奖项名称, 证书编号);
  2. Execute a lightweight mail-merge script via `office-node` populating roster entries into the certificate template;
  3. Output a consolidated multi-page printable `全班荣誉证书_合辑.docx` or convert directly to printable PDF.

### 3. Class Exam Scores & Academic Analytics (班级成绩统计分析)
- Ingest `.xlsx` score sheets and automatically compute:
  - Max, min, average, and median scores;
  - Pass rate (及格率 ≥60%) and excellence rate (优良率 ≥80%);
  - Score bracket distribution (<60, 60–69, 70–79, 80–89, 90–100);
  - Generate distribution charts and compile a comprehensive Markdown/Word report: 《学情分析与教学质量报告》.

## Common Commands

```bash
# Compile exam paper or lesson plan
office word from-md 期末试卷大纲.md 2026期末试卷_排版版.docx --font song

# Convert to high-resolution printable PDF
office word to-pdf 2026期末试卷_排版版.docx 2026期末试卷_打印版.pdf
```
For complex certificate generation, run `office-node generate_certificates.cjs`.

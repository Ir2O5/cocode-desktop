---
name: file-organizer
description: Organize computer files by type, date, or project: batch renaming, finding duplicate/large files, and summarizing folder contents. Use when the user mentions 整理文件, 归档, 批量改名, 清理, 找重复, 下载文件夹太乱, or file organization.
---

# File Organizer

File operations directly affect user data. Strictly adhere to the principle: "Preview first, execute later, always reversible".

## Workflow

1. **Inspection & Survey**: Inspect the target directory first (file count, type distribution, total size, largest files), and report a concise summary table to the user.
2. **Propose Plan**: Present the organization rules and projected changes, for example:
   - Group by type into `文档/`, `表格/`, `演示/`, `图片/`, `压缩包/`, `安装包/`, `其他/`
   - Or group by year-month `2026-10/`
   - Batch renaming rule example: `课程名_第N周_原文件名`
   Show the first 10 sample mappings (`source path → destination path`) and declare the total number of affected files.
3. **Await User Confirmation**: Execute only after the user confirms. If the user explicitly commands "direct organize" or "skip confirmation", confirmation may be bypassed, but the safety rules below MUST still be strictly enforced.
4. **Execute & Audit Log**: Record every file move/rename into `整理记录_YYYYMMDDHHMM.csv` (source path, destination path), and generate a companion rollback script `撤销整理_YYYYMMDDHHMM.cjs`.
5. **Report Outcome**: Summarize results and instruct the user on how to rollback (run `office-node 撤销整理_….cjs`).

## Safety Rules

- Only move and rename files; **NEVER delete files**. Move suspected duplicates or temporary files to a `待删除/` folder for the user to review and delete manually.
- If a file with the same name already exists at the destination, DO NOT overwrite. Append sequential suffixes like `(1)`, `(2)`.
- Never enter, modify, or move system directories, application bundles, or hidden files (names starting with `.`).
- Never move files outside the scope of the user-designated directory.

## Script Template

Execute Node.js scripts via `office-node` for cross-platform compatibility across Windows and macOS (avoid relying on shell commands like `mv` or `find` that differ across platforms):

```js
// organize.cjs —— Run: office-node organize.cjs [--apply]
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve('.');           // Target directory to organize
const APPLY = process.argv.includes('--apply');
const TYPES = {
  '文档': ['.doc', '.docx', '.pdf', '.txt', '.md', '.wps'],
  '表格': ['.xls', '.xlsx', '.csv', '.et'],
  '演示': ['.ppt', '.pptx', '.dps', '.key'],
  '图片': ['.jpg', '.jpeg', '.png', '.gif', '.heic', '.webp'],
  '压缩包': ['.zip', '.rar', '.7z', '.tar', '.gz'],
  '安装包': ['.dmg', '.pkg', '.exe', '.msi', '.apk']
};
const category = (f) => Object.keys(TYPES).find((k) => TYPES[k].includes(path.extname(f).toLowerCase())) || '其他';
const free = (p) => { let n = 1, q = p; while (fs.existsSync(q)) { const e = path.extname(p); q = `${p.slice(0, -e.length || undefined)}(${n++})${e}`; } return q; };

const moves = [];
for (const name of fs.readdirSync(ROOT)) {
  const src = path.join(ROOT, name);
  if (name.startsWith('.') || !fs.statSync(src).isFile()) continue;
  if (name === path.basename(__filename) || /^(整理记录|撤销整理)_/.test(name)) continue;
  moves.push([src, path.join(ROOT, category(name), name)]);
}
console.log(`Total files: ${moves.length}`);
moves.slice(0, 10).forEach(([a, b]) => console.log(`${path.relative(ROOT, a)} → ${path.relative(ROOT, b)}`));
if (!APPLY) process.exit(0);

const d = new Date();
const stamp = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join('');
const done = [];
for (const [a, b] of moves) {
  fs.mkdirSync(path.dirname(b), { recursive: true });
  const dest = free(b);
  fs.renameSync(a, dest);
  done.push([a, dest]);
}
fs.writeFileSync(`整理记录_${stamp}.csv`, '﻿原路径,新路径
' + done.map(([a, b]) => `"${a}","${b}"`).join('
'));
fs.writeFileSync(`撤销整理_${stamp}.cjs`, `const fs = require('fs');
for (const [a, b] of ${JSON.stringify(done)}.reverse()) if (fs.existsSync(b) && !fs.existsSync(a)) fs.renameSync(b, a);
console.log('Rollback completed.');
`);
console.log('Done');
```

Run once without `--apply` to preview the actions. After user confirmation, execute with `--apply`.

## Other Common Requirements

- **Find Duplicate Files**: Group files by exact byte size first. For groups with identical sizes, compute `crypto.createHash('md5')` hashes to detect duplicates.
- **Find Large Files**: Traverse recursively and list the top 20 largest files in descending order.
- **Batch Format Conversion**: For document files, use `office` commands (e.g. `office word to-pdf`), convert files sequentially, and report success/failure counts.

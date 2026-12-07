---
name: memory-writer
description: Save a durable preference or fact about the user into their cross-session memory so later sessions start with that context. Use when the user says 记住这个 / 以后都这样 / 我的习惯是 / 别再这样了, or explicitly asks you to remember something for next time.
---

# Memory Writer

Memory lives in one file: `$CODEX_HOME/MEMORY.md` (`%CODEX_HOME%` on Windows). The
app selects notes as reference material for personal conversation turns. They
never replace system instructions, project rules or the current request.
Keep project-specific facts in the project's memory library under Settings →
Personalization rather than this cross-project file or `AGENTS.md`.

## What is worth remembering

Only things that stay true and change how you work:

- **Stable preferences** — language, tone, output format, tools they dislike
- **Recurring context** — their role, the kind of work they do, naming conventions
- **Hard constraints** — "never touch the production database", "always use pnpm"

Do **not** write: one-off task details, file contents, something said in passing,
or anything you inferred rather than were told. **A wrong memory is worse than a
missing one**, because it silently shapes every later session and the user may
never notice where the behaviour came from.

## How to write

Append one dated line. Never rewrite or reorder the file.

```bash
# macOS / Linux
mkdir -p "$CODEX_HOME"
printf -- '- [%s] %s\n' "$(date +%F)" 'PREFERENCE TEXT' >> "$CODEX_HOME/MEMORY.md"
```

```powershell
# Windows PowerShell
New-Item -ItemType Directory -Force $env:CODEX_HOME | Out-Null
Add-Content "$env:CODEX_HOME\MEMORY.md" ("- [{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd'), 'PREFERENCE TEXT')
```

Read it back to confirm it landed:

```bash
tail -n 5 "$CODEX_HOME/MEMORY.md"
```

## Rules

1. **Confirm before writing.** State the exact line you are about to add in one
   sentence and wait for a yes. The user must be able to veto it.
2. **One fact per line.** Two unrelated preferences are two separate lines.
3. **Write in the user's language**, not English, unless the preference is itself
   about English.
4. **Never delete or edit existing lines** unless the user explicitly asks to
   correct a memory. Stale entries are handled by age when the file is read, not
   by you rewriting history.
5. If the file is missing, create it. If the write fails, say so plainly instead
   of claiming it worked.

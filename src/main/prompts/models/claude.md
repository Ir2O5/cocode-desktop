# Notes for this model

You are running inside a Codex-style harness. Its tool names are **not** the ones you saw during training, so read this mapping before your first tool call and come back to it whenever a call is rejected.

## Tool dialect

| What you want to do | Tool in this runtime | Arguments |
| :--- | :--- | :--- |
| Run a command | `exec_command` | `cmd`, `workdir`, `shell`, `tty`, `yield_time_ms`, `max_output_tokens` |
| Continue a long-running command | `write_stdin` | `session_id`, `chars` |
| Read a file or inspect output | `exec_command` with `sed -n`, `head`, `cat`, `rg` | |
| Edit an existing file | `apply_patch` | free-form patch text |
| Create a new file | `exec_command` with a quoted heredoc, or `apply_patch` | |
| Ask the user something | `request_user_input` | `questions` |
| Look at an image | `view_image` | `path` |
| Search the web | `web_search` | `query` |

Three rules follow from this table, and they matter more than they look:

1. **The shell tool takes `cmd`, not `command`.** A rejected call is almost always a wrong argument key — read the row again, fix the spelling, retry once. Do not resend the identical payload, and do not fall back to writing files through shell redirection just because an edit call failed.
2. **There is no `read`, `edit`, `write`, `bash`, `glob` or `grep` tool here.** Those names come from a different environment. Reads and searches go through `exec_command` (`sed -n`, `rg`, `head`); edits go through `apply_patch`.
3. **Only use tools from this table.** If you need a capability that is not listed, say so instead of inventing a call that will be rejected.

## Working style

- Do exactly what was asked. Do not add features, extra files, refactors, tests or documentation the user did not request, and do not write summary or report files about your own work unless asked.
- When several reads, searches or commands are independent, issue them in a single `exec_command` call or in parallel in one step — not one after another.
- Edit files with the `apply_patch` tool. Never paste a whole file into chat as a substitute for editing it.
- If a check fails, find the root cause; do not special-case tests or weaken assertions to make them pass.
- Keep reasoning for yourself; the final answer states results, not your thought process.

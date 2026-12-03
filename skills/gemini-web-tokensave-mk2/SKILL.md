---
name: gemini-web-tokensave-mk2
description: >-
  Dual-quota split & automated git-diff cross Code Review (/gemini-web-tokensave-mk2):
  pairs Antigravity's local execution quota with Gemini Web's independent 4 Neon quota.
  Offload heavy architecture planning to Gemini Web, implement & test locally in AGY,
  then trigger zero-AGY-token git-diff extraction (secret-scrubbed) for adversarial P0/P1/P2
  cross Code Review on Gemini Web. Also supports read-only Google Drive context hygiene
  while keeping all file writes/deletes safely on local tokensave_apply.
---

# Gemini Web TokenSave MK2 (`/gemini-web-tokensave-mk2`)

Split heavy architecture / adversarial Cross Code Review onto Gemini Web's independent quota while keeping local edits/tests in AGY (`<plugin_root>` = `../../cli.mjs`).

## Core Rules & Workflow
1. **Break-Even Gate**: Skip MK2 (review in AGY) for `<100` changed lines (`min_diff_lines: 100` for `auto`/`chat`; `200` for explicit `mode: "task"`).
2. **Monorepo Scoping**: Always pass `--git-diff-path "<subdir>"` (MCP `git_diff_paths`) in multi-tool repos so unrelated changes never trigger the 256KB truncation cap. Check `gitDiffMeta.truncated` and `citationAudit.suspects`.
3. **Workflow A (Planning)**: Pass target paths in `--context-path` (`--task-type analyze|draft`) without pre-reading in AGY; read only the compact digest or `tokensave-section`.
4. **Workflow B (Cross Review)**:
   ```powershell
   node "<plugin_root>/cli.mjs" tokensave-run --task-type review --git-diff-repo "<repo>" --git-diff-path "<subdir>" --min-diff-lines 100 [--project-session] --output "<review.md>" --goal '<review focus>'
   ```
   - Daemon extracts `git status` + `git diff` at **0 AGY tokens** and redacts `.env`/keys. Fix only verified P0/P1 findings locally and re-run tests.
   - Use `--project-session` for multi-round reviews on the same repo; set `NotificationTimeoutSeconds: 600` for heavy `Task` reviews; run `tokensave-harvest --task-id "<id>"` first on timeout with `conversationId`.
5. **Drive Hygiene**: Treat Google Drive as read-only for Gemini Web; keep all writes/deletes local.

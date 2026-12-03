---
name: gemini-web-tokensave
description: >-
  Save Antigravity (AGY) input and output tokens by offloading heavy reading, analysis,
  long-form drafting, summarization, transformation, and multi-file code generation to
  Gemini Web's Task and Chat modes via gemini-web-bridge. Uses zero-pass-through daemon
  context bundling, atomic disk offloading, zero-token mechanical QA, and guarded
  zero-output-token workspace apply with automatic backup and test-gated rollback.
---

# Gemini Web TokenSave (`/gemini-web-tokensave`)

Turn Antigravity (AGY) into a thin control plane while offloading heavy reading, deep reasoning, and long output to Gemini Web. Full routing/architecture details: `references/reference.md` (read only if needed).

## 5 Non-Negotiable Rules
1. **Break-Even & Zero Pre-Read**: Keep `< 200`-word Q&A, 1–2 line edits, and secrets local. For large files/dirs/screenshots, NEVER `read_file` them first—pass paths in `--context-path` so the daemon bundles them at **0 AGY tokens**.
2. **Visual QA & 10-File Cap (`task_type="visual_qa"`)**: NEVER `read_file` `.png`/`.jpg` into the main AGY session (prevents Prompt Cache invalidation & TTFT cliffs). Pass up to **10** media/Office files per prompt (or **9** + 1 code bundle). For Office batches, use `--output-format json` (`report.json`) + local script fill + `visual_qa`.
3. **Zero-Echo Delivery**: Keep `response_mode="compact"`. Present only 3–5 bullet takeaways, `file://` link to `savedReportPath`, and `tokenLedger`. NEVER paste the full report into chat; read only needed sections via `tokensave-section --task-id <id> --heading "<kw>"`.
4. **Quality & Apply Gates (`extract_files=true`)**: Include real contract/type files in `--context-path`. Before applying, verify `audit.passed` + `citationAudit.suspects`, run `tokensave-apply --dry-run`, then `--apply --verify-cmd "<cmd>"` (auto-rolls back on failure).
5. **Zero-Search CLI & Recovery (`<plugin_root>` = `../../cli.mjs`)**: Never search for `cli.js` or read `mcp_config.json`. Wrap `--goal '...'` in **single quotes** on Windows PowerShell (prevents smart-quote splitting).
   - **Run**: `node "<plugin_root>/cli.mjs" tokensave-run --task-type <analyze|code|draft|summarize|transform|visual_qa|research> --context-path "<path>" [--pack-zip auto] [--extract-files] [--output "<report.md>"] --goal '<goal>'` (`NotificationTimeoutSeconds: 600` for heavy `Task+ZIP`; do NOT poll manually while `stderr` heartbeats advance).
   - **Apply**: `node "<plugin_root>/cli.mjs" tokensave-apply --task-id "<id>" --workspace-root "<repo>" --dry-run` (or `--apply --allowed-path "<subdir>" --verify-cmd "<cmd>"`)
   - **Status / Re-attach**: `node "<plugin_root>/cli.mjs" tokensave-status --task-id "<id>" [--wait]`
   - **Zero-Quota Timeout Recovery**: If `TIMEOUT` returns `conversationId` / `recoverableConversationUrl`, run `node "<plugin_root>/cli.mjs" tokensave-harvest --task-id "<id>"` **first** before retrying.
   - **Safe Daemon Stop**: `node "<plugin_root>/cli.mjs" stop --drain` (never force-kill another session's active tasks).

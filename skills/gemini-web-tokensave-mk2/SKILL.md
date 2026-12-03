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

# Gemini Web TokenSave MK2 — Dual-Quota Split & Cross Code Review (`/gemini-web-tokensave-mk2`)

Maximize your subscription by running **two independent quotas in a structured division of labor**:
- **Gemini Web (`gemini.google.com`, separate 4 Neon quota)**: Heavy upfront architecture design,
  requirement decomposition, long technical specs, and adversarial **Cross Code Review**.
- **Antigravity (local quota)**: Fast targeted edits, local terminal/test execution, and file
  deletions/cleanup.

## Break-Even Gate (When to Use vs Skip MK2)
- **Skip MK2 (review natively in AGY)**: Single-file or small uncommitted diffs (`< 100` changed lines for `auto`/`chat`, or `< 200` for explicit `mode="task"`) with routine logic — native AGY finishes faster with lower overhead. Pass `min_diff_lines: 100` (auto/chat) or `200` (task) so the daemon auto-skips below break-even at 0 AGY tokens.
- **Adaptive Mode Routing (`mode="auto"`, default) & `priority` Knob**:
  - **Medium pure git diffs (`100–499` changed lines, no extra `context_paths`)**: Automatically routed to **`chat` fast lane (`Auto`)** (avoids Google Web's `Chat + Neon + Attachment` backend hang, finishes in ~60–80s and preserves AGY's ~2-minute Prompt Cache for ~76% EBU savings). Pass `--priority quality` (or `--mode task`) to force **`task` + `4 Neon`**.
  - **Large diffs (`>= 500` changed lines) or diffs with extra `context_paths`**: Automatically routed to **`task` + `4 Neon`** deep review for maximum architectural & concurrency scrutiny.
  - **Pure-text architecture planning (`analyze`/`draft` without attachments)**: Auto-routes to **`chat` + `4 Neon` + `high`** (full depth without consuming Pro `Task` quota); attaching source files auto-routes to **`task` + `4 Neon`**.
  - **Long-context AGY sessions (`> 80k` tokens)**: When running `mode="task"` (>120s), prefer delegating the trigger to a lightweight isolated `self` subagent so the main session's large Prompt Cache does not expire while waiting.

## Two Core MK2 Workflows

### Workflow A: Upfront Architecture & Planning Offload
1. Do NOT pre-read large source trees in AGY. Pass target paths in `context_paths` to
   `gemini_web_tokensave_run(task_type="analyze" | "draft", mode="auto", output_path="<plan.md>")`.
2. Gemini Web produces the full blueprint on disk; AGY reads only the compact digest (or
   targeted sections by heading line range) and executes local edits + tests.

### Workflow B: Zero-Token Adversarial Cross Code Review (`task_type: "review"`)
After AGY finishes implementing changes locally, have Gemini Web's independent 4 Neon quota
review the diff as an adversarial senior reviewer (avoiding AGY self-review blind spots and
double context burn):
1. Call `gemini_web_tokensave_run` with:
   - `task_type: "review"` (auto-routes `< 500` line pure diffs to fast `chat` lane to preserve Prompt Cache, and `>= 500` line or multi-context diffs to `task` mode)
   - `git_diff_repo: "<absolute_repo_root>"`
   - `git_diff_mode: "all"` (default: `git diff HEAD`; also supports `"unstaged"`, `"staged"`, `"head"`)
   - `git_diff_paths: ["<tool_or_subdir>"]` (**strongly recommended in monorepos / multi-tool workspaces**; CLI: `--git-diff-path <relpath>`). Scopes `git diff`, `git status`, and untracked file scans strictly to the target directory so unrelated workspace changes never trigger the 256KB truncation limit. Always inspect `gitDiffMeta.truncated` in the returned digest.
   - `min_diff_lines: 100` (recommended default for `auto`/`chat`; use `200` if forcing `mode: "task"`)
   - Optional `context_paths: [...]` for key surrounding interfaces/specs
   - `goal`: concise review focus (e.g., concurrency, edge cases, Windows path safety, regression risk)
2. The local daemon extracts `git status --short` + `git diff` at **0 AGY tokens**, automatically
   redacts any sensitive files (`.env`, `*.key`, `*.pem`, `config.json`), and uploads `git-diff.patch`.
3. Gemini Web returns strictly severity-ranked findings (`P0 Critical`, `P1 High`, `P2 Medium/Low`)
   with exact filenames, functions, and line numbers saved to `savedReportPath`.
4. AGY fixes only the verified P0/P1 issues locally and re-runs tests.

## Google Drive Co-Existence Hygiene (If Using Drive Desktop Sync)
- **Never write from both sides concurrently**: Treat Google Drive as a **read-only context
  bridge** for Gemini Web; keep all file modifications and deletions strictly on the local side
  (AGY or `gemini_web_tokensave_apply` with atomic backup & rollback) to prevent Drive conflict
  copies and work around Gemini Web's lack of file-delete permissions.

## Fail-Fast CLI Fallback (Zero-Polling, Zero-Tempfile Flags)
If the host MCP process has not reloaded yet (`Tool ... not found`), do NOT inspect source files and do NOT waste a turn writing a temporary JSON file:
- Pass direct flags in a single command via the zero-search plugin shim (`<plugin_root>` is 2 directories above this `SKILL.md` — NEVER search for `dist/src/cli.js` or read `mcp_config.json`):
  `node "<plugin_root>/cli.mjs" tokensave-run --task-type review --git-diff-repo "<repo>" --git-diff-path "<subdir>" --output "<report.md>" --min-diff-lines 100 --goal '<single-line goal>'`
- For multi-round iterative polish on the same repository, add `--project-session` so the CLI automatically remembers and reuses that project's Gemini Web `conversationId` (sending only incremental `git diff` without re-uploading full context).
- Only fall back to `<payload.json>` when `goal` contains multi-line text or complex quotes (both `snake_case` and `camelCase` keys are accepted natively).
- `cli.mjs tokensave-run` already waits up to `180s` and performs **local zero-AGY-token polling** (emitting `stderr` heartbeats every ~30s while keeping `stdout` pure JSON) until completion — set `NotificationTimeoutSeconds: 330` for heavy `Task + ZIP` jobs and **NEVER** add manual `schedule` timers, `cli.mjs status`, or repeated `tokensave-status` turns.

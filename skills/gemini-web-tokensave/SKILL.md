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

This skill turns Antigravity (AGY) into a **thin control-plane orchestrator** while
offloading heavy context reading, deep multi-step reasoning, and large output generation
to Gemini Web (`gemini.google.com`) via `gemini_web_tokensave_run` and
`gemini_web_tokensave_apply`.

## Core Token-Saving Discipline (Non-Negotiable)

### 1. Break-Even Gate — Only Offload When It Truly Saves Tokens
Every MCP offload has a ~400–700 token control-plane floor.
- **OFFLOAD (High ROI, >= 1,500 est. tokens)**:
  - Auditing, reviewing, or summarizing >= 3 files, large source trees, long logs, PDFs, Word/Excel docs, or transcripts.
  - Writing long reports, PRDs, architecture designs, documentation, batch translations, or test suites (>= 600 words / >= 80 lines).
  - Multi-file feature drafting, refactoring blueprints, or multi-turn iterative document/code refinement.
- **KEEP LOCAL IN AGY (Low ROI / Unsafe to Offload)**:
  - Trivial 1–2 line edits, quick shell/git commands, or short Q&A (< 200 words).
  - Files containing secrets, API keys, credentials, or private `.env` data (the daemon also auto-blocks them).

### 2. Zero-Pre-Read Delegation (Eliminate Input Read Tax)
- **NEVER call `read_file` on large target files just to copy their contents into the prompt.**
- Instead, only locate file/directory paths (e.g., via a quick glob or user-provided paths)
  and pass them directly in `context_paths: [...]` to `gemini_web_tokensave_run`.
- The local Node.js daemon walks directories, prunes `.git`/`node_modules`/`.venv`/`dist`,
  blocks sensitive files (`.env`, `*.key`, `*.pem`, `config.json`), packs text/code with
  line numbers into `context-bundle.md`, and uploads attachments directly — costing **0 AGY tokens**.

### 3. Smart Mode Routing (`Task` Mode vs `Chat` Mode)
Use `mode: "auto"` (default) and pick the accurate `task_type` so both `Task` and `Chat`
modes work where they give maximum ROI:
- **`task_type: "code" | "analyze" | "draft" | "general"` -> Gemini Web `Task` mode** (Pro-first, multi-step planner):
  best for complex reasoning, multi-file code generation, architecture reviews, and rich docs.
- **`task_type: "summarize" | "transform"` -> Gemini Web `Chat` mode** (5–25s, lower latency, Pro & Free eligible):
  best for compressing long logs/PDFs, extracting structured tables, batch translation, and boilerplate tests without burning scarce `Task` quota.
- **`task_type: "research"` -> `Deep Research` (or `Task` when local files are attached)**:
  replaces dozens of web searches that would bloat AGY's context.
- Under `mode: "auto"`, if all Pro accounts' `task` quota is cooling down, the bridge transparently falls back to `chat` and reports `modeFallback`. Pass explicit `mode: "task"` to strictly lock to `Task` mode without fallback.

### 4. Zero-Echo Delivery & Hybrid Waiting (Eliminate Output & Polling Tax)
- Always keep `response_mode: "compact"` (default). The daemon atomically saves the full
  deliverable to `savedReportPath` (`output_path` or `data/outputs/<task_id>/report.md`)
  and returns only a ~300–500 token digest (`summary`, `headings` with line numbers,
  `audit`, `stagedFiles`, and the honest `tokenLedger`).
- `gemini_web_tokensave_run` waits up to `wait_ms` (default `90000` ms) so most tasks
  complete in **1 single tool call (0 polling turns)**. If a heavy task returns
  `status: "running"`, wait 30–60s before checking `gemini_web_get_task_status(task_id)`
  (which automatically returns the compact digest for `tokensave` tasks). Do NOT poll in a tight loop.
- **For `draft` / `analyze` / `summarize` / `research` tasks**:
  - Verify `audit.passed === true` (no refusal, truncation, or empty output).
  - Present ONLY the concise 3–5 bullet summary, clickable `file://` link to `savedReportPath`,
    and the `tokenLedger` summary. **NEVER re-read and re-paste the entire saved report into chat.**
  - Only use targeted `read_file(StartLine, EndLine)` on a specific heading range if the user asks to inspect one exact section.

### 5. Minimum-Token Code Review & Safe Apply Loop (`gemini_web_tokensave_apply`)
For `task_type: "code"` where files should be applied to the workspace, set `extract_files: true`
and NEVER let AGY re-type hundreds of lines of generated code via `write_file`:

1. **Inspect Mechanical QA First (0 extra AGY tokens)**:
   - Check `tokenSave.audit` from `gemini_web_tokensave_run`: the daemon already checked
     path traversal, Windows reserved names, **lazy truncation placeholders**
     (`// ... existing code ...`, `# ... unchanged ...`), secret leaks, and JS/JSON/Python syntax.
   - If `audit.passed === false`: do NOT apply! Send a concise 1–2 sentence fix instruction
     back to `gemini_web_tokensave_run` reusing `conversation_id` so Gemini Web fixes it in the cloud (0 AGY code tokens).
2. **Dry-Run Diff Audit (~200 AGY tokens)**:
   - Call `gemini_web_tokensave_apply(task_id, workspace_root, dry_run=true)`.
   - Review the compact diff table (`action`, `+added / -removed` lines, `warnings`, `diffPatchPath`).
   - Only read `diffPatchPath` selectively if a warning or unexpected large deletion appears.
3. **Zero-Output-Token Atomic Apply + Test Gate**:
   - Call `gemini_web_tokensave_apply(task_id, workspace_root, dry_run=false, files=[...], verify_cmd="<build/test command>", rollback_on_verify_fail=true)`.
   - The daemon backs up originals to `backup/`, writes staged files atomically (0 AGY output tokens),
     and runs `verify_cmd`.
   - If `verify_cmd` fails, the workspace is **automatically rolled back** and only the compact
     error tail is returned — either fix a tiny bug locally or bounce the error tail to `conversation_id`.
   - You can also revert at any time with `gemini_web_tokensave_apply(task_id, workspace_root, rollback=true)`.

### 6. Multi-Turn Follow-Ups & Honest Transparency
- Reuse the returned `conversationId` when refining the same offloaded task so Gemini Web
  keeps the uploaded context in its cloud session without re-uploading.
- Always surface `tokenLedger` (`netAgyTokensSavedEst`, `belowBreakEven`), `accountId`,
  `actualMode` (and any `modeFallback` / `failoverHistory`), `savedReportPath`, and any
  `bundle.skippedFiles` (sensitive files auto-excluded) to the user.
- Respect `NEED_AUTH`, `NEED_USER_ACTION`, `RATE_LIMITED`, and `CIRCUIT_BREAKER_OPEN`
  immediately — never attempt to bypass sign-in or security checks.

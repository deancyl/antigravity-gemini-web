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

## Antigravity × TokenSave 5-Phase Coding Workflow (Increase Capability, Zero Quality Loss)
Treat Antigravity (local execution kernel) and Gemini Web (independent high-quota architecture & review brain) as an **asymmetric dual-brain pipeline**:
1. **Phase 1 — Large Repo Audit & Architecture (`analyze` / `draft`)**: Offload via `/gemini-web-tokensave` with `context_paths` (0 AGY read tokens). AGY reads only the compact digest + targeted heading ranges.
2. **Phase 2 — Multi-File Scaffold / Large Refactors (`code`, `extract_files=true`)**: Only for `>= 150` lines or multi-file creation/rewrite. Use `file:<relpath>` for new/rewritten files and `patch:<relpath>` (`<<<<<<< SEARCH / ======= / >>>>>>> REPLACE`) for targeted edits inside large existing files (>250 lines). Always enforce the **Three Quality Gates**:
   - **Gate 1 (Real Contract Context)**: Always include real type definitions, interfaces, and project conventions (`types.ts`, `package.json`, key specs) in `context_paths` so Gemini Web never invents APIs.
   - **Gate 2 (Mechanical QA + Dry-Run)**: Inspect `audit.passed` (blocks lazy truncation, syntax errors, secret leaks) and run `tokensave_apply(dry_run=true)` before writing.
   - **Gate 3 (Local Build & TDD Loop)**: Apply via `tokensave_apply(dry_run=false, verify_cmd="...", rollback_on_verify_fail=true)` — cloud output is never accepted until local build/tests pass.
3. **Phase 3 — Targeted Edits & Debugging (Keep 100% Native in AGY)**: Small edits (`< 100` lines), targeted bug fixes, terminal debugging, and file deletions stay in AGY (`apply_edits` / `run_command`).
4. **Phase 4 — Zero-Image Visual QA (`task_type="visual_qa"`) & Adversarial Cross Review (`/gemini-web-tokensave-mk2`)**:
   - **Visual QA Gate**: For `>= 2` UI/game screenshots or any screenshot audit in `> 100k` AGY sessions, **NEVER `read_file` `.png`/`.jpg` into the main AGY session** (prevents Prompt Cache invalidation & 40–97s TTFT cliffs). Pass screenshot paths directly in `context_paths` with `task_type="visual_qa"` (auto-routes to fast `chat` lane; 0 image tokens in AGY) and consume only the compact P0/P1/P2 visual defect digest.
   - **Cross Code Review**: Use `/gemini-web-tokensave-mk2` to eliminate AGY self-review blind spots via 0-token `git diff` offload (`< 500` line pure diffs auto-route to fast `chat` lane; `>= 500` line or multi-context diffs route to `task`).
5. **Phase 5 — Long-Session Milestone Slicing (`/gemini-web-tokensave-mk1`)**: When AGY context approaches `120k–150k` tokens or a major Phase finishes, run local 0-token `cli.mjs tokensave-handoff` to snapshot `PROJECT_HANDOFF.md` and start a fresh 28k AGY session (or relay to Gemini Web) — never let a single session snowball to 500k.
- **Prompt Cache Protection (`> 80k` Main Session)**: When triggering heavy `mode="task"` (>120s) from a large AGY main session, delegate the trigger to a lightweight isolated `self` subagent so the main session's Prompt Cache does not expire while waiting.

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
  line numbers into `context-bundle.md` (or pass `pack_zip: true` / `--pack-zip` or a `.zip` archive to preserve the real directory tree for Gemini Web **Task** sandbox unpacking & modification), and uploads attachments directly — costing **0 AGY tokens**.
- **Dual-Track Task Artifact Digestion (0 AGY Tokens)**:
  - If Task generates a downloadable `.md` guide while leaving only a brief chat note, the daemon automatically promotes the downloaded `.md` into `savedReportPath` and recomputes `summary`/`headings` (and lists all docs in `downloadedDocs`).
  - If Task generates a downloadable `.zip` codebase or standalone modified source files with `extract_files=true`, the daemon preserves original filenames, safely unpacks `.zip` (blocking Zip-Slip, reserved device names, and sensitive files) into `staged/`, runs the same mechanical QA gate, and feeds directly into `gemini_web_tokensave_apply`.

### 3. Smart Adaptive Mode Routing (`Task` vs `Chat`) & Default `4 Neon` Policy
Use `mode: "auto"` (default) and pick the accurate `task_type` (plus optional `priority: "balanced" | "speed" | "quality"`) so `Task` and `Chat` each run where they give maximum ROI:
- **Default High-Quality Model Policy** (auto-applied unless explicitly overridden via `model` / `thinking_level` or `config.json`):
  - **`Task` mode**: Always defaults to **`4 Neon` (`Deeper analysis`)** (100% stable with attachments).
  - **`Chat` mode (text-only / no attachments)**: Defaults to **`4 Neon` (`Deeper analysis`) + `thinking_level: "high"`** (automatically drops to `"low"` when `priority: "speed"`).
  - **`Chat` mode (with uploaded attachments `.md`/`.png`)**: Automatically selects **`Auto`** to avoid Google Web's confirmed `Chat + Neon + Attachment` `<pending-response>` hang (~50–80s, preserving AGY's 120s Prompt Cache); if forced `Chat + Neon` stalls 90s, Strategy A auto-escalates to **`Task + 4 Neon`**.
- **Adaptive `Task` vs `Chat` Routing Matrix (`mode: "auto"`, `priority: "balanced"`)**:
  - **`analyze` | `draft` | `general` (text-only, no attachments & no `extract_files`) -> `Chat` (`4 Neon + High`)**: Matches `Task` depth while preserving scarce Pro `Task` quota.
  - **`analyze` | `draft` | `general` (with attachments or `extract_files=true`) -> `Task` (`4 Neon`)**: Keeps full `4 Neon` reasoning on local files instead of downgrading to `Auto` in Chat.
  - **`code` | `handoff` -> `Task` (`4 Neon`)**: Multi-step planner and strict `file:`/`patch:` fidelity (only routes to `Chat` under `priority: "speed"` with tiny `<=15KB` context and no `extract_files`).
  - **`review` -> `<500` changed lines pure diff -> `Chat` (`Auto`, ~60–80s, preserves Cache); `>=500` lines / extra `context_paths` / `priority: "quality"` -> `Task` (`4 Neon`)**.
  - **`visual_qa` -> `Chat` (`Auto`, ~50–80s, 0 AGY image tokens)**; auto-upgrades to `Task` (`4 Neon`) when combined with heavy source code bundles (`>40KB`) or `priority: "quality"`.
  - **`summarize` | `transform` -> `Chat` (`Auto`, ~30–70s)**; auto-upgrades to `Task` (`4 Neon`) for huge bundles (`summarize >120KB / >10 files`, `transform >80KB / >8 files`), `extract_files=true`, or `priority: "quality"`.
  - **`research` -> `Deep Research` (web-only) or `Task` (with local files)**.
- **Conversation Continuity & `priority` Knob**:
  - Reusing `conversation_id` (or `--project-session`) preserves the thread's previous mode automatically; every digest exposes `routeReason` for transparency.
  - Pass `priority: "speed"` when running from a large (`>80k`) AGY session to favor `<90s` `Chat` and `low` thinking to protect Prompt Cache (or delegate heavy `>120s` `Task` runs to a fresh subagent / `/compact` first so main-session cache never expires); pass `priority: "quality"` for critical refactors/reviews to lock `Task + 4 Neon`.
- **Windows PowerShell CLI Quoting, Smart Packing & Section Reading**:
  - **Smart `pack_zip: "auto"` (default)**: For `code`/`analyze` tasks with `>= 8` source files or `> 180KB`, the daemon automatically packs `context-codebase.zip` (preserving directory tree without 512KB truncation); small tasks stay on lightweight `context-bundle.md`. On `conversation_id` continuation, unchanged files are deduplicated via SHA-256 (pass `--force-reupload` / `force_reupload: true` to override).
  - **Patch tolerance & optional auto-fix**: `patch:<relpath>` tolerates trailing-whitespace mismatches when globally unique; `tokensave_apply` supports optional `auto_fix_retries: 1..2` (default `0`) to send `verify_cmd` failure logs back to the same Gemini Web conversation for automatic patching.
  - **Zero-waste section reading & JSON output**: Use `tokensave-section --task-id <id> --heading "<kw>"` (MCP: `gemini_web_tokensave_read_section`) to fetch only a single Markdown section from long reports without reading the entire file; pass `output_format: "json"` (`--output-format json`) to extract and validate `report.json`.
  - **Visual QA & Multimodal Office Batch Workflow (Aligned with Gemini Web 10-File Hard Cap)**:
    - Gemini Web supports up to **10 files per prompt** (native `.png/.jpg/.webp/.pdf/.docx/.doc/.xlsx/.xls/.pptx/.csv/.rtf/.zip`, up to 50MB local guard). When a text/code bundle is also attached, direct media slots automatically reserve 1 slot (`9` direct + `1` bundle = `10`). If auditing `> 10` rendered pages/screenshots, split into batches of `<= 10` (or stitch into grids).
    - **Decouple Content from Formatting for Office / Due-Diligence Batches**: Offload template image/Office reading + web research + long-form prose drafting to Gemini Web with `output_format: "json"` (`report.json`), then let AGY run a thin local script to populate Excel/Word templates (preserving original fonts, text-format IDs, fit-to-page) and offload rendered PNGs back to `visual_qa`. Slice long sessions at `~100k` via `/gemini-web-tokensave-mk1` before doing user layout tweaks.
  - CLI `tokensave-run` accepts `--context-path` (plus aliases `--input-dir`, `--input-file`, `--context-paths`) and `--git-diff-path` (`--git-diff-paths`).
  - On Windows PowerShell, smart Chinese quotes (`“` / `”`) break double-quoted `--goal "..."` strings — wrap `--goal '...'` in single quotes or pass `--payload <file.json>` / MCP JSON directly to avoid retry token waste.
  - Under `mode: "auto"`, if all Pro `task` quotas are cooling, the bridge transparently falls back to `chat` and reports `modeFallback`. Pass explicit `mode: "task"` to strictly lock without fallback.

### 4. Zero-Echo Delivery & Hybrid Waiting (Eliminate Output & Polling Tax)
- Always keep `response_mode: "compact"` (default). The daemon atomically saves the full
  deliverable to `savedReportPath` (`output_path` or `data/outputs/<task_id>/report.md`)
  and returns only a ~300–500 token digest (`summary`, `headings` with line numbers,
  `audit`, `stagedFiles`, and the honest `tokenLedger`).
- `gemini_web_tokensave_run` waits up to `wait_ms` (default `180000` ms) so most tasks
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

### 7. Fail-Fast & Zero-Waste Recovery (Prevent Debugging Token Burn)
- **Never burn turns debugging MCP plumbing**: If calling `gemini_web_tokensave_run` returns
  `Tool ... not found` (e.g., host MCP process has not reloaded after plugin upgrade), do NOT
  inspect plugin source code or hand-write `fetch` scripts. Immediately use the official CLI
  fallback with direct flags (no temp JSON needed for single-line goals; `<payload.json>` still supported for multi-line prompts):
  - **Zero-search CLI shim**: Always invoke `node "<plugin_root>/cli.mjs"` directly (`<plugin_root>` is 2 directories above this `SKILL.md`, e.g., `../../cli.mjs`) — NEVER waste turns searching for `dist/src/cli.js` or reading `mcp_config.json`.
  - `node "<plugin_root>/cli.mjs" tokensave-run --task-type <type> --context-path "<path>" --output "<report.md>" --goal '<goal>'` (polls locally at 0 AGY tokens with live `stderr` phase/chars heartbeats every ~30s while keeping `stdout` pure JSON; set `NotificationTimeoutSeconds: 600` for heavy `Task + ZIP` jobs and **never** add manual `schedule`, `cli.mjs status`, or repeated `tokensave-status` turns while heartbeats are advancing)
  - `node "<plugin_root>/cli.mjs" tokensave-apply --task-id "<id>" --workspace-root "<repo>" --dry-run` (or `--apply --verify-cmd "<cmd>"`)
  - `node "<plugin_root>/cli.mjs" tokensave-section --task-id "<id>" --heading "<kw>"`
  - `node "<plugin_root>/cli.mjs" tokensave-status --task-id "<id>" [--wait]` (supports positional `<taskId>` or `--task-id`; `--wait` re-attaches to live heartbeats)
  - `node "<plugin_root>/cli.mjs" tokensave-harvest --task-id "<id>"` (or `--conversation-id "<conv_id>"`): zero-quota recovery when a long web task timed out *after* navigating to `/app/<id>` — opens that conversation and harvests the completed report without burning another `4 Neon` turn
  - `node "<plugin_root>/cli.mjs" stop [--drain|--force]` (blocks by default with HTTP 409 when another session has active tasks; use `--drain` for graceful exit)
- **Fail fast & zero-waste recovery**: If a run returns `TIMEOUT` with a `recoverableConversationUrl` / `conversationId`, run `tokensave-harvest --task-id "<id>"` **first** before ever retrying a new prompt! Only retry at most **once** if no conversation was created; otherwise stop offloading and report clearly instead of looping and burning AGY cache-read tokens.

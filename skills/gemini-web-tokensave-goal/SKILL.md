---
name: gemini-web-tokensave-goal
description: >-
  Dual-brain evidence-driven convergence loop (/gemini-web-tokensave-goal): pairs Gemini Web
  (independent 4 Neon diagnosis & patch brain) with Antigravity (local critical reviewer,
  safe atomic patcher, and empirical verifier) under a persisted state machine, objective
  Exit Gate, dual-factor anti-stagnation circuit breaker, and 5 code-enforced Iron Gates
  (path jail, anti-test-tampering, dangerous-command blocklist, Round-0 rollback, verified proof).
---

# Gemini Web TokenSave Goal — Dual-Brain Convergence Loop (`/gemini-web-tokensave-goal`)

Use this skill for hard multi-step engineering problems (e.g., complex runtime bugs, cross-module regressions, game/rendering defects, or system debugging) where one shot is rarely enough and blind looping would burn tokens or break code.

> `<plugin_root>` is 2 directories above this `SKILL.md` (`../../cli.mjs`). Never waste turns searching for `cli.js`. Quick-ref: `cli.mjs status` | `cli.mjs capabilities` | `cli.mjs tokensave-section --task-id <id> --heading "<kw>"` (never `--start/--end`).

## Five Code-Enforced Safety Iron Gates (Non-Negotiable)
1. **Path & Whitelist Jail**: Always pass `--allowed-path "<subdir>"` when working in multi-tool workspaces. Writes outside `workspaceRoot`, outside `allowedPaths`, or to `.git/` / `.env*` / secrets are blocked in code.
2. **Anti-Truncation & Anti-Test-Tampering**: Modifying an existing `>=40`-line file with `>50%` line deletion (`SUSPICIOUS_DELETION`) or reducing test/assertion counts in test files (`TEST_TAMPERING`) is hard-blocked (`error`) — never allow "fixing tests by deleting tests".
3. **Destructive Command Blocklist**: `verify_cmd` blocks `git push`, `git reset --hard`, `git clean -f`, `rm -rf /`, `Remove-Item -Recurse -Force`, `reg`, `shutdown`, and `iex`.
4. **Round-0 Baseline Snapshot & Auto-Rollback**: Snapshot touched files before Round 1 (`tokensave-goal snapshot`). Any failed apply rolls back automatically; halting on stagnation/max-rounds leaves the workspace clean (or restore anytime with `tokensave-goal rollback --goal-id <id>`).
5. **Objective Exit Gate (Zero Hallucinated Completion)**: `tokensave-goal record --passed` rejects verbal claims — you MUST supply real empirical proof (`--verify-exit-code 0` or `--visual-qa-p0 0`).

## Mandatory 5-Step Convergence Workflow

### Step 0: Initialize Goal & Lock Objective Exit Gate (0 AGY Cloud Tokens)
Define concrete, testable exit criteria before touching code:
```powershell
node "<plugin_root>/cli.mjs" tokensave-goal init --goal '<immutable goal>' --workspace "<repo>" --exit-criteria '<exact build/test/probe condition>' [--allowed-path "<subdir>"] --max-rounds 4
```

### Step 1: Cloud Diagnosis & Fix Proposal (Gemini Web 4 Neon)
Send the relevant minimal context (default `pack_zip: "auto"` preserves directory trees; reuse `--conversation-id` on Round 2+ so unchanged files are SHA-256 deduplicated):
```powershell
node "<plugin_root>/cli.mjs" tokensave-run --task-type code --extract-files --goal-round <k> --exit-criteria '<criterion>' --context-path "<path>" [--conversation-id "<conv_id>"] --output "<round_k_report.md>" --goal '<prompt>'
```
*(Set `NotificationTimeoutSeconds: 840` for heavy `Task + ZIP` jobs; live `stderr` heartbeats report `phase=thinking|streaming chars=...`. Do NOT poll manually while heartbeats advance. If a rare `TIMEOUT` occurs after `/app/<id>` was created, run `cli.mjs tokensave-harvest --task-id "<id>"` first for 0-quota recovery before retrying.)*

### Step 2: Local Critical Review (NEVER Blindly Trust Cloud Output)
Inspect ONLY the compact digest (`audit`, `citationAudit`, `stagedFiles`, `summary`) and run `tokensave-apply --task-id "<tid>" --workspace "<repo>" --dry-run` (or read targeted sections via `tokensave-section`):
- Check `citationAudit.suspects` first (0-token mechanical line/file validator flags out-of-range line numbers or missing paths automatically), and spot-check key P0 claims locally (zero hallucination).
- Verify changes stay strictly scoped to the immutable goal (zero drift).
- **Cloud-Requested Evidence (`need_files`)**: If Gemini Web reports insufficient evidence and emits a ```` ```need_files ```` list, do NOT guess-edit — gather those exact files or run a read-only probe, record an `evidence` round (`--kind evidence`, does not consume stagnation count), and feed them back to the same `conversationId`.

### Step 3: Safe Local Execution & Empirical Lab Verification
1. Snapshot target files before first mutation:
   `node "<plugin_root>/cli.mjs" tokensave-goal snapshot --goal-id "<gid>" --file "<relpath>"`
2. Prefer zero-output-token atomic apply (`tokensave-apply --task-id "<tid>" --workspace "<repo>" --apply --allowed-path "<subdir>" --verify-cmd "<cmd>"`) when staged blocks pass QA; for tiny targeted surgical edits, apply locally via `mcp_agy-fast_fast_apply_edits`.
3. Run the real local verification command (build / unit tests / Godot probe / headless smoke) and capture real exit code + concise failure tail (`<= 3.5KB`). For UI/rendering/document layout checks, offload up to 10 rendered PNGs to `visual_qa`.

### Step 4: Record Evidence & Obey Circuit Breaker Verdict
```powershell
node "<plugin_root>/cli.mjs" tokensave-goal record --goal-id "<gid>" --task-id "<tid>" --conversation-id "<cid>" --changed-file "<rel>" --verify-cmd '<cmd>' --verify-exit-code <code> [--passed] [--failed-checks <n>] [--error-tail '<tail>']
```
Follow the returned `verdict` strictly:
- **`converged`**: Stop loop and deliver final report (per-round evidence chain + verification outputs + Token ledger).
- **`continue` / `need_evidence`**: Feed the returned compact `nextPrompt` (plus ONLY newly changed/missing files or rendered PNGs) back to the SAME `conversationId` for Round `k+1`.
- **`halted_stagnant`** (dual-factor same error with no improvement, or `k-2` oscillation) or **`halted_max_rounds`**: **STOP IMMEDIATELY**. Roll back broken edits (`tokensave-goal rollback --goal-id "<gid>"` if workspace is dirty) and present the ruled-out hypotheses + exact remaining blocker to the user.
- **Context Safety**: If the main AGY session reaches red zone (`>= 140k`) mid-loop, run 0-token MK1 `tokensave-handoff` and delegate remaining rounds to a fresh self-subagent using the persisted `goalId` (zero interruption; fall back to `/compact` only if subagent delegation is unavailable).

## ROI Guard (from the 30d8b257 audit)
Each goal round MUST obey `gemini-web-tokensave` ROI Iron Rules 6-8: no subagent wrapper without `tokensave-brief` and no main-agent pre-read (use `--context-path`), no full read/rewrite of Web output (`stagedSummary` / `tokensave-section` -> `--dry-run` -> `--apply`), obey `ttlRisk` / `cacheAction` (`schedule` instead of block-polling), and rely on the MCP in-process daemon (no `install-daemon.ps1`). Before `tokensave-goal record`, run `tokensave-roi --task-id "<tid>" --conversation-id "<agyConvId>"` to verify honest net savings; if `postWeb.out > offloadedOutputTokensEst` or `verdict === "inverted"`, stop offloading.

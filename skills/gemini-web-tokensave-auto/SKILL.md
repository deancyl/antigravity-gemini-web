---
name: gemini-web-tokensave-auto
description: >-
  Deterministic 0-AGY-Token master router (/gemini-web-tokensave-auto) grounded in real AGY2
  session archetypes: inspects live context token level (green/yellow/red cache protection),
  Git repo & diff size, media/office attachments, and user intent to automatically pick the
  optimal mode among native AGY (skip offload), main /gemini-web-tokensave, MK1 session slice,
  MK2 cross code review, or /gemini-web-tokensave-goal convergence loop without lowering quality
  or drifting off objective.
---

# Gemini Web TokenSave Auto (`/gemini-web-tokensave-auto`)

Default single entry point. Runs a 0-AGY-Token local classifier (`<plugin_root>` = `../../cli.mjs`) that returns `recommendedSuite`, `cacheZone`, `constraints`, and a ready-to-run `commandTemplate`.

## Step 1: Pre-Flight Classification (0 AGY Tokens)
- **CLI-First Rule**: Whenever `run_command` is available, ALWAYS run `node "<plugin_root>/cli.mjs"` directly (0 Schema reads; do NOT `read_file` MCP `.json` schemas). Fall back to MCP `gemini_web_*` only when `run_command` is unavailable.
- **CLI Quick-Ref (No `--help` / Guessing)**: `cli.mjs status` | `cli.mjs capabilities` (returns available models e.g. `4 Neon`, `Auto`) | `cli.mjs tokensave-run --task-type <type> --mode <chat|task> --model "<m>" --max-wait-sec 240 --context-path "<p>" --goal '<g>'` | `cli.mjs tokensave-section --task-id <id> --heading "<kw>"`.
- **Explicit Web Bypass**: If the user explicitly requests running on **Gemini Web** / a specific Web model (e.g. `4 Neon`, `image`, `video`), **skip `tokensave-classify` / `auto_plan`** and execute `node "<plugin_root>/cli.mjs" tokensave-run` directly.

```powershell
node "<plugin_root>/cli.mjs" tokensave-classify --goal '<user goal>' --workspace "<workspace_root>" --conversation-id "<current_conversation_id>" [--context-path "<path>"] [--git-diff-path "<subdir>"]
```
*(Or call MCP `gemini_web_tokensave_auto_plan` only if `run_command` is unavailable.)*

## Step 2: Enforce `cacheZone` & Execute `recommendedSuite`
- **Cache Guard**: `green` (`<80k`): run directly. `yellow` (`80k–140k`): keep `--priority speed`, avoid mid-task switching, `/compact` after milestone. `red` (`>=140k`): NEVER run a new `goal` loop or heavy `main`/`mk2` offload inline—when `cacheAction === "spawn_fresh_subagent_with_mk1"`, run 0-token MK1 `tokensave-handoff` and delegate to a fresh self-subagent with the `PROJECT_HANDOFF.md` path + persisted `goalId` (zero interruption; fall back to `/compact` only if subagent delegation is unavailable).
- **Direct Execution (`native_agy` | `main` | `mk1` | `mk2`)**:
  - `native_agy` (including `interactive_local_iteration_offload_inverts_roi` and `red_zone_ttl_risk_native`) or `cacheAction === "compact_first_or_native"` (without `/compact`): Complete directly in AGY (no offload — do NOT override `native_agy` unless the user explicitly requested Gemini Web).
  - `main` / `mk1` / `mk2`: **No extra `SKILL.md` read needed**—strictly obey every item in `plan.constraints` and execute `plan.commandTemplate` via `cli.mjs` (use PowerShell single quotes around `--goal '...'`; for `chat` / `4 Neon` tasks within 4 min, pass `--max-wait-sec 240` in a single `run_command` so it auto-backgrounds after 10s with **0 `schedule` polling**; use `NotificationTimeoutSeconds: 840` + `schedule` only for `Task+ZIP` >4 min, and `tokensave-harvest` first if a `TIMEOUT` preserves `conversationId`).
- **`goal` Suite**: Read `../gemini-web-tokensave-goal/SKILL.md` and strictly execute the 5-step convergence loop + 5 Safety Iron Gates (`init` -> `snapshot` -> `run` -> local verify -> `record`).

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

# Gemini Web TokenSave Auto — Unified Master Router (`/gemini-web-tokensave-auto`)

Use this skill as the **single default entry point** whenever you want the best quality-to-token ratio without manually deciding between `native AGY`, `main`, `mk1`, `mk2`, or `goal`.

## Step 1: Mandatory 0-AGY-Token Pre-Flight Classification
Before reading heavy workspace files or guessing which TokenSave mode to use, run the local deterministic classifier (`<plugin_root>` is 2 directories above this `SKILL.md`, i.e., `../../cli.mjs`):

```powershell
node "<plugin_root>/cli.mjs" tokensave-classify --goal '<user goal>' --workspace "<workspace_root>" --conversation-id "<current_conversation_id>" [--context-path "<path>"] [--git-diff-path "<subdir>"]
```
*(Or call MCP tool `gemini_web_tokensave_auto_plan` when loaded.)*

## Step 2: Execute Strictly According to `plan.recommendedSuite` & `plan.cacheZone`

### A. Three-Tier Cache & Anti-Drift Guard (`plan.cacheZone`)
- **`green` (`< 80k` context)**: Execute directly in the current session (100% context continuity, zero switching overhead).
- **`yellow` (`80k–140k` context)**: **Never mid-task hard-switch sessions** (protects against goal drift). Honor `priority: "speed"` for medium tasks to stay under `<90s` Prompt Cache TTL; once the current milestone completes, suggest `/compact`.
- **`red` (`>= 140k` context)**: **Do NOT launch a new multi-round `goal` loop inside a 140k+ session** (prevents ~140k cache-miss hits and attention decay). Offer two drift-free exits:
  1. **Preferred**: Ask the user to run `/compact` in-place (preserves exact thread with ~70% smaller context); OR
  2. **MK1 Verified Anchor Handoff**: Run `node "<plugin_root>/cli.mjs" tokensave-handoff --conversation-id "<id>" --repo "<workspace>" --goal-anchor "<immutable goal>" --output "<PROJECT_HANDOFF.md>"` to capture all 4 truth anchors (Immutable Goal, Verified Workspace File Paths, Ruled-Out Hypotheses, Next Action) before opening a fresh 28k session.

### B. Deterministic Suite Dispatch (`plan.recommendedSuite`)
1. **`native_agy`** (lightweight Q&A, single-file tweaks, or Git diff `< 100` routine lines):
   - Do **NOT** offload to Gemini Web — complete directly and swiftly in Antigravity.
2. **`main`** (read-only deep audits, heavy multi-file generation, `visual_qa` up to 10 images/batch, multimodal Office/due-diligence JSON-formatting decoupling):
   - Follow `../gemini-web-tokensave/SKILL.md` with `plan.suggestedTaskType` and `plan.suggestedParams` (e.g., `pack_zip: "auto"`, `output_format: "json"` for Office batches).
3. **`mk1`** (explicit session handoff/slicing or red-zone context guard):
   - Follow `../gemini-web-tokensave-mk1/SKILL.md`.
4. **`mk2`** (Git repository cross code review with `>= 100` changed lines):
   - Follow `../gemini-web-tokensave-mk2/SKILL.md` (always pass `--git-diff-path "<subdir>"` in multi-tool monorepos to avoid 256KB truncation).
5. **`goal`** (complex multi-round bug investigation, fix-and-verify convergence, 3D/game/system debugging):
   - Follow `../gemini-web-tokensave-goal/SKILL.md` with strict objective Exit Gate and Iron Gates.

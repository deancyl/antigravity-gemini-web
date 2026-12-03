# TokenSave 5-Mode Suite Guide

The TokenSave suite offloads heavy reading, long-form drafting, multimodal visual QA, and multi-file code generation to your independent **Gemini Web** quota while keeping Antigravity (AGY) as a thin, fast control plane.

## 1. Which Mode Should I Use?

**Default rule**: Just use **`/gemini-web-tokensave-auto <your task>`**. It runs a 0-AGY-Token local pre-flight classifier (`cli.mjs tokensave-classify`) in <100ms to pick the optimal mode:

| Mode | Trigger Condition | Typical AGY Token Savings |
| :--- | :--- | :---: |
| **`native_agy`** | Quick Q&A, single-file tweaks, or `< 100`-line routine Git diffs | Skips offload (faster) |
| **`/gemini-web-tokensave`** | Deep codebase audits, multi-file generation, `visual_qa` (up to 10 images/batch), Office/due-diligence JSON decoupling | **80%–92%** |
| **`/gemini-web-tokensave-mk1`** | Session handoff or main context reaching `>= 140k` red zone | **75%–85%** |
| **`/gemini-web-tokensave-mk2`** | Git repository cross code review (`>= 100` changed lines; always pass `--git-diff-path` in monorepos) | **85%–94%** |
| **`/gemini-web-tokensave-goal`** | Multi-round bug investigation, fix-and-verify convergence, 3D/game/system debugging | **70%–85%** |

## 2. Three-Tier Context & Prompt Cache Protection

| Context Size (`transcript.jsonl`) | Zone | Action |
| :--- | :---: | :--- |
| `< 80k` tokens | **Green** | Execute directly in the current session. |
| `80k – 140k` tokens | **Yellow** | Never mid-task hard-switch (avoids goal drift). Prefer `priority="speed"` (`<90s` lane) and run `/compact` after the milestone. |
| `>= 140k` tokens | **Red** | Blocks launching new multi-round `goal` loops. Recommends `/compact` first, or MK1 4-Anchor `HANDOFF.md` (`--goal-anchor` + `--ruled-out`) to start a fresh 28k session cleanly. |

## 3. Smart Context Packing & Multimodal Limits

- **`pack_zip: "auto"` (default)**: For `code`/`analyze` tasks with `>= 8` source files or `> 180KB`, automatically packs a clean `context-codebase.zip` (preserving directory trees without 512KB truncation). On `conversation_id` continuation, unchanged files are deduplicated via SHA-256 (`--force-reupload` to override).
- **Low-Signal Noise Filtering & Soft Budget Warning**: Recursive directory scans automatically skip low-signal files (`.tscn`, `.tres`, `.import`, `.lock`, lockfiles, `.min.js/.css`) unless explicitly passed as individual file paths, and emit an `oversizedWarning` when bundling `> 40` files or `> 400KB`.
- **Gemini Web 10-File Hard Cap**: Pure media/Office batches support up to **10 files per prompt** (`.png/.jpg/.webp/.pdf/.docx/.doc/.xlsx/.xls/.pptx/.csv/.rtf/.zip`, up to 50MB local guard). When a text/code bundle is also attached, direct media slots automatically cap at **9** (`9 + 1 = 10`).
- **0-Token Mechanical Citation Audit (`citationAudit`)**: Before returning to AGY, `materializeAndAuditOutput` verifies `file:line` citations in the prose report against real bundled/workspace line counts at 0 AGY tokens, surfacing any out-of-range lines or nonexistent paths in `citationAudit.suspects`.
- **Zero-Waste Section Reading & Post-Timeout Harvest**: Use `cli.mjs tokensave-section --task-id <id> --heading "<keyword>"` to extract one Markdown section, or `cli.mjs tokensave-harvest --task-id <id>` to recover a finished `/app/<id>` conversation after a timeout with 0 extra `4 Neon` quota.

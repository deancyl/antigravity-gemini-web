# Antigravity Gemini Web Plugin (`gemini-web`) — v1.4.1

An Antigravity plugin (MCP Server + 6 Skills + Zero-Search CLI Shim) that lets Antigravity use **Gemini Web (`gemini.google.com`)** capabilities directly via your own real installed Chrome browser — featuring isolated multi-account profiles, Pro-first smart routing, quota cooldown failover, and the full **TokenSave 5-Mode Suite** (`/gemini-web-tokensave-auto`, `/gemini-web-tokensave-goal`, `/gemini-web-tokensave`, `/gemini-web-tokensave-mk1`, `/gemini-web-tokensave-mk2`).

> **Full Documentation & Wiki**: See [docs/wiki/Home.md](./docs/wiki/Home.md) (ready for GitHub Wiki) for detailed TokenSave routing matrices, Dual-Brain Goal convergence guides, and Safety Iron Gates.

---

## Quick Install for Antigravity Agents

### Windows (PowerShell)
```powershell
git clone https://github.com/deancyl/antigravity-gemini-web "$env:USERPROFILE\.gemini\config\plugins\gemini-web"
cd "$env:USERPROFILE\.gemini\config\plugins\gemini-web"
.\install.ps1
```

### macOS / Linux
```bash
git clone https://github.com/deancyl/antigravity-gemini-web "$HOME/.gemini/config/plugins/gemini-web"
cd "$HOME/.gemini/config/plugins/gemini-web"
bash ./install.sh
```

After installation, Antigravity automatically discovers `~/.gemini/config/plugins/gemini-web`, exposing all 6 skills, `gemini_web_*` MCP tools, and the zero-search plugin CLI shim (`node "<plugin_root>/cli.mjs"`).

> **Prerequisites**: Node.js 20+ and Google Chrome (or Microsoft Edge) installed locally.

---

## TokenSave 5-Mode Suite (Save 75%–94% AGY Tokens Without Losing Quality)

| Skill | Role | Best For |
| :--- | :--- | :--- |
| **`/gemini-web-tokensave-auto`** | **Unified Master Router** | Default single entry point: 0-AGY-Token pre-flight classifier inspects live context size (`green <80k` / `yellow 80k–140k` / `red >=140k`), Git repo & diff size, and media attachments to pick `native_agy` / `main` / `mk1` / `mk2` / `goal`. |
| **`/gemini-web-tokensave-goal`** | **Dual-Brain Convergence Loop** | Hard multi-step bugs & regressions: Gemini Web (4 Neon) diagnoses & proposes patches → Antigravity critically reviews, applies atomically, and runs real local tests/probes → feeds condensed failure evidence (`need_files` / stderr / screenshots) back to the same `conversationId` until objective Exit Gate passes or circuit breaker halts cleanly. |
| **`/gemini-web-tokensave`** | **Main Offload Mode** | Heavy codebase audits, multi-file generation, `visual_qa` (aligned with Gemini Web's 10-file hard cap), Office/due-diligence JSON decoupling (`output_format: "json"`), and zero-waste section reading (`tokensave-section`). |
| **`/gemini-web-tokensave-mk1`** | **Zero-Token Session Handoff** | Builds a compact 4-anchor `HANDOFF.md` directly from compact `transcript.jsonl` (never `transcript_full.jsonl`), recent workspace file paths, and `git status` at 0 AGY tokens to prevent 200k+ context snowballing. |
| **`/gemini-web-tokensave-mk2`** | **Dual-Quota Cross Code Review** | Extracts secret-scrubbed `git diff` (with `--git-diff-path` monorepo scoping) at 0 AGY tokens for adversarial P0/P1/P2 review on Gemini Web's independent quota. |

---

## Key Engineering Highlights (v1.4.0)

- **Liveness-Aware Dual-Clock Timeout & Zero-Quota `tokensave-harvest` Recovery (New in v1.4.0)**:
  - Replaces rigid 300s fixed wall-clocks with a dual-clock watchdog: **idle-stall detection** (aborts dead generations after 150s–240s of zero text/thinking-step progress) paired with **dynamic hard ceilings** scaled by workload (360s Chat, 600s Task, 720s heavy ZIP, 900s Deep Research).
  - Live `stderr` heartbeats now stream real progress (`[tokensave] task=... status=running phase=streaming chars=14200 steps=5 elapsed=212s`).
  - If an extreme timeout still occurs *after* navigating to `/app/<id>`, the task preserves `recoverableConversationUrl` and **`cli.mjs tokensave-harvest --task-id <id>`** (or `--conversation-id <id>`) retrieves the finished report & artifacts at **0 extra `4 Neon` quota**.
- **DOM-Level Download Hygiene & Active-Task Shutdown Guard (New in v1.4.0)**:
  - Skips Gemini Web's per-code-block `Download code` buttons directly in the DOM (`code-block, .code-block, pre`) and cancels transient `gemini-code-*` downloads, eliminating spurious downloads and Chrome multi-download prompts.
  - `POST /api/shutdown` (`cli.mjs stop`) now refuses to kill another session's live tasks (HTTP 409 `ACTIVE_TASKS_RUNNING`); use `stop --drain` for graceful drain-then-exit or `stop --force` for emergency stop.
- **Low-Noise Packing & 0-Token Mechanical Citation Audit (New in v1.4.0)**:
  - Directory scans automatically skip low-signal files (`.tscn`, `.tres`, `.import`, `.lock`, lockfiles, `.min.js/.css`) while still honoring explicit file paths, and warn above `40 files` / `400KB`.
  - `auditReportCitations()` checks `file:line` references in generated reports against bundled/workspace line counts at **0 AGY tokens** (ignoring code fences) and flags out-of-range lines or missing files in `citationAudit.suspects`.
- **Unified CLI Contract (New in v1.4.0)**:
  - All CLI subcommands support `--flag=value`, `tokensave-status` supports positional `<id>`, `--task-id`, and `--wait` (re-attaching to live heartbeats), and failed commands consistently exit with non-zero status.
- **Five Code-Enforced Safety Iron Gates**:
  1. **Path & Whitelist Jail**: `allowedPaths` directory whitelist + hard block on `.git/`, `.env*`, keys, and secrets.
  2. **Anti-Truncation & Anti-Test-Tampering**: Blocks `>50%` suspicious deletions (`SUSPICIOUS_DELETION`) and net reduction of test/assertion counts (`TEST_TAMPERING`).
  3. **Destructive Command Blocklist**: `verify_cmd` rejects `git push`, `git reset --hard`, `git clean -f`, `rm -rf /`, `Remove-Item -Recurse -Force`, `reg`, `shutdown`, and `iex`.
  4. **Round-0 Baseline Snapshot & Auto-Rollback**: Every `goal` run snapshots original files before first mutation and rolls back cleanly on verification failure or circuit-breaker halt.
  5. **Objective Exit Gate**: Refuses verbal completion claims without real `verifyExitCode === 0` or `visualQaP0Count === 0`.
- **Smart Context Packing & Multimodal Alignment**:
  - `pack_zip: "auto"` automatically packs `>=8` code files or `>180KB` into a clean `context-codebase.zip` (preserving directory trees without 512KB truncation) and deduplicates unchanged files via SHA-256 on multi-turn continuation.
  - Supports both `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` (with trailing-whitespace-tolerant unique matching) and standard Unified Diff (`@@`) patches, plus static syntax checks for `.ts/.tsx`, `.js/.mjs/.cjs`, `.py`, `.ps1`, `.json`, and `.yaml/.yml`.
  - Enforces Gemini Web's real **10-file per prompt** cap (native `.png/.jpg/.webp/.pdf/.docx/.doc/.xlsx/.xls/.pptx/.csv/.rtf/.zip`) with dynamic upload-settle timeouts and ZIP-bomb protection.
- **Isolated Multi-Account Chrome Profiles & Anti-Abuse Guardrails**:
  - Clean login window (`gemini_web_login_account`) + silent `--headless=new` execution, Pro-first routing, per-`(account, mode)` quota cooldown failover, `StateStore.mutate` fault isolation, and 7-day automatic output TTL pruning.

---

## First-Time Usage

1. In Antigravity, sign into your Gemini Web account:
   > `/gemini-web login myaccount`
2. Complete Google Sign-In in the clean Chrome window that opens, confirm Gemini loads, then **close that Chrome window**.
3. Start using the suite:
   - `/gemini-web-tokensave-auto <describe your task>`
   - `/gemini-web-tokensave-goal <describe a hard bug to fix and verify>`
   - `/gemini-web-tokensave-mk2 review my uncommitted changes in src/`

## Privacy & Local Data

All browser profiles (`data/profiles/`), cookies, runtime state (`data/state.json`), goal snapshots (`data/goals/`), generated media (`data/outputs/`), and logs (`logs/`) stay strictly on your local machine and are excluded by `.gitignore`.

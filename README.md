# Antigravity Gemini Web Plugin (`gemini-web`) — v1.7.0

An Antigravity plugin (MCP Server + 6 Skills + Zero-Search CLI Shim) that lets Antigravity use **Gemini Web (`gemini.google.com`)** capabilities directly via your own real installed Chrome browser — featuring isolated multi-account profiles, configurable `pro_first` / `lowest_first` smart routing, quota cooldown failover, committed-media double-charge protection, Windows-hardened atomic writes & non-blocking async verification, loopback read-only `/ui` diagnostics, and the full **TokenSave 5-Mode Suite** (`/gemini-web-tokensave-auto`, `/gemini-web-tokensave-goal`, `/gemini-web-tokensave`, `/gemini-web-tokensave-mk1`, `/gemini-web-tokensave-mk2`).

> **Full Documentation, Wiki & Changelog**: See [CHANGELOG.md](./CHANGELOG.md) (plain-Chinese + technical details through `v1.7.0`) and [docs/wiki/Home.md](./docs/wiki/Home.md) for TokenSave routing matrices, Dual-Brain Goal convergence guides, and Safety Iron Gates.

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

## Key Engineering Highlights (v1.7.0)

- **Reliability, Security & Modular Architecture (`v1.7.0`)**:
  - Windows lock-safe atomic writes (`EPERM`/`EBUSY`/`EACCES` retry + tmp cleanup), top-level orphan `.tmp` startup sweeping, cross-process `withFileLock` for `project-sessions.json`, and full `AbortController` timeouts across daemon, client, and in-page fetches.
  - Non-blocking async `applyStagedFilesAsync` / `runVerifyCommandAsync` (with Windows `taskkill /T /F` timeout cleanup) and async `cleanupWindowlessProfileProcesses`, automatic `pruneLogs(14d, 50MB)`, and terminal-task `savedTokenSaveMeta` slimming.
  - Inline secret & private-key redaction inside `buildGitDiffBundle`, hardened `assertSafeVerifyCommand` (relative `rm -rf`, `Set-Content`/`Out-File`, destructive inline scripts), unified version SSOT (`1.7.0` read from `plugin.json`), and clean modular splits across `src/tokensave/*`, `src/routes/*`, `src/engine/*`, and `tests/*.test.ts` (**91/91 PASS**).

- **Five Code-Enforced Safety Iron Gates**:
  1. **Path & Whitelist Jail**: `allowedPaths` directory whitelist + hard block on `.git/`, `.env*`, keys, and secrets.
  2. **Anti-Truncation, Anti-Redaction & Anti-Test-Tampering**: Blocks `>50%` suspicious deletions (`SUSPICIOUS_DELETION`), newly written `[REDACTED...]` placeholders (`REDACTED_PLACEHOLDER_WRITEBACK`), and net reduction of test/assertion counts (`TEST_TAMPERING`).
  3. **Destructive Command Blocklist**: `verify_cmd` rejects `git push`, `git reset --hard`, `git clean -f`, `rm -rf /`, `Remove-Item -Recurse -Force`, `reg`, `shutdown`, and `iex`.
  4. **Round-0 Baseline Snapshot & SHA-256 Rollback Guard**: Snapshots original files before mutation, auto-injects workspace `.venv`/`venv` for verification, compacts logs while saving `verify-full.log`, and skips concurrently edited files during rollback (`rollbackConflicts`).
  5. **Objective Exit Gate**: Refuses verbal completion claims without real `verifyExitCode === 0` or `visualQaP0Count === 0`.
- **Smart Context Packing, CLI-First Execution & ROI Gates**:
  - `pack_zip: "auto"` packs `>=8` code files or `>180KB` into `context-codebase.zip` with SHA-256 continuation deduplication, plus `reportReadHint` (`short_report_read_full` for `<=180`-line reports) and CLI-first `--max-wait-sec 240` single-wait execution.
  - Supports `SEARCH/REPLACE` (with `findClosestPatchHint` on miss) and Unified Diff (`@@`) patches, static syntax checks (`.ts/.tsx`, `.js/.mjs/.cjs`, `.py`, `.ps1`, `.json`, `.yaml/.yml`), and Gemini Web's 10-file multimodal cap with image `naturalWidth > 0` readiness checks.
  - Includes `tokensave-roi` honest AGY-side token accounting, `tokensave-harvest` zero-quota recovery, `tokensave-brief` subagent onboarding, and inner-container (`message-content` / `.model-response-text`) DOM extraction priority.
- **Compliant Multi-Account Chrome Profiles, `lowest_first` Routing & Diagnostics**:
  - Clean login window + minimized real-browser execution (`windowMode: "minimized"`), human-paced interaction, in-page `Redo → Try again` whitelist guard, and Shadow-Tab recovery.
  - Supports `pro_first` (default) and opt-in `lowest_first` tier-conservation routing (`free → plus → unknown → pro → ultra` for `chat+Auto`/`image`), `Helium`/`Carbon`/`Hydrogen` alignment, committed media failover guard (`generationCommitted`) preventing double-charged retries, per-`(account, mode)` quota cooldowns, MCP in-process daemon hosting, loopback `GET /api/diagnostics` + `GET /ui`, and read-only `complianceAndPrivacyTips` (zero private gRPC endpoints, zero automated account-setting edits or DOM chat deletion).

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

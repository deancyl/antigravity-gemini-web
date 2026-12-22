# Changelog

All notable changes to `gemini-web-bridge` (Antigravity Gemini Web Plugin) are documented in this file.

## [1.6.3] - 2026-12-22

### Added
- **Committed Media Generation Failover Guard** (`src/gemini-engine.ts`):
  - Added `shouldFailoverOnGenerationError` and `generationCommitted` metadata so `image` / `video` failures after a real `/app/<id>` conversation exists (or `missing_media_after_ready`) never cross-account retry and double-spend media quota — surfacing a zero-quota `tokensave-harvest` hint instead.
  - Marked `missing_media_after_ready` as `retryable: false` and expanded `MEDIA_QUOTA_OR_CAPACITY_RE` for `try again tomorrow`, `resets tomorrow`, `明天再试`, and `今日.*上限` / `(视频|图片)生成.*上限`.
- **`Helium` / `Carbon` / `Hydrogen` Model Alignment** (`config/selectors.json`, `src/gemini-engine.ts`, `src/account-router.ts`):
  - Added `Helium` to `modelPickerButton` and `inferAccountTier`.
  - Extended `resolveEffectiveModelForMode` with ordered `modelCandidates` (`["Everyday help", "Helium", "Hydrogen", "Auto"]`) for `video` mode and broadened graceful `MODEL_NOT_FOUND` fallback to `/deeper analysis|neon|carbon|helium|hydrogen/i`.
- **Opt-In `lowest_first` Tier-Conservation Routing** (`src/types.ts`, `src/account-router.ts`):
  - Extended `RoutingPolicy` with `"lowest_first"` (default remains `"pro_first"`) and `AccountTier` with `"ultra"` and `"plus"`. Under `lowest_first`, `chat+Auto` / `image` route `free -> plus -> unknown -> pro -> ultra`, while `task` / `video` / `deep_research` / `canvas` and explicit non-Auto models route `ultra -> pro -> plus -> unknown -> free`.
- **Read-Only Compliance & Privacy Hygiene Hints** (`src/cli.ts`, `src/daemon.ts`):
  - Added read-only `complianceAndPrivacyTips` in `cli.mjs doctor` and a matching official Google Activity link in `GET /ui`. Strictly zero private gRPC endpoints, zero automated account-setting mutations, and zero automatic DOM chat deletion (preserving `tokensave-goal` reuse and `tokensave-harvest` recovery).

### Verified
- Added 4 `v163-*` TDD tests (`npm run build && npm test`: `85/85 PASS`).

## [1.6.2] - 2026-12-11

### Fixed
- **Stalled Fallback Cold-Reset & Default-Model Guard** (`src/gemini-engine.ts`, `src/daemon.ts`, `src/types.ts`):
  - Pending-response fallback (`Chat+Neon` -> `Task+Neon` -> `Chat+Auto`) now passes `forceNewChat: true` to reload a clean `/app` session instead of retrying on the stalled page, and enables `allowDefaultModelFallback: true` on the final `Chat+Auto` fallback.
  - Deduplicated visible model names in `selectModelOnPage` (`Set<string>`) so `MODEL_NOT_FOUND` no longer repeats the model list multiple times, and added menu-open polling before enumerating items.
- **`inspectCapabilities` Empty List Fallback** (`src/gemini-engine.ts`):
  - Added menu polling + retry click on cold start and falls back to `lastModelList` (`modelsFromCache: true`) when live DOM enumeration yields zero models.
- **CLI Failure Visibility** (`src/cli.ts`):
  - `tokensave-run` now emits a compact `[tokensave] failed [<code>]: <message>` line to `stderr` on failure so host task wrappers never hide the root cause behind progress heartbeats.

### Added
- **Inner Response Container Priority** (`config/selectors.json`): Prioritized `message-content` and `.model-response-text` ahead of `model-response` to keep outer Task UI labels out of extracted text.
- **Image Preview Readiness & Redaction Writeback Guard** (`src/gemini-engine.ts`, `src/tokensave.ts`):
  - `hasAttachmentRendered` checks `img.complete && img.naturalWidth > 0` for uploaded image previews before sending.
  - `auditStagedFiles` blocks newly introduced `[REDACTED...]` placeholders (`REDACTED_PLACEHOLDER_WRITEBACK`).
- **Skill CLI Quick-Ref** (`skills/gemini-web-tokensave*/SKILL.md`): Added inline `cli.mjs` subcommand/flag quick-ref and reinforced honoring `native_agy` classification unless explicitly overridden.

### Verified
- Added 3 `v162-*` TDD tests (`npm run build && npm test`: `81/81 PASS`).

## [1.6.1] - 2026-12-10

### Added
- **`reportReadHint` in TokenSave Digests** (`src/tokensave.ts`): `compactTokenSaveDigestForOutput` now emits `reportReadHint: "short_report_read_full"` when `reportLines <= 180` (and `"use_tokensave_section"` otherwise), preventing partial `read_file` truncation on concise reports.
- **CLI-First & Single-Wait Execution Guidance** (`skills/gemini-web-tokensave-auto/SKILL.md`, `skills/gemini-web-tokensave/SKILL.md`, `src/cli.ts`):
  - Explicitly prioritizes `cli.mjs` over lazy-loading `.json` MCP schemas when shell execution is available, and skips `tokensave-classify` when the user explicitly requests Gemini Web / a specific model.
  - Guides standard `< 4 min` tasks to pass `--max-wait-sec 240` in a single background `run_command` instead of multi-turn `schedule` polling loops (preserving MCP's `140000ms` safety cap below the 180s transport timeout).

### Verified
- Added `v161-digest-hint-and-skill-sync` regression test (`npm run build && npm test`: `78/78 PASS`).

---

## [1.6.0] - 2026-12-10

### Added
- **Smart Verify Log Compaction & Full Log Persistence** (`src/tokensave.ts`, `src/types.ts`):
  - Added `compactVerifyOutput` to preserve error/traceback context while bounding verify output size, persisting full raw output to `verify-full.log` (`verify.fullLogPath`) and tagging `ETIMEDOUT` (`verify.timedOut`).
- **Workspace Virtualenv Injection** (`src/tokensave.ts`):
  - Added `resolveWorkspaceVenvEnv` for `runVerifyCommand` (case-preserving `Path`/`PATH` prepend, `VIRTUAL_ENV` injection, `PYTHONHOME` cleanup) so local `.venv`/`venv` test suites run without manual activation.
- **SHA-256 Rollback Drift Guard** (`src/tokensave.ts`, `src/tokensave-orchestrator.ts`):
  - `restoreFromBackup` compares current file SHA-256 against `lastAppliedSha256` and preserves post-apply manual edits (`force: false` returns `rollbackConflicts` / `skippedConflicts`), while mid-write crash recovery uses `force: true`.
- **Closest Patch Anchor Hint** (`src/tokensave.ts`):
  - Added `findClosestPatchHint` (high-entropy anchor + normalized line-overlap scoring) for clearer diagnostics when `SEARCH/REPLACE` patch blocks fail to match.
- **Loopback Diagnostics & Read-Only Dashboard** (`src/daemon.ts`, `src/daemon-client.ts`, `src/cli.ts`):
  - Added `GET /api/diagnostics` and zero-build `GET /ui` dashboard (explicitly returning `404` on proxy headers `x-forwarded-for`, `forwarded`, `cf-connecting-ip`, `x-real-ip`, `via`).
  - Added `POST /api/guard/reset` (`x-bridge-token` guarded) and enriched `cli.mjs doctor` + `cli.mjs guard-reset`.

### Verified
- Added 5 `v16-*` TDD tests (`npm run build && npm test`: `77/77 PASS`).

---

## [1.5.1] - 2026-12-08

### Added
- **Human-Paced Browser Interaction & Anti-Bot Hardening** (`src/gemini-engine.ts`, `src/chrome-manager.ts`, `src/execution-guard.ts`, `config/config.example.json`):
  - Humanized typing/newline cadence, randomized trajectory pointer movement, and serial backoff / consecutive failure circuit-breaking for heavy media generation.
- **Banner / Menu White-List & MIME-Safe Clipboard Extraction** (`src/gemini-engine.ts`, `config/selectors.json`):
  - Scoped quota/error banner detection away from sidebar history navigation, added strict whitelist filtering for `Redo` -> `Try again` retries (excluding side-effect items such as model switching), and enforced `text/*` MIME filtering on clipboard reads.
- **Shadow-Tab Media Recovery & Hybrid New-Chat Reuse** (`src/gemini-engine.ts`):
  - Supports pre-request session snapshot & Shadow Tab harvesting when heavy async rendering stalls, plus bounded `New chat` reuse (`< 5` turns) before cold navigation reset.
- **Cold/Hot State Pruning & Externalization** (`src/storage.ts`, `src/daemon.ts`, `src/types.ts`):
  - Externalizes oversized responses (`> 2000` chars) to `response-full.txt` with on-demand hydration and startup history pruning.

---

## [1.5.0] - 2026-12-04

### Added
- **MCP In-Process Daemon Hosting & Clean Launchers** (`src/mcp-server.ts`, `src/daemon-client.ts`):
  - Hosts the HTTP daemon in-process (`makeInProcessDaemonHost` / `hostDaemonIfAbsent`), removing legacy `wscript` / `schtasks` / `Win32_Process.Create` / `-ExecutionPolicy Bypass` heuristics.
- **Restart Interrupted Task Auto-Recovery (`recovering`)** (`src/daemon.ts`, `src/cli.ts`):
  - Automatically recovers interrupted `tokensave` tasks holding an active `conversationId`/`conversationUrl` at zero extra quota on daemon startup.
- **Code-Level ROI Gates & `tokensave-roi`** (`src/tokensave-orchestrator.ts`, `src/tokensave.ts`, `src/cli.ts`):
  - Routes interactive local UI/unit-test iterations to `native_agy`, adds Prompt-Cache TTL risk gating, and introduces `tokensave-roi` + `tokensave-brief`.

### Verified
- Standalone release tree build & tests (`63/63 PASS`).

---

## [1.4.3] - 2026-12-03

### Fixed
- Replaced PowerShell `-EncodedCommand` launcher paths with pure-ASCII VBS / file-based scripts and added `daemon --help` + single-instance reuse guard (`59/59 PASS`).

---

## [1.4.2] - 2026-12-03

### Added
- Red-zone subagent routing, CLI `apply` / path resolution fixes, harvest ledger restore, streaming grace, and lock visibility.

---

## [1.4.1] - 2026-12-03

### Added
- JIT classify constraint injection, slimmed `SKILL.md` templates, Chat high-thinking default, and refusal escalation.

---

## [1.4.0] - 2026-12-03

### Added
- Dual-clock liveness timeout, zero-quota `tokensave-harvest`, DOM download filtering, active-task shutdown guard, and 0-token citation audit.

---

## [1.3.0] - 2026-12-03

### Added
- Full **TokenSave 5-Mode Suite** (`tokensave-auto`, `tokensave-goal`, `tokensave`, `tokensave-mk1`, `tokensave-mk2`), 5 code-enforced safety iron gates, smart ZIP context packing, and Wiki documentation (`docs/wiki/`).

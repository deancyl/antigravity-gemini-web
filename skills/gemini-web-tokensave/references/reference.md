# Gemini Web TokenSave — Detailed Reference & Architecture

This reference holds the full routing tables, model policies, and Office/multimodal batch details offloaded from `SKILL.md` to keep everyday context minimal. Read selectively only when needed.

## 1. Adaptive `Task` vs `Chat` Routing & Model Defaults (`mode="auto"`)
- **Chat (attachment-free)**: Defaults to `4 Neon (Deeper analysis)` with `thinking_level: "high"` (0 extra AGY tokens; only lowers if explicitly passed `--thinking-level`).
- **Chat (with attachments `.md`/`.png`/`.patch`)**: Uses `Auto` by default to avoid Gemini Web's `Chat + 4 Neon + Attachment` `<pending-response>` hang (~50–80s). Pass `--priority quality` or `--mode task` to force `Task + 4 Neon`.
- **Chat short-refusal self-heal**: If `Chat` returns a `<600`-char refusal (`MODEL_REFUSAL`), the daemon transparently escalates once to `Task + 4 Neon`.
- **Task routing triggers**: `code`/`handoff`, `analyze`/`draft`/`general` with attachments or `extract_files=true`, `review` with `>= 500` changed lines or extra `context_paths`, `summarize` (`>120KB` / `>10` files), `transform` (`>80KB` / `>8` files), `visual_qa` with heavy source bundles (`>40KB`).

## 2. Smart Context Packing, Citation Audit & Office Decoupling
- **`pack_zip: "auto"`**: Automatically packs `>= 8` files or `> 180KB` (`code`/`analyze`) into `context-codebase.zip`, deduplicates unchanged files via SHA-256 on `conversation_id` continuation (`--force-reupload` to override), and excludes low-signal files (`.tscn`, `.tres`, `.import`, `.lock`, lockfiles, `.min.js/.css`) on directory scans while honoring explicit file paths.
- **0-Token `citationAudit`**: `materializeAndAuditOutput` verifies `file:line` references in the prose report against bundled/workspace line counts and flags mismatches in `citationAudit.suspects`.
- **Office / Due-Diligence Batch Decoupling**: Offload template reading + prose drafting to Gemini Web with `--output-format json` (`report.json`), populate Word/Excel locally via a thin script (preserving fonts, text-format IDs, fit-to-page), then pass up to 10 rendered PNGs per batch to `task_type="visual_qa"`.
- **Dual-Track Task Artifacts**: Downloadable `.md` guides are promoted into `savedReportPath`; `.zip` codebases and modified files are safely unpacked into `staged/` (blocking Zip-Slip and `gemini-code-*` transient downloads).

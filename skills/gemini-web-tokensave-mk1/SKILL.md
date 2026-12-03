---
name: gemini-web-tokensave-mk1
description: >-
  Zero-AGY-Token cross-quota session handoff (/gemini-web-tokensave-mk1): leverages
  Antigravity's plaintext local session directory (~/.gemini/antigravity/brain/<id>/) so
  the local daemon builds a compact HANDOFF.md directly from transcript.jsonl (never
  transcript_full.jsonl), artifacts, and git status/diff --stat at 0 AGY tokens, then
  hands off ongoing work to Gemini Web's separate quota (Task mode) and brings back a
  compact Handoff Back Summary + staged files for seamless continuation.
---

# Gemini Web TokenSave MK1 — Zero-Token Session Handoff (`/gemini-web-tokensave-mk1`)

Antigravity (AGY) and Gemini Web (`gemini.google.com`) carry **two independent quotas**.
When AGY is running low on quota, hitting context bloat, or facing a heavy next phase,
this skill hands your live session context directly to Gemini Web **without burning AGY
tokens to summarize or re-read history**.

## How MK1 Works (Zero-AGY-Token Handoff)

1. **Direct Local Extraction (0 AGY Tokens)**:
   - Pass `task_type: "handoff"` and `handoff_conversation_id: "<current_or_target_conv_id>"`
     (plus optional `git_diff_repo: "<workspace_root>"` and `context_paths: [...]`) to
     `gemini_web_tokensave_run`.
   - The local Node.js daemon reads ONLY the compact `transcript.jsonl` under
     `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
     (**NEVER touches `transcript_full.jsonl`**), strips bulky tool outputs, lists existing
     `.md` artifacts, captures `git status --short` + `git diff --stat`, and writes a clean
     `HANDOFF.md` automatically.
2. **Independent Quota Continuation (Gemini Web `Task` Mode / `4 Neon` Default)**:
   - `task_type: "handoff"` routes to Gemini Web native **`Task` mode** with **`4 Neon` (`Deeper analysis`)** by default (Pro-first, transparent
     fallback to `chat` under `mode: "auto"` if all Pro `task` quotas are cooling; override with `--model` / `--thinking-level` if desired).
   - Gemini Web continues directly from `HANDOFF.md` without redoing completed steps and ends
     with a structured `## Handoff Back Summary`.
3. **Seamless Return to Antigravity**:
   - Full output is saved atomically to `savedReportPath` (and optional `staged/` when
     `extract_files: true`).
   - AGY receives only the ~300–500 token compact digest (`summary`, `headings`, `audit`,
     `tokenLedger`).
   - For code changes, review via `gemini_web_tokensave_apply(dry_run=true)` and apply
     atomically with `dry_run=false` + `verify_cmd` + `rollback_on_verify_fail=true`.

## Mandatory Rules

1. **NEVER read `transcript_full.jsonl` or ask AGY to manually summarize the whole session**
   before calling MK1 — let the daemon extract `HANDOFF.md` from `transcript.jsonl` at 0 AGY tokens.
2. **120k–150k Proactive Milestone Slicing (Mega-Project Invariant)**: For multi-phase/multi-day projects,
   do NOT let one AGY session snowball to 300k–500k tokens. At each Phase boundary or ~120k–150k context,
   generate a local 0-token checkpoint without even calling the cloud:
   `node "<plugin_root>/cli.mjs" tokensave-handoff --conversation-id "<conv_id>" --repo "<workspace>" --output "<PROJECT_HANDOFF.md>" --max-turns 16` (`<plugin_root>` is 2 directories above this `SKILL.md` — never search for `cli.js`)
   Then either open a fresh 28k AGY session referencing `PROJECT_HANDOFF.md` or feed it to Gemini Web.
3. **Keep `handoff_max_turns` focused** (default `12`; use `6-10` for long noisy sessions). The builder automatically grants higher character budgets to the latest 4 events, inlines the latest core artifact summary (preferring `walkthrough.md`), extracts recently edited/created local workspace file paths into `## Recent Workspace Files` (critical for office/non-code sessions with 0 `.md` artifacts), and surfaces `handoffMeta` (`turnsIncluded`, `bytes`, `truncated`, `artifactInlined`) in the compact digest.
3. **Zero-Echo Return**: Present only the concise 3–5 bullet `Handoff Back Summary`,
   `savedReportPath` link, `conversationId` (for further cloud relay turns), and `tokenLedger`.
4. **Fail-Fast CLI Fallback (Zero-Polling, Zero-Tempfile Flags)**: If the host MCP process has not
   reloaded yet (`Tool ... not found`), do NOT inspect source code and do NOT write a temp JSON file for simple goals — invoke direct flags:
   `node "<plugin_root>/cli.mjs" tokensave-run --task-type handoff --handoff-conversation-id "<conv_id>" --git-diff-repo "<repo>" --output "<report.md>" --goal '<goal>'`
   (falls back to `<payload.json>` for multi-line goals; supports `tokensave-apply --task-id <id> --workspace-root <repo> --dry-run|--apply --verify-cmd "<cmd>"`; polls locally at 0 AGY tokens with `stderr` heartbeats — set `NotificationTimeoutSeconds: 330` and **never** add manual `schedule`, `cli.mjs status`, or repeated `tokensave-status` turns).
5. **Prompt Cache Protection**: When handing off from a large AGY session (`> 80k` tokens), either end the turn cleanly or delegate the MK1 call to a lightweight `self` subagent so the main session's Prompt Cache is not wasted while waiting >120s.

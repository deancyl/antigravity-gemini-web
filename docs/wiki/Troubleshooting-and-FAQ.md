# Troubleshooting & FAQ

## 1. Zero-Search CLI Shim (`cli.mjs`)
If the Antigravity host has not reloaded newly added MCP tools yet, invoke the zero-dependency shim in the plugin root directly:
```powershell
node "<plugin_root>/cli.mjs" status
node "<plugin_root>/cli.mjs" tokensave-classify --goal '...' --workspace "<repo>"
```
`cli.mjs` automatically resolves either `./dist/src/cli.js` (standard install) or the path configured in `./mcp_config.json` (dev install) without any directory searching.

## 2. Windows PowerShell Smart Quotes
In Windows PowerShell, Chinese curly double quotes (`“` / `”`) are parsed as string delimiters inside `"..."` and can split `--goal` arguments.
- **Fix**: Wrap `--goal '...'` in **single quotes**, or pass `--payload <file.json>` / MCP JSON directly.

## 3. Long Task Waiting, Live Heartbeats & Zero-Quota `tokensave-harvest`
- `cli.mjs tokensave-run` uses a dual-clock watchdog (aborts dead generations after 150s–240s of zero progress, while allowing active `Task` runs up to 600s–720s) and writes real phase/character heartbeats to `stderr` every ~30s (`[tokensave] task=... status=running phase=streaming chars=14200 elapsed=212s`) while keeping `stdout` strictly pure JSON.
- Pass `--quiet` if you want zero `stderr` output in strict scripts.
- For heavy `Task + ZIP` runs, set `NotificationTimeoutSeconds: 600` so you do not waste turns checking status prematurely.
- If you disconnect or started `--async`, re-attach to live heartbeats with `node "<plugin_root>/cli.mjs" tokensave-status --task-id <id> --wait`.
- If a long web task times out *after* opening `/app/<id>`, **do not re-run the prompt**: run `node "<plugin_root>/cli.mjs" tokensave-harvest --task-id <id>` (or `--conversation-id <conv_id>`) to pull down the completed report & artifacts at **0 extra `4 Neon` quota**.

## 4. Safe Daemon Stop Across Concurrent Sessions
`cli.mjs stop` refuses to kill the daemon (`409 ACTIVE_TASKS_RUNNING`) if another session has an active task running. Use `cli.mjs stop --drain` to wait for active tasks to finish before exiting, or `cli.mjs stop --force` only in emergencies.

## 5. Monorepo `git diff` Truncation
In multi-tool monorepos, always pass `--git-diff-path "<subdir>"` (or MCP `git_diff_paths: ["<subdir>"]`) during `/gemini-web-tokensave-mk2` reviews so unrelated workspace changes never trigger the 256KB patch limit. Check `gitDiffMeta.truncated` in the compact digest.

## 6. Google Sign-In Blocked ("This browser or app may not be secure")
Always sign in via `gemini_web_login_account` (or `cli.mjs login <account>`), which opens a completely clean, un-instrumented Chrome window. Close the window once Gemini loads; subsequent runs operate silently in `--headless=new` mode.

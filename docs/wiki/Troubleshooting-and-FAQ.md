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

## 3. Long Task Waiting & Heartbeats
- `cli.mjs tokensave-run` polls locally at 0 AGY tokens and writes a lightweight heartbeat to `stderr` every ~30s (`[tokensave] task=... status=running elapsed=90s`) while keeping `stdout` strictly pure JSON.
- Pass `--quiet` if you want zero `stderr` output in strict scripts.
- For heavy `Task + ZIP` runs, set `NotificationTimeoutSeconds: 330` so you do not waste turns checking status prematurely.

## 4. Monorepo `git diff` Truncation
In multi-tool monorepos, always pass `--git-diff-path "<subdir>"` (or MCP `git_diff_paths: ["<subdir>"]`) during `/gemini-web-tokensave-mk2` reviews so unrelated workspace changes never trigger the 256KB patch limit. Check `gitDiffMeta.truncated` in the compact digest.

## 5. Google Sign-In Blocked ("This browser or app may not be secure")
Always sign in via `gemini_web_login_account` (or `cli.mjs login <account>`), which opens a completely clean, un-instrumented Chrome window. Close the window once Gemini loads; subsequent runs operate silently in `--headless=new` mode.

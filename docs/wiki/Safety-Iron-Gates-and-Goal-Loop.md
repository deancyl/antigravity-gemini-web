# Safety Iron Gates & Dual-Brain Goal Loop

`/gemini-web-tokensave-goal` pairs **Gemini Web (4 Neon)** as the cloud diagnosis/patch brain with **Antigravity** as the local critical reviewer, safe atomic patcher, and empirical verifier.

## Five Code-Enforced Safety Iron Gates

All five guardrails are enforced in TypeScript code (`src/tokensave.ts` & `src/tokensave-orchestrator.ts`), never relying on prompt compliance alone:

1. **Path & Whitelist Jail**:
   - All writes validate `assertInsideBaseDir(workspaceRoot, target)` (blocking symlink escapes and Windows reserved device names).
   - `--allowed-path` / `allowed_paths` restricts mutations to specific subdirectories (critical in multi-tool monorepos).
   - `.git/**`, `.env*`, `*.key`, `*.pem`, `config.json`, `daemon.json`, and `state.json` are unconditionally unwriteable.
2. **Anti-Truncation & Anti-Test-Tampering**:
   - Modifying an existing `>= 40`-line file with `> 50%` line deletion triggers `error:SUSPICIOUS_DELETION`.
   - Reducing test case or assertion counts (`test(`, `it(`, `def test_`, `assert`, `expect(`) inside test files triggers `error:TEST_TAMPERING` — preventing models from "fixing" failing tests by deleting them.
3. **Destructive Command Blocklist**:
   - `assertSafeVerifyCommand` blocks `git push`, `git reset --hard`, `git clean -f`, `git checkout -- .`, `rm -rf /`, `Remove-Item -Recurse -Force`, `del /s /q`, `format`, `reg add/delete`, `shutdown`, `Invoke-Expression`/`iex`, and remote pipe-to-shell commands.
4. **Round-0 Baseline Snapshot & Auto-Rollback**:
   - `tokensave-goal snapshot` saves original files to `data/goals/<goalId>/baseline/` before first edit.
   - Any failed `verify_cmd` rolls back automatically; `tokensave-goal rollback --goal-id <id>` restores the entire Round-0 baseline cleanly.
5. **Objective Exit Gate & Dual-Factor Circuit Breaker**:
   - `tokensave-goal record --passed` rejects verbal claims without real proof (`--verify-exit-code 0` or `--visual-qa-p0 0`).
   - `evidence` rounds (`need_files` requests from Gemini Web) do not consume stagnation counts.
   - Consecutive failed `edit` rounds with identical normalized `errorSignature` and no reduction in `failedChecks` (or `k-2` oscillation) trigger `halted_stagnant` immediately.

## CLI Quick Reference

```powershell
# 1. Initialize goal with objective exit criteria and path whitelist
node "<plugin_root>/cli.mjs" tokensave-goal init --goal 'Fix pricing bug' --workspace "<repo>" --exit-criteria 'npm test exits 0' --allowed-path src --max-rounds 4

# 2. Snapshot Round-0 baseline before first edit
node "<plugin_root>/cli.mjs" tokensave-goal snapshot --goal-id "<gid>" --file src/pricing.js

# 3. Record empirical verification result after each round
node "<plugin_root>/cli.mjs" tokensave-goal record --goal-id "<gid>" --changed-file src/pricing.js --verify-cmd 'npm test' --verify-exit-code 0 --passed

# 4. Roll back to Round-0 baseline anytime
node "<plugin_root>/cli.mjs" tokensave-goal rollback --goal-id "<gid>"
```

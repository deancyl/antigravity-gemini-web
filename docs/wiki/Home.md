# Antigravity Gemini Web Plugin Wiki (`v1.7.0`)

Welcome to the documentation hub for **Antigravity Gemini Web Bridge** — a local-first MCP server, 6-skill suite, and zero-search CLI shim that connects Antigravity to **Gemini Web (`gemini.google.com`)** using your own Chrome/Edge browser.

> Latest release highlights (`v1.7.0`, including Windows lock-safe atomic writes & orphan `.tmp` sweeping, cross-process file lock, full `fetch` timeouts, inline git-diff secret redaction, async non-blocking verification, log rotation, version SSOT, and modular splits of `tokensave` / `daemon` / `gemini-engine` / tests): see **[CHANGELOG.md](../../CHANGELOG.md)**.

## Documentation Map

1. **[TokenSave 5-Mode Suite Guide](./TokenSave-Suite-Guide.md)**
   - How `/gemini-web-tokensave-auto`, `/gemini-web-tokensave-goal`, `/gemini-web-tokensave`, `/gemini-web-tokensave-mk1`, and `/gemini-web-tokensave-mk2` work together.
   - Adaptive `Task` vs `Chat` routing, `pack_zip: "auto"`, 10-file multimodal alignment, and 3-tier cache protection (`green` / `yellow` / `red`).
2. **[Safety Iron Gates & Dual-Brain Goal Loop](./Safety-Iron-Gates-and-Goal-Loop.md)**
   - The 5 code-enforced safety boundaries (`allowedPaths`, anti-test-tampering, destructive command blocklist, Round-0 rollback, objective Exit Gate).
   - How `tokensave-goal` converges hard bugs without infinite loops or hallucinated completion.
3. **[Troubleshooting & FAQ](./Troubleshooting-and-FAQ.md)**
   - Clean login flow, multi-account failover, Windows PowerShell quoting tips, and `cli.mjs` zero-search fallback.

## Quick Architecture Overview

```mermaid
flowchart LR
    AGY["Antigravity (Thin Control Plane)"] --> Auto["/gemini-web-tokensave-auto\n(0-Token Pre-flight Classifier)"]
    Auto -->|Small task| Native["Native AGY (Skip Offload)"]
    Auto -->|Heavy Read/Gen/Visual QA| Main["/gemini-web-tokensave\n(pack_zip=auto / JSON / Section)"]
    Auto -->|Context >=140k| MK1["/gemini-web-tokensave-mk1\n(4-Anchor HANDOFF.md)"]
    Auto -->|Git Diff >=100 lines| MK2["/gemini-web-tokensave-mk2\n(--git-diff-path Cross Review)"]
    Auto -->|Multi-round Bugfix| Goal["/gemini-web-tokensave-goal\n(State Machine + 5 Iron Gates)"]
    Main & MK1 & MK2 & Goal --> Daemon["Local HTTP Daemon + Playwright CDP"]
    Daemon --> Web["Gemini Web (4 Neon / Auto)"]
```

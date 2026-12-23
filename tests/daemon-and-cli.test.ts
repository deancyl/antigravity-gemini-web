import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearAccountQuotaCooldown,
  findNextStaleAccountForReconcile,
  findStaleFallbackAccounts,
  inferAccountTier,
  isTierStale,
  recordAccountQuotaCooldown,
  resolveAccountCandidates,
} from "../src/account-router.js";
import { detectBrowserExecutable } from "../src/browser-finder.js";
import { ChromeManager } from "../src/chrome-manager.js";
import {
  evaluateShutdownGuard,
  normalizeTokenSaveApplyBody,
  normalizeTokenSaveRunBody,
  startDaemon,
} from "../src/daemon.js";
import { ExecutionGuard } from "../src/execution-guard.js";
import {
  buildConversationUrl,
  classifyMediaOutcome,
  evaluateLivenessTimeout,
  extractConversationIdFromUrl,
  isTransientCodeSnippetDownloadName,
  resolveEffectiveModelForMode,
  sanitizeDomFallbackText,
  shouldFailoverOnGenerationError,
  shouldSkipModelSelectionOnContinuedTask,
} from "../src/gemini-engine.js";
import { findAvailablePort } from "../src/port-utils.js";
import {
  assertInsideBaseDir,
  buildPaths,
  readJsonSafe,
  readTextUtf8Sig,
  resolveAccountProfileDir,
  sanitizeSegment,
  StateStore,
  writeJsonAtomic,
} from "../src/storage.js";
import {
  applyPatchHunksToContent,
  applyStagedFiles,
  assertSafeVerifyCommand,
  auditReportCitations,
  auditStagedFiles,
  buildGitDiffBundle,
  buildTokenSavePrompt,
  buildTranscriptHandoff,
  buildZipBuffer,
  compactTokenSaveDigestForOutput,
  computeSimpleLineDelta,
  computeTokenSaveTimeoutBudget,
  extractFencedPatchBlocks,
  extractMarkdownSection,
  extractSafeZipToStage,
  formatCompactTaskRecord,
  isShortModelRefusal,
  materializeAndAuditOutput,
  parseUnifiedDiffHunks,
  prepareContextUpload,
  readZipEntries,
  resolveTokenSaveModelDefaults,
  resolveTokenSaveRoute,
} from "../src/tokensave.js";
import {
  classifyTokenSaveSuite,
  computeErrorSignature,
  extractNeedFilesBlock,
  initGoalState,
  recordGoalRound,
  rollbackGoalBaseline,
  snapshotGoalBaselineFiles,
} from "../src/tokensave-orchestrator.js";
import { BridgeError } from "../src/types.js";

function createTempToolRoot(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-web-bridge-test-"));
  fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "config", "config.json"),
    JSON.stringify({
      daemonHost: "127.0.0.1",
      daemonPort: 28790,
      defaultAccount: "default",
      tierReconcileIntervalMinutes: 0,
    }),
    "utf8",
  );
  // Copy real selectors.json
  const realPaths = buildPaths();
  fs.copyFileSync(realPaths.selectorsFile, path.join(tmp, "config", "selectors.json"));
  return tmp;
}

test("daemon: startup, health signature, token guard, account persistence, and graceful stop", async () => {
  const tmp = createTempToolRoot();
  const running = await startDaemon(tmp);
  try {
    const healthResp = await fetch(`http://${running.host}:${running.port}/api/health`);
    assert.equal(healthResp.status, 200);
    const health = (await healthResp.json()) as Record<string, unknown>;
    assert.equal(health.ok, true);
    assert.equal(health.app, "gemini-web-bridge");
    assert.equal(health.port, running.port);

    // Token guard must reject unauthorized requests
    const unauth = await fetch(`http://${running.host}:${running.port}/api/accounts`);
    assert.equal(unauth.status, 403);

    // Layer 3: POST /api/accounts/refresh enforces token guard & returns cleanly with 0 stale accounts
    const unauthRefresh = await fetch(`http://${running.host}:${running.port}/api/accounts/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "stale" }),
    });
    assert.equal(unauthRefresh.status, 403);

    const refreshResp = await fetch(`http://${running.host}:${running.port}/api/accounts/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-token": running.token,
      },
      body: JSON.stringify({ scope: "stale" }),
    });
    assert.equal(refreshResp.status, 200);
    const refreshJson = (await refreshResp.json()) as {
      ok: boolean;
      refreshSummary: { scope: string; checkedCount: number; changedCount: number };
    };
    assert.equal(refreshJson.ok, true);
    assert.equal(refreshJson.refreshSummary.scope, "stale");
    assert.equal(refreshJson.refreshSummary.checkedCount, 0);

    // Authorized default account switch persists to state.json
    const swResp = await fetch(`http://${running.host}:${running.port}/api/accounts/default`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-token": running.token,
      },
      body: JSON.stringify({ account: "work" }),
    });
    assert.equal(swResp.status, 200);
    const swJson = (await swResp.json()) as { ok: boolean; defaultAccount: string };
    assert.equal(swJson.ok, true);
    assert.equal(swJson.defaultAccount, "work");

    const store = new StateStore(buildPaths(tmp));
    assert.equal(store.getSnapshot().defaultAccount, "work");
    assert.ok(store.getSnapshot().accounts.work);
  } finally {
    await running.stop();
    // daemon.json must be cleaned up on graceful shutdown
    assert.equal(fs.existsSync(path.join(tmp, "data", "daemon.json")), false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mcp-server: stdio initialize + tools/list exposes all gemini_web_* tools", async () => {
  const mcpEntry = path.resolve(buildPaths().rootDir, "dist", "src", "mcp-server.js");
  assert.ok(fs.existsSync(mcpEntry), `Missing built MCP entry: ${mcpEntry}`);

  const child = spawn(process.execPath, [mcpEntry], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const messages: Array<Record<string, unknown>> = [];
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore partial
      }
    }
  });

  const sendRpc = (msg: Record<string, unknown>): void => {
    child.stdin.write(JSON.stringify(msg) + "\n");
  };

  try {
    sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "unit-test", version: "1.0.0" },
      },
    });
    sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !messages.some((m) => m.id === 2)) {
      await new Promise((r) => setTimeout(r, 100));
    }

    const listResp = messages.find((m) => m.id === 2) as
      | { result?: { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> } }
      | undefined;
    assert.ok(listResp?.result?.tools, "MCP tools/list response not received");
    const names = listResp.result.tools.map((t) => t.name);
    for (const expected of [
      "gemini_web_list_accounts",
      "gemini_web_login_account",
      "gemini_web_switch_account",
      "gemini_web_list_capabilities",
      "gemini_web_ask",
      "gemini_web_start_task",
      "gemini_web_start_deep_research",
      "gemini_web_confirm_deep_research",
      "gemini_web_get_task_status",
      "gemini_web_list_conversations",
      "gemini_web_tokensave_run",
      "gemini_web_tokensave_apply",
    ]) {
      assert.ok(names.includes(expected), `Missing MCP tool: ${expected}`);
    }
    const listAccountsTool = listResp.result.tools.find((t) => t.name === "gemini_web_list_accounts");
    assert.ok(listAccountsTool?.inputSchema?.properties?.refresh_stale, "refresh_stale param missing");
    assert.ok(listAccountsTool?.inputSchema?.properties?.refresh_all, "refresh_all param missing");
    const statusTool = listResp.result.tools.find((t) => t.name === "gemini_web_get_task_status");
    assert.ok(statusTool?.inputSchema?.properties?.compact, "compact param missing on get_task_status");
    const askTool = listResp.result.tools.find((t) => t.name === "gemini_web_ask");
    const askModeProp = askTool?.inputSchema?.properties?.mode as { enum?: string[] } | undefined;
    assert.ok(askModeProp?.enum?.includes("task"), "task mode missing from gemini_web_ask enum");
  } finally {
    child.kill();
  }
});

test("cli: safe import without triggering main() and BOM-tolerant JSON payload reader", async () => {
  const cliMod = await import("../src/cli.js");
  assert.equal(typeof cliMod.readJsonPayloadFile, "function");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-cli-"));
  try {
    const bomPath = path.join(tmp, "payload.json");
    fs.writeFileSync(bomPath, "\uFEFF" + JSON.stringify({ task_type: "review", goal: "ok" }), "utf8");
    const parsed = cliMod.readJsonPayloadFile(bomPath);
    assert.equal(parsed.task_type, "review");
    assert.equal(parsed.goal, "ok");

    const badPath = path.join(tmp, "bad.json");
    fs.writeFileSync(badPath, "{invalid-json", "utf8");
    assert.throws(() => cliMod.readJsonPayloadFile(badPath), /JSON/);

    const arrPath = path.join(tmp, "arr.json");
    fs.writeFileSync(arrPath, "[1, 2, 3]", "utf8");
    assert.throws(() => cliMod.readJsonPayloadFile(arrPath), /对象/);

    assert.throws(() => cliMod.readJsonPayloadFile(path.join(tmp, "missing.json")), /不存在/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("daemon: normalizes snake_case payloads for tokensave/mk1/mk2 run and apply", () => {
  const runNorm = normalizeTokenSaveRunBody({
    goal: "Review diff",
    task_type: "review",
    git_diff_repo: "D:/repo",
    git_diff_mode: "staged",
    output_path: "D:/repo/review.md",
    context_paths: ["a.ts"],
    handoff_conversation_id: "conv-1",
    handoff_max_turns: 8,
    handoff_brain_root: "C:/brain",
    extract_files: true,
    response_mode: "compact",
    wait_ms: 150000,
    min_diff_lines: 120,
    // Explicit camelCase must take precedence over snake_case
    taskType: "handoff",
  });
  assert.equal(runNorm.taskType, "handoff");
  assert.equal(runNorm.gitDiffRepo, "D:/repo");
  assert.equal(runNorm.gitDiffMode, "staged");
  assert.equal(runNorm.outputPath, "D:/repo/review.md");
  assert.deepEqual(runNorm.contextPaths, ["a.ts"]);
  assert.equal(runNorm.handoffConversationId, "conv-1");
  assert.equal(runNorm.handoffMaxTurns, 8);
  assert.equal(runNorm.handoffBrainRoot, "C:/brain");
  assert.equal(runNorm.extractFiles, true);
  assert.equal(runNorm.responseMode, "compact");
  assert.equal(runNorm.waitMs, 150000);
  assert.equal(runNorm.minDiffLines, 120);

  const applyNorm = normalizeTokenSaveApplyBody({
    task_id: "ts-123",
    workspace_root: "D:/repo",
    dry_run: false,
    verify_cmd: "npm test",
    rollback_on_verify_fail: true,
  });
  assert.equal(applyNorm.taskId, "ts-123");
  assert.equal(applyNorm.workspaceRoot, "D:/repo");
  assert.equal(applyNorm.dryRun, false);
  assert.equal(applyNorm.verifyCmd, "npm test");
  assert.equal(applyNorm.rollbackOnVerifyFail, true);
});

test("cli: parseTokensaveApplyArgs supports direct flags and payload compatibility", async () => {
  const cliMod = await import("../src/cli.js");
  assert.equal(typeof cliMod.parseTokensaveApplyArgs, "function");

  const dry = cliMod.parseTokensaveApplyArgs([
    "--task-id",
    "ts-999",
    "--workspace-root",
    "D:/repo",
    "--dry-run",
    "--file",
    "src/a.ts",
    "--file",
    "src/b.ts",
  ]);
  assert.equal(dry.task_id, "ts-999");
  assert.equal(dry.workspace_root, "D:/repo");
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.files, ["src/a.ts", "src/b.ts"]);

  const apply = cliMod.parseTokensaveApplyArgs([
    "--task-id",
    "ts-999",
    "--workspace-root",
    "D:/repo",
    "--apply",
    "--verify-cmd",
    "npm test",
    "--no-rollback",
  ]);
  assert.equal(apply.dry_run, false);
  assert.equal(apply.verify_cmd, "npm test");
  assert.equal(apply.rollback_on_verify_fail, false);

  assert.throws(() => cliMod.parseTokensaveApplyArgs(["--task-id"]), /缺少参数值/);
});

test("cli: parseTokensaveRunArgs supports direct flags, repeatable context-path, and payload compatibility", async () => {
  const cliMod = await import("../src/cli.js");
  assert.equal(typeof cliMod.parseTokensaveRunArgs, "function");

  const parsed = cliMod.parseTokensaveRunArgs([
    "--task-type",
    "review",
    "--git-diff-repo",
    "D:/repo",
    "--git-diff-mode",
    "staged",
    "--output",
    "D:/repo/review.md",
    "--min-diff-lines",
    "100",
    "--mode",
    "auto",
    "--context-path",
    "a.ts",
    "--context-path",
    "b.ts",
    "--wait-ms",
    "120000",
    "--goal",
    "审查安全漏洞",
  ]);
  assert.equal(parsed.task_type, "review");
  assert.equal(parsed.git_diff_repo, "D:/repo");
  assert.equal(parsed.git_diff_mode, "staged");
  assert.equal(parsed.output_path, "D:/repo/review.md");
  assert.equal(parsed.min_diff_lines, 100);
  assert.equal(parsed.mode, "auto");
  assert.deepEqual(parsed.context_paths, [path.resolve("a.ts"), path.resolve("b.ts")]);
  assert.equal(parsed.wait_ms, 120000);
  assert.equal(parsed.goal, "审查安全漏洞");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-cli-flags-"));
  try {
    const payloadPath = path.join(tmp, "p.json");
    fs.writeFileSync(payloadPath, JSON.stringify({ task_type: "review", goal: "from-file", min_diff_lines: 150 }), "utf8");
    const positional = cliMod.parseTokensaveRunArgs([payloadPath]);
    assert.equal(positional.goal, "from-file");
    assert.equal(positional.min_diff_lines, 150);

    const merged = cliMod.parseTokensaveRunArgs(["--payload", payloadPath, "--min-diff-lines", "200"]);
    assert.equal(merged.goal, "from-file");
    assert.equal(merged.min_diff_lines, 200);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.throws(() => cliMod.parseTokensaveRunArgs(["--min-diff-lines", "abc"]), /整数/);
  assert.throws(() => cliMod.parseTokensaveRunArgs(["--goal"]), /缺少参数值/);
});

test("cli: parseTokensaveHandoffArgs and --project-session flag parsing", async () => {
  const cliMod = await import("../src/cli.js");
  const handoff = cliMod.parseTokensaveHandoffArgs([
    "--conversation-id",
    "a631cfb6-a27d-4786-ab18-fcbbc711fab0",
    "--repo",
    "D:/repo",
    "--output",
    "D:/repo/PROJECT_HANDOFF.md",
    "--max-turns",
    "16",
  ]);
  assert.equal(handoff.conversationId, "a631cfb6-a27d-4786-ab18-fcbbc711fab0");
  assert.equal(handoff.maxTurns, 16);

  const withSession = cliMod.parseTokensaveRunArgs([
    "--task-type",
    "review",
    "--git-diff-repo",
    "D:/repo",
    "--project-session",
    "--goal",
    "Review round 2",
  ]);
  assert.equal(withSession.project_session, true);
});

test("cli & daemon: --thinking-level / thinking_level validation and normalization", async () => {
  const cliMod = await import("../src/cli.js");
  const parsed = cliMod.parseTokensaveRunArgs([
    "--task-type",
    "review",
    "--thinking-level",
    "high",
    "--goal",
    "check",
  ]);
  assert.equal(parsed.thinking_level, "high");
  assert.throws(
    () => cliMod.parseTokensaveRunArgs(["--thinking-level", "ultra", "--goal", "check"]),
    /low\|medium\|high/,
  );

  const norm = normalizeTokenSaveRunBody({ goal: "ok", thinking_level: "high" });
  assert.equal(norm.thinkingLevel, "high");
});

test("cli: parseTokensaveRunArgs supports --input-dir/--context-paths and --git-diff-path aliases", async () => {
  const cliMod = await import("../src/cli.js");
  const parsed = cliMod.parseTokensaveRunArgs([
    "--task-type",
    "review",
    "--goal",
    "audit",
    "--input-dir",
    "src",
    "--input-file",
    "README.md",
    "--git-diff-path",
    "tools/gemini-web-bridge",
    "--git-diff-paths",
    "docs,scripts",
  ]);
  assert.deepEqual(parsed.context_paths, [path.resolve("src"), path.resolve("README.md")]);
  assert.deepEqual(parsed.git_diff_paths, ["tools/gemini-web-bridge", "docs", "scripts"]);
  assert.throws(
    () => cliMod.parseTokensaveRunArgs(["--unknown-flag", "x"]),
    /合法参数/,
  );
});

test("cli: parseTokensaveRunArgs supports --quiet and cli.mjs shim resolves via mcp_config.json", async () => {
  const cliMod = await import("../src/cli.js");
  const parsed = cliMod.parseTokensaveRunArgs(["--task-type", "analyze", "--goal", "test", "--quiet"]);
  assert.equal(parsed.quiet, true);

  // Test cli.mjs shim resolution via mcp_config.json in an isolated temp dir
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-shim-"));
  try {
    const repoRoot = path.resolve(process.cwd());
    fs.copyFileSync(path.join(repoRoot, "cli.mjs"), path.join(tmp, "cli.mjs"));
    fs.writeFileSync(
      path.join(tmp, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "gemini-web-bridge": {
            command: "node",
            args: [path.join(repoRoot, "dist", "src", "mcp-server.js")],
          },
        },
      }),
      "utf8",
    );
    const out = execFileSync(process.execPath, [path.join(tmp, "cli.mjs"), "doctor"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const json = JSON.parse(out) as { ok?: boolean };
    assert.equal(json.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli & daemon: unified --flag=val, tokensave-status --task-id/--wait, harvest args, heartbeat, and active-task shutdown guard", async () => {
  const cliMod = await import("../src/cli.js");

  assert.deepEqual(cliMod.expandEqFlags(["--task-id=ts-123", "--goal=a=b", "pos"]), [
    "--task-id",
    "ts-123",
    "--goal",
    "a=b",
    "pos",
  ]);

  // tokensave-status accepts positional, --task-id, --task-id=, --wait
  assert.deepEqual(cliMod.parseTokensaveStatusArgs(["ts-1"]), {
    taskId: "ts-1",
    wait: false,
    quiet: false,
    maxWaitSec: 780,
  });
  assert.deepEqual(cliMod.parseTokensaveStatusArgs(["--task-id", "ts-2", "--wait", "--max-wait-sec=600"]), {
    taskId: "ts-2",
    wait: true,
    quiet: false,
    maxWaitSec: 600,
  });
  assert.deepEqual(cliMod.parseTokensaveStatusArgs(["--task-id=ts-3", "--quiet"]), {
    taskId: "ts-3",
    wait: false,
    quiet: true,
    maxWaitSec: 780,
  });

  // tokensave-harvest parses task-id / conversation-id cleanly
  const h1 = cliMod.parseTokensaveHarvestArgs(["--task-id=ts-999", "--output", "D:/out.md", "--extract-files"]);
  assert.equal(h1.task_id, "ts-999");
  assert.equal(h1.output_path, "D:/out.md");
  assert.equal(h1.extract_files, true);
  const h2 = cliMod.parseTokensaveHarvestArgs(["conv-sample-123", "--account=work_acc"]);
  assert.equal(h2.conversation_id, "conv-sample-123");
  assert.equal(h2.account, "work_acc");

  // Heartbeat formatting includes phase, chars, and steps
  const hb = cliMod.formatProgressHeartbeat("ts-98", "running", 212, {
    phase: "streaming",
    chars: 14200,
    thinkingSteps: 5,
  });
  assert.equal(hb, "[tokensave] task=ts-98 status=running phase=streaming chars=14200 steps=5 elapsed=212s");

  // Active-task shutdown guard unit checks
  const runningTasks = {
    "ts-live": {
      id: "ts-live",
      type: "tokensave" as const,
      accountId: "work_acc",
      status: "running" as const,
      prompt: "audit",
      mode: "task" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
  assert.equal(evaluateShutdownGuard({ activeCount: 1, busyAccounts: ["work_acc"] }, runningTasks, {}).decision, "refuse");
  assert.equal(evaluateShutdownGuard({ activeCount: 1, busyAccounts: ["work_acc"] }, runningTasks, { drain: true }).decision, "drain");
  assert.equal(evaluateShutdownGuard({ activeCount: 1, busyAccounts: ["work_acc"] }, runningTasks, { force: true }).decision, "allow");
  assert.equal(evaluateShutdownGuard({ activeCount: 0, busyAccounts: [] }, {}, {}).decision, "allow");

  // Live daemon HTTP checks for /api/tokensave/harvest validation
  const root = createTempToolRoot();
  const running = await startDaemon(root);
  try {
    const missingTask = await fetch(`http://${running.host}:${running.port}/api/tokensave/harvest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-token": running.token },
      body: JSON.stringify({ taskId: "ts-nonexistent" }),
    });
    assert.equal(missingTask.status, 404);

    const emptyReq = await fetch(`http://${running.host}:${running.port}/api/tokensave/harvest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-token": running.token },
      body: JSON.stringify({}),
    });
    assert.equal(emptyReq.status, 400);
  } finally {
    await running.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("windows launchers avoid -EncodedCommand EPERM trap and daemon --help exits cleanly", async () => {
  const srcDir = path.resolve(process.cwd(), "src");
  for (const name of ["daemon-client.ts", "chrome-manager.ts"]) {
    const content = fs.readFileSync(path.join(srcDir, name), "utf8");
    assert.equal(
      content.includes("-EncodedCommand"),
      false,
      `${name} must not invoke powershell -EncodedCommand (triggers EPERM and poisons subsequent spawns)`,
    );
  }

  const dcSrc = fs.readFileSync(path.join(srcDir, "daemon-client.ts"), "utf8");
  for (const bad of ["wscript", "schtasks", "Win32_Process", "ExecutionPolicy", ".vbs"]) {
    assert.equal(dcSrc.includes(bad), false, `daemon-client.ts must not use antivirus-flagged launcher pattern: ${bad}`);
  }
  const dcMod = (await import("../src/daemon-client.js")) as Record<string, unknown>;
  assert.equal(dcMod.buildWindowsDetachedVbsScript, undefined);

  const daemonDist = path.resolve(process.cwd(), "dist", "src", "daemon.js");
  const helpRes = spawnSync(process.execPath, [daemonDist, "--help"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout || "", /--daemon-main/);
});

test("cli: tokensave-run --help returns usage instead of throwing", async () => {
  const cliMod = await import("../src/cli.js");
  const r = cliMod.parseTokensaveRunArgs(["--help"]);
  assert.equal(r.help, true);
  assert.ok(String(r.usage).includes("tokensave-run"));
});

test("deep-fix: compiled daemon-client has no antivirus launcher patterns, reaper recovers tasks, ROI gates and brief work", async () => {
  const distClient = fs.readFileSync(path.resolve(process.cwd(), "dist", "src", "daemon-client.js"), "utf8");
  for (const bad of ["wscript", "schtasks", "Win32_Process", "ExecutionPolicy"]) {
    assert.equal(distClient.includes(bad), false, `dist/src/daemon-client.js must not contain ${bad}`);
  }

  // 1. Restart reaper: tokensave task with conversationId -> recovering; without -> failed
  const daemonMod = await import("../src/daemon.js");
  const tasks: Record<string, any> = {
    t1: { id: "t1", type: "tokensave", status: "running", conversationId: "conv-abc", updatedAt: "" },
    t2: { id: "t2", type: "tokensave", status: "running", updatedAt: "" },
    t3: { id: "t3", type: "tokensave", status: "queued", conversationId: "conv-q", updatedAt: "" },
  };
  const rec = daemonMod.reapInterruptedTasks(tasks, "2026-12-03T16:00:00Z");
  assert.deepEqual(rec, ["t1"]);
  assert.equal(tasks.t1.status, "recovering");
  assert.equal(tasks.t2.status, "failed");
  assert.equal(tasks.t3.status, "failed");

  // 2. Classify ROI gates: interactive local GUI/unittest -> native_agy; red-zone heavy code -> ttlRisk
  const orch = await import("../src/tokensave-orchestrator.js");
  const interactivePlan = orch.classifyTokenSaveSuite({
    goal: "修复 GUI 按钮样式并跑单测验证",
  });
  assert.equal(interactivePlan.recommendedSuite, "native_agy");
  assert.equal(interactivePlan.reason, "interactive_local_iteration_offload_inverts_roi");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-roi-deepfix-"));
  try {
    const brainRoot = path.join(tmp, "brain");
    const convId = "conv-red-zone";
    const logsDir = path.join(brainRoot, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-03T10:00:00Z" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-03T10:01:00Z", input_tokens: 10000, cache_read_tokens: 160000, output_tokens: 500 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-03T10:08:00Z", input_tokens: 180000, cache_read_tokens: 0, output_tokens: 300 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-03T10:12:00Z", input_tokens: 12000, cache_read_tokens: 170000, output_tokens: 9000 }),
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-03T10:20:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const redPlan = orch.classifyTokenSaveSuite({
      goal: "重构整个后端架构模块并生成多文件补丁",
      conversationId: convId,
      brainRoot,
    });
    assert.equal(redPlan.cacheZone, "red");
    assert.equal(redPlan.cacheAction, "compact_first_or_native");
    assert.ok(redPlan.ttlRisk && redPlan.ttlRisk.expectedWebWaitSec > 300);
    assert.equal(redPlan.recommendedSuite, "native_agy");

    // 3. computeTokenSaveRoi segmentation & honestNetEst
    const roi = orch.computeTokenSaveRoi({
      taskId: "ts-test",
      conversationIds: [convId],
      submittedAt: "2026-12-03T10:02:00Z",
      completedAt: "2026-12-03T10:10:00Z",
      offloadedInputTokensEst: 50000,
      offloadedOutputTokensEst: 5000,
      brainRoot,
    });
    assert.equal(roi.preWeb.turns, 1);
    assert.equal(roi.wait.turns, 1);
    assert.equal(roi.wait.coldWakeups, 1);
    assert.equal(roi.postWeb.turns, 1);
    assert.equal(roi.postWeb.out, 9000);
    assert.equal(roi.verdict, "inverted");
    assert.ok(roi.honestNetEst < 0);
    assert.ok(roi.warnings.some((w: string) => w.includes("postWeb 输出")));

    // 4. Digest stagedSummary <= 400 chars & web_side_only ledger scope
    const tsMod = await import("../src/tokensave.js");
    const stMod = await import("../src/storage.js");
    const paths = stMod.buildPaths(tmp);
    const digest = tsMod.materializeAndAuditOutput({
      paths,
      taskId: "ts-sum",
      goal: "generate hello",
      taskType: "code",
      requestedMode: "auto",
      actualMode: "chat",
      routeReason: "test",
      extractFiles: true,
      askResult: {
        accountId: "acc1",
        mode: "chat",
        conversationId: "c1",
        conversationUrl: "https://gemini.google.com/app/c1",
        text: "```ts file=src/hello.ts\nexport function hello() {\n  return 42;\n}\n```\n",
        markdownSource: "dom_fallback",
        media: [],
        durationMs: 1000,
      },
    });
    assert.equal(digest.tokenLedger.scope, "web_side_only");
    assert.equal(digest.tokenLedger.honestNetRequires, "tokensave-roi");
    assert.ok(Array.isArray(digest.stagedSummary) && digest.stagedSummary.length === 1);
    assert.ok(digest.stagedSummary[0].summary.length <= 400);

    // 5. tokensave-brief & top-level --help exit 0
    const cliMod = await import("../src/cli.js");
    const brief = cliMod.buildTokensaveBrief([
      "--task-type", "code",
      "--context-path", tmp,
      "--workspace", tmp,
      "--goal", "do thing",
    ]);
    assert.ok(brief.includes("tokensave-run"));
    assert.ok(brief.includes("tokensave-apply"));
    assert.ok(brief.includes("tokensave-roi"));
    assert.ok(brief.length <= 6000);

    const cliDist = path.resolve(process.cwd(), "dist", "src", "cli.js");
    const helpRes = spawnSync(process.execPath, [cliDist, "--help"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0);
    assert.ok((helpRes.stdout || "").includes("tokensave-brief"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v16-diagnostics-guard-reset-and-ui: loopback /api/diagnostics, /api/guard/reset, and proxy-blocked /ui", async () => {
  const tmpDir = createTempToolRoot();
  const isolatedPort = 22000 + Math.floor(Math.random() * 8000);
  writeJsonAtomic(path.join(tmpDir, "config", "config.json"), {
    daemonPort: isolatedPort,
    cdpPortBase: isolatedPort + 100,
    idleSessionMinutes: 0,
    tierReconcileIntervalMinutes: 0,
  });
  const daemon = await startDaemon(tmpDir);
  try {
    const baseUrl = `http://${daemon.host}:${daemon.port}`;

    // 1. GET /api/diagnostics returns structured health + accounts + guard + recentTasks without leaking token
    const diagResp = await fetch(`${baseUrl}/api/diagnostics`);
    assert.equal(diagResp.status, 200);
    const diagJson = (await diagResp.json()) as any;
    assert.equal(diagJson.ok, true);
    assert.equal(diagJson.app, "gemini-web-bridge");
    assert.ok(Array.isArray(diagJson.accounts));
    assert.ok(Array.isArray(diagJson.recentTasks));
    assert.equal(typeof diagJson.buildStale, "boolean");
    assert.ok(diagJson.guard && typeof diagJson.guard.activeCount === "number");
    assert.equal(diagJson.guard.circuitBreakerOpenUntil, null);
    assert.ok(!JSON.stringify(diagJson).includes(daemon.token), "diagnostics must never leak bridge token");

    // 2. GET /ui works on direct loopback and returns 404 when proxy headers are present
    const uiOk = await fetch(`${baseUrl}/ui`);
    assert.equal(uiOk.status, 200);
    const uiHtml = await uiOk.text();
    assert.ok(uiHtml.includes("gemini-web-bridge"), "UI page must identify app");
    assert.ok(uiHtml.includes("/api/diagnostics"), "UI page must consume /api/diagnostics");

    const uiProxied = await fetch(`${baseUrl}/ui`, {
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    assert.equal(uiProxied.status, 404, "proxied /ui request must return 404");
    await uiProxied.text();

    // 3. POST /api/guard/reset requires token and resets circuit breaker cleanly
    const unauthReset = await fetch(`${baseUrl}/api/guard/reset`, { method: "POST" });
    assert.equal(unauthReset.status, 403);
    await unauthReset.text();

    const authReset = await fetch(`${baseUrl}/api/guard/reset`, {
      method: "POST",
      headers: { "x-bridge-token": daemon.token, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(authReset.status, 200);
    const resetJson = (await authReset.json()) as any;
    assert.equal(resetJson.ok, true);
    assert.equal(resetJson.guard.circuitBreakerOpenUntil, null);
    assert.equal(resetJson.guard.consecutiveGenerationFailures, 0);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v162-selectors-and-skills-sync: inner responseContainers priority, CLI quick-ref, and v1.6.2 version", () => {
  const selectors = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "config", "selectors.json"), "utf8"),
  ) as { responseContainers: string[] };
  const msgIdx = selectors.responseContainers.indexOf("message-content");
  const modelRespIdx = selectors.responseContainers.indexOf("model-response");
  assert.ok(msgIdx >= 0 && modelRespIdx >= 0 && msgIdx < modelRespIdx, "message-content must precede model-response");

  const pluginJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "plugin.json"), "utf8"),
  ) as { version: string };
  const [maj, min, pat] = pluginJson.version.split(".").map(Number);
  assert.ok(maj > 1 || (maj === 1 && (min > 6 || (min === 6 && pat >= 2))), `expected >=1.6.2, got ${pluginJson.version}`);

  const autoSkill = fs.readFileSync(
    path.resolve(process.cwd(), "skills", "gemini-web-tokensave-auto", "SKILL.md"),
    "utf8",
  );
  assert.ok(autoSkill.includes("cli.mjs status") && autoSkill.includes("cli.mjs capabilities"));
  assert.ok(autoSkill.includes("native_agy"));
});

test("v163-doctor-compliance-tips-and-version: read-only compliance hints, v1.6.3 bump, and zero private gRPC endpoints", () => {
  const pluginJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "plugin.json"), "utf8"),
  ) as { version: string };
  assert.ok(pluginJson.version >= "1.6.3", `expected plugin version >= 1.6.3, got ${pluginJson.version}`);

  const cliSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "cli.ts"), "utf8");
  assert.ok(cliSrc.includes("complianceAndPrivacyTips"), "doctor must expose complianceAndPrivacyTips");
  assert.ok(cliSrc.includes("myactivity.google.com/product/gemini"), "doctor must link official Google activity page");

  const daemonSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "daemon.ts"), "utf8");
  assert.ok(daemonSrc.includes("myactivity.google.com/product/gemini"), "/ui must include official activity link");

  const srcDir = path.resolve(process.cwd(), "src");
  for (const f of fs.readdirSync(srcDir)) {
    if (!f.endsWith(".ts")) continue;
    const text = fs.readFileSync(path.join(srcDir, f), "utf8");
    assert.ok(!text.includes("robinfrontend-pa"), `source file ${f} must not touch private gRPC endpoint`);
    assert.ok(!text.includes("DeleteConversation"), `source file ${f} must not invoke private DeleteConversation RPC`);
  }
});

test("v170-p0-atomic-write-cleanup-and-source-hygiene: no fixed .tmp, cleanup on rename fail, and fetch timeouts present", () => {
  const engineSrc = [
    fs.readFileSync(path.resolve(process.cwd(), "src", "gemini-engine.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "pure-rules.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "media-extract.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "page-interactions.ts"), "utf8"),
  ].join("\n");
  assert.ok(!engineSrc.includes("const tmpPath = `${targetPath}.tmp`;"), "gemini-engine must use writeBufferAtomic instead of fixed .tmp");
  assert.ok(engineSrc.includes("AbortController"), "gemini-engine fetchFromBrowser must enforce AbortController timeout");

  const daemonSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "daemon.ts"), "utf8");
  assert.ok(daemonSrc.includes("sweepOrphanTmpFiles"), "daemon startDaemon must sweep orphan .tmp files");
  assert.ok(/recoverInterruptedTasks[\s\S]{0,1200}AbortController/.test(daemonSrc), "recoverInterruptedTasks fetch must have AbortController timeout");

  const clientSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "daemon-client.ts"), "utf8");
  assert.ok(/async health\([\s\S]{0,400}(?:fetchWithTimeout|AbortController)/.test(clientSrc), "DaemonClient.health must have timeout");
  assert.ok(/async shutdownIfRunning\([\s\S]{0,600}(?:fetchWithTimeout|AbortController)/.test(clientSrc), "DaemonClient.shutdownIfRunning must have timeout");

  const storageSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "storage.ts"), "utf8");
  assert.ok(storageSrc.includes("RETRYABLE_RENAME_CODES") && storageSrc.includes("unlinkSync(tmpPath)"), "storage atomic write must retry Win32 locks and unlink tmp on failure");

  const cliSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "cli.ts"), "utf8");
  assert.ok(cliSrc.includes("withFileLock"), "cli project-sessions.json update must hold cross-process file lock");
});

test("v170-p1-version-ssot-and-mcp-desc: versions aligned and tokensave_run description matches 140s default", () => {
  const pkg = JSON.parse(readTextUtf8Sig(path.resolve(process.cwd(), "package.json"))) as { version: string };
  const plugin = JSON.parse(readTextUtf8Sig(path.resolve(process.cwd(), "plugin.json"))) as { version: string };
  assert.equal(pkg.version, plugin.version);

  const mcpSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "mcp-server.ts"), "utf8");
  assert.ok(mcpSrc.includes("readServerVersion"), "mcp-server must read version from plugin.json");
  assert.ok(mcpSrc.includes("默认混合等待 140s"), "tokensave_run top description must match 140000ms default");
  assert.ok(!mcpSrc.includes("默认混合等待 90s"), "stale 90s description must be removed");
  assert.ok(fs.existsSync(path.resolve(process.cwd(), ".gitignore")), "tool-level .gitignore must exist");
});

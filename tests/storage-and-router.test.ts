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

test("storage: atomic write, UTF-8 BOM tolerance, and corruption backup without silent wipe", () => {
  const tmp = createTempToolRoot();
  try {
    const file = path.join(tmp, "data", "sample.json");
    writeJsonAtomic(file, { hello: "world", count: 42 });

    // Verify immediate reopen/rewrite on Windows (no leaked file handle)
    const content = JSON.parse(readTextUtf8Sig(file)) as { hello: string; count: number };
    assert.equal(content.hello, "world");
    assert.equal(content.count, 42);

    // UTF-8 BOM stripping
    const bomFile = path.join(tmp, "data", "bom.json");
    fs.writeFileSync(bomFile, "\uFEFF{\"bom\":true}", "utf8");
    assert.deepEqual(JSON.parse(readTextUtf8Sig(bomFile)), { bom: true });

    // Corrupt JSON must NOT silently fallback and overwrite; must create .corrupted backup and throw
    const badFile = path.join(tmp, "data", "corrupt.json");
    fs.writeFileSync(badFile, "{broken json", "utf8");
    assert.throws(
      () => readJsonSafe(badFile, () => ({ empty: true }), { preserveOnCorrupt: true }),
      (err: unknown) => err instanceof BridgeError && err.code === "INTERNAL_ERROR",
    );
    const siblings = fs.readdirSync(path.dirname(badFile));
    assert.ok(siblings.some((f) => f.startsWith("corrupt.json.corrupted.")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("storage: path traversal rejection and Windows reserved device name guard", () => {
  assert.throws(() => sanitizeSegment("../escape"), /非法路径字符/);
  assert.throws(() => sanitizeSegment("foo/bar"), /非法路径字符/);
  assert.throws(() => sanitizeSegment("foo\\bar"), /非法路径字符/);
  assert.equal(sanitizeSegment("CON"), "_con");
  assert.equal(sanitizeSegment("nul"), "_nul");
  assert.equal(sanitizeSegment("COM1"), "_com1");
  assert.equal(sanitizeSegment("My Work#1"), "my-work-1");

  const tmp = createTempToolRoot();
  try {
    const paths = buildPaths(tmp);
    const { accountId, profileDir } = resolveAccountProfileDir(paths, "work-pro");
    assert.equal(accountId, "work-pro");
    assert.ok(profileDir.startsWith(paths.profilesDir));
    assert.throws(() => assertInsideBaseDir(paths.profilesDir, path.join(tmp, "other")), /越界/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("browser-finder: detects installed Chrome and fails explicitly on invalid custom path", () => {
  const detected = detectBrowserExecutable({ preferredBrowser: "chrome", chromeExecutablePath: "" });
  assert.equal(detected.browser, "chrome");
  assert.ok(fs.existsSync(detected.executablePath));

  assert.throws(
    () =>
      detectBrowserExecutable({
        preferredBrowser: "chrome",
        chromeExecutablePath: path.join(os.tmpdir(), "gwb-nonexistent-browser-dir", "chrome.exe"),
      }),
    (err: unknown) => err instanceof BridgeError && err.code === "BROWSER_NOT_FOUND",
  );
});

test("port-utils: non-destructive adaptive port fallback skips occupied port", async () => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
  const occupiedPort = (blocker.address() as net.AddressInfo).port;
  try {
    const chosen = await findAvailablePort(occupiedPort, "127.0.0.1", 20);
    assert.notEqual(chosen, occupiedPort);
    assert.ok(chosen > occupiedPort);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test("account-router: pro_first policy, capability filtering, conversation lock, and quota cooldown failover", async () => {
  const tmp = createTempToolRoot();
  try {
    const store = new StateStore(buildPaths(tmp), "pro_primary");
    await store.ensureAccount("free_backup", "free_backup@example.com");
    await store.ensureAccount("pro_primary", "pro_primary@example.com");
    await store.mutate((draft) => {
      draft.defaultAccount = "pro_primary";
      draft.accounts.free_backup.tier = inferAccountTier(["chat", "image"], [
        { name: "Auto", description: "Adapts to your needs" },
        { name: "Deeper analysis", description: "4 Neon (需升级订阅)" },
      ]);
      draft.accounts.free_backup.lastAvailableModes = ["chat", "image"];
      draft.accounts.free_backup.lastAuthStatus = "authenticated";

      draft.accounts.pro_primary.tier = inferAccountTier(
        ["chat", "image", "video", "deep_research", "canvas"],
        [{ name: "Deeper analysis", description: "4 Neon" }],
      );
      draft.accounts.pro_primary.lastAvailableModes = ["chat", "image", "video", "deep_research", "canvas"];
      draft.accounts.pro_primary.lastAuthStatus = "authenticated";

      draft.conversations["conv-free-1"] = {
        id: "conv-free-1",
        accountId: "free_backup",
        url: "https://gemini.google.com/app/conv-free-1",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });

    const cfg = {
      defaultAccount: "pro_primary",
      routingPolicy: "pro_first" as const,
      quotaCooldownMinutes: { chat: 30, task: 60, image: 60, canvas: 60, deep_research: 120, video: 360 },
    };

    // 1. pro_first orders pro before free for image, and only pro for video
    const imgRoute = resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "image" });
    assert.deepEqual(imgRoute.candidates, ["pro_primary", "free_backup"]);

    const vidRoute = resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "video" });
    assert.deepEqual(vidRoute.candidates, ["pro_primary"]);

    // Legacy Pro account without "task" in cached lastAvailableModes is still eligible for task mode
    const taskRoute = resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "task" });
    assert.deepEqual(taskRoute.candidates, ["pro_primary"]);

    // 2. conversationId strictly locks to owning account
    const convRoute = resolveAccountCandidates(store.getSnapshot(), cfg, {
      mode: "image",
      conversationId: "conv-free-1",
    });
    assert.deepEqual(convRoute.candidates, ["free_backup"]);
    assert.equal(convRoute.lockedReason, "conversation_owner");

    // 3. When pro hits image quota cooldown, image automatically falls back to free account,
    //    while pro's video capability remains unaffected!
    await recordAccountQuotaCooldown(store, cfg, "pro_primary", "image", "You reached your image limit");
    const afterProImgCd = resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "image" });
    assert.deepEqual(afterProImgCd.candidates, ["free_backup"]);
    assert.equal(afterProImgCd.skippedCooldowns.length, 1);

    const proVidStillReady = resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "video" });
    assert.deepEqual(proVidStillReady.candidates, ["pro_primary"]);

    // 4. When BOTH accounts hit image cooldown, throws ALL_ACCOUNTS_QUOTA_EXCEEDED
    await recordAccountQuotaCooldown(store, cfg, "free_backup", "image", "Limit reached");
    assert.throws(
      () => resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "image" }),
      (err: unknown) => err instanceof BridgeError && err.code === "ALL_ACCOUNTS_QUOTA_EXCEEDED",
    );

    // 5. Clearing cooldown restores eligibility
    await clearAccountQuotaCooldown(store, "pro_primary", "image");
    const restored = resolveAccountCandidates(store.getSnapshot(), cfg, { mode: "image" });
    assert.deepEqual(restored.candidates, ["pro_primary"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("execution-guard & idle-first routing: single-thread default, opt-in parallel cap, rate limit, circuit breaker, and tier staleness", async () => {
  const guard = new ExecutionGuard({
    maxGlobalConcurrency: 2,
    minGlobalStaggerMs: 0,
    minAccountIntervalMs: 0,
    maxRequestsPerMinute: 4,
    maxRequestsPerHourPerAccount: 10,
    circuitBreakerMinutes: 10,
  });

  // 1. Default allowParallel=false enforces strict single-threaded execution (max concurrency = 1)
  let peakSingle = 0;
  let activeSingle = 0;
  await Promise.all([
    guard.acquireExecution({ allowParallel: false, accountId: "pro_primary" }, async () => {
      activeSingle++;
      peakSingle = Math.max(peakSingle, activeSingle);
      await new Promise((r) => setTimeout(r, 40));
      activeSingle--;
    }),
    guard.acquireExecution({ allowParallel: false, accountId: "pro_backup" }, async () => {
      activeSingle++;
      peakSingle = Math.max(peakSingle, activeSingle);
      await new Promise((r) => setTimeout(r, 40));
      activeSingle--;
    }),
  ]);
  assert.equal(peakSingle, 1);

  // 2. Opt-in allowParallel=true allows up to maxGlobalConcurrency=2
  let peakParallel = 0;
  let activeParallel = 0;
  await Promise.all([
    guard.acquireExecution({ allowParallel: true, accountId: "pro_primary" }, async () => {
      activeParallel++;
      peakParallel = Math.max(peakParallel, activeParallel);
      await new Promise((r) => setTimeout(r, 50));
      activeParallel--;
    }),
    guard.acquireExecution({ allowParallel: true, accountId: "pro_backup" }, async () => {
      activeParallel++;
      peakParallel = Math.max(peakParallel, activeParallel);
      await new Promise((r) => setTimeout(r, 50));
      activeParallel--;
    }),
  ]);
  assert.equal(peakParallel, 2);

  // 3. 5th request within 1 minute hits global RATE_LIMITED (maxRequestsPerMinute=4)
  await assert.rejects(
    () => guard.acquireExecution({ allowParallel: false, accountId: "pro_primary" }, async () => "ok"),
    (err: unknown) => err instanceof BridgeError && err.code === "RATE_LIMITED",
  );

  // 4. Tripping circuit breaker blocks all new executions until cleared
  guard.tripCircuitBreaker("test captcha");
  assert.throws(
    () => guard.assertCircuitClosed(),
    (err: unknown) => err instanceof BridgeError && err.code === "CIRCUIT_BREAKER_OPEN",
  );
  guard.clearCircuitBreaker();
  guard.assertCircuitClosed();

  // 5. Idle-first routing prefers idle Pro account ONLY when allowParallel=true
  const now = new Date().toISOString();
  const mockState = {
    version: 1,
    defaultAccount: "pro_primary",
    accounts: {
      pro_primary: {
        id: "pro_primary",
        profileDir: "p1",
        createdAt: now,
        tier: "pro" as const,
        tierCheckedAt: now,
        lastAuthStatus: "authenticated" as const,
        lastAvailableModes: ["chat", "image", "video"],
      },
      pro_backup: {
        id: "pro_backup",
        profileDir: "p2",
        createdAt: now,
        tier: "pro" as const,
        tierCheckedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(),
        lastAuthStatus: "authenticated" as const,
        lastAvailableModes: ["chat", "image", "video"],
      },
    },
    conversations: {},
    tasks: {},
  };
  const cfg = { defaultAccount: "pro_primary", routingPolicy: "pro_first" as const };
  const busySet = new Set(["pro_primary"]);

  const serialRoute = resolveAccountCandidates(mockState, cfg, {
    mode: "image",
    allowParallel: false,
    busyAccounts: busySet,
  });
  assert.equal(serialRoute.candidates[0], "pro_primary");

  const parallelRoute = resolveAccountCandidates(mockState, cfg, {
    mode: "image",
    allowParallel: true,
    busyAccounts: busySet,
  });
  assert.equal(parallelRoute.candidates[0], "pro_backup");

  // 6. Tier staleness check (24h TTL) & Layer 1/2 stale selection invariants
  assert.equal(isTierStale(mockState.accounts.pro_primary, 24), false);
  assert.equal(isTierStale(mockState.accounts.pro_backup, 24), true);

  const staleState = {
    version: 1,
    defaultAccount: "pro_primary",
    accounts: {
      pro_primary: {
        id: "pro_primary",
        profileDir: "p1",
        createdAt: now,
        tier: "pro" as const,
        tierCheckedAt: now,
        lastAuthStatus: "authenticated" as const,
      },
      free_fresh: {
        id: "free_fresh",
        profileDir: "p2",
        createdAt: now,
        tier: "free" as const,
        tierCheckedAt: now,
        lastAuthStatus: "authenticated" as const,
      },
      free_stale_oldest: {
        id: "free_stale_oldest",
        profileDir: "p3",
        createdAt: now,
        tier: "free" as const,
        tierCheckedAt: new Date(Date.now() - 72 * 3_600_000).toISOString(),
        lastAuthStatus: "authenticated" as const,
      },
      free_stale_newer: {
        id: "free_stale_newer",
        profileDir: "p4",
        createdAt: now,
        tier: "free" as const,
        tierCheckedAt: new Date(Date.now() - 30 * 3_600_000).toISOString(),
        lastAuthStatus: "authenticated" as const,
      },
      free_stale_need_auth: {
        id: "free_stale_need_auth",
        profileDir: "p5",
        createdAt: now,
        tier: "free" as const,
        tierCheckedAt: new Date(Date.now() - 96 * 3_600_000).toISOString(),
        lastAuthStatus: "need_auth" as const,
      },
      free_stale_cooled: {
        id: "free_stale_cooled",
        profileDir: "p6",
        createdAt: now,
        tier: "free" as const,
        tierCheckedAt: new Date(Date.now() - 80 * 3_600_000).toISOString(),
        lastAuthStatus: "authenticated" as const,
        quotaCooldowns: {
          video: {
            recordedAt: now,
            until: new Date(Date.now() + 3_600_000).toISOString(),
            reason: "limit",
          },
        },
      },
    },
    conversations: {},
    tasks: {},
  };

  // Layer 2: only stale, authenticated, non-pro, non-cooled accounts returned in stalest-first order
  const fallbacks = findStaleFallbackAccounts(staleState, { tierRefreshHours: 24 }, { mode: "video" });
  assert.deepEqual(
    fallbacks.map((a) => a.id),
    ["free_stale_oldest", "free_stale_newer"],
  );

  // Layer 1: picks single stalest authenticated account (excludes need_auth)
  const nextReconcile = findNextStaleAccountForReconcile(staleState, { tierRefreshHours: 24 });
  assert.equal(nextReconcile?.id, "free_stale_cooled");
});

test("storage: assertInsideBaseDir blocks symlink/junction escape outside baseDir", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-sym-"));
  try {
    const baseDir = path.join(tmp, "workspace");
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const linkDir = path.join(baseDir, "escape-link");
    // Use junction on Windows (requires no elevated privilege) and dir symlink on POSIX
    fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    assert.throws(
      () => assertInsideBaseDir(baseDir, path.join(linkDir, "evil.txt")),
      /越界/,
    );
    // Normal nested non-existent path inside baseDir should still pass
    const okTarget = assertInsideBaseDir(baseDir, path.join(baseDir, "nested", "dir", "safe.txt"));
    assert.ok(okTarget.endsWith(path.join("nested", "dir", "safe.txt")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("storage: StateStore.mutate recovers from thrown callback and pruneHistory removes expired outputs", async () => {
  const root = createTempToolRoot();
  try {
    const paths = buildPaths(root);
    const store = new StateStore(paths, "default");
    await assert.rejects(
      () =>
        store.mutate(() => {
          throw new Error("simulated failure");
        }),
      /simulated failure/,
    );
    // Subsequent mutation must still succeed (writeQueue not poisoned)
    await store.mutate((draft) => {
      draft.defaultAccount = "recovered";
    });
    assert.equal(store.getSnapshot().defaultAccount, "recovered");

    // Create an expired output dir (10 days old) and verify pruneHistory cleans it
    const oldDir = path.join(paths.outputsDir, "ts-expired-old");
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "report.md"), "old", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldDir, tenDaysAgo, tenDaysAgo);

    const pruned = await store.pruneHistory({ maxFinishedTasks: 50, outputRetentionDays: 7 });
    assert.equal(pruned.prunedOutputDirs, 1);
    assert.equal(fs.existsSync(oldDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v163-lowest-first-routing: conserves paid tiers for auto/image while preserving pro_first default", () => {
  const baseState = {
    version: 1,
    defaultAccount: "acc_pro",
    conversations: {},
    tasks: {},
    accounts: {
      acc_ultra: { id: "acc_ultra", profileDir: "/u", createdAt: "2026-01-01T00:00:00Z", tier: "ultra" as const, lastAvailableModes: ["chat", "task", "image", "video"] },
      acc_pro: { id: "acc_pro", profileDir: "/p", createdAt: "2026-01-01T00:00:00Z", tier: "pro" as const, lastAvailableModes: ["chat", "task", "image", "video"] },
      acc_plus: { id: "acc_plus", profileDir: "/pl", createdAt: "2026-01-01T00:00:00Z", tier: "plus" as const, lastAvailableModes: ["chat", "image"] },
      acc_unk: { id: "acc_unk", profileDir: "/uk", createdAt: "2026-01-01T00:00:00Z", tier: "unknown" as const, lastAvailableModes: ["chat", "image"] },
      acc_free: { id: "acc_free", profileDir: "/f", createdAt: "2026-01-01T00:00:00Z", tier: "free" as const, lastAvailableModes: ["chat", "image"] },
    },
  };

  // lowest_first on chat+Auto: free -> plus -> unknown -> pro -> ultra
  const lowChat = resolveAccountCandidates(
    baseState,
    { defaultAccount: "acc_pro", routingPolicy: "lowest_first" },
    { mode: "chat", model: "Auto" },
  );
  assert.deepEqual(lowChat.candidates, ["acc_free", "acc_plus", "acc_unk", "acc_pro", "acc_ultra"]);

  // lowest_first on image (no paid model): free -> plus -> unknown -> pro -> ultra
  const lowImg = resolveAccountCandidates(
    baseState,
    { defaultAccount: "acc_pro", routingPolicy: "lowest_first" },
    { mode: "image" },
  );
  assert.deepEqual(lowImg.candidates, ["acc_free", "acc_plus", "acc_unk", "acc_pro", "acc_ultra"]);

  // lowest_first on task (Pro-only mode): ultra -> pro -> plus -> unknown (free filtered out; legacy non-free snapshots kept as tail fallback)
  const lowTask = resolveAccountCandidates(
    baseState,
    { defaultAccount: "acc_pro", routingPolicy: "lowest_first" },
    { mode: "task" },
  );
  assert.deepEqual(lowTask.candidates, ["acc_ultra", "acc_pro", "acc_plus", "acc_unk"]);

  // lowest_first on explicit 4 Neon model: ultra -> pro -> plus -> unknown
  const lowNeon = resolveAccountCandidates(
    baseState,
    { defaultAccount: "acc_pro", routingPolicy: "lowest_first" },
    { mode: "chat", model: "4 Neon" },
  );
  assert.deepEqual(lowNeon.candidates, ["acc_ultra", "acc_pro", "acc_plus", "acc_unk"]);

  // pro_first default preserves paid-first order
  const proDefault = resolveAccountCandidates(
    baseState,
    { defaultAccount: "acc_pro", routingPolicy: "pro_first" },
    { mode: "chat", model: "Auto" },
  );
  assert.deepEqual(proDefault.candidates, ["acc_ultra", "acc_pro", "acc_plus", "acc_unk", "acc_free"]);
});

test("v170-p1-sweep-tmp-and-prune-logs-and-meta: sweeps top-level stale tmp, prunes old logs, clears terminal savedTokenSaveMeta", async () => {
  const { sweepOrphanTmpFiles, pruneLogs } = await import("../src/storage.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-v170-p1-"));
  try {
    const paths = buildPaths(root);
    fs.mkdirSync(paths.dataDir, { recursive: true });
    fs.mkdirSync(paths.logsDir, { recursive: true });
    const subDir = path.join(paths.dataDir, "profiles");
    fs.mkdirSync(subDir, { recursive: true });

    const staleTmp = path.join(paths.dataDir, "state.json.99.abcd.tmp");
    const freshTmp = path.join(paths.dataDir, "state.json.100.efgh.tmp");
    const subTmp = path.join(subDir, "keep.tmp");
    fs.writeFileSync(staleTmp, "old", "utf8");
    fs.writeFileSync(freshTmp, "fresh", "utf8");
    fs.writeFileSync(subTmp, "sub", "utf8");
    const oldTime = new Date(Date.now() - 4 * 3_600_000);
    fs.utimesSync(staleTmp, oldTime, oldTime);
    fs.utimesSync(subTmp, oldTime, oldTime);

    const swept = sweepOrphanTmpFiles(paths.dataDir, 3_600_000);
    assert.equal(swept, 1);
    assert.ok(!fs.existsSync(staleTmp));
    assert.ok(fs.existsSync(freshTmp));
    assert.ok(fs.existsSync(subTmp), "sweep must never recurse into subdirs like profiles/");

    const oldLog = path.join(paths.logsDir, "bridge-2020-01-01.log");
    const newLog = path.join(paths.logsDir, "bridge-2099-01-01.log");
    fs.writeFileSync(oldLog, "old", "utf8");
    fs.writeFileSync(newLog, "new", "utf8");
    const oldLogTime = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(oldLog, oldLogTime, oldLogTime);
    assert.equal(pruneLogs(paths.logsDir, 14), 1);
    assert.ok(!fs.existsSync(oldLog));
    assert.ok(fs.existsSync(newLog));

    const store = new StateStore(paths, "default");
    await store.mutate((draft) => {
      draft.tasks["t-done"] = {
        id: "t-done",
        type: "tokensave",
        mode: "task",
        accountId: "default",
        prompt: "p",
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        savedTokenSaveMeta: { goal: "g" } as never,
      };
    });
    await store.pruneHistory();
    assert.equal(store.getSnapshot().tasks["t-done"].savedTokenSaveMeta, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v170-p1-file-lock-and-async-verify-nonblocking: stale PID lock auto-reclaims and async verify keeps event loop responsive", async () => {
  const { withFileLock } = await import("../src/storage.js");
  const { runVerifyCommandAsync } = await import("../src/tokensave.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-v170-lock-"));
  try {
    const lockPath = path.join(root, "sessions.lock");
    // Dead PID lock should be reclaimed immediately
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, ts: Date.now() }), "utf8");
    const out = withFileLock(lockPath, () => "acquired");
    assert.equal(out, "acquired");
    assert.ok(!fs.existsSync(lockPath));

    let ticks = 0;
    const iv = setInterval(() => { ticks += 1; }, 25);
    try {
      const cmd =
        process.platform === "win32"
          ? "node -e \"setTimeout(()=>console.log('ok'), 220)\""
          : "sleep 0.22 && echo ok";
      const res = await runVerifyCommandAsync(root, cmd);
      assert.equal(res.passed, true);
      assert.ok(ticks >= 3, `expected event loop ticks during async verify, got ${ticks}`);
    } finally {
      clearInterval(iv);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

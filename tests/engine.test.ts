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

test("gemini-engine helpers: conversation URL parsing & building", () => {
  assert.equal(
    extractConversationIdFromUrl("https://gemini.google.com/app/abc123XYZ?hl=en"),
    "abc123XYZ",
  );
  assert.equal(
    extractConversationIdFromUrl("https://gemini.google.com/gem/mygem/conv999"),
    "conv999",
  );
  assert.equal(
    buildConversationUrl("https://gemini.google.com/app", "en", "abc123"),
    "https://gemini.google.com/app/abc123?hl=en",
  );
  assert.equal(
    buildConversationUrl("https://gemini.google.com/app", "en", "https://gemini.google.com/app/custom"),
    "https://gemini.google.com/app/custom",
  );
});

test("engine & tokensave: dual-clock liveness timeout and dynamic workload timeout budgets", () => {
  // Actively progressing task at 320s (idle 10s) must continue under 600s ceiling
  assert.equal(
    evaluateLivenessTimeout({
      elapsedMs: 320_000,
      idleMs: 10_000,
      timeoutMs: 600_000,
      idleTimeoutMs: 180_000,
      hasObservedStart: true,
    }),
    "continue",
  );
  // Stalled task with 185s of zero progress fails fast as idle_stalled
  assert.equal(
    evaluateLivenessTimeout({
      elapsedMs: 250_000,
      idleMs: 185_000,
      timeoutMs: 600_000,
      idleTimeoutMs: 180_000,
      hasObservedStart: true,
    }),
    "idle_stalled",
  );
  // Crossing hard ceiling while actively streaming (idle < 30s) gets bounded +180s grace, then hard_timeout
  assert.equal(
    evaluateLivenessTimeout({
      elapsedMs: 650_000,
      idleMs: 2_000,
      timeoutMs: 600_000,
      idleTimeoutMs: 180_000,
      hasObservedStart: true,
    }),
    "continue",
  );
  assert.equal(
    evaluateLivenessTimeout({
      elapsedMs: 600_000,
      idleMs: 45_000,
      timeoutMs: 600_000,
      idleTimeoutMs: 180_000,
      hasObservedStart: true,
    }),
    "hard_timeout",
  );
  assert.equal(
    evaluateLivenessTimeout({
      elapsedMs: 780_000,
      idleMs: 2_000,
      timeoutMs: 600_000,
      idleTimeoutMs: 180_000,
      hasObservedStart: true,
    }),
    "hard_timeout",
  );

  // Dynamic budgets scale by mode & heavy ZIP workload
  assert.deepEqual(computeTokenSaveTimeoutBudget({ mode: "chat" }), {
    timeoutMs: 360_000,
    idleTimeoutMs: 150_000,
  });
  assert.deepEqual(computeTokenSaveTimeoutBudget({ mode: "task", hasZip: true, bundleBytes: 90_000, bundleFileCount: 12 }), {
    timeoutMs: 600_000,
    idleTimeoutMs: 180_000,
  });
  assert.deepEqual(computeTokenSaveTimeoutBudget({ mode: "task", hasZip: true, bundleBytes: 300_000, bundleFileCount: 35 }), {
    timeoutMs: 720_000,
    idleTimeoutMs: 210_000,
  });
  assert.deepEqual(computeTokenSaveTimeoutBudget({ mode: "deep_research" }), {
    timeoutMs: 900_000,
    idleTimeoutMs: 240_000,
  });
});

test("engine & tokensave: transient gemini-code-* downloads filtered at source and digest", () => {
  assert.equal(isTransientCodeSnippetDownloadName("gemini-code-1796266927222.txt"), true);
  assert.equal(isTransientCodeSnippetDownloadName("gemini-code-12345.js"), true);
  assert.equal(isTransientCodeSnippetDownloadName("architecture_guide.md"), false);
  assert.equal(isTransientCodeSnippetDownloadName("patched-repo.zip"), false);

  const root = createTempToolRoot();
  try {
    const paths = buildPaths(root);
    const fakeCodeFile = path.join(root, "dl-01-gemini-code-1796266927222.txt");
    const realDocFile = path.join(root, "dl-02-real_guide.md");
    fs.writeFileSync(fakeCodeFile, "console.log(1);\n", "utf8");
    fs.writeFileSync(realDocFile, "# Real Guide\n\nDetailed architecture.\n", "utf8");

    const digest = materializeAndAuditOutput({
      paths,
      taskId: "ts-filter-docs",
      goal: "Audit project",
      taskType: "analyze",
      requestedMode: "auto",
      actualMode: "task",
      askResult: {
        accountId: "acc1",
        conversationId: "conv-filter-1",
        conversationUrl: "https://gemini.google.com/app/conv-filter-1",
        mode: "task",
        text: "## Executive Summary\n\nFull analysis body with enough text to pass length checks cleanly.\n",
        markdownSource: "clipboard_hook",
        media: [
          { kind: "file", localPath: fakeCodeFile, originalName: "gemini-code-1796266927222.txt", sizeBytes: 16 },
          { kind: "file", localPath: realDocFile, originalName: "real_guide.md", sizeBytes: 42 },
        ],
        durationMs: 2000,
      },
    });

    assert.equal(digest.downloadedDocs?.length, 1);
    assert.equal(digest.downloadedDocs?.[0]?.name, "real_guide.md");
    const compact = compactTokenSaveDigestForOutput(digest);
    const docs = compact.downloadedDocs as Array<{ name: string }>;
    assert.equal(docs.length, 1);
    assert.equal(docs[0].name, "real_guide.md");
    const media = compact.media as Array<{ originalName?: string }>;
    assert.equal(media.length, 1);
    assert.equal(media[0].originalName, "real_guide.md");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("basic-capabilities-fix: media failure detection, video model guard, idle timeout, scoped selectors, reaper recovery, and zero ExecutionPolicy", async () => {
  const engineMod = (await import("../src/gemini-engine.js")) as Record<string, any>;
  assert.equal(typeof engineMod.classifyMediaOutcome, "function");
  assert.equal(typeof engineMod.resolveEffectiveModelForMode, "function");
  assert.equal(typeof engineMod.computeDefaultIdleTimeoutMs, "function");
  assert.equal(typeof engineMod.isVideoWaitingForMediaText, "function");
  assert.equal(typeof engineMod.buildComposerModeActiveSelectors, "function");
  assert.equal(typeof engineMod.isExplicitMediaErrorOrRefusalText, "function");

  // 1. Media failure / false-completion detection
  assert.equal(
    engineMod.classifyMediaOutcome({ mode: "video", text: "Gemini said\n\nYour video is ready!\n\n0:00 / 0:10", mediaCount: 1 }).kind,
    "ok",
  );
  assert.equal(
    engineMod.classifyMediaOutcome({ mode: "chat", text: "Sorry, something went wrong.", mediaCount: 0 }).kind,
    "ok",
  );

  const sorryRes = engineMod.classifyMediaOutcome({
    mode: "video",
    text: "Sorry, something went wrong. Please try your request again.",
    mediaCount: 0,
  });
  assert.equal(sorryRes.kind, "transient_service_error");
  assert.equal(sorryRes.retryable, true);
  assert.equal(sorryRes.shouldCooldown, false);

  const encErrRes = engineMod.classifyMediaOutcome({
    mode: "video",
    text: "I seem to be encountering an error. Can I try something else for you?",
    mediaCount: 0,
  });
  assert.equal(encErrRes.kind, "transient_service_error");
  assert.equal(encErrRes.retryable, true);

  const hardTimeRes = engineMod.classifyMediaOutcome({
    mode: "video",
    text: "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    mediaCount: 0,
  });
  assert.equal(hardTimeRes.kind, "transient_service_error");

  const capacityRes = engineMod.classifyMediaOutcome({
    mode: "video",
    text: "I'm sorry, I'm experiencing unusually high traffic right now generating videos and am at full capacity. Please try again later.",
    mediaCount: 0,
  });
  assert.equal(capacityRes.kind, "quota_exceeded");
  assert.equal(capacityRes.shouldCooldown, true);

  const textSlipRes = engineMod.classifyMediaOutcome({
    mode: "image",
    text: "我只是一个文本 AI，在这方面没法帮到你。",
    mediaCount: 0,
  });
  assert.equal(textSlipRes.kind, "mode_not_activated");
  assert.equal(textSlipRes.retryable, true);

  const missingVidRes = engineMod.classifyMediaOutcome({
    mode: "video",
    text: "Gemini said\n\nYour video is ready!\n\n0:00 / 0:10",
    mediaCount: 0,
  });
  assert.equal(missingVidRes.kind, "missing_media_after_ready");
  assert.equal(missingVidRes.retryable, false);

  // 2. Video sticky Neon model guard
  assert.deepEqual(
    engineMod.resolveEffectiveModelForMode({
      mode: "video",
      requestedModel: undefined,
      currentVisibleModel: "Neon High",
      isContinuedConversation: false,
    }),
    {
      modelToSelect: "Everyday help",
      modelCandidates: ["Everyday help", "Helium", "Hydrogen", "Auto"],
      autoSwitchedFrom: "Neon High",
    },
  );
  assert.deepEqual(
    engineMod.resolveEffectiveModelForMode({
      mode: "video",
      requestedModel: undefined,
      currentVisibleModel: "Hydrogen",
      isContinuedConversation: false,
    }),
    {},
  );
  assert.deepEqual(
    engineMod.resolveEffectiveModelForMode({
      mode: "video",
      requestedModel: "Auto",
      currentVisibleModel: "Neon",
      isContinuedConversation: false,
    }),
    { modelToSelect: "Auto" },
  );
  assert.deepEqual(
    engineMod.resolveEffectiveModelForMode({
      mode: "image",
      requestedModel: undefined,
      currentVisibleModel: "Deeper analysis 4 Neon",
      isContinuedConversation: false,
    }),
    {},
  );

  // 3. Video idle timeout >= 300s & player-placeholder detection
  assert.equal(engineMod.computeDefaultIdleTimeoutMs("video", 900_000), 300_000);
  assert.equal(engineMod.computeDefaultIdleTimeoutMs("task", 900_000), 180_000);
  assert.equal(engineMod.computeDefaultIdleTimeoutMs("chat", 180_000), 150_000);
  assert.equal(engineMod.isVideoWaitingForMediaText("Gemini said\n\nYour video is ready!\n\n0:00 / 0:10"), true);
  assert.equal(engineMod.isVideoWaitingForMediaText("Here is an explanation of why this video could not be generated with enough detail."), false);
  assert.equal(engineMod.isExplicitMediaErrorOrRefusalText("I seem to be encountering an error. Can I try something else for you?"), true);

  // 4. Scoped composer active selectors (must never match bare global sidebar button:has-text('Images'))
  const imgSels: string[] = engineMod.buildComposerModeActiveSelectors("image");
  assert.ok(imgSels.length > 0);
  assert.ok(imgSels.every((s) => !s.startsWith("button:has-text('Images')")));
  assert.ok(imgSels.some((s) => s.includes("input-area-v2") || s.includes("Deselect Images")));

  // 5. Restart reaper recovers non-tokensave running tasks with conversationId
  const daemonMod = await import("../src/daemon.js");
  const tasks: Record<string, any> = {
    v1: { id: "v1", type: "video", mode: "video", status: "running", conversationId: "conv-vid-1", updatedAt: "" },
    v2: { id: "v2", type: "video", mode: "video", status: "running", updatedAt: "" },
    v3: { id: "v3", type: "image", mode: "image", status: "queued", conversationId: "conv-img-q", updatedAt: "" },
  };
  const rec = daemonMod.reapInterruptedTasks(tasks, "2026-12-07T10:15:00Z");
  assert.deepEqual(rec, ["v1"]);
  assert.equal(tasks.v1.status, "recovering");
  assert.equal(tasks.v2.status, "failed");
  assert.equal(tasks.v3.status, "failed");

  // 6. Zero ExecutionPolicy in compiled chrome-manager & daemon-client, and MCP timeout < 180s
  const distChrome = fs.readFileSync(path.resolve(process.cwd(), "dist", "src", "chrome-manager.js"), "utf8");
  assert.equal(distChrome.includes("ExecutionPolicy"), false, "chrome-manager must not pass ExecutionPolicy Bypass");
  const srcMcp = fs.readFileSync(path.resolve(process.cwd(), "src", "mcp-server.ts"), "utf8");
  assert.equal(srcMcp.includes("args.wait_ms ?? 180000"), false, "tokensave_run default wait_ms must stay under MCP 180s cap");
  assert.equal(srcMcp.includes("timeout_ms ?? 240000"), false, "gemini_web_ask default wait must stay under MCP 180s cap");
});

test("media-pacing-and-breaker: minimized windowMode, forced serial media pacing, failover backoff, and consecutive failure breaker", async () => {
  const guardMod: any = await import("../src/execution-guard.js");
  const storageMod: any = await import("../src/storage.js");
  const engineMod: any = await import("../src/gemini-engine.js");

  // 1. Default & live config use desktop minimized windowMode + media pacing defaults
  assert.equal(storageMod.DEFAULT_CONFIG.windowMode, "minimized");
  assert.ok((storageMod.DEFAULT_CONFIG.mediaMinGlobalStaggerMs ?? 0) >= 10_000);
  assert.ok((storageMod.DEFAULT_CONFIG.mediaMinAccountIntervalMs ?? 0) >= 20_000);
  assert.ok((storageMod.DEFAULT_CONFIG.generationFailureBackoffMs ?? 0) >= 10_000);
  assert.equal(storageMod.DEFAULT_CONFIG.consecutiveGenerationFailureLimit, 2);
  assert.ok((storageMod.DEFAULT_CONFIG.softFailureBreakerMinutes ?? 0) >= 3);

  const exampleCfg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "config", "config.example.json"), "utf8"),
  );
  assert.equal(exampleCfg.windowMode, "minimized");
  assert.ok((exampleCfg.mediaMinGlobalStaggerMs ?? 0) >= 10_000);
  assert.ok((exampleCfg.mediaMinAccountIntervalMs ?? 0) >= 20_000);

  const liveCfgPath = path.resolve(process.cwd(), "config", "config.json");
  if (fs.existsSync(liveCfgPath)) {
    const liveCfg = JSON.parse(fs.readFileSync(liveCfgPath, "utf8"));
    assert.equal(liveCfg.windowMode, "minimized");
    assert.ok((liveCfg.mediaMinGlobalStaggerMs ?? 0) >= 10_000);
    assert.ok((liveCfg.mediaMinAccountIntervalMs ?? 0) >= 20_000);
  }

  // 2. isHeavyMediaMode helper
  assert.equal(typeof guardMod.isHeavyMediaMode, "function");
  assert.equal(guardMod.isHeavyMediaMode("image"), true);
  assert.equal(guardMod.isHeavyMediaMode("video"), true);
  assert.equal(guardMod.isHeavyMediaMode("chat"), false);
  assert.equal(guardMod.isHeavyMediaMode("task"), false);

  // 3. ExecutionGuard forces media serial execution even when allowParallel=true + enforces media stagger
  const guard = new ExecutionGuard({
    maxGlobalConcurrency: 2,
    minGlobalStaggerMs: 0,
    minAccountIntervalMs: 0,
    mediaMinGlobalStaggerMs: 80,
    mediaMinAccountIntervalMs: 140,
    maxRequestsPerMinute: 20,
    maxRequestsPerHourPerAccount: 30,
    circuitBreakerMinutes: 10,
    consecutiveGenerationFailureLimit: 2,
    softFailureBreakerMinutes: 5,
  } as any);

  let peakMedia = 0;
  let activeMedia = 0;
  const mediaStarts: number[] = [];
  await Promise.all([
    guard.acquireExecution({ allowParallel: true, accountId: "acc1", mode: "video" } as any, async () => {
      activeMedia++;
      peakMedia = Math.max(peakMedia, activeMedia);
      mediaStarts.push(Date.now());
      await new Promise((r) => setTimeout(r, 25));
      activeMedia--;
    }),
    guard.acquireExecution({ allowParallel: true, accountId: "acc2", mode: "video" } as any, async () => {
      activeMedia++;
      peakMedia = Math.max(peakMedia, activeMedia);
      mediaStarts.push(Date.now());
      await new Promise((r) => setTimeout(r, 25));
      activeMedia--;
    }),
  ]);
  assert.equal(peakMedia, 1, "video mode must be forced serial even if allowParallel=true");
  assert.ok(mediaStarts[1] - mediaStarts[0] >= 65, `expected media global stagger >= 65ms, got ${mediaStarts[1] - mediaStarts[0]}ms`);

  // Same-account media interval
  const tAcc1Before = Date.now();
  await guard.acquireExecution({ allowParallel: true, accountId: "acc1", mode: "image" } as any, async () => "ok");
  const elapsedAcc1 = Date.now() - mediaStarts[0];
  assert.ok(elapsedAcc1 >= 120, `expected same-account media interval >= 120ms, got ${elapsedAcc1}ms (deltaFromCall=${Date.now() - tAcc1Before})`);

  // 4. Consecutive soft generation failure breaker & reset on success
  const r1 = (guard as any).recordGenerationFailure("Sorry, something went wrong.", 1_000_000);
  assert.equal(r1.count, 1);
  assert.equal(r1.tripped, false);
  guard.assertCircuitClosed(1_000_000);

  (guard as any).recordGenerationSuccess();
  assert.equal((guard.getStatus(1_000_000) as any).consecutiveGenerationFailures, 0);

  const f1 = (guard as any).recordGenerationFailure("err 1", 2_000_000);
  assert.equal(f1.tripped, false);
  const f2 = (guard as any).recordGenerationFailure("err 2", 2_005_000);
  assert.equal(f2.count, 2);
  assert.equal(f2.tripped, true);
  assert.ok(typeof f2.untilIso === "string");
  assert.throws(
    () => guard.assertCircuitClosed(2_005_100),
    (err: unknown) => err instanceof BridgeError && err.code === "CIRCUIT_BREAKER_OPEN",
  );
  guard.clearCircuitBreaker();
  assert.equal((guard.getStatus(2_005_100) as any).consecutiveGenerationFailures, 0);

  // 5. GeminiEngine.ask(): applies generationFailureBackoffMs on 1st soft failure and trips circuit breaker on 2nd
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-media-pace-"));
  try {
    const paths = buildPaths(tmpDir);
    const store = new StateStore(paths);
    const nowIso = new Date().toISOString();
    await store.mutate((draft) => {
      draft.defaultAccount = "a1";
      for (const id of ["a1", "a2", "a3"]) {
        draft.accounts[id] = {
          id,
          profileDir: path.join(tmpDir, id),
          createdAt: nowIso,
          tier: "pro",
          tierCheckedAt: nowIso,
          lastAuthStatus: "authenticated",
          lastAvailableModes: ["chat", "image", "video"],
        };
      }
    });

    const cfg: any = {
      ...storageMod.DEFAULT_CONFIG,
      minGlobalStaggerMs: 0,
      minAccountIntervalMs: 0,
      mediaMinGlobalStaggerMs: 0,
      mediaMinAccountIntervalMs: 0,
      generationFailureBackoffMs: 70,
      consecutiveGenerationFailureLimit: 2,
      softFailureBreakerMinutes: 5,
    };
    const engGuard = new ExecutionGuard(cfg);
    const engine = new engineMod.GeminiEngine(paths, cfg, store, { getLockedAccounts: () => new Set() }, engGuard);

    // Case A: a1 soft-fails -> waits backoff -> a2 succeeds -> resets breaker counter
    const callTimes: number[] = [];
    const calledAccounts: string[] = [];
    (engine as any).askOnSingleAccount = async (accountId: string) => {
      callTimes.push(Date.now());
      calledAccounts.push(accountId);
      if (accountId === "a1") {
        throw new BridgeError("GENERATION_FAILED", "Sorry, something went wrong.", {
          accountId,
          mode: "video",
          failureKind: "explicit_error",
          retryable: true,
          conversationUrl: "https://gemini.google.com/app/fail1",
        });
      }
      return {
        accountId,
        conversationId: "ok-conv",
        conversationUrl: "https://gemini.google.com/app/ok-conv",
        modelActive: "Everyday help 4 Hydrogen",
        mode: "video",
        text: "Your video is ready!",
        markdownSource: "dom",
        media: [{ path: "x.mp4", mimeType: "video/mp4", bytes: 100 }],
        durationMs: 10,
      };
    };

    const okRes = await engine.ask({ prompt: "animate", mode: "video", allowParallel: true });
    assert.equal(okRes.accountId, "a2");
    assert.deepEqual(calledAccounts, ["a1", "a2"]);
    assert.ok(callTimes[1] - callTimes[0] >= 55, `expected failover backoff >= 55ms, got ${callTimes[1] - callTimes[0]}ms`);
    assert.equal((engGuard.getStatus() as any).consecutiveGenerationFailures, 0);

    // Case B: a1 & a2 both soft-fail -> trips breaker, a3 is NEVER touched
    const calledB: string[] = [];
    (engine as any).askOnSingleAccount = async (accountId: string) => {
      calledB.push(accountId);
      throw new BridgeError("GENERATION_FAILED", "I seem to be encountering an error.", {
        accountId,
        mode: "video",
        failureKind: "explicit_error",
        retryable: true,
        conversationUrl: `https://gemini.google.com/app/fail-${accountId}`,
      });
    };

    await assert.rejects(
      () => engine.ask({ prompt: "animate 2", mode: "video" }),
      (err: unknown) => err instanceof BridgeError && err.code === "CIRCUIT_BREAKER_OPEN",
    );
    assert.deepEqual(calledB, ["a1", "a2"], "breaker must trip on 2nd consecutive soft failure without hammering a3");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("shadow-probe-recovery: detects new conversation below pinned chats, verifies prompt fingerprint, and schedules video/image shadow probes", async () => {
  const engineMod: any = await import("../src/gemini-engine.js");

  assert.equal(typeof engineMod.findNewConversationIdFromSidebar, "function");
  assert.equal(typeof engineMod.doesPageTextMatchPromptFingerprint, "function");
  assert.equal(typeof engineMod.shouldRunShadowProbe, "function");

  // 1. Diff sidebar IDs even when top chats are pinned
  const before = new Set(["pin1", "pin2", "pin3", "old1"]);
  const afterWithNew = ["pin1", "pin2", "pin3", "newVideoConv99", "old1"];
  assert.equal(engineMod.findNewConversationIdFromSidebar(afterWithNew, before), "newVideoConv99");
  assert.equal(engineMod.findNewConversationIdFromSidebar(["pin1", "pin2", "old1"], before), null);

  // 2. Prompt fingerprint matching prevents hijacking unrelated conversations
  const prompt = "Animate this exact 2.5D thick-line cel-shaded chibi anime scene with lively comedic energy.";
  assert.equal(
    engineMod.doesPageTextMatchPromptFingerprint(
      "Gemini\nAnimate this exact   2.5D thick-line cel-shaded chibi anime scene...\nYour video is ready!",
      prompt,
    ),
    true,
  );
  assert.equal(
    engineMod.doesPageTextMatchPromptFingerprint("Gemini\nUnrelated financial analysis report\n", prompt),
    false,
  );

  // 3. Shadow probe scheduling: only video/image, after stall threshold, respects interval
  assert.equal(
    engineMod.shouldRunShadowProbe({
      mode: "chat",
      elapsedMs: 120_000,
      lastProbeAt: 0,
      nowMs: 200_000,
      liveTextLen: 0,
    }),
    false,
  );
  assert.equal(
    engineMod.shouldRunShadowProbe({
      mode: "video",
      elapsedMs: 40_000,
      lastProbeAt: 0,
      nowMs: 200_000,
      liveTextLen: 0,
    }),
    false,
  );
  assert.equal(
    engineMod.shouldRunShadowProbe({
      mode: "video",
      elapsedMs: 65_000,
      lastProbeAt: 0,
      nowMs: 200_000,
      liveTextLen: 0,
    }),
    true,
  );
  assert.equal(
    engineMod.shouldRunShadowProbe({
      mode: "video",
      elapsedMs: 80_000,
      lastProbeAt: 190_000,
      nowMs: 200_000,
      liveTextLen: 0,
    }),
    false,
  );
  assert.equal(
    engineMod.shouldRunShadowProbe({
      mode: "video",
      elapsedMs: 95_000,
      lastProbeAt: 170_000,
      nowMs: 200_000,
      liveTextLen: 45,
      isWaitingPlaceholder: true,
    }),
    true,
  );
  assert.equal(
    engineMod.shouldRunShadowProbe({
      mode: "image",
      elapsedMs: 50_000,
      lastProbeAt: 0,
      nowMs: 200_000,
      liveTextLen: 0,
    }),
    true,
  );
});

test("in-page-redo-guard: matches Redo refresh button, picks Try again while excluding Personalize, and gates single media retry", async () => {
  const engineMod: any = await import("../src/gemini-engine.js");
  const selectors = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "config", "selectors.json"), "utf8"),
  );

  assert.ok(Array.isArray(selectors.redoResponseButton) && selectors.redoResponseButton.length >= 4);
  assert.ok(selectors.redoResponseButton.includes("button[aria-label='Redo']"));
  assert.ok(selectors.redoResponseButton.some((s: string) => s.includes("refresh")));

  assert.equal(typeof engineMod.pickRedoMenuItemIndex, "function");
  assert.equal(typeof engineMod.isSafeRedoButtonDescriptor, "function");
  assert.equal(typeof engineMod.shouldAttemptInPageMediaRedo, "function");

  // 1. Menu item selection strictly picks Try again/Redo/重试 and NEVER Personalize or model switch
  assert.equal(engineMod.pickRedoMenuItemIndex(["Try again", "Personalize"]), 0);
  assert.equal(engineMod.pickRedoMenuItemIndex(["Personalize", "Try again"]), 1);
  assert.equal(engineMod.pickRedoMenuItemIndex(["Personalize", "Try with 4 Neon", "Shorter"]), -1);
  assert.equal(engineMod.pickRedoMenuItemIndex(["个性化", "重试"]), 1);
  assert.equal(engineMod.pickRedoMenuItemIndex(["Redo", "Personalize"]), 0);
  assert.equal(engineMod.pickRedoMenuItemIndex(["Personalize and retry", "Try again"]), 1);
  assert.equal(engineMod.pickRedoMenuItemIndex(["Modify response", "Personalize"]), -1);

  // 2. Button descriptor guard prevents misclicking Copy / Share / More / Personalize
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "Redo", iconName: "refresh" }), true);
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "", iconName: "refresh" }), true);
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "重试", iconName: "" }), true);
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "Copy response", iconName: "content_copy" }), false);
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "Share video", iconName: "share_1" }), false);
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "Show more options", iconName: "more_horiz" }), false);
  assert.equal(engineMod.isSafeRedoButtonDescriptor({ ariaLabel: "Personalize", iconName: "auto_awesome" }), false);

  // 3. In-page retry gate: video/image transient_service_error once only
  assert.equal(
    engineMod.shouldAttemptInPageMediaRedo({ mode: "video", failureKind: "transient_service_error", attemptIndex: 0 }),
    true,
  );
  assert.equal(
    engineMod.shouldAttemptInPageMediaRedo({ mode: "image", failureKind: "transient_service_error", attemptIndex: 0 }),
    true,
  );
  assert.equal(
    engineMod.shouldAttemptInPageMediaRedo({ mode: "video", failureKind: "transient_service_error", attemptIndex: 1 }),
    false,
  );
  assert.equal(
    engineMod.shouldAttemptInPageMediaRedo({ mode: "video", failureKind: "quota_exceeded", attemptIndex: 0 }),
    false,
  );
  assert.equal(
    engineMod.shouldAttemptInPageMediaRedo({ mode: "video", failureKind: "policy_refusal", attemptIndex: 0 }),
    false,
  );
  assert.equal(
    engineMod.shouldAttemptInPageMediaRedo({ mode: "chat", failureKind: "transient_service_error", attemptIndex: 0 }),
    false,
  );
});

test("quota-toast-guard: ignores benign non-counting fallback notice and sidebar history titles", async () => {
  const engineMod: any = await import("../src/gemini-engine.js");
  assert.equal(typeof engineMod.isRealQuotaWarningText, "function");

  assert.equal(engineMod.isRealQuotaWarningText("You've reached your usage limit for video generation. Try again later."), true);
  assert.equal(engineMod.isRealQuotaWarningText("已达上限，请稍后再试"), true);
  assert.equal(
    engineMod.isRealQuotaWarningText(
      "Pro is in high demand right now. Another model was used for this response. This didn't count toward your limit.",
    ),
    false,
  );
  assert.equal(engineMod.isRealQuotaWarningText(""), false);
});

test("human-interaction-and-chat-redo: natural click offsets, keystroke typing plan, chat soft refusal detection, and generalized Redo gate", async () => {
  const engineMod: any = await import("../src/gemini-engine.js");

  assert.equal(typeof engineMod.buildNaturalClickPoint, "function");
  assert.equal(typeof engineMod.computePromptInputPlan, "function");
  assert.equal(typeof engineMod.isRetryableChatSoftFailure, "function");
  assert.equal(typeof engineMod.shouldAttemptInPageRedo, "function");

  // 1. Natural click coordinates stay strictly inside [0.35, 0.65] box interior
  const pLow = engineMod.buildNaturalClickPoint({ x: 100, y: 200, width: 100, height: 40 }, 0, 0);
  const pHigh = engineMod.buildNaturalClickPoint({ x: 100, y: 200, width: 100, height: 40 }, 1, 1);
  assert.ok(pLow.x >= 134 && pLow.x <= 136);
  assert.ok(pLow.y >= 213 && pLow.y <= 215);
  assert.ok(pHigh.x >= 164 && pHigh.x <= 166);
  assert.ok(pHigh.y >= 225 && pHigh.y <= 227);

  // 2. Typing plan uses real keystrokes for <=600 chars and chunked keyboard insertion for >600 chars
  const shortPlan = engineMod.computePromptInputPlan("Line 1\nLine 2");
  assert.equal(shortPlan.strategy, "keystrokes");
  assert.deepEqual(shortPlan.lines, ["Line 1", "Line 2"]);

  const longPrompt = "A".repeat(750) + "\n\n" + "B".repeat(200);
  const longPlan = engineMod.computePromptInputPlan(longPrompt);
  assert.equal(longPlan.strategy, "chunked_keyboard");
  assert.ok(longPlan.chunks.length >= 2);

  // 3. Soft refusal / canned error detection for Chat
  assert.equal(engineMod.isRetryableChatSoftFailure("我是一个语言模型，这超出了我的设计用途。"), true);
  assert.equal(engineMod.isRetryableChatSoftFailure("我只是一个语言模型，无法提供这方面的帮助。"), true);
  assert.equal(engineMod.isRetryableChatSoftFailure("我只是一个文本 AI，在这方面没法帮到你。"), true);
  assert.equal(
    engineMod.isRetryableChatSoftFailure("I'm having a hard time fulfilling your request. Can I help you with something else instead?"),
    true,
  );
  assert.equal(
    engineMod.isRetryableChatSoftFailure("HTTP 是明文传输协议，而 HTTPS 在 HTTP 基础上加入了 TLS/SSL 加密层。"),
    false,
  );

  // 4. Generalized shouldAttemptInPageRedo covers chat soft failures AND media transient/mode_not_activated
  assert.equal(
    engineMod.shouldAttemptInPageRedo({
      mode: "chat",
      text: "我是一个语言模型，这超出了我的设计用途。",
      attemptIndex: 0,
    }),
    true,
  );
  assert.equal(
    engineMod.shouldAttemptInPageRedo({
      mode: "chat",
      text: "我是一个语言模型，这超出了我的设计用途。",
      attemptIndex: 1,
    }),
    false,
  );
  assert.equal(
    engineMod.shouldAttemptInPageRedo({
      mode: "chat",
      text: "巴黎是法国的首都。",
      attemptIndex: 0,
    }),
    false,
  );
  assert.equal(
    engineMod.shouldAttemptInPageRedo({
      mode: "video",
      failureKind: "mode_not_activated",
      attemptIndex: 0,
    }),
    true,
  );
  assert.equal(
    engineMod.shouldAttemptInPageRedo({
      mode: "image",
      failureKind: "transient_service_error",
      attemptIndex: 0,
    }),
    true,
  );
  assert.equal(
    engineMod.shouldAttemptInPageRedo({
      mode: "video",
      failureKind: "quota_exceeded",
      attemptIndex: 0,
    }),
    false,
  );
});

test("clipboard-hook: skips binary image/png ClipboardItem payloads so text output stays clean", () => {
  const srcChrome = fs.readFileSync(path.resolve(process.cwd(), "src", "chrome-manager.ts"), "utf8");
  assert.equal(srcChrome.includes("item.types[0]"), false, "clipboard hook must not fall back to binary item.types[0]");
  assert.ok(srcChrome.includes("t.startsWith('text/')"), "clipboard hook must restrict fallback to text/* MIME types");
});

test("batch1-ux-hybrid: media skips clipboard copy, hybrid New chat vs cold reset, and unified humanMoveAndClick", async () => {
  const engineMod: any = await import("../src/gemini-engine.js");
  assert.equal(typeof engineMod.shouldSkipClipboardExtractForMode, "function");
  assert.equal(typeof engineMod.decideNewChatNavigationStrategy, "function");

  // 1. Media modes skip Copy response click (dom_fallback only)
  assert.equal(engineMod.shouldSkipClipboardExtractForMode("image"), true);
  assert.equal(engineMod.shouldSkipClipboardExtractForMode("video"), true);
  assert.equal(engineMod.shouldSkipClipboardExtractForMode("chat"), false);
  assert.equal(engineMod.shouldSkipClipboardExtractForMode("task"), false);
  assert.equal(engineMod.shouldSkipClipboardExtractForMode("canvas"), false);

  // 2. Hybrid New chat warm reuse vs error / 5-turn cold reset
  assert.equal(
    engineMod.decideNewChatNavigationStrategy({
      currentUrl: "https://gemini.google.com/app/abc123?hl=en",
      targetUrl: "https://gemini.google.com/app?hl=en",
      targetIsNewChat: true,
      warmTurns: 1,
      lastRunFailed: false,
      forceFresh: false,
    }),
    "warm_new_chat",
  );
  assert.equal(
    engineMod.decideNewChatNavigationStrategy({
      currentUrl: "https://gemini.google.com/app/abc123?hl=en",
      targetUrl: "https://gemini.google.com/app?hl=en",
      targetIsNewChat: true,
      warmTurns: 2,
      lastRunFailed: true,
      forceFresh: false,
    }),
    "cold_goto",
  );
  assert.equal(
    engineMod.decideNewChatNavigationStrategy({
      currentUrl: "https://gemini.google.com/app/abc123?hl=en",
      targetUrl: "https://gemini.google.com/app?hl=en",
      targetIsNewChat: true,
      warmTurns: 5,
      lastRunFailed: false,
      forceFresh: false,
    }),
    "cold_goto",
  );
  assert.equal(
    engineMod.decideNewChatNavigationStrategy({
      currentUrl: "https://gemini.google.com/app?hl=en",
      targetUrl: "https://gemini.google.com/app?hl=en",
      targetIsNewChat: true,
      warmTurns: 0,
      lastRunFailed: false,
      forceFresh: false,
    }),
    "stay",
  );
  assert.equal(
    engineMod.decideNewChatNavigationStrategy({
      currentUrl: "about:blank",
      targetUrl: "https://gemini.google.com/app?hl=en",
      targetIsNewChat: true,
      warmTurns: 0,
      lastRunFailed: false,
      forceFresh: false,
    }),
    "cold_goto",
  );
  assert.equal(
    engineMod.decideNewChatNavigationStrategy({
      currentUrl: "https://gemini.google.com/app/abc123?hl=en",
      targetUrl: "https://gemini.google.com/app/xyz999?hl=en",
      targetIsNewChat: false,
      warmTurns: 1,
      lastRunFailed: false,
      forceFresh: false,
    }),
    "cold_goto",
  );

  // 3. Remaining interactive clicks routed via humanMoveAndClick
  const srcEngine = [
    fs.readFileSync(path.resolve(process.cwd(), "src", "gemini-engine.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "media-extract.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "page-interactions.ts"), "utf8"),
  ].join("\n");
  assert.equal(srcEngine.includes("await uploadBtn.locator.click("), false);
  assert.equal(srcEngine.includes("await copyFound.locator.click("), false);
  assert.equal(srcEngine.includes("await btn.click()"), false);
});

test("v162-engine-and-cli-hardening: model dedup, cache fallback, forceNewChat escalation, naturalWidth check, and stderr error summary", () => {
  const engineSrc = [
    fs.readFileSync(path.resolve(process.cwd(), "src", "gemini-engine.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "pure-rules.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "media-extract.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "page-interactions.ts"), "utf8"),
  ].join("\n");
  assert.ok(engineSrc.includes("seenSet") || engineSrc.includes("new Set<string>"), "selectModelOnPage must deduplicate seenNames");
  assert.ok(engineSrc.includes("modelsFromCache"), "inspectCapabilities must support cache fallback");
  assert.ok(engineSrc.includes("naturalWidth"), "hasAttachmentRendered must verify image naturalWidth > 0");
  assert.ok(engineSrc.includes("forceNewChat"), "ask must support forceNewChat");
  assert.ok(engineSrc.includes("allowDefaultModelFallback"), "selectModelOnPage must support allowDefaultModelFallback");

  const daemonSrc =
    fs.readFileSync(path.resolve(process.cwd(), "src", "daemon.ts"), "utf8") +
    "\n" +
    fs.readFileSync(path.resolve(process.cwd(), "src", "routes", "tokensave.ts"), "utf8");
  assert.ok(daemonSrc.includes("forceNewChat: true") && daemonSrc.includes("allowDefaultModelFallback: true"));

  const cliSrc = fs.readFileSync(path.resolve(process.cwd(), "src", "cli.ts"), "utf8");
  assert.ok(cliSrc.includes("[tokensave] failed"), "cli must print compact failure line to stderr");
});

test("v163-media-committed-no-failover: prevents double-charging committed media tasks and detects daily quota phrases", () => {
  const ready = classifyMediaOutcome({
    mode: "video",
    text: "Your video is ready 0:00 / 0:08",
    mediaCount: 0,
  });
  assert.equal(ready.kind, "missing_media_after_ready");
  assert.equal(ready.retryable, false);

  const qEn = classifyMediaOutcome({
    mode: "video",
    text: "You reached your video limit. Please try again tomorrow.",
    mediaCount: 0,
  });
  assert.equal(qEn.kind, "quota_exceeded");
  assert.equal(qEn.shouldCooldown, true);

  const qZh = classifyMediaOutcome({
    mode: "image",
    text: "今日图片生成上限已满，请明天再试。",
    mediaCount: 0,
  });
  assert.equal(qZh.kind, "quota_exceeded");
  assert.equal(qZh.shouldCooldown, true);

  assert.equal(
    shouldFailoverOnGenerationError(
      new BridgeError("GENERATION_FAILED", "failed", { retryable: true, generationCommitted: true }),
      "video",
    ),
    false,
  );
  assert.equal(
    shouldFailoverOnGenerationError(
      new BridgeError("GENERATION_FAILED", "failed", {
        retryable: true,
        conversationUrl: "https://gemini.google.com/app/abc123def456",
      }),
      "image",
    ),
    false,
  );
  assert.equal(
    shouldFailoverOnGenerationError(
      new BridgeError("GENERATION_FAILED", "Sorry, something went wrong.", {
        retryable: true,
        failureKind: "explicit_error",
        conversationUrl: "https://gemini.google.com/app/fail1",
      }),
      "video",
    ),
    true,
  );
  assert.equal(
    shouldFailoverOnGenerationError(
      new BridgeError("GENERATION_FAILED", "failed", { retryable: true }),
      "video",
    ),
    true,
  );
  assert.equal(
    shouldFailoverOnGenerationError(
      new BridgeError("GENERATION_FAILED", "failed", { retryable: false }),
      "video",
    ),
    false,
  );
});

test("v163-helium-carbon-and-selectors: recognizes Helium in selectors, tier inference, and video fallback candidates", () => {
  const selectors = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "config", "selectors.json"), "utf8"),
  ) as { modelPickerButton: string[] };
  assert.ok(
    selectors.modelPickerButton.some((s) => /Helium/i.test(s)),
    "modelPickerButton must include Helium",
  );

  assert.equal(
    inferAccountTier(["chat"], [{ name: "Everyday help", description: "4 Helium" }]),
    "pro",
  );
  assert.equal(
    inferAccountTier(["chat"], [{ name: "4 Helium", description: "需升级订阅" }]),
    "free",
  );

  const resolved = resolveEffectiveModelForMode({
    mode: "video",
    currentVisibleModel: "Deeper analysis 4 Neon",
  });
  assert.equal(resolved.modelToSelect, "Everyday help");
  assert.ok(
    Array.isArray(resolved.modelCandidates) &&
      resolved.modelCandidates.includes("Helium") &&
      resolved.modelCandidates.includes("Auto"),
    "video fallback must include Helium and Auto candidates",
  );

  const engineSrc = [
    fs.readFileSync(path.resolve(process.cwd(), "src", "gemini-engine.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "pure-rules.ts"), "utf8"),
    fs.readFileSync(path.resolve(process.cwd(), "src", "engine", "page-interactions.ts"), "utf8"),
  ].join("\n");
  assert.ok(
    /deeper analysis\|neon\|carbon\|helium\|hydrogen/i.test(engineSrc),
    "graceful MODEL_NOT_FOUND fallback must cover carbon/helium/hydrogen",
  );
});

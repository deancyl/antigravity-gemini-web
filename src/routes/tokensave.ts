import crypto from "node:crypto";
import http from "node:http";
import { readJsonBody, RouteContext, sendJson, pickAlias } from "./types.js";
import fs from "node:fs";
import {
  clearAccountQuotaCooldown,
  findNextStaleAccountForReconcile,
  getActiveCooldownsMap,
  isTierStale,
  resolveAccountCandidates,
} from "../account-router.js";
import { detectBrowserExecutable } from "../browser-finder.js";
import { ChromeManager } from "../chrome-manager.js";
import { ExecutionGuard } from "../execution-guard.js";
import { extractConversationIdFromUrl, GeminiEngine, classifyMediaOutcome } from "../gemini-engine.js";
import { findAvailablePort } from "../port-utils.js";
import {
  appendLog,
  buildPaths,
  externalizeTaskResultText,
  hydrateTaskResultText,
  loadConfig,
  readTextUtf8Sig,
  resolveOutputDir,
  sanitizeSegment,
  StateStore,
  sweepOrphanTmpFiles,
} from "../storage.js";
import {
  classifyTokenSaveSuite,
  getGoalState,
  initGoalState,
  recordGoalRound,
  rollbackGoalBaseline,
  snapshotGoalBaselineFiles,
  stopGoalState,
} from "../tokensave-orchestrator.js";
import {
  applyStagedFilesAsync,
  buildGitDiffBundle,
  buildTokenSavePrompt,
  buildTranscriptHandoff,
  compactTokenSaveDigestForOutput,
  computeTokenSaveTimeoutBudget,
  extractMarkdownSection,
  formatCompactTaskRecord,
  isShortModelRefusal,
  materializeAndAuditOutput,
  prepareContextUpload,
  resolveTokenSaveModelDefaults,
  resolveTokenSaveRoute,
} from "../tokensave.js";
import {
  AskOptions,
  AskResult,
  BridgeError,
  InteractionMode,
  TaskProgress,
  TaskRecord,
  ThinkingLevel,
  TokenSaveGitDiffMeta,
  TokenSaveGitDiffMode,
  TokenSaveHandoffMeta,
  TokenSaveModePreference,
  TokenSaveOutputFormat,
  TokenSavePackZipOption,
  TokenSavePriority,
  TokenSaveTaskType,
} from "../types.js";

export async function handleTokenSaveRoutes(
  ctx: RouteContext,
  method: string,
  pathname: string,
  urlObj: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  const {
    paths,
    config,
    store,
    guard,
    chromeManager,
    engine,
    runBackgroundTask,
    normalizeTokenSaveRunBody,
    normalizeTokenSaveApplyBody,
  } = ctx;

      if (method === "POST" && pathname === "/api/tokensave/run") {
        const body = normalizeTokenSaveRunBody(await readJsonBody(req));
        if (typeof body.goal !== "string" || !body.goal.trim()) {
          throw new BridgeError("INVALID_INPUT", "goal 不能为空");
        }
        const goal = body.goal.trim();
        const validTaskTypes: TokenSaveTaskType[] = [
          "code",
          "analyze",
          "draft",
          "summarize",
          "transform",
          "research",
          "handoff",
          "review",
          "visual_qa",
          "general",
        ];
        const taskType: TokenSaveTaskType =
          typeof body.taskType === "string" &&
          validTaskTypes.includes(body.taskType as TokenSaveTaskType)
            ? (body.taskType as TokenSaveTaskType)
            : "general";
        const validModes: TokenSaveModePreference[] = [
          "auto",
          "task",
          "chat",
          "deep_research",
          "canvas",
        ];
        const requestedMode: TokenSaveModePreference =
          typeof body.mode === "string" &&
          validModes.includes(body.mode as TokenSaveModePreference)
            ? (body.mode as TokenSaveModePreference)
            : "auto";
        const explicitAccount =
          typeof body.account === "string" && body.account.trim()
            ? sanitizeSegment(body.account, "account")
            : undefined;
        const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
        const validThinkingLevels: ThinkingLevel[] = ["low", "medium", "high"];
        const thinkingLevel: ThinkingLevel | undefined =
          typeof body.thinkingLevel === "string" &&
          validThinkingLevels.includes(body.thinkingLevel.trim().toLowerCase() as ThinkingLevel)
            ? (body.thinkingLevel.trim().toLowerCase() as ThinkingLevel)
            : undefined;
        const validPriorities: TokenSavePriority[] = ["balanced", "speed", "quality"];
        const priority: TokenSavePriority =
          typeof body.priority === "string" &&
          validPriorities.includes(body.priority.trim().toLowerCase() as TokenSavePriority)
            ? (body.priority.trim().toLowerCase() as TokenSavePriority)
            : "balanced";
        const conversationId =
          typeof body.conversationId === "string" && body.conversationId.trim()
            ? body.conversationId.trim()
            : undefined;
        const allowParallel = body.allowParallel === true;
        const extractFiles = body.extractFiles === true;
        const packZip: TokenSavePackZipOption =
          body.packZip === true || body.packZip === "true"
            ? true
            : body.packZip === false || body.packZip === "false"
              ? false
              : "auto";
        const forceReupload = body.forceReupload === true;
        const outputFormat: TokenSaveOutputFormat =
          body.outputFormat === "json" ? "json" : "markdown";
        const goalRound =
          typeof body.goalRound === "number" && Number.isFinite(body.goalRound)
            ? Math.max(1, Math.floor(body.goalRound))
            : undefined;
        const exitCriteria = Array.isArray(body.exitCriteria)
          ? body.exitCriteria.map(String).filter(Boolean)
          : undefined;
        const responseMode = body.responseMode === "full" ? "full" : "compact";
        const outputPath =
          typeof body.outputPath === "string" && body.outputPath.trim()
            ? body.outputPath.trim()
            : undefined;
        const maxBundleKb =
          typeof body.maxBundleKb === "number" && Number.isFinite(body.maxBundleKb)
            ? body.maxBundleKb
            : 512;
        const maxSummaryChars =
          typeof body.maxSummaryChars === "number" && Number.isFinite(body.maxSummaryChars)
            ? Math.min(3000, Math.max(200, body.maxSummaryChars))
            : 1000;
        const contextPaths = Array.isArray(body.contextPaths)
          ? body.contextPaths.map(String).filter(Boolean)
          : [];
        const handoffConversationId =
          typeof body.handoffConversationId === "string" && body.handoffConversationId.trim()
            ? body.handoffConversationId.trim()
            : undefined;
        const handoffMaxTurns =
          typeof body.handoffMaxTurns === "number" && Number.isFinite(body.handoffMaxTurns)
            ? body.handoffMaxTurns
            : undefined;
        const handoffBrainRoot =
          typeof body.handoffBrainRoot === "string" && body.handoffBrainRoot.trim()
            ? body.handoffBrainRoot.trim()
            : undefined;
        const gitDiffRepo =
          typeof body.gitDiffRepo === "string" && body.gitDiffRepo.trim()
            ? body.gitDiffRepo.trim()
            : undefined;
        const gitDiffMode = (
          typeof body.gitDiffMode === "string" &&
          ["all", "unstaged", "staged", "head"].includes(body.gitDiffMode)
            ? body.gitDiffMode
            : "all"
        ) as TokenSaveGitDiffMode;
        const gitDiffPaths = Array.isArray(body.gitDiffPaths)
          ? body.gitDiffPaths.map(String).map((s) => s.trim()).filter(Boolean)
          : typeof body.gitDiffPaths === "string" && body.gitDiffPaths.trim()
            ? body.gitDiffPaths.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined;
        const excludeGlobs = Array.isArray(body.excludeGlobs)
          ? body.excludeGlobs.map(String).filter(Boolean)
          : [];
        const isAsync = body.async === true;
        const waitMs =
          typeof body.waitMs === "number" && Number.isFinite(body.waitMs)
            ? Math.min(240_000, Math.max(0, body.waitMs))
            : 110_000;
        const minDiffLines =
          typeof body.minDiffLines === "number" && Number.isFinite(body.minDiffLines)
            ? Math.max(0, Math.floor(body.minDiffLines))
            : 0;

        const taskId = `ts-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const outDir = resolveOutputDir(paths, taskId);
        const mergedContextPaths = [...contextPaths];
        let handoffMeta: TokenSaveHandoffMeta | undefined;
        if (handoffConversationId) {
          const handoff = buildTranscriptHandoff({
            conversationId: handoffConversationId,
            maxTurns: handoffMaxTurns,
            brainRoot: handoffBrainRoot,
            repoRoot: gitDiffRepo,
            outDir,
          });
          handoffMeta = {
            conversationId: handoff.conversationId,
            turnsIncluded: handoff.turnsIncluded,
            bytes: handoff.bytes,
            truncated: handoff.truncated,
            ...(handoff.artifactInlined ? { artifactInlined: handoff.artifactInlined } : {}),
          };
          mergedContextPaths.unshift(handoff.handoffPath);
        }
        let diffChangedLines: number | undefined;
        let gitDiffMeta: TokenSaveGitDiffMeta | undefined;
        if (gitDiffRepo && (taskType === "review" || !handoffConversationId || body.gitDiffMode !== undefined)) {
          const diffBundle = buildGitDiffBundle({
            repoRoot: gitDiffRepo,
            diffMode: gitDiffMode,
            outDir,
            maxKb: Math.min(256, maxBundleKb),
            pathspecs: gitDiffPaths,
          });
          diffChangedLines = diffBundle.changedLines;
          gitDiffMeta = {
            diffMode: diffBundle.diffMode,
            changedFiles: diffBundle.changedFiles.length,
            changedLines: diffBundle.changedLines,
            truncated: diffBundle.truncated,
            ...(diffBundle.paths ? { paths: diffBundle.paths } : {}),
          };
          if (minDiffLines > 0 && contextPaths.length === 0 && !handoffConversationId && diffBundle.changedLines < minDiffLines) {
            sendJson(res, 200, {
              ok: true,
              status: "skipped",
              reason: "BELOW_BREAKEVEN",
              changedFiles: diffBundle.changedFiles.length,
              changedLines: diffBundle.changedLines,
              minDiffLines,
              gitDiffPath: diffBundle.gitDiffPath,
              gitDiffMeta,
              hint: `本次变更仅 ${diffBundle.changedLines} 行（低于门禁 ${minDiffLines} 行），建议直接在本地 Antigravity 完成审查以节省耗时与开销。`,
            });
            return true;
          }
          mergedContextPaths.unshift(diffBundle.gitDiffPath);
        }
        const snap = store.getSnapshot();
        let previousConversationMode: InteractionMode | undefined;
        let previousFileHashes: Record<string, string> | undefined;
        if (conversationId) {
          const prevConv =
            snap.conversations[conversationId] ??
            Object.values(snap.conversations).find((c) => c.url === conversationId);
          if (prevConv?.mode) {
            previousConversationMode = prevConv.mode;
          }
          if (prevConv?.uploadedFileHashes) {
            previousFileHashes = prevConv.uploadedFileHashes;
          }
        }

        const workspaceRootForAudit =
          typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
            ? body.workspaceRoot.trim()
            : gitDiffRepo;
        const bundle =
          mergedContextPaths.length > 0
            ? prepareContextUpload({
                contextPaths: mergedContextPaths,
                workspaceRoot: workspaceRootForAudit,
                excludeGlobs,
                maxBundleKb,
                packZip,
                taskType,
                previousFileHashes,
                forceReupload,
                outDir,
              })
            : undefined;
        const hasZipAttachment = Boolean(
          bundle && bundle.uploadFiles.some((f) => f.toLowerCase().endsWith(".zip")),
        );

        const routePlan = resolveTokenSaveRoute({
          taskType,
          requestedMode,
          priority,
          hasContextFiles: Boolean(bundle && bundle.uploadFiles.length > 0),
          hasZipAttachment,
          bundleBytes: bundle?.totalInputBytes,
          bundleFileCount: bundle?.bundledFiles.length,
          directFileCount: bundle?.directFiles.length,
          diffChangedLines,
          hasExtraContextPaths: contextPaths.length > 0,
          extractFiles,
          previousConversationMode,
        });
        const allowFallbackToChat =
          routePlan.fallbackToChatAllowed || body.allowFallbackToChat === true;

        const wrappedPrompt = buildTokenSavePrompt({
          goal,
          taskType,
          extractFiles,
          outputFormat,
          goalRound,
          exitCriteria,
          bundle,
        });

        let previewAccount = explicitAccount || snap.defaultAccount || config.defaultAccount;
        try {
          const preview = resolveAccountCandidates(snap, config, {
            explicitAccount,
            mode: routePlan.primaryMode,
            model,
            conversationId,
            allowParallel,
            busyAccounts: new Set([...guard.getBusyAccounts(), ...chromeManager.getLockedAccounts()]),
          });
          previewAccount = preview.candidates[0] || previewAccount;
        } catch {
          // Will be handled (or cleanly fall back to chat) inside execution
        }

        const now = new Date().toISOString();
        const explicitTimeoutMs =
          typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
        const bundledFileLineCounts: Record<string, number> = {};
        if (bundle) {
          for (const bf of bundle.bundledFiles) {
            bundledFileLineCounts[bf.path] = bf.lines;
          }
        }
        const record: TaskRecord = {
          id: taskId,
          type: "tokensave",
          accountId: previewAccount,
          status: "queued",
          prompt: goal,
          model,
          mode: routePlan.primaryMode,
          files: bundle?.uploadFiles,
          conversationId,
          savedTokenSaveMeta: {
            goal,
            taskType,
            requestedMode,
            actualMode: routePlan.primaryMode,
            routeReason: routePlan.reason,
            ...(outputPath ? { outputPath } : {}),
            ...(outputFormat ? { outputFormat } : {}),
            ...(extractFiles ? { extractFiles } : {}),
            ...(maxSummaryChars ? { maxSummaryChars } : {}),
            ...(workspaceRootForAudit ? { workspaceRoot: workspaceRootForAudit } : {}),
            ...(Object.keys(bundledFileLineCounts).length > 0 ? { bundledFileLineCounts } : {}),
            ...(bundle?.estimatedInputTokensOffloaded !== undefined
              ? { offloadedInputTokensEst: bundle.estimatedInputTokensOffloaded }
              : {}),
            ...(bundle
              ? { bundledBytes: bundle.totalInputBytes, bundledFileCount: bundle.bundledFiles.length }
              : {}),
          },
          createdAt: now,
          updatedAt: now,
        };

        await store.mutate((draft) => {
          draft.tasks[taskId] = record;
        });

        const executionPromise = (async () => {
          await store.mutate((draft) => {
            if (draft.tasks[taskId]) {
              draft.tasks[taskId].status = "running";
              draft.tasks[taskId].updatedAt = new Date().toISOString();
            }
          });

          let actualMode: InteractionMode = routePlan.primaryMode;
          let modeFallback: { requested: InteractionMode; actual: InteractionMode; reason: string } | undefined;
          let lastProgressPersistAt = 0;
          let lastPersistedConvId = conversationId ?? "";

          const handleProgress = (progress: TaskProgress): void => {
            const nowMs = Date.now();
            const convDiscovered = Boolean(progress.conversationId && progress.conversationId !== lastPersistedConvId);
            if (!convDiscovered && nowMs - lastProgressPersistAt < 5000) return;
            lastProgressPersistAt = nowMs;
            if (progress.conversationId) lastPersistedConvId = progress.conversationId;
            void store
              .mutate((draft) => {
                const t = draft.tasks[taskId];
                if (!t || (t.status !== "running" && t.status !== "queued")) return;
                t.progress = progress;
                if (progress.conversationId) {
                  t.conversationId = progress.conversationId;
                  if (progress.conversationUrl) t.conversationUrl = progress.conversationUrl;
                }
                t.updatedAt = progress.updatedAt;
              })
              .catch(() => undefined);
          };

          const runWithMode = async (
            m: InteractionMode,
            overrideModel?: string,
            overrideThinking?: ThinkingLevel,
            extraAskOpts?: Partial<AskOptions>,
          ): Promise<AskResult> => {
            const defaults = resolveTokenSaveModelDefaults({
              actualMode: m,
              explicitModel: overrideModel ?? model,
              explicitThinkingLevel: overrideThinking ?? thinkingLevel,
              hasAttachments: Boolean(bundle && bundle.uploadFiles.length > 0),
              priority,
              config,
            });
            if (m === "deep_research") {
              const dr = await engine.startDeepResearchPlan({
                account: explicitAccount,
                topic: wrappedPrompt,
                model: defaults.model,
                autoStart: true,
                allowParallel,
                taskId,
              });
              if (!dr.completedResult) {
                throw new BridgeError("INTERNAL_ERROR", "Deep Research 未返回最终报告结果");
              }
              return dr.completedResult;
            }
            const budget = computeTokenSaveTimeoutBudget({
              mode: m,
              hasZip: hasZipAttachment,
              bundleBytes: bundle?.totalInputBytes ?? 0,
              bundleFileCount: bundle?.bundledFiles.length ?? 0,
              explicitTimeoutMs,
            });
            return engine.ask({
              account: explicitAccount,
              prompt: wrappedPrompt,
              model: defaults.model,
              thinkingLevel: defaults.thinkingLevel,
              mode: m,
              files: bundle?.uploadFiles,
              conversationId,
              allowParallel,
              taskId,
              timeoutMs: budget.timeoutMs,
              idleTimeoutMs: budget.idleTimeoutMs,
              onProgress: handleProgress,
              ...extraAskOpts,
            });
          };

          let askResult: AskResult;
          try {
            askResult = await runWithMode(actualMode);
          } catch (err) {
            const isChatPendingStall =
              actualMode === "chat" &&
              err instanceof BridgeError &&
              err.code === "TIMEOUT" &&
              Boolean((err.details as Record<string, unknown> | undefined)?.pendingStall);

            if (isChatPendingStall) {
              // Strategy A (Quality-first): fallback from stalled Chat+Neon to reliable Task+Neon;
              // if Task is unavailable/cooling, transparently fallback to Chat+Auto as final safety net.
              appendLog(
                paths,
                "WARN",
                `TokenSave task=${taskId} stalled in Chat+Neon pending-response; escalating to Task+Neon`,
              );
              try {
                modeFallback = {
                  requested: "chat",
                  actual: "task",
                  reason: "chat_neon_pending_stall_escalated_to_task_neon",
                };
                actualMode = "task";
                askResult = await runWithMode("task", "Deeper analysis", undefined, { forceNewChat: true });
              } catch (taskErr) {
                appendLog(
                  paths,
                  "WARN",
                  `TokenSave task=${taskId} Task+Neon fallback failed (${taskErr instanceof Error ? taskErr.message : String(taskErr)}); falling back to Chat+Auto`,
                );
                modeFallback = {
                  requested: "chat",
                  actual: "chat",
                  reason: "chat_neon_pending_stall_fallback_to_chat_auto",
                };
                actualMode = "chat";
                askResult = await runWithMode("chat", "Auto", undefined, {
                  forceNewChat: true,
                  allowDefaultModelFallback: true,
                });
              }
            } else {
              const canFallback =
                actualMode !== "chat" &&
                allowFallbackToChat &&
                err instanceof BridgeError &&
                (err.code === "MODE_NOT_FOUND" ||
                  err.code === "ALL_ACCOUNTS_QUOTA_EXCEEDED" ||
                  err.code === "QUOTA_EXCEEDED");
              if (!canFallback) {
                throw err;
              }
              modeFallback = {
                requested: actualMode,
                actual: "chat",
                reason: err.message,
              };
              appendLog(
                paths,
                "WARN",
                `TokenSave task=${taskId} mode=${actualMode} unavailable (${err.code}); falling back to chat`,
              );
              actualMode = "chat";
              askResult = await runWithMode("chat");
            }
          }

          // Auto-heal sporadic Chat short refusals (e.g. "I cannot access local files" or over-sensitive filter)
          // by transparently escalating to Task + 4 Neon once.
          if (actualMode === "chat" && isShortModelRefusal(askResult.text)) {
            appendLog(
              paths,
              "WARN",
              `TokenSave task=${taskId} received short Chat refusal (${askResult.text.trim().slice(0, 80)}); escalating to Task+Neon`,
            );
            try {
              const escalated = await runWithMode("task", "Deeper analysis", undefined);
              if (!isShortModelRefusal(escalated.text)) {
                modeFallback = {
                  requested: "chat",
                  actual: "task",
                  reason: "chat_refusal_escalated_to_task_neon",
                };
                actualMode = "task";
                askResult = escalated;
              }
            } catch (escErr) {
              appendLog(
                paths,
                "WARN",
                `TokenSave task=${taskId} refusal escalation to Task+Neon failed: ${escErr instanceof Error ? escErr.message : String(escErr)}`,
              );
            }
          }

          const digest = materializeAndAuditOutput({
            paths,
            taskId,
            goal,
            taskType,
            requestedMode,
            actualMode,
            routeReason: routePlan.reason,
            modeFallback,
            askResult,
            bundle,
            gitDiffMeta,
            handoffMeta,
            outputPath,
            outputFormat,
            extractFiles,
            maxSummaryChars,
            workspaceRoot: workspaceRootForAudit,
          });

          await store.mutate((draft) => {
            const t = draft.tasks[taskId];
            if (t) {
              t.accountId = askResult.accountId;
              t.mode = actualMode;
              t.status = "completed";
              t.stage = undefined;
              t.progress = undefined;
              t.conversationId = askResult.conversationId;
              t.conversationUrl = askResult.conversationUrl;
              t.result = externalizeTaskResultText(paths, taskId, askResult).result;
              t.tokenSave = digest;
              t.updatedAt = new Date().toISOString();
            }
            if (bundle?.fileHashes && askResult.conversationId && draft.conversations[askResult.conversationId]) {
              draft.conversations[askResult.conversationId].uploadedFileHashes = {
                ...(draft.conversations[askResult.conversationId].uploadedFileHashes ?? {}),
                ...bundle.fileHashes,
              };
            }
          });
        })().catch(async (err) => {
          const code = err instanceof BridgeError ? err.code : "INTERNAL_ERROR";
          const message = err instanceof Error ? err.message : String(err);
          const details = err instanceof BridgeError ? err.details : undefined;
          appendLog(paths, "ERROR", `TokenSave task ${taskId} failed [${code}]: ${message}`);
          await store.mutate((draft) => {
            const task = draft.tasks[taskId];
            if (task) {
              task.status = code === "NEED_AUTH" ? "need_auth" : "failed";
              task.error = { code, message, details };
              const recUrl =
                typeof details?.recoverableConversationUrl === "string"
                  ? details.recoverableConversationUrl
                  : typeof details?.currentUrl === "string"
                    ? details.currentUrl
                    : undefined;
              const recCid =
                typeof details?.conversationId === "string"
                  ? details.conversationId
                  : recUrl && /\/app\/[a-zA-Z0-9_-]+/.test(recUrl)
                    ? extractConversationIdFromUrl(recUrl)
                    : undefined;
              if (recCid && !task.conversationId) task.conversationId = recCid;
              if (recUrl && !task.conversationUrl && /\/app\/[a-zA-Z0-9_-]+/.test(recUrl)) {
                task.conversationUrl = recUrl;
              }
              task.updatedAt = new Date().toISOString();
            }
          });
        });

        if (isAsync || waitMs <= 0) {
          sendJson(res, 202, {
            ok: true,
            status: "queued",
            taskId,
            plannedMode: routePlan.primaryMode,
            routeReason: routePlan.reason,
            ...(bundle
              ? {
                  bundlePreview: {
                    bundledCount: bundle.bundledFiles.length,
                    directCount: bundle.directFiles.length,
                    skippedCount: bundle.skippedFiles.length,
                    ...(bundle.lowSignalExcludedCount
                      ? { lowSignalExcludedCount: bundle.lowSignalExcludedCount }
                      : {}),
                    ...(bundle.oversizedWarning ? { oversizedWarning: bundle.oversizedWarning } : {}),
                    estimatedInputTokensOffloaded: bundle.estimatedInputTokensOffloaded,
                  },
                }
              : {}),
            hint: "任务已在后台排队执行，请稍后调用 gemini_web_get_task_status(task_id) 获取精简结果。",
          });
          return true;
        }

        let timedOut = false;
        let raceTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            executionPromise,
            new Promise<void>((resolve) => {
              raceTimer = setTimeout(() => {
                timedOut = true;
                resolve();
              }, waitMs);
            }),
          ]);
        } finally {
          if (raceTimer) clearTimeout(raceTimer);
        }

        const currentTask = store.getSnapshot().tasks[taskId];
        if (timedOut || !currentTask || currentTask.status === "queued" || currentTask.status === "running") {
          sendJson(res, 202, {
            ok: true,
            status: currentTask?.status ?? "running",
            taskId,
            plannedMode: routePlan.primaryMode,
            routeReason: routePlan.reason,
            ...(bundle?.oversizedWarning ? { oversizedWarning: bundle.oversizedWarning } : {}),
            ...(currentTask?.progress ? { progress: currentTask.progress } : {}),
            hint: `任务已超过 ${Math.round(waitMs / 1000)}s 仍在后台持续运行（未中断），请等待 30~60 秒后调用 gemini_web_get_task_status(task_id="${taskId}") 获取精简结果。`,
          });
          return true;
        }

        if (currentTask.status === "completed" && currentTask.tokenSave) {
          const fullText =
            responseMode === "full" && currentTask.result
              ? hydrateTaskResultText(paths, currentTask.result).text
              : undefined;
          sendJson(res, 200, {
            ok: true,
            status: "completed",
            taskId,
            tokenSave:
              responseMode === "full"
                ? currentTask.tokenSave
                : compactTokenSaveDigestForOutput(currentTask.tokenSave),
            ...(fullText !== undefined ? { fullText } : {}),
          });
          return true;
        }

        sendJson(res, currentTask.status === "need_auth" ? 401 : 500, {
          ok: false,
          taskId,
          status: currentTask.status,
          error: currentTask.error ?? {
            code: "INTERNAL_ERROR",
            message: "TokenSave 任务执行失败",
          },
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/apply") {
        const body = normalizeTokenSaveApplyBody(await readJsonBody(req));
        if (typeof body.taskId !== "string" || !body.taskId.trim()) {
          throw new BridgeError("INVALID_INPUT", "taskId 不能为空");
        }
        if (typeof body.workspaceRoot !== "string" || !body.workspaceRoot.trim()) {
          throw new BridgeError("INVALID_INPUT", "workspaceRoot 不能为空");
        }
        const taskId = body.taskId.trim();
        const workspaceRoot = body.workspaceRoot.trim();
        const filesFilter = Array.isArray(body.files) ? body.files.map(String).filter(Boolean) : undefined;
        const allowedPaths = Array.isArray(body.allowedPaths)
          ? body.allowedPaths.map(String).filter(Boolean)
          : typeof body.allowedPaths === "string" && body.allowedPaths.trim()
            ? body.allowedPaths.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined;
        const dryRun = body.dryRun !== false;
        const force = body.force === true;
        const verifyCmd = typeof body.verifyCmd === "string" ? body.verifyCmd : undefined;
        const rollbackOnVerifyFail = body.rollbackOnVerifyFail !== false;
        const rollback = body.rollback === true;
        const autoFixRetries =
          typeof body.autoFixRetries === "number" && Number.isFinite(body.autoFixRetries)
            ? Math.min(2, Math.max(0, Math.floor(body.autoFixRetries)))
            : 0;

        let applyRes = await applyStagedFilesAsync({
          paths,
          taskId,
          workspaceRoot,
          files: filesFilter,
          allowedPaths,
          dryRun,
          force,
          verifyCmd,
          rollbackOnVerifyFail,
          rollback,
        });

        // Optional verify-fail auto-fix loop: send concise stderr back to the same Gemini Web conversation
        if (!dryRun && !rollback && autoFixRetries > 0 && applyRes.verify && !applyRes.verify.passed) {
          const snap = store.getSnapshot();
          const origTask = snap.tasks[taskId];
          const convId = origTask?.conversationId || origTask?.tokenSave?.conversationId;
          if (convId && origTask) {
            const autoFixHistory: NonNullable<typeof applyRes.autoFixHistory> = [];
            for (let attempt = 1; attempt <= autoFixRetries; attempt += 1) {
              const errSnippet = (applyRes.verify?.outputTail || "").slice(-3800);
              const fixTaskId = `ts-fix-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
              try {
                const fixPrompt = buildTokenSavePrompt({
                  goal: [
                    `The previous code changes failed local verification command: \`${verifyCmd}\` (exitCode=${applyRes.verify?.exitCode}).`,
                    "Workspace has been rolled back to clean state. Please fix the root cause and output minimal `patch:<relpath>` SEARCH/REPLACE blocks (or full `file:<relpath>` blocks) to resolve the failure.",
                    "",
                    "Verification failure output:",
                    "```text",
                    errSnippet,
                    "```",
                  ].join("\n"),
                  taskType: "code",
                  extractFiles: true,
                });
                const fixAsk = await engine.ask({
                  account: origTask.accountId,
                  prompt: fixPrompt,
                  mode: origTask.mode === "chat" ? "chat" : "task",
                  conversationId: convId,
                  taskId: fixTaskId,
                });
                const fixDigest = materializeAndAuditOutput({
                  paths,
                  taskId: fixTaskId,
                  goal: `Auto-fix attempt ${attempt} for ${taskId}`,
                  taskType: "code",
                  requestedMode: "auto",
                  actualMode: fixAsk.mode,
                  askResult: fixAsk,
                  extractFiles: true,
                  workspaceRoot,
                });
                if (!fixDigest.audit.passed || fixDigest.stagedFiles.length === 0) {
                  autoFixHistory.push({
                    attempt,
                    fixTaskId,
                    verifyPassed: false,
                    error:
                      fixDigest.stagedFiles.length === 0
                        ? "自动修复未产出可合入代码块"
                        : "自动修复产物未通过机械质检",
                  });
                  break;
                }
                applyRes = await applyStagedFilesAsync({
                  paths,
                  taskId: fixTaskId,
                  workspaceRoot,
                  files: filesFilter,
                  allowedPaths,
                  dryRun: false,
                  force: false,
                  verifyCmd,
                  rollbackOnVerifyFail: true,
                });
                const passed = Boolean(applyRes.verify?.passed);
                autoFixHistory.push({ attempt, fixTaskId, verifyPassed: passed });
                if (passed) break;
              } catch (err) {
                autoFixHistory.push({
                  attempt,
                  fixTaskId,
                  verifyPassed: false,
                  error: err instanceof Error ? err.message : String(err),
                });
                break;
              }
            }
            applyRes = { ...applyRes, autoFixHistory };
          }
        }

        sendJson(res, 200, { ok: true, ...applyRes });
        return true;
      }

      if (method === "GET" && pathname === "/api/tokensave/section") {
        const taskId = (urlObj.searchParams.get("taskId") || urlObj.searchParams.get("task_id") || "").trim();
        const heading = (urlObj.searchParams.get("heading") || "").trim();
        const maxCharsRaw = Number(urlObj.searchParams.get("maxChars") || urlObj.searchParams.get("max_chars") || "6000");
        const maxChars = Number.isFinite(maxCharsRaw) ? maxCharsRaw : 6000;
        if (!taskId || !heading) {
          throw new BridgeError("INVALID_INPUT", "taskId 与 heading 参数均不能为空");
        }
        const snap = store.getSnapshot();
        const task = snap.tasks[taskId];
        const reportPath = task?.tokenSave?.savedReportPath;
        if (!reportPath || !fs.existsSync(reportPath)) {
          sendJson(res, 404, { ok: false, error: { code: "INVALID_INPUT", message: `未找到任务报告文件: ${taskId}` } });
          return true;
        }
        const markdown = readTextUtf8Sig(reportPath);
        const section = extractMarkdownSection(markdown, heading, maxChars);
        sendJson(res, 200, {
          ok: true,
          taskId,
          savedReportPath: reportPath,
          ...section,
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/classify") {
        const raw = await readJsonBody(req);
        const goal = typeof raw.goal === "string" ? raw.goal : "";
        if (!goal.trim()) {
          throw new BridgeError("INVALID_INPUT", "goal 不能为空");
        }
        const plan = classifyTokenSaveSuite({
          goal,
          workspaceRoot: pickAlias(raw, "workspaceRoot", "workspace_root") as string | undefined,
          conversationId: pickAlias(raw, "conversationId", "conversation_id") as string | undefined,
          brainRoot: pickAlias(raw, "brainRoot", "brain_root") as string | undefined,
          contextPaths: Array.isArray(pickAlias(raw, "contextPaths", "context_paths"))
            ? (pickAlias(raw, "contextPaths", "context_paths") as unknown[]).map(String)
            : undefined,
          gitDiffPaths: Array.isArray(pickAlias(raw, "gitDiffPaths", "git_diff_paths"))
            ? (pickAlias(raw, "gitDiffPaths", "git_diff_paths") as unknown[]).map(String)
            : undefined,
        });
        sendJson(res, 200, { ok: true, plan });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/init") {
        const raw = await readJsonBody(req);
        const state = initGoalState({
          paths,
          goal: String(raw.goal || ""),
          workspaceRoot: String(pickAlias(raw, "workspaceRoot", "workspace_root") || ""),
          exitCriteria: Array.isArray(pickAlias(raw, "exitCriteria", "exit_criteria"))
            ? (pickAlias(raw, "exitCriteria", "exit_criteria") as unknown[]).map(String)
            : [],
          allowedPaths: Array.isArray(pickAlias(raw, "allowedPaths", "allowed_paths"))
            ? (pickAlias(raw, "allowedPaths", "allowed_paths") as unknown[]).map(String)
            : undefined,
          maxRounds: pickAlias(raw, "maxRounds", "max_rounds") as number | undefined,
          maxEvidenceRounds: pickAlias(raw, "maxEvidenceRounds", "max_evidence_rounds") as number | undefined,
          conversationId: pickAlias(raw, "conversationId", "conversation_id") as string | undefined,
        });
        sendJson(res, 200, { ok: true, state });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/snapshot") {
        const raw = await readJsonBody(req);
        const goalId = String(pickAlias(raw, "goalId", "goal_id") || "");
        const files = Array.isArray(raw.files) ? raw.files.map(String) : [];
        const state = snapshotGoalBaselineFiles(paths, goalId, files);
        sendJson(res, 200, { ok: true, state });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/record") {
        const raw = await readJsonBody(req);
        const result = recordGoalRound({
          paths,
          goalId: String(pickAlias(raw, "goalId", "goal_id") || ""),
          kind: raw.kind === "evidence" ? "evidence" : "edit",
          taskId: pickAlias(raw, "taskId", "task_id") as string | undefined,
          conversationId: pickAlias(raw, "conversationId", "conversation_id") as string | undefined,
          changedFiles: Array.isArray(pickAlias(raw, "changedFiles", "changed_files"))
            ? (pickAlias(raw, "changedFiles", "changed_files") as unknown[]).map(String)
            : [],
          verifyCommand: pickAlias(raw, "verifyCommand", "verify_command") as string | undefined,
          verifyExitCode: pickAlias(raw, "verifyExitCode", "verify_exit_code") as number | undefined,
          visualQaP0Count: pickAlias(raw, "visualQaP0Count", "visual_qa_p0_count") as number | undefined,
          passed: raw.passed === true,
          failedChecks: pickAlias(raw, "failedChecks", "failed_checks") as number | undefined,
          passedChecks: pickAlias(raw, "passedChecks", "passed_checks") as number | undefined,
          errorTail: pickAlias(raw, "errorTail", "error_tail") as string | undefined,
          needFiles: Array.isArray(pickAlias(raw, "needFiles", "need_files"))
            ? (pickAlias(raw, "needFiles", "need_files") as unknown[]).map(String)
            : undefined,
          notes: typeof raw.notes === "string" ? raw.notes : undefined,
        });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/rollback") {
        const raw = await readJsonBody(req);
        const goalId = String(pickAlias(raw, "goalId", "goal_id") || "");
        const resRb = rollbackGoalBaseline(paths, goalId);
        sendJson(res, 200, { ok: true, ...resRb });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/harvest") {
        const raw = await readJsonBody(req);
        const inputTaskId = String(pickAlias(raw, "taskId", "task_id") || "").trim();
        const inputConvId = String(pickAlias(raw, "conversationId", "conversation_id") || "").trim();
        const snap = store.getSnapshot();
        const existingTask = inputTaskId ? snap.tasks[inputTaskId] : undefined;
        if (inputTaskId && !existingTask) {
          sendJson(res, 404, {
            ok: false,
            error: { code: "INVALID_INPUT", message: `任务不存在: ${inputTaskId}` },
          });
          return true;
        }

        const errDetails = existingTask?.error?.details;
        const recoveredConvUrl =
          existingTask?.conversationUrl ||
          (typeof errDetails?.recoverableConversationUrl === "string"
            ? errDetails.recoverableConversationUrl
            : typeof errDetails?.currentUrl === "string" && /\/app\/[a-zA-Z0-9_-]+/.test(errDetails.currentUrl)
              ? errDetails.currentUrl
              : undefined);
        const resolvedConvId =
          inputConvId ||
          existingTask?.conversationId ||
          (typeof errDetails?.conversationId === "string" ? errDetails.conversationId : "") ||
          (recoveredConvUrl ? extractConversationIdFromUrl(recoveredConvUrl) : "");
        if (!resolvedConvId) {
          throw new BridgeError(
            "INVALID_INPUT",
            "无法确定要拾取的对话 ID：请传入 --conversation-id <id>，或确保原任务已成功跳转至 /app/<id>。",
          );
        }

        const meta = existingTask?.savedTokenSaveMeta;
        const targetTaskId = existingTask?.id || `harvest-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const accountId =
          typeof raw.account === "string" && raw.account.trim()
            ? raw.account.trim()
            : existingTask?.accountId;
        const mode = (typeof raw.mode === "string" && raw.mode.trim()
          ? raw.mode.trim()
          : meta?.actualMode || existingTask?.mode || "task") as InteractionMode;
        const goal =
          typeof raw.goal === "string" && raw.goal.trim()
            ? raw.goal.trim()
            : meta?.goal || existingTask?.prompt || `Harvest conversation ${resolvedConvId}`;
        const taskType = (pickAlias(raw, "taskType", "task_type") || meta?.taskType || "analyze") as TokenSaveTaskType;
        const outputPath = (pickAlias(raw, "outputPath", "output_path") as string | undefined) || meta?.outputPath;
        const outputFormat = (pickAlias(raw, "outputFormat", "output_format") ||
          meta?.outputFormat) as TokenSaveOutputFormat | undefined;
        const extractFiles =
          pickAlias(raw, "extractFiles", "extract_files") === true || meta?.extractFiles === true;
        const maxSummaryChars =
          typeof pickAlias(raw, "maxSummaryChars", "max_summary_chars") === "number"
            ? (pickAlias(raw, "maxSummaryChars", "max_summary_chars") as number)
            : meta?.maxSummaryChars;
        const workspaceRoot =
          (pickAlias(raw, "workspaceRoot", "workspace_root") as string | undefined) || meta?.workspaceRoot;
        const timeoutMs =
          typeof pickAlias(raw, "timeoutMs", "timeout_ms") === "number"
            ? (pickAlias(raw, "timeoutMs", "timeout_ms") as number)
            : 480_000;

        const askResult = await engine.harvestConversation({
          account: accountId,
          conversationId: resolvedConvId,
          mode,
          taskId: targetTaskId,
          timeoutMs,
        });

        const digest = materializeAndAuditOutput({
          paths,
          taskId: targetTaskId,
          goal,
          taskType,
          requestedMode: meta?.requestedMode ?? "auto",
          actualMode: mode,
          routeReason: meta?.routeReason ? `${meta.routeReason}:harvested` : "harvested_from_web",
          askResult,
          outputPath,
          outputFormat,
          extractFiles,
          maxSummaryChars,
          workspaceRoot,
          bundledFileLineCounts: meta?.bundledFileLineCounts,
          offloadedInputTokensEst: meta?.offloadedInputTokensEst,
        });

        await store.mutate((draft) => {
          const nowIso = new Date().toISOString();
          const prev = draft.tasks[targetTaskId];
          draft.tasks[targetTaskId] = {
            id: targetTaskId,
            type: "tokensave",
            accountId: askResult.accountId,
            status: "completed",
            prompt: goal,
            model: askResult.modelActive ?? prev?.model,
            mode,
            conversationId: askResult.conversationId,
            conversationUrl: askResult.conversationUrl,
            result: askResult,
            tokenSave: digest,
            ...(meta ? { savedTokenSaveMeta: meta } : {}),
            createdAt: prev?.createdAt ?? nowIso,
            updatedAt: nowIso,
          };
        });

        sendJson(res, 200, {
          ok: true,
          status: "completed",
          harvested: true,
          taskId: targetTaskId,
          tokenSave: compactTokenSaveDigestForOutput(digest),
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/stop") {
        const raw = await readJsonBody(req);
        const goalId = String(pickAlias(raw, "goalId", "goal_id") || "");
        const state = stopGoalState(paths, goalId);
        sendJson(res, 200, { ok: true, state });
        return true;
      }

      if (method === "GET" && pathname.startsWith("/api/tokensave/goal/")) {
        const goalId = decodeURIComponent(pathname.slice("/api/tokensave/goal/".length));
        const state = getGoalState(paths, goalId);
        sendJson(res, 200, { ok: true, state });
        return true;
      }

  return false;
}

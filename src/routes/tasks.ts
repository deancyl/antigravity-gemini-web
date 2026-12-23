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

export async function handleTaskRoutes(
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

      if (method === "POST" && pathname === "/api/ask") {
        const body = await readJsonBody(req);
        if (typeof body.prompt !== "string" || !body.prompt.trim()) {
          throw new BridgeError("INVALID_INPUT", "prompt 不能为空");
        }
        const opts: AskOptions = {
          account: typeof body.account === "string" ? body.account : undefined,
          prompt: body.prompt,
          model: typeof body.model === "string" ? body.model : undefined,
          mode: (typeof body.mode === "string" ? body.mode : "chat") as InteractionMode,
          gem: typeof body.gem === "string" ? body.gem : undefined,
          files: Array.isArray(body.files) ? body.files.map(String) : undefined,
          conversationId:
            typeof body.conversationId === "string" ? body.conversationId : undefined,
          allowParallel: body.allowParallel === true,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
        };
        const result = await engine.ask(opts);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (method === "POST" && pathname === "/api/tasks/ask") {
        const body = await readJsonBody(req);
        if (typeof body.prompt !== "string" || !body.prompt.trim()) {
          throw new BridgeError("INVALID_INPUT", "prompt 不能为空");
        }
        const snap = store.getSnapshot();
        const explicitAccount =
          typeof body.account === "string" && body.account.trim()
            ? sanitizeSegment(body.account, "account")
            : undefined;
        const mode = (typeof body.mode === "string" ? body.mode : "chat") as InteractionMode;
        const model = typeof body.model === "string" ? body.model : undefined;
        const conversationId =
          typeof body.conversationId === "string" ? body.conversationId : undefined;
        const allowParallel = body.allowParallel === true;
        const routePreview = resolveAccountCandidates(snap, config, {
          explicitAccount,
          mode,
          model,
          conversationId,
          allowParallel,
          busyAccounts: new Set([...guard.getBusyAccounts(), ...chromeManager.getLockedAccounts()]),
        });
        const accountId = routePreview.candidates[0];
        const taskId = `task-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const now = new Date().toISOString();
        const taskType: TaskRecord["type"] =
          mode === "image"
            ? "image"
            : mode === "video"
              ? "video"
              : mode === "task"
                ? "task"
                : "ask";

        const record: TaskRecord = {
          id: taskId,
          type: taskType,
          accountId,
          status: "queued",
          prompt: body.prompt,
          model,
          mode,
          gem: typeof body.gem === "string" ? body.gem : undefined,
          files: Array.isArray(body.files) ? body.files.map(String) : undefined,
          conversationId,
          createdAt: now,
          updatedAt: now,
        };

        await store.mutate((draft) => {
          draft.tasks[taskId] = record;
        });

        runBackgroundTask(taskId, async () => {
          await store.mutate((draft) => {
            if (draft.tasks[taskId]) {
              draft.tasks[taskId].status = "running";
              draft.tasks[taskId].updatedAt = new Date().toISOString();
            }
          });
          const result = await engine.ask({
            account: explicitAccount,
            prompt: record.prompt,
            model: record.model,
            mode: record.mode,
            gem: record.gem,
            files: record.files,
            conversationId: record.conversationId,
            allowParallel,
            taskId,
            onProgress: (progress) => {
              void store.mutate((draft) => {
                const t = draft.tasks[taskId];
                if (!t) return;
                t.progress = progress;
                if (progress.conversationId && !t.conversationId) {
                  t.conversationId = progress.conversationId;
                }
                if (progress.conversationUrl && !t.conversationUrl) {
                  t.conversationUrl = progress.conversationUrl;
                }
                t.updatedAt = progress.updatedAt;
              });
            },
          });
          await store.mutate((draft) => {
            const t = draft.tasks[taskId];
            if (t) {
              t.accountId = result.accountId;
              t.status = "completed";
              t.conversationId = result.conversationId;
              t.conversationUrl = result.conversationUrl;
              t.result = externalizeTaskResultText(paths, taskId, result).result;
              t.updatedAt = new Date().toISOString();
            }
          });
        });

        sendJson(res, 202, { ok: true, task: record });
        return true;
      }

      if (method === "POST" && pathname === "/api/tasks/deep-research") {
        const body = await readJsonBody(req);
        if (typeof body.topic !== "string" || !body.topic.trim()) {
          throw new BridgeError("INVALID_INPUT", "topic 不能为空");
        }
        const snap = store.getSnapshot();
        const explicitAccount =
          typeof body.account === "string" && body.account.trim()
            ? sanitizeSegment(body.account, "account")
            : undefined;
        const model = typeof body.model === "string" ? body.model : undefined;
        const allowParallel = body.allowParallel === true;
        const routePreview = resolveAccountCandidates(snap, config, {
          explicitAccount,
          mode: "deep_research",
          model,
          allowParallel,
          busyAccounts: new Set([...guard.getBusyAccounts(), ...chromeManager.getLockedAccounts()]),
        });
        const accountId = routePreview.candidates[0];
        const autoStart = body.autoStart !== false;
        const taskId = `dr-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const now = new Date().toISOString();

        const record: TaskRecord = {
          id: taskId,
          type: "deep_research",
          accountId,
          status: "queued",
          prompt: body.topic,
          model,
          mode: "deep_research",
          createdAt: now,
          updatedAt: now,
        };

        await store.mutate((draft) => {
          draft.tasks[taskId] = record;
        });

        runBackgroundTask(taskId, async () => {
          await store.mutate((draft) => {
            if (draft.tasks[taskId]) {
              draft.tasks[taskId].status = "running";
              draft.tasks[taskId].updatedAt = new Date().toISOString();
            }
          });
          const resPlan = await engine.startDeepResearchPlan({
            account: explicitAccount,
            topic: record.prompt,
            model: record.model,
            autoStart,
            allowParallel,
            taskId,
          });
          await store.mutate((draft) => {
            const t = draft.tasks[taskId];
            if (!t) return;
            t.accountId = resPlan.accountId;
            t.conversationId = resPlan.conversationId;
            t.conversationUrl = resPlan.conversationUrl;
            t.researchPlan = resPlan.planText;
            if (resPlan.needsConfirmation) {
              t.status = "awaiting_confirmation";
            } else if (resPlan.completedResult) {
              t.status = "completed";
              t.result = externalizeTaskResultText(paths, taskId, resPlan.completedResult).result;
            }
            t.updatedAt = new Date().toISOString();
          });
        });

        sendJson(res, 202, { ok: true, task: record });
        return true;
      }

      if (method === "POST" && pathname.startsWith("/api/tasks/") && pathname.endsWith("/confirm")) {
        const taskId = decodeURIComponent(
          pathname.slice("/api/tasks/".length, -"/confirm".length),
        );
        const snap = store.getSnapshot();
        const existing = snap.tasks[taskId];
        if (!existing) {
          sendJson(res, 404, { ok: false, error: { code: "INVALID_INPUT", message: `任务不存在: ${taskId}` } });
          return true;
        }
        if (!existing.conversationUrl) {
          throw new BridgeError("INVALID_INPUT", `任务 ${taskId} 缺少 conversationUrl，无法确认继续`);
        }

        await store.mutate((draft) => {
          if (draft.tasks[taskId]) {
            draft.tasks[taskId].status = "running";
            draft.tasks[taskId].updatedAt = new Date().toISOString();
          }
        });

        runBackgroundTask(taskId, async () => {
          const result = await engine.confirmDeepResearch(
            existing.accountId,
            existing.conversationUrl!,
            taskId,
          );
          await store.mutate((draft) => {
            const t = draft.tasks[taskId];
            if (t) {
              t.status = "completed";
              t.result = result;
              t.updatedAt = new Date().toISOString();
            }
          });
        });

        sendJson(res, 202, { ok: true, taskId, status: "running" });
        return true;
      }

      if (method === "GET" && pathname === "/api/tasks") {
        const snap = store.getSnapshot();
        const compactList = urlObj.searchParams.get("compact") === "true";
        const tasks = Object.values(snap.tasks)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 50)
          .map((t) => (compactList || t.type === "tokensave" ? formatCompactTaskRecord(t) : t));
        sendJson(res, 200, { ok: true, tasks });
        return true;
      }

      if (method === "GET" && pathname.startsWith("/api/tasks/")) {
        const taskId = decodeURIComponent(pathname.slice("/api/tasks/".length));
        const snap = store.getSnapshot();
        const task = snap.tasks[taskId];
        if (!task) {
          sendJson(res, 404, { ok: false, error: { code: "INVALID_INPUT", message: `任务不存在: ${taskId}` } });
          return true;
        }
        const compactParam = urlObj.searchParams.get("compact");
        const useCompact =
          compactParam === "true" ||
          compactParam === "1" ||
          (compactParam !== "false" && compactParam !== "0" && task.type === "tokensave");
        sendJson(res, 200, {
          ok: true,
          task: useCompact
            ? formatCompactTaskRecord(task)
            : task.result?.fullTextPath
              ? { ...task, result: hydrateTaskResultText(paths, task.result) }
              : task,
        });
        return true;
      }

      if (method === "GET" && pathname === "/api/conversations") {
        const snap = store.getSnapshot();
        const conversations = Object.values(snap.conversations)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 50);
        sendJson(res, 200, { ok: true, conversations });
        return true;
      }

  return false;
}

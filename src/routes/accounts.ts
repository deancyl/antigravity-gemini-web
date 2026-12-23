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

export async function handleAccountRoutes(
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

      if (method === "GET" && pathname === "/api/accounts") {
        const snap = store.getSnapshot();
        const active = new Map(
          chromeManager.getActiveSessionSummary().map((s) => [s.accountId, s]),
        );
        const accounts = Object.values(snap.accounts).map((acc) => ({
          ...acc,
          isDefault: acc.id === snap.defaultAccount,
          sessionActive: active.get(acc.id)?.connected ?? false,
          cdpPort: active.get(acc.id)?.cdpPort,
          activeCooldowns: getActiveCooldownsMap(acc),
          tierStale: isTierStale(acc, config.tierRefreshHours),
        }));
        sendJson(res, 200, {
          ok: true,
          defaultAccount: snap.defaultAccount,
          routingPolicy: config.routingPolicy,
          guard: guard.getStatus(),
          accounts,
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/accounts/refresh") {
        const body = await readJsonBody(req);
        const rawScope = typeof body.scope === "string" ? body.scope : "stale";
        const scope: "stale" | "all" | "single" =
          rawScope === "all" ? "all" : rawScope === "single" ? "single" : "stale";
        const account =
          typeof body.account === "string" && body.account.trim()
            ? sanitizeSegment(body.account, "account")
            : undefined;
        const refreshSummary = await engine.refreshAccounts({
          scope: account ? "single" : scope,
          account,
          closeAfter: true,
        });
        const snap = store.getSnapshot();
        const active = new Map(
          chromeManager.getActiveSessionSummary().map((s) => [s.accountId, s]),
        );
        const accounts = Object.values(snap.accounts).map((acc) => ({
          ...acc,
          isDefault: acc.id === snap.defaultAccount,
          sessionActive: active.get(acc.id)?.connected ?? false,
          cdpPort: active.get(acc.id)?.cdpPort,
          activeCooldowns: getActiveCooldownsMap(acc),
          tierStale: isTierStale(acc, config.tierRefreshHours),
        }));
        sendJson(res, 200, {
          ok: true,
          refreshSummary,
          defaultAccount: snap.defaultAccount,
          routingPolicy: config.routingPolicy,
          guard: guard.getStatus(),
          accounts,
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/guard/reset-circuit") {
        guard.clearCircuitBreaker();
        sendJson(res, 200, { ok: true, guard: guard.getStatus() });
        return true;
      }

      if (method === "POST" && pathname === "/api/accounts/clear-cooldown") {
        const body = await readJsonBody(req);
        if (typeof body.account !== "string" || !body.account.trim()) {
          throw new BridgeError("INVALID_INPUT", "缺少 account 参数");
        }
        const accountId = sanitizeSegment(body.account, "account");
        const mode = typeof body.mode === "string" ? (body.mode as InteractionMode) : undefined;
        const cleared = await clearAccountQuotaCooldown(store, accountId, mode);
        sendJson(res, 200, { ok: true, accountId, mode: mode ?? "all", cleared });
        return true;
      }

      if (method === "POST" && pathname === "/api/accounts/login") {
        const body = await readJsonBody(req);
        const rawAccount = typeof body.account === "string" && body.account.trim()
          ? body.account
          : store.getSnapshot().defaultAccount;
        const label = typeof body.label === "string" ? body.label : undefined;
        const info = await chromeManager.openLoginWindow(rawAccount, label);
        sendJson(res, 200, { ok: true, ...info });
        return true;
      }

      if (method === "POST" && pathname === "/api/accounts/default") {
        const body = await readJsonBody(req);
        if (typeof body.account !== "string" || !body.account.trim()) {
          throw new BridgeError("INVALID_INPUT", "缺少 account 参数");
        }
        const acc = await store.ensureAccount(body.account);
        await store.mutate((draft) => {
          draft.defaultAccount = acc.id;
        });
        sendJson(res, 200, { ok: true, defaultAccount: acc.id, account: acc });
        return true;
      }

      if (method === "POST" && pathname === "/api/accounts/close-session") {
        const body = await readJsonBody(req);
        if (typeof body.account === "string" && body.account.trim()) {
          const accountId = sanitizeSegment(body.account, "account");
          const closed = await chromeManager.closeSession(accountId);
          sendJson(res, 200, { ok: true, accountId, closed });
        } else {
          await chromeManager.closeAllSessions();
          sendJson(res, 200, { ok: true, closedAll: true });
        }
        return true;
      }

      if (method === "POST" && pathname === "/api/capabilities") {
        const body = await readJsonBody(req);
        const account = typeof body.account === "string" ? body.account : undefined;
        const caps = await engine.inspectCapabilities(account);
        sendJson(res, 200, { ok: true, ...caps });
        return true;
      }

  return false;
}

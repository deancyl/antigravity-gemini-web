import { handleAccountRoutes } from "./routes/accounts.js";
import { handleTaskRoutes } from "./routes/tasks.js";
import { handleTokenSaveRoutes } from "./routes/tokensave.js";
import fs from "node:fs";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearAccountQuotaCooldown,
  findNextStaleAccountForReconcile,
  getActiveCooldownsMap,
  isTierStale,
  resolveAccountCandidates,
} from "./account-router.js";
import { detectBrowserExecutable } from "./browser-finder.js";
import { ChromeManager } from "./chrome-manager.js";
import { ExecutionGuard } from "./execution-guard.js";
import { extractConversationIdFromUrl, GeminiEngine, classifyMediaOutcome } from "./gemini-engine.js";
import { findAvailablePort } from "./port-utils.js";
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
} from "./storage.js";
import {
  classifyTokenSaveSuite,
  getGoalState,
  initGoalState,
  recordGoalRound,
  rollbackGoalBaseline,
  snapshotGoalBaselineFiles,
  stopGoalState,
} from "./tokensave-orchestrator.js";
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
} from "./tokensave.js";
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
} from "./types.js";

const DAEMON_LOADED_AT_MS = Date.now();

export function evaluateBuildFreshness(params: {
  moduleLoadedAtMs: number;
  artifactPaths: string[];
  skewGraceMs?: number;
}): { buildStale: boolean; buildUpdatedAt?: string } {
  const grace = Math.max(0, params.skewGraceMs ?? 1500);
  let newestMs = 0;
  for (const p of params.artifactPaths) {
    try {
      if (p && fs.existsSync(p)) {
        const m = fs.statSync(p).mtimeMs;
        if (m > newestMs) newestMs = m;
      }
    } catch {
      // ignore stat race during rebuild
    }
  }
  if (newestMs <= 0) {
    return { buildStale: false };
  }
  const stale = newestMs > params.moduleLoadedAtMs + grace;
  return {
    buildStale: stale,
    buildUpdatedAt: new Date(newestMs).toISOString(),
  };
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new BridgeError("INVALID_INPUT", "请求体过大（超过 2MB）"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new BridgeError("INVALID_INPUT", "无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

function isDirectLoopbackRequest(req: http.IncomingMessage): boolean {
  const proxyHeaders = [
    "x-forwarded-for",
    "forwarded",
    "cf-connecting-ip",
    "x-real-ip",
    "via",
  ];
  for (const h of proxyHeaders) {
    if (req.headers[h] !== undefined) return false;
  }
  const addr = req.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function renderStatusUiHtml(bridgeToken: string): string {
  const escapedToken = JSON.stringify(bridgeToken);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>gemini-web-bridge 本机状态看板</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 20px; background: #0f172a; color: #e2e8f0; }
  h1 { font-size: 18px; margin: 0 0 12px; display: flex; align-items: center; gap: 10px; }
  .bar { display: flex; gap: 8px; margin-bottom: 14px; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  button.warn { background: #dc2626; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-bottom: 14px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px; }
  .card h2 { font-size: 14px; margin: 0 0 8px; color: #93c5fd; }
  .kv { font-size: 12px; line-height: 1.7; font-family: ui-monospace, Consolas, monospace; white-space: pre-wrap; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: ui-monospace, Consolas, monospace; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #334155; }
  .ok { color: #4ade80; } .bad { color: #f87171; } .muted { color: #94a3b8; }
</style>
</head>
<body>
<h1>gemini-web-bridge 本机状态看板 <span id="ver" class="muted"></span></h1>
<div class="bar">
  <button id="btnRefresh">刷新状态</button>
  <button id="btnReset" class="warn">复位软失败熔断器</button>
  <span id="msg" class="muted" style="line-height:28px;font-size:12px;"></span>
</div>
<div class="grid">
  <div class="card"><h2>守护进程与构建</h2><div id="daemon" class="kv">加载中...</div></div>
  <div class="card"><h2>熔断与限流守卫</h2><div id="guard" class="kv">加载中...</div></div>
</div>
<div class="card" style="margin-bottom:12px;">
  <h2>账号状态与冷却</h2>
  <table><thead><tr><th>账号</th><th>等级</th><th>登录态</th><th>活跃冷却(秒)</th></tr></thead><tbody id="accounts"></tbody></table>
</div>
<div class="card">
  <h2>最近任务（最多 10 条）</h2>
  <table><thead><tr><th>Task ID</th><th>类型</th><th>账号</th><th>状态</th><th>耗时</th></tr></thead><tbody id="tasks"></tbody></table>
</div>
<p class="muted" style="margin:16px 0 0;font-size:12px;">
  合规提示：本项目仅通过本机浏览器官方界面工作，不修改账号设置、不自动删除历史对话。请自行前往
  <a href="https://myactivity.google.com/product/gemini" target="_blank" rel="noopener noreferrer" style="color:#6ea8fe;">Google Gemini 活动记录</a>
  管理历史记录与官方自动删除周期，并建议在官方设置中关闭个人记忆以减少跨项目串味。
</p>
<script>
const TOKEN = ${escapedToken};
const $ = (id) => document.getElementById(id);
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c])); }
async function refresh() {
  $("msg").textContent = "加载中...";
  try {
    const r = await fetch("/api/diagnostics", { cache: "no-store" });
    const d = await r.json();
    $("ver").textContent = "v" + (d.version || "?") + " · PID " + d.pid;
    $("daemon").textContent =
      "地址: " + d.host + ":" + d.port + "\\n" +
      "运行: " + d.uptimeSec + "s\\n" +
      "构建陈旧: " + (d.buildStale ? "是（建议空闲重启）" : "否") + "\\n" +
      "浏览器: " + (d.browser?.executablePath || "未检测到");
    const g = d.guard || {};
    $("guard").textContent =
      "熔断开启: " + (g.circuitBreakerOpenUntil ? "是 (" + (g.circuitBreakerReason || g.circuitBreakerOpenUntil) + ")" : "否") + "\\n" +
      "连续软失败: " + (g.consecutiveGenerationFailures ?? 0) + "\\n" +
      "当前并发: " + (g.activeCount ?? 0) + " · 忙碌账号: " + ((g.busyAccounts || []).join(", ") || "无");
    $("accounts").innerHTML = (d.accounts || []).map((a) => {
      const cds = Object.entries(a.cooldownsSec || {}).map(([m, s]) => m + ":" + s + "s").join(", ") || "-";
      return "<tr><td>" + esc(a.id) + (a.isDefault ? " *" : "") + "</td><td>" + esc(a.tier) +
        "</td><td class='" + (a.loggedIn ? "ok" : "bad") + "'>" + (a.loggedIn ? "已登录" : "未登录") +
        "</td><td>" + esc(cds) + "</td></tr>";
    }).join("") || "<tr><td colspan='4' class='muted'>暂无账号</td></tr>";
    $("tasks").innerHTML = (d.recentTasks || []).map((t) =>
      "<tr><td>" + esc(t.id) + "</td><td>" + esc(t.type + "/" + t.mode) + "</td><td>" + esc(t.accountId) +
      "</td><td>" + esc(t.status) + "</td><td>" + esc(t.durationMs != null ? (Math.round(t.durationMs / 100) / 10) + "s" : "-") + "</td></tr>"
    ).join("") || "<tr><td colspan='5' class='muted'>暂无近期任务</td></tr>";
    $("msg").textContent = "已更新 " + new Date().toLocaleTimeString();
  } catch (e) { $("msg").textContent = "加载失败: " + e; }
}
$("btnRefresh").onclick = refresh;
$("btnReset").onclick = async () => {
  const r = await fetch("/api/guard/reset", { method: "POST", headers: { "x-bridge-token": TOKEN, "content-type": "application/json" }, body: "{}" });
  $("msg").textContent = r.ok ? "熔断器已复位" : ("复位失败 HTTP " + r.status);
  refresh();
};
refresh();
</script>
</body>
</html>`;
}

function readPluginVersion(rootDir: string): string {
  try {
    const p = path.join(rootDir, "plugin.json");
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(readTextUtf8Sig(p)) as { version?: string };
      if (parsed.version) return parsed.version;
    }
  } catch {
    // ignore
  }
  return "unknown";
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    Connection: "close",
  });
  res.end(body);
}

function normalizeError(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof BridgeError) {
    const status =
      err.code === "INVALID_INPUT"
        ? 400
        : err.code === "NEED_AUTH" || err.code === "NEED_USER_ACTION"
          ? 401
          : err.code === "ACTIVE_TASKS_RUNNING"
            ? 409
            : err.code === "GENERATION_FAILED"
              ? 502
              : err.code === "TIMEOUT"
                ? 504
                : 500;
    return { status, body: err.toJSON() };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    status: 500,
    body: {
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: msg,
      },
    },
  };
}

export interface RunningDaemon {
  host: string;
  port: number;
  token: string;
  stop: () => Promise<void>;
}

function pickAlias(raw: Record<string, unknown>, camelKey: string, snakeKey: string): unknown {
  return raw[camelKey] !== undefined ? raw[camelKey] : raw[snakeKey];
}

/**
 * Normalize /api/tokensave/run request body so both camelCase and MCP/Skill snake_case work seamlessly.
 */
export function normalizeTokenSaveRunBody(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ...raw,
    taskType: pickAlias(raw, "taskType", "task_type"),
    conversationId: pickAlias(raw, "conversationId", "conversation_id"),
    allowParallel: pickAlias(raw, "allowParallel", "allow_parallel"),
    allowFallbackToChat: pickAlias(raw, "allowFallbackToChat", "allow_fallback_to_chat"),
    extractFiles: pickAlias(raw, "extractFiles", "extract_files"),
    responseMode: pickAlias(raw, "responseMode", "response_mode"),
    outputPath: pickAlias(raw, "outputPath", "output_path"),
    maxBundleKb: pickAlias(raw, "maxBundleKb", "max_bundle_kb"),
    maxSummaryChars: pickAlias(raw, "maxSummaryChars", "max_summary_chars"),
    contextPaths: pickAlias(raw, "contextPaths", "context_paths"),
    excludeGlobs: pickAlias(raw, "excludeGlobs", "exclude_globs"),
    handoffConversationId: pickAlias(raw, "handoffConversationId", "handoff_conversation_id"),
    handoffMaxTurns: pickAlias(raw, "handoffMaxTurns", "handoff_max_turns"),
    handoffBrainRoot: pickAlias(raw, "handoffBrainRoot", "handoff_brain_root"),
    gitDiffRepo: pickAlias(raw, "gitDiffRepo", "git_diff_repo"),
    gitDiffMode: pickAlias(raw, "gitDiffMode", "git_diff_mode"),
    gitDiffPaths: pickAlias(raw, "gitDiffPaths", "git_diff_paths"),
    waitMs: pickAlias(raw, "waitMs", "wait_ms"),
    minDiffLines: pickAlias(raw, "minDiffLines", "min_diff_lines"),
    thinkingLevel: pickAlias(raw, "thinkingLevel", "thinking_level"),
    packZip: pickAlias(raw, "packZip", "pack_zip"),
    forceReupload: pickAlias(raw, "forceReupload", "force_reupload"),
    outputFormat: pickAlias(raw, "outputFormat", "output_format"),
    goalRound: pickAlias(raw, "goalRound", "goal_round"),
    exitCriteria: pickAlias(raw, "exitCriteria", "exit_criteria"),
    timeoutMs: pickAlias(raw, "timeoutMs", "timeout_ms"),
    workspaceRoot: pickAlias(raw, "workspaceRoot", "workspace_root"),
  };
}

/**
 * Normalize /api/tokensave/apply request body so both camelCase and MCP/Skill snake_case work seamlessly.
 */
export function normalizeTokenSaveApplyBody(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ...raw,
    taskId: pickAlias(raw, "taskId", "task_id"),
    workspaceRoot: pickAlias(raw, "workspaceRoot", "workspace_root"),
    allowedPaths: pickAlias(raw, "allowedPaths", "allowed_paths"),
    dryRun: pickAlias(raw, "dryRun", "dry_run"),
    verifyCmd: pickAlias(raw, "verifyCmd", "verify_cmd"),
    rollbackOnVerifyFail: pickAlias(raw, "rollbackOnVerifyFail", "rollback_on_verify_fail"),
    autoFixRetries: pickAlias(raw, "autoFixRetries", "auto_fix_retries"),
  };
}

export function evaluateShutdownGuard(
  guardStatus: { activeCount: number; busyAccounts: string[] },
  tasks: Record<string, TaskRecord>,
  options: { force?: boolean; drain?: boolean },
): {
  decision: "allow" | "drain" | "refuse";
  activeCount: number;
  busyAccounts: string[];
  activeTasks: Array<{ id: string; type: TaskRecord["type"]; accountId: string; mode: InteractionMode; progress?: TaskProgress }>;
} {
  const activeTasks = Object.values(tasks)
    .filter((t) => t.status === "running" || t.status === "queued")
    .map((t) => ({
      id: t.id,
      type: t.type,
      accountId: t.accountId,
      mode: t.mode,
      ...(t.progress ? { progress: t.progress } : {}),
    }));
  const busy = guardStatus.activeCount > 0 || activeTasks.length > 0;
  const activeCount = Math.max(guardStatus.activeCount, activeTasks.length);
  if (!busy || options.force === true) {
    return { decision: "allow", activeCount, busyAccounts: guardStatus.busyAccounts, activeTasks };
  }
  return {
    decision: options.drain === true ? "drain" : "refuse",
    activeCount,
    busyAccounts: guardStatus.busyAccounts,
    activeTasks,
  };
}

export async function startDaemon(rootDir?: string): Promise<RunningDaemon> {
  const paths = buildPaths(rootDir);
  const config = loadConfig(paths);
  const store = new StateStore(paths, config.defaultAccount);
  const sweptTmp = sweepOrphanTmpFiles(paths.dataDir);
  if (sweptTmp > 0) {
    appendLog(paths, "INFO", `Swept ${sweptTmp} orphan .tmp file(s) from data/ on startup`);
  }
  // Reap stale queued/running tasks left over from a previous crashed/restarted daemon.
  // TokenSave tasks that already reached a Gemini conversation are marked "recovering" and harvested
  // automatically after listen (zero extra quota) instead of being failed.
  let recoverIds: string[] = [];
  await store.mutate((draft) => {
    recoverIds = reapInterruptedTasks(draft.tasks, new Date().toISOString());
  });
  const guard = new ExecutionGuard(config);
  const chromeManager = new ChromeManager(paths, config, store);
  const engine = new GeminiEngine(paths, config, store, chromeManager, guard);

  const host = config.daemonHost || "127.0.0.1";
  const port = await findAvailablePort(config.daemonPort, host, 50);
  const token = crypto.randomBytes(24).toString("hex");
  const startedAt = new Date().toISOString();

  const runBackgroundTask = (taskId: string, runner: () => Promise<void>): void => {
    void runner().catch(async (err) => {
      const code = err instanceof BridgeError ? err.code : "INTERNAL_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      const details = err instanceof BridgeError ? err.details : undefined;
      appendLog(paths, "ERROR", `Task ${taskId} failed [${code}]: ${message}`);
      await store.mutate((draft) => {
        const task = draft.tasks[taskId];
        if (task) {
          task.status = code === "NEED_AUTH" ? "need_auth" : "failed";
          task.error = { code, message, details };
          task.updatedAt = new Date().toISOString();
        }
      });
    });
  };

  let shuttingDown = false;
  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${host}:${port}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      // Health endpoint does not require token so probes can verify app identity safely
      if (method === "GET" && pathname === "/api/health") {
        const currentDir = path.dirname(fileURLToPath(import.meta.url));
        const freshness = evaluateBuildFreshness({
          moduleLoadedAtMs: DAEMON_LOADED_AT_MS,
          artifactPaths: [
            path.join(currentDir, "gemini-engine.js"),
            path.join(currentDir, "daemon.js"),
          ],
        });
        sendJson(res, 200, {
          ok: true,
          app: "gemini-web-bridge",
          pid: process.pid,
          host,
          port,
          startedAt,
          uptimeSec: Math.round(process.uptime()),
          buildStale: freshness.buildStale,
          ...(freshness.buildUpdatedAt ? { buildUpdatedAt: freshness.buildUpdatedAt } : {}),
          ...(freshness.buildStale
            ? {
                buildStaleHint:
                  "检测到构建产物晚于当前运行中守护进程启动时间，请在空闲时重启/重载 gemini-web-bridge MCP 或守护进程以加载新代码。",
              }
            : {}),
          activeSessions: chromeManager.getActiveSessionSummary(),
          guard: guard.getStatus(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/diagnostics") {
        if (!isDirectLoopbackRequest(req)) {
          sendJson(res, 404, { ok: false, error: { code: "INVALID_INPUT", message: "Not Found" } });
          return;
        }
        const currentDir = path.dirname(fileURLToPath(import.meta.url));
        const freshness = evaluateBuildFreshness({
          moduleLoadedAtMs: DAEMON_LOADED_AT_MS,
          artifactPaths: [
            path.join(currentDir, "gemini-engine.js"),
            path.join(currentDir, "daemon.js"),
          ],
        });
        const snap = store.getSnapshot();
        const nowMs = Date.now();
        const accounts = Object.values(snap.accounts).map((acc) => {
          const cooldownsSec: Record<string, number> = {};
          const rawCds = acc.quotaCooldowns ?? {};
          for (const [modeKey, entry] of Object.entries(rawCds)) {
            if (!entry?.until) continue;
            const remainSec = Math.ceil((Date.parse(entry.until) - nowMs) / 1000);
            if (Number.isFinite(remainSec) && remainSec > 0) {
              cooldownsSec[modeKey] = remainSec;
            }
          }
          return {
            id: acc.id,
            isDefault: acc.id === snap.defaultAccount,
            tier: acc.tier ?? "unknown",
            loggedIn: acc.lastAuthStatus === "authenticated",
            authStatus: acc.lastAuthStatus ?? "unknown",
            cooldownsSec,
          };
        });
        const recentTasks = Object.values(snap.tasks)
          .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
          .slice(0, 10)
          .map((t) => ({
            id: t.id,
            type: t.type,
            mode: t.mode,
            accountId: t.accountId,
            status: t.status,
            updatedAt: t.updatedAt,
            ...(t.result?.durationMs != null ? { durationMs: t.result.durationMs } : {}),
          }));
        const browser = detectBrowserExecutable(config);
        sendJson(res, 200, {
          ok: true,
          app: "gemini-web-bridge",
          version: readPluginVersion(paths.rootDir),
          pid: process.pid,
          host,
          port,
          startedAt,
          uptimeSec: Math.round(process.uptime()),
          buildStale: freshness.buildStale,
          ...(freshness.buildUpdatedAt ? { buildUpdatedAt: freshness.buildUpdatedAt } : {}),
          browser,
          accounts,
          activeSessions: chromeManager.getActiveSessionSummary(),
          guard: guard.getStatus(),
          recentTasks,
        });
        return;
      }

      if (method === "GET" && pathname === "/ui") {
        if (!isDirectLoopbackRequest(req)) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        const html = renderStatusUiHtml(token);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      // Token guard for all non-health endpoints
      const reqToken = req.headers["x-bridge-token"];
      if (reqToken !== token) {
        req.resume();
        sendJson(res, 403, {
          ok: false,
          error: { code: "INVALID_INPUT", message: "无效或缺失 x-bridge-token" },
        });
        return;
      }

      if (method === "POST" && pathname === "/api/guard/reset") {
        guard.clearCircuitBreaker();
        sendJson(res, 200, {
          ok: true,
          guard: guard.getStatus(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/shutdown") {
        const rawBody = await readJsonBody(req);
        const force = rawBody.force === true;
        const drain = rawBody.drain === true;
        const drainTimeoutMs =
          typeof rawBody.drainTimeoutMs === "number" && Number.isFinite(rawBody.drainTimeoutMs)
            ? Math.max(5_000, Math.min(900_000, rawBody.drainTimeoutMs))
            : 600_000;

        const checkShutdown = () =>
          evaluateShutdownGuard(guard.getStatus(), store.getSnapshot().tasks, { force, drain });

        let verdict = checkShutdown();
        if (verdict.decision === "drain") {
          const drainDeadline = Date.now() + drainTimeoutMs;
          while (verdict.decision === "drain" && Date.now() < drainDeadline) {
            await new Promise((r) => setTimeout(r, 1000));
            verdict = checkShutdown();
          }
          if (verdict.decision !== "allow") {
            sendJson(res, 409, {
              ok: false,
              error: {
                code: "ACTIVE_TASKS_RUNNING",
                message: `等待优雅排空超时（${Math.round(drainTimeoutMs / 1000)}s），仍有活跃任务运行中；如需立即停机请使用 --force。`,
                details: {
                  activeCount: verdict.activeCount,
                  busyAccounts: verdict.busyAccounts,
                  activeTasks: verdict.activeTasks,
                },
              },
            });
            return;
          }
          sendJson(res, 200, { ok: true, drained: true, message: "all active tasks finished; shutting down" });
          setTimeout(() => {
            void shutdown();
          }, 50);
          return;
        }
        if (verdict.decision === "refuse") {
          sendJson(res, 409, {
            ok: false,
            error: {
              code: "ACTIVE_TASKS_RUNNING",
              message: `当前有 ${verdict.activeCount} 个活跃任务正在运行，已拒绝直接停机以避免误杀。请使用 stop --drain 等待任务完成后优雅退出，或使用 stop --force 强制停机。`,
              details: {
                activeCount: verdict.activeCount,
                busyAccounts: verdict.busyAccounts,
                activeTasks: verdict.activeTasks,
              },
            },
          });
          return;
        }

        sendJson(res, 200, { ok: true, ...(force ? { forced: true } : {}), message: "shutting down" });
        setTimeout(() => {
          void shutdown();
        }, 50);
        return;
      }



























      const routeCtx = {
        paths,
        config,
        store,
        guard,
        chromeManager,
        engine,
        runBackgroundTask,
        normalizeTokenSaveRunBody,
        normalizeTokenSaveApplyBody,
      };
      if (await handleAccountRoutes(routeCtx, method, pathname, urlObj, req, res)) return;
      if (await handleTaskRoutes(routeCtx, method, pathname, urlObj, req, res)) return;
      if (await handleTokenSaveRoutes(routeCtx, method, pathname, urlObj, req, res)) return;

      sendJson(res, 404, {
        ok: false,
        error: { code: "INVALID_INPUT", message: `未知接口: ${method} ${pathname}` },
      });
    } catch (err) {
      const { status, body } = normalizeError(err);
      sendJson(res, status, body);
    }
  });

  // Layer 1: ultra-conservative idle stale-account reconciler (1 account per tick, closes Chrome immediately)
  let reconcileTimer: NodeJS.Timeout | null = null;
  let reconciling = false;
  const reconcileMins = config.tierReconcileIntervalMinutes ?? 60;
  if (reconcileMins > 0) {
    reconcileTimer = setInterval(() => {
      if (shuttingDown || reconciling) return;
      const gStatus = guard.getStatus();
      if (gStatus.activeCount > 0 || gStatus.queuedCount > 0 || gStatus.circuitBreakerOpenUntil) {
        return;
      }
      const nextStale = findNextStaleAccountForReconcile(store.getSnapshot(), config);
      if (!nextStale) return;
      reconciling = true;
      void engine
        .probeAccountTierLightweight(nextStale.id, { closeAfter: true })
        .then((res) => {
          appendLog(
            paths,
            "INFO",
            `Idle tier reconcile account=${res.accountId}: ${res.previousTier} -> ${res.currentTier} (changed=${res.changed})`,
          );
        })
        .catch((err) => {
          appendLog(
            paths,
            "WARN",
            `Idle tier reconcile skipped/failed for account=${nextStale.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          reconciling = false;
        });
    }, reconcileMins * 60 * 1000);
    reconcileTimer.unref();
  }

  let pruneTimer: NodeJS.Timeout | null = setInterval(() => {
    if (shuttingDown) return;
    if (guard.getStatus().activeCount > 0) return;
    void store.pruneHistory().catch((err) => {
      appendLog(paths, "WARN", `Scheduled pruneHistory failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, 6 * 60 * 60 * 1000);
  pruneTimer.unref();

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
    appendLog(paths, "INFO", `Daemon shutting down (pid=${process.pid}, port=${port})`);
    await chromeManager.closeAllSessions({ stopReaper: true });
    store.clearDaemonInfoIfOwner(process.pid);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 1500);
    });
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  store.writeDaemonInfo({
    app: "gemini-web-bridge",
    pid: process.pid,
    host,
    port,
    startedAt,
    token,
  });

  await store.pruneHistory().then((pruned) => {
    if (
      pruned.prunedTasks > 0 ||
      pruned.prunedOutputDirs > 0 ||
      pruned.externalizedTasks > 0 ||
      pruned.prunedLogs > 0
    ) {
      appendLog(
        paths,
        "INFO",
        `Startup history prune: removed ${pruned.prunedTasks} old task(s), externalized ${pruned.externalizedTasks} heavy text(s), ${pruned.prunedOutputDirs} expired output dir(s), and ${pruned.prunedLogs} old log(s)`,
      );
    }
  }).catch((err) => {
    appendLog(paths, "WARN", `Startup pruneHistory failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  appendLog(paths, "INFO", `Daemon listening on http://${host}:${port} (pid=${process.pid})`);

  if (recoverIds.length > 0) {
    void recoverInterruptedTasks(paths, store, engine, host, port, token, recoverIds);
  }

  return { host, port, token, stop: shutdown };
}

/**
 * Pure reaper: running tasks interrupted mid-run that already have a Gemini conversation become
 * "recovering" (auto-harvested with zero extra quota on startup); queued tasks or tasks without
 * a conversation are failed to avoid infinite polling.
 */
export function reapInterruptedTasks(tasks: Record<string, TaskRecord>, nowIso: string): string[] {
  const recover: string[] = [];
  for (const task of Object.values(tasks)) {
    if (task.status !== "queued" && task.status !== "running" && task.status !== "recovering") continue;
    task.updatedAt = nowIso;
    if (task.status !== "queued" && (task.conversationId || task.conversationUrl)) {
      task.status = "recovering";
      recover.push(task.id);
      continue;
    }
    task.status = "failed";
    task.error = {
      code: "INTERNAL_ERROR",
      message: "守护进程已重启，上次中断的后台任务已自动标记为失败（避免无限轮询）。",
    };
  }
  return recover;
}

async function recoverInterruptedTasks(
  paths: ReturnType<typeof buildPaths>,
  store: StateStore,
  engine: GeminiEngine,
  host: string,
  port: number,
  token: string,
  ids: string[],
): Promise<void> {
  for (const id of ids) {
    let errMsg = "";
    const snapTask = store.getSnapshot().tasks[id];
    try {
      if (snapTask?.type === "tokensave") {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 180_000);
        let resp: Response;
        try {
          resp = await fetch(`http://${host}:${port}/api/tokensave/harvest`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bridge-token": token },
            body: JSON.stringify({ taskId: id }),
            signal: ac.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (resp.ok) {
          await store.mutate((draft) => {
            const t = draft.tasks[id];
            if (t?.tokenSave) (t.tokenSave as unknown as Record<string, unknown>).recoveredAfterRestart = true;
          });
          appendLog(paths, "INFO", `Recovered interrupted task ${id} via harvest after restart`);
          continue;
        }
        errMsg = `HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
      } else if (snapTask) {
        const convTarget = snapTask.conversationUrl || snapTask.conversationId || "";
        const askResult = await engine.harvestConversation({
          account: snapTask.accountId,
          conversationId: convTarget,
          mode: snapTask.mode,
          taskId: id,
        });
        const mediaOutcome = classifyMediaOutcome({
          mode: snapTask.mode,
          text: askResult.text,
          mediaCount: askResult.media.length,
          quotaWarning: askResult.quotaWarning,
        });
        if (mediaOutcome.kind !== "ok") {
          throw new BridgeError(
            mediaOutcome.kind === "quota_exceeded" ? "QUOTA_EXCEEDED" : "GENERATION_FAILED",
            mediaOutcome.reason || askResult.text.slice(0, 200),
          );
        }
        await store.mutate((draft) => {
          const t = draft.tasks[id];
          if (!t) return;
          t.status = "completed";
          t.accountId = askResult.accountId;
          t.conversationId = askResult.conversationId;
          t.conversationUrl = askResult.conversationUrl;
          t.result = externalizeTaskResultText(paths, id, askResult).result;
          t.updatedAt = new Date().toISOString();
        });
        appendLog(paths, "INFO", `Recovered interrupted ${snapTask.mode} task ${id} via harvest after restart`);
        continue;
      }
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    await store.mutate((draft) => {
      const t = draft.tasks[id];
      if (!t || t.status !== "recovering") return;
      t.status = "failed";
      t.updatedAt = new Date().toISOString();
      t.error = {
        code: "INTERNAL_ERROR",
        message: `守护进程重启后自动回收失败，请查看对话 ${t.conversationUrl || t.conversationId || ""} 或重试: ${errMsg}`,
        details: {
          ...(t.conversationId ? { conversationId: t.conversationId } : {}),
          ...(t.conversationUrl ? { recoverableConversationUrl: t.conversationUrl } : {}),
        },
      };
    });
    appendLog(paths, "WARN", `Auto-recover failed for ${id}: ${errMsg}`);
  }
}

// Direct entrypoint when launched as background daemon process
const isDirectMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").slice(-2).join("/"));

if (isDirectMain || process.argv.includes("--daemon-main")) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("用法: node dist/src/daemon.js [--daemon-main]");
    process.exit(0);
  }
  const paths = buildPaths();
  const config = loadConfig(paths);
  const store = new StateStore(paths, config.defaultAccount);
  const existing = store.readDaemonInfo();
  let alreadyAlive = false;
  if (existing) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1200);
      const resp = await fetch(`http://${existing.host}:${existing.port}/api/health`, { signal: ac.signal });
      clearTimeout(timer);
      if (resp.ok) {
        const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        if (json?.ok === true && json?.app === "gemini-web-bridge") {
          alreadyAlive = true;
        }
      }
    } catch {
      // Not alive; safe to start daemon
    }
  }
  if (alreadyAlive) {
    process.exit(0);
  }
  const running = await startDaemon();
  const handleSignal = async (): Promise<void> => {
    await running.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void handleSignal());
  process.on("SIGTERM", () => void handleSignal());
}

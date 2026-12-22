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
  applyStagedFiles,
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
        return;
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
        return;
      }

      if (method === "POST" && pathname === "/api/guard/reset-circuit") {
        guard.clearCircuitBreaker();
        sendJson(res, 200, { ok: true, guard: guard.getStatus() });
        return;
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
        return;
      }

      if (method === "POST" && pathname === "/api/accounts/login") {
        const body = await readJsonBody(req);
        const rawAccount = typeof body.account === "string" && body.account.trim()
          ? body.account
          : store.getSnapshot().defaultAccount;
        const label = typeof body.label === "string" ? body.label : undefined;
        const info = await chromeManager.openLoginWindow(rawAccount, label);
        sendJson(res, 200, { ok: true, ...info });
        return;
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
        return;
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
        return;
      }

      if (method === "POST" && pathname === "/api/capabilities") {
        const body = await readJsonBody(req);
        const account = typeof body.account === "string" ? body.account : undefined;
        const caps = await engine.inspectCapabilities(account);
        sendJson(res, 200, { ok: true, ...caps });
        return;
      }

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
        return;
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
        return;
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
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/tasks/") && pathname.endsWith("/confirm")) {
        const taskId = decodeURIComponent(
          pathname.slice("/api/tasks/".length, -"/confirm".length),
        );
        const snap = store.getSnapshot();
        const existing = snap.tasks[taskId];
        if (!existing) {
          sendJson(res, 404, { ok: false, error: { code: "INVALID_INPUT", message: `任务不存在: ${taskId}` } });
          return;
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
        return;
      }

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
            return;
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
          return;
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
          return;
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
          return;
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
        return;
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

        let applyRes = applyStagedFiles({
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
                applyRes = applyStagedFiles({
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
        return;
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
          return;
        }
        const markdown = readTextUtf8Sig(reportPath);
        const section = extractMarkdownSection(markdown, heading, maxChars);
        sendJson(res, 200, {
          ok: true,
          taskId,
          savedReportPath: reportPath,
          ...section,
        });
        return;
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
        return;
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
        return;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/snapshot") {
        const raw = await readJsonBody(req);
        const goalId = String(pickAlias(raw, "goalId", "goal_id") || "");
        const files = Array.isArray(raw.files) ? raw.files.map(String) : [];
        const state = snapshotGoalBaselineFiles(paths, goalId, files);
        sendJson(res, 200, { ok: true, state });
        return;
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
        return;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/rollback") {
        const raw = await readJsonBody(req);
        const goalId = String(pickAlias(raw, "goalId", "goal_id") || "");
        const resRb = rollbackGoalBaseline(paths, goalId);
        sendJson(res, 200, { ok: true, ...resRb });
        return;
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
          return;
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
        return;
      }

      if (method === "POST" && pathname === "/api/tokensave/goal/stop") {
        const raw = await readJsonBody(req);
        const goalId = String(pickAlias(raw, "goalId", "goal_id") || "");
        const state = stopGoalState(paths, goalId);
        sendJson(res, 200, { ok: true, state });
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/tokensave/goal/")) {
        const goalId = decodeURIComponent(pathname.slice("/api/tokensave/goal/".length));
        const state = getGoalState(paths, goalId);
        sendJson(res, 200, { ok: true, state });
        return;
      }

      if (method === "GET" && pathname === "/api/tasks") {
        const snap = store.getSnapshot();
        const compactList = urlObj.searchParams.get("compact") === "true";
        const tasks = Object.values(snap.tasks)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 50)
          .map((t) => (compactList || t.type === "tokensave" ? formatCompactTaskRecord(t) : t));
        sendJson(res, 200, { ok: true, tasks });
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/tasks/")) {
        const taskId = decodeURIComponent(pathname.slice("/api/tasks/".length));
        const snap = store.getSnapshot();
        const task = snap.tasks[taskId];
        if (!task) {
          sendJson(res, 404, { ok: false, error: { code: "INVALID_INPUT", message: `任务不存在: ${taskId}` } });
          return;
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
        return;
      }

      if (method === "GET" && pathname === "/api/conversations") {
        const snap = store.getSnapshot();
        const conversations = Object.values(snap.conversations)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 50);
        sendJson(res, 200, { ok: true, conversations });
        return;
      }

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
    void store.pruneHistory().catch(() => {});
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
    if (pruned.prunedTasks > 0 || pruned.prunedOutputDirs > 0 || pruned.externalizedTasks > 0) {
      appendLog(
        paths,
        "INFO",
        `Startup history prune: removed ${pruned.prunedTasks} old task(s), externalized ${pruned.externalizedTasks} heavy text(s), and ${pruned.prunedOutputDirs} expired output dir(s)`,
      );
    }
  }).catch(() => {});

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
        const resp = await fetch(`http://${host}:${port}/api/tokensave/harvest`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-bridge-token": token },
          body: JSON.stringify({ taskId: id }),
        });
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

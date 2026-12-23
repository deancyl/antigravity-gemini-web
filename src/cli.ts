import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectBrowserExecutable } from "./browser-finder.js";
import { DaemonClient } from "./daemon-client.js";
import {
  buildPaths,
  loadConfig,
  loadSelectors,
  readTextUtf8Sig,
  sleep,
  StateStore,
  withFileLock,
  writeJsonAtomic,
  writeTextAtomic,
} from "./storage.js";
import { buildTranscriptHandoff } from "./tokensave.js";
import {
  classifyTokenSaveSuite,
  computeTokenSaveRoi,
  getGoalState,
  initGoalState,
  recordGoalRound,
  rollbackGoalBaseline,
  snapshotGoalBaselineFiles,
  stopGoalState,
} from "./tokensave-orchestrator.js";
import { BridgeError } from "./types.js";

const ROI_USAGE =
  "用法: node cli.mjs tokensave-roi --task-id <id> --conversation-id <主AGY会话ID> [--conversation-id <子代理会话ID> ...] [--brain-root <dir>]。按任务生命周期切 preWeb/wait/postWeb 统计 AGY 真实开销并给出 honestNetEst。";

const TOP_HELP = [
  "gemini-web-bridge CLI (node cli.mjs <command> --help 查看子命令参数)",
  "  doctor | status | accounts | refresh [stale|all|account] | login [account] [label] | capabilities [account]",
  "  tokensave-brief     生成可直接粘贴的子代理 brief（绝对路径命令 + 铁律），免读 SKILL/源码",
  "  tokensave-classify  0-token 路由：是否外包、TTL 缓存风险、命令模板",
  "  tokensave-run       提交 Web 任务（--context-path 零预读）",
  "  tokensave-status    查询/等待任务 (--task-id <id> --wait)",
  "  tokensave-harvest   零配额回收超时/中断任务",
  "  tokensave-section   按标题取报告片段（勿全量 read_file report.md）",
  "  tokensave-apply     --dry-run 预览 diffstat -> --apply --verify-cmd 落盘",
  "  tokensave-roi       基于 transcript 的真实 AGY 开销与 honestNet",
  "  tokensave-handoff | tokensave-goal <init|snapshot|record|status|rollback|stop> | stop [--drain|--force]",
].join("\n");

function cliSelfCommand(): string {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : fileURLToPath(import.meta.url);
  return `node "${entry}"`;
}

/**
 * Paste-ready subagent brief: absolute-path commands + iron rules, so fresh subagents never rediscover
 * the CLI by reading SKILL.md / reference.md / cli sources (13~17 wasted lookups per run in 30d8b257).
 */
export function buildTokensaveBrief(args: string[]): string {
  let taskType = "code";
  let goal = "<单行目标>";
  let workspace = "<repo>";
  const ctx: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const tk = args[i];
    if (tk === "--task-type") taskType = String(args[++i] || taskType);
    else if (tk === "--goal") goal = String(args[++i] || goal);
    else if (tk === "--workspace" || tk === "--workspace-root") workspace = path.resolve(String(args[++i] || workspace));
    else if (tk === "--context-path") ctx.push(path.resolve(String(args[++i] || "")));
  }
  const cli = cliSelfCommand();
  const ctxFlags = (ctx.length > 0 ? ctx : ["<path>"]).map((p) => `--context-path "${p}"`).join(" ");
  const ext = taskType === "code" ? " --extract-files" : "";
  const goalQ = goal.replace(/'/g, "''");
  return [
    "## TokenSave 子代理执行卡（勿读 SKILL.md / reference.md / cli 源码，命令已全部给出）",
    "1. 发车（禁止先 read_file 上下文文件，交给 daemon 0-token 打包）:",
    `   ${cli} tokensave-run --task-type ${taskType} --pack-zip auto${ext} ${ctxFlags} --workspace "${workspace}" --async --goal '${goalQ}'`,
    "2. 等待（结束本轮 + schedule 唤醒，勿阻塞轮询）:",
    `   ${cli} tokensave-status --task-id <id> --wait`,
    "   超时/中断/recovering: 先 " + `${cli} tokensave-harvest --task-id <id>` + "，禁止重新 tokensave-run。",
    "3. 收尾（禁止 read_file staged/ 与 report.md，禁止手工重写 Web 产物）:",
    `   ${cli} tokensave-section --task-id <id> --heading "<关键词>"   # 仅按需取片段`,
    `   ${cli} tokensave-apply --task-id <id> --workspace "${workspace}" --dry-run`,
    `   ${cli} tokensave-apply --task-id <id> --workspace "${workspace}" --apply --verify-cmd "<测试命令>"`,
    "   校验失败：只修 outputTail 指出的 1~2 处；大面积错误把 outputTail 反馈给 Web 重跑。",
    "4. 核算（交付时附 honestNetEst 与 verdict）:",
    `   ${cli} tokensave-roi --task-id <id> --conversation-id <本子代理会话ID>`,
    "5. 交付：只回报 3~5 条要点 + verify 退出码 + ROI，不要粘贴报告全文。",
  ].join("\n");
}

export function resolveCliPath(raw: string, baseDir?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  return path.resolve(baseDir || process.cwd(), trimmed);
}

export function expandEqFlags(rawArgs: string[]): string[] {
  const out: string[] = [];
  for (const tk of rawArgs) {
    const m = tk.match(/^(--[a-z][a-z0-9-]*)=(.*)$/i);
    if (m) {
      out.push(m[1], m[2]);
    } else {
      out.push(tk);
    }
  }
  return out;
}

export function formatProgressHeartbeat(
  taskId: string,
  status: string,
  elapsedSec: number,
  progress?: Record<string, unknown>,
): string {
  const parts = [`[tokensave] task=${taskId}`, `status=${status || "running"}`];
  if (progress && typeof progress.phase === "string" && progress.phase) {
    parts.push(`phase=${progress.phase}`);
  }
  if (progress && typeof progress.chars === "number" && progress.chars > 0) {
    parts.push(`chars=${progress.chars}`);
  }
  if (progress && typeof progress.thinkingSteps === "number" && progress.thinkingSteps > 0) {
    parts.push(`steps=${progress.thinkingSteps}`);
  }
  parts.push(`elapsed=${elapsedSec}s`);
  return parts.join(" ");
}

export function parseTokensaveStatusArgs(rawArgs: string[]): {
  taskId: string;
  wait: boolean;
  quiet: boolean;
  maxWaitSec: number;
} {
  const args = expandEqFlags(rawArgs);
  let taskId = "";
  let wait = false;
  let quiet = false;
  let maxWaitSec = 780;
  for (let i = 0; i < args.length; i += 1) {
    const tk = args[i];
    if (tk === "--task-id" || tk === "--id") {
      const v = args[i + 1];
      if (!v || v.startsWith("--")) {
        throw new BridgeError("INVALID_INPUT", `参数 ${tk} 缺少任务 ID`);
      }
      taskId = v.trim();
      i += 1;
    } else if (tk === "--wait") {
      wait = true;
    } else if (tk === "--quiet") {
      quiet = true;
    } else if (tk === "--max-wait-sec") {
      const v = args[i + 1];
      if (!v || !/^\d+$/.test(v.trim())) {
        throw new BridgeError("INVALID_INPUT", `参数 --max-wait-sec 必须为正整数，收到: ${v ?? ""}`);
      }
      maxWaitSec = Math.max(10, Number.parseInt(v.trim(), 10));
      i += 1;
    } else if (!tk.startsWith("--") && !taskId) {
      taskId = tk.trim();
    } else {
      throw new BridgeError(
        "INVALID_INPUT",
        `tokensave-status 不支持的参数: ${tk}。用法: tokensave-status <taskId>|--task-id <id> [--wait] [--quiet] [--max-wait-sec 780]`,
      );
    }
  }
  if (!taskId) {
    throw new BridgeError(
      "INVALID_INPUT",
      "用法: node cli.mjs tokensave-status <taskId> 或 --task-id <id> [--wait] [--quiet]",
    );
  }
  return { taskId, wait, quiet, maxWaitSec };
}

export function parseTokensaveHarvestArgs(rawArgs: string[]): Record<string, unknown> {
  const args = expandEqFlags(rawArgs);
  const out: Record<string, unknown> = {};
  const readVal = (flag: string, idx: number): string => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new BridgeError("INVALID_INPUT", `参数 ${flag} 缺少参数值`);
    }
    return val;
  };
  for (let i = 0; i < args.length; i += 1) {
    const tk = args[i];
    if (tk === "--task-id") {
      out.task_id = readVal(tk, i);
      i += 1;
    } else if (tk === "--conversation-id" || tk === "--conversation-url") {
      out.conversation_id = readVal(tk, i);
      i += 1;
    } else if (tk === "--account") {
      out.account = readVal(tk, i);
      i += 1;
    } else if (tk === "--mode") {
      out.mode = readVal(tk, i);
      i += 1;
    } else if (tk === "--goal") {
      out.goal = readVal(tk, i);
      i += 1;
    } else if (tk === "--task-type") {
      out.task_type = readVal(tk, i);
      i += 1;
    } else if (tk === "--output" || tk === "--output-path") {
      out.output_path = readVal(tk, i);
      i += 1;
    } else if (tk === "--output-format") {
      out.output_format = readVal(tk, i);
      i += 1;
    } else if (tk === "--workspace" || tk === "--workspace-root") {
      out.workspace_root = readVal(tk, i);
      i += 1;
    } else if (tk === "--extract-files") {
      out.extract_files = true;
    } else if (tk === "--timeout-sec") {
      const raw = readVal(tk, i);
      if (!/^\d+$/.test(raw.trim())) {
        throw new BridgeError("INVALID_INPUT", `参数 --timeout-sec 必须为正整数，收到: ${raw}`);
      }
      out.timeout_ms = Number.parseInt(raw.trim(), 10) * 1000;
      i += 1;
    } else if (!tk.startsWith("--") && !out.task_id && !out.conversation_id) {
      if (tk.startsWith("ts-") || tk.startsWith("harvest-")) {
        out.task_id = tk;
      } else {
        out.conversation_id = tk;
      }
    } else {
      throw new BridgeError(
        "INVALID_INPUT",
        `tokensave-harvest 不支持的参数: ${tk}。用法: tokensave-harvest --task-id <id> | --conversation-id <id> [--output <path>] [--extract-files]`,
      );
    }
  }
  if (!out.task_id && !out.conversation_id) {
    throw new BridgeError(
      "INVALID_INPUT",
      "用法: node cli.mjs tokensave-harvest --task-id <id> 或 --conversation-id <id> [--account <acc>] [--output <path>]",
    );
  }
  if (typeof out.workspace_root === "string" && out.workspace_root.trim()) {
    out.workspace_root = resolveCliPath(out.workspace_root);
  }
  const harvestBase = typeof out.workspace_root === "string" && out.workspace_root ? out.workspace_root : undefined;
  if (typeof out.output_path === "string" && out.output_path.trim()) {
    out.output_path = resolveCliPath(out.output_path, harvestBase);
  }
  return out;
}

export function readJsonPayloadFile(filePath: string): Record<string, unknown> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new BridgeError("INVALID_INPUT", `Payload JSON 文件不存在: ${resolved}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readTextUtf8Sig(resolved));
  } catch (err) {
    throw new BridgeError(
      "INVALID_INPUT",
      `解析 Payload JSON 失败 (${resolved}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError("INVALID_INPUT", `Payload JSON 顶层必须是对象: ${resolved}`);
  }
  return parsed as Record<string, unknown>;
}

export function parseTokensaveRunArgs(rawArgs: string[]): Record<string, unknown> {
  const args = expandEqFlags(rawArgs);
  if (args.length === 0) {
    throw new BridgeError(
      "INVALID_INPUT",
      "用法: node dist/src/cli.js tokensave-run <payload.json> 或使用直接参数 (--task-type/--goal/--git-diff-repo/--output/--min-diff-lines/--mode)",
    );
  }

  let base: Record<string, unknown> = {};
  const overrides: Record<string, unknown> = {};
  const contextPaths: string[] = [];
  const gitDiffPaths: string[] = [];

  const readVal = (flag: string, idx: number): string => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new BridgeError("INVALID_INPUT", `参数 ${flag} 缺少参数值`);
    }
    return val;
  };

  const parseIntVal = (flag: string, raw: string): number => {
    if (!/^\d+$/.test(raw.trim())) {
      throw new BridgeError("INVALID_INPUT", `参数 ${flag} 必须为非负整数，收到: ${raw}`);
    }
    return Number.parseInt(raw.trim(), 10);
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      if (i === 0 && Object.keys(base).length === 0) {
        base = readJsonPayloadFile(token);
        continue;
      }
      throw new BridgeError("INVALID_INPUT", `无法识别的位置参数: ${token}`);
    }

    switch (token) {
      case "--payload":
        base = readJsonPayloadFile(readVal(token, i));
        i += 1;
        break;
      case "--task-type":
        overrides.task_type = readVal(token, i);
        i += 1;
        break;
      case "--goal":
        overrides.goal = readVal(token, i);
        i += 1;
        break;
      case "--git-diff-repo":
        overrides.git_diff_repo = readVal(token, i);
        i += 1;
        break;
      case "--git-diff-mode":
        overrides.git_diff_mode = readVal(token, i);
        i += 1;
        break;
      case "--git-diff-path":
      case "--git-diff-paths": {
        const raw = readVal(token, i);
        for (const p of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
          gitDiffPaths.push(p);
        }
        i += 1;
        break;
      }
      case "--output":
      case "--output-path":
        overrides.output_path = readVal(token, i);
        i += 1;
        break;
      case "--mode":
        overrides.mode = readVal(token, i);
        i += 1;
        break;
      case "--model":
        overrides.model = readVal(token, i);
        i += 1;
        break;
      case "--thinking-level": {
        const lvl = readVal(token, i).trim().toLowerCase();
        if (!["low", "medium", "high"].includes(lvl)) {
          throw new BridgeError("INVALID_INPUT", `参数 --thinking-level 必须为 low|medium|high，收到: ${lvl}`);
        }
        overrides.thinking_level = lvl;
        i += 1;
        break;
      }
      case "--priority": {
        const pri = readVal(token, i).trim().toLowerCase();
        if (!["balanced", "speed", "quality"].includes(pri)) {
          throw new BridgeError("INVALID_INPUT", `参数 --priority 必须为 balanced|speed|quality，收到: ${pri}`);
        }
        overrides.priority = pri;
        i += 1;
        break;
      }
      case "--account":
        overrides.account = readVal(token, i);
        i += 1;
        break;
      case "--conversation-id":
        overrides.conversation_id = readVal(token, i);
        i += 1;
        break;
      case "--handoff-conversation-id":
        overrides.handoff_conversation_id = readVal(token, i);
        i += 1;
        break;
      case "--handoff-max-turns":
        overrides.handoff_max_turns = parseIntVal(token, readVal(token, i));
        i += 1;
        break;
      case "--min-diff-lines":
        overrides.min_diff_lines = parseIntVal(token, readVal(token, i));
        i += 1;
        break;
      case "--wait-ms":
        overrides.wait_ms = parseIntVal(token, readVal(token, i));
        i += 1;
        break;
      case "--timeout-sec":
        overrides.timeout_ms = parseIntVal(token, readVal(token, i)) * 1000;
        i += 1;
        break;
      case "--max-wait-sec":
        overrides.max_wait_sec = parseIntVal(token, readVal(token, i));
        i += 1;
        break;
      case "--workspace":
      case "--workspace-root":
        overrides.workspace_root = readVal(token, i);
        i += 1;
        break;
      case "--max-summary-chars":
        overrides.max_summary_chars = parseIntVal(token, readVal(token, i));
        i += 1;
        break;
      case "--context-path":
      case "--input-dir":
      case "--input-file":
        contextPaths.push(readVal(token, i));
        i += 1;
        break;
      case "--context-paths":
      case "--input-files": {
        const raw = readVal(token, i);
        for (const p of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
          contextPaths.push(p);
        }
        i += 1;
        break;
      }
      case "--response-mode":
        overrides.response_mode = readVal(token, i);
        i += 1;
        break;
      case "--extract-files":
        overrides.extract_files = true;
        break;
      case "--pack-zip": {
        const nextVal = args[i + 1];
        if (nextVal && !nextVal.startsWith("--") && ["auto", "true", "false"].includes(nextVal.toLowerCase())) {
          const v = nextVal.toLowerCase();
          overrides.pack_zip = v === "auto" ? "auto" : v === "true";
          i += 1;
        } else {
          overrides.pack_zip = true;
        }
        break;
      }
      case "--force-reupload":
        overrides.force_reupload = true;
        break;
      case "--output-format": {
        const fmt = readVal(token, i).trim().toLowerCase();
        if (!["markdown", "json"].includes(fmt)) {
          throw new BridgeError("INVALID_INPUT", `参数 --output-format 必须为 markdown|json，收到: ${fmt}`);
        }
        overrides.output_format = fmt;
        i += 1;
        break;
      }
      case "--goal-round":
        overrides.goal_round = parseIntVal(token, readVal(token, i));
        i += 1;
        break;
      case "--exit-criteria": {
        const cur = Array.isArray(overrides.exit_criteria) ? (overrides.exit_criteria as string[]) : [];
        cur.push(readVal(token, i));
        overrides.exit_criteria = cur;
        i += 1;
        break;
      }
      case "--allow-parallel":
        overrides.allow_parallel = true;
        break;
      case "--async":
        overrides.async = true;
        break;
      case "--quiet":
        overrides.quiet = true;
        break;
      case "--help":
      case "-h":
        return {
          help: true,
          usage:
            "用法: node cli.mjs tokensave-run --task-type <chat|task|visual_qa|...> --goal '<目标>' --context-path <文件或目录> [--pack-zip] [--git-diff-repo <repo> --git-diff-mode <mode>] [--output <path>] [--workspace <repo>] [--mode <chat|task>] [--model <m>] [--max-wait-sec 960] [--async] [--quiet] [--payload <file.json>] [--help]。零预读: 主代理直接传 --context-path, 不要先 read_file; 返回后用 tokensave-section/tokensave-harvest 看摘要, 再 tokensave-apply --dry-run 后 --apply。",
        };
      case "--project-session": {
        const nextVal = args[i + 1];
        if (nextVal && !nextVal.startsWith("--")) {
          overrides.project_session = nextVal;
          i += 1;
        } else {
          overrides.project_session = true;
        }
        break;
      }
      default:
        throw new BridgeError(
          "INVALID_INPUT",
          `不支持的参数: ${token}。合法参数: --task-type, --goal, --context-path (--input-dir/--input-file), --pack-zip, --git-diff-repo, --git-diff-mode, --git-diff-path, --handoff-conversation-id, --output, --workspace (--workspace-root), --mode, --model, --thinking-level, --priority, --allow-parallel, --extract-files, --wait-ms, --timeout-sec, --max-wait-sec, --min-diff-lines, --payload`,
        );
    }
  }

  const merged: Record<string, unknown> = { ...base, ...overrides };
  if (typeof merged.workspace_root === "string" && merged.workspace_root.trim()) {
    merged.workspace_root = resolveCliPath(merged.workspace_root);
  } else if (typeof merged.workspaceRoot === "string" && merged.workspaceRoot.trim()) {
    merged.workspaceRoot = resolveCliPath(merged.workspaceRoot);
  }
  const pathBase =
    typeof merged.workspace_root === "string" && merged.workspace_root
      ? merged.workspace_root
      : typeof merged.workspaceRoot === "string" && merged.workspaceRoot
        ? merged.workspaceRoot
        : undefined;
  if (typeof merged.git_diff_repo === "string" && merged.git_diff_repo.trim()) {
    merged.git_diff_repo = resolveCliPath(merged.git_diff_repo, pathBase);
  }
  if (typeof merged.output_path === "string" && merged.output_path.trim()) {
    merged.output_path = resolveCliPath(merged.output_path, pathBase);
  }
  if (contextPaths.length > 0) {
    const existing = Array.isArray(merged.context_paths)
      ? merged.context_paths.map(String)
      : Array.isArray(merged.contextPaths)
        ? merged.contextPaths.map(String)
        : [];
    merged.context_paths = [...existing, ...contextPaths].map((p) => resolveCliPath(p, pathBase));
  }
  if (gitDiffPaths.length > 0) {
    const existing = Array.isArray(merged.git_diff_paths)
      ? merged.git_diff_paths.map(String)
      : Array.isArray(merged.gitDiffPaths)
        ? merged.gitDiffPaths.map(String)
        : [];
    merged.git_diff_paths = [...existing, ...gitDiffPaths];
  }
  return merged;
}

export function parseTokensaveApplyArgs(rawArgs: string[]): Record<string, unknown> {
  const args = expandEqFlags(rawArgs);
  if (args.length === 0) {
    throw new BridgeError(
      "INVALID_INPUT",
      "用法: node dist/src/cli.js tokensave-apply <payload.json> 或使用直接参数 (--task-id/--workspace-root/--dry-run|--apply/--verify-cmd/--rollback)",
    );
  }

  let base: Record<string, unknown> = {};
  const overrides: Record<string, unknown> = {};
  const files: string[] = [];
  const allowedPaths: string[] = [];

  const readVal = (flag: string, idx: number): string => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new BridgeError("INVALID_INPUT", `参数 ${flag} 缺少参数值`);
    }
    return val;
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      if (i === 0 && Object.keys(base).length === 0) {
        base = readJsonPayloadFile(token);
        continue;
      }
      throw new BridgeError("INVALID_INPUT", `无法识别的位置参数: ${token}`);
    }

    switch (token) {
      case "--payload":
        base = readJsonPayloadFile(readVal(token, i));
        i += 1;
        break;
      case "--task-id":
        overrides.task_id = readVal(token, i);
        i += 1;
        break;
      case "--workspace":
      case "--workspace-root":
      case "--target":
      case "--repo":
        overrides.workspace_root = resolveCliPath(readVal(token, i));
        i += 1;
        break;
      case "--help":
      case "-h":
        return {
          help: true,
          usage:
            "用法: node cli.mjs tokensave-apply --task-id <id> --workspace <repo> [--dry-run|--apply] [--file <rel>] [--allowed-path <dir>] [--verify-cmd '<cmd>'] [--auto-fix-retries 0..2] [--force] [--no-rollback] [--rollback] [--payload <file.json>]",
        };
      case "--file":
        files.push(readVal(token, i));
        i += 1;
        break;
      case "--allowed-path":
      case "--allowed-paths": {
        for (const p of readVal(token, i).split(",").map((s) => s.trim()).filter(Boolean)) {
          allowedPaths.push(p);
        }
        i += 1;
        break;
      }
      case "--verify-cmd":
        overrides.verify_cmd = readVal(token, i);
        i += 1;
        break;
      case "--auto-fix-retries": {
        const n = Number(readVal(token, i));
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 2) {
          throw new BridgeError("INVALID_INPUT", "参数 --auto-fix-retries 必须为 0~2 的整数");
        }
        overrides.auto_fix_retries = n;
        i += 1;
        break;
      }
      case "--dry-run":
        overrides.dry_run = true;
        break;
      case "--apply":
        overrides.dry_run = false;
        break;
      case "--force":
        overrides.force = true;
        break;
      case "--no-rollback":
        overrides.rollback_on_verify_fail = false;
        break;
      case "--rollback":
        overrides.rollback = true;
        break;
      default:
        throw new BridgeError(
          "INVALID_INPUT",
          `不支持的参数: ${token}。合法参数: --task-id, --workspace (--workspace-root/--target/--repo), --dry-run, --apply, --file, --allowed-path, --verify-cmd, --auto-fix-retries, --force, --no-rollback, --rollback, --payload, --help`,
        );
    }
  }

  const merged: Record<string, unknown> = { ...base, ...overrides };
  if (typeof merged.workspace_root === "string" && merged.workspace_root.trim()) {
    merged.workspace_root = resolveCliPath(merged.workspace_root);
  } else if (typeof merged.workspaceRoot === "string" && merged.workspaceRoot.trim()) {
    merged.workspaceRoot = resolveCliPath(merged.workspaceRoot);
  }
  if (files.length > 0) {
    const existing = Array.isArray(merged.files) ? merged.files.map(String) : [];
    merged.files = [...existing, ...files];
  }
  if (allowedPaths.length > 0) {
    const existing = Array.isArray(merged.allowed_paths) ? merged.allowed_paths.map(String) : [];
    merged.allowed_paths = [...existing, ...allowedPaths];
  }
  return merged;
}

export function parseTokensaveHandoffArgs(rawArgs: string[]): {
  conversationId: string;
  repoRoot?: string;
  outputPath?: string;
  maxTurns?: number;
  brainRoot?: string;
  goalAnchor?: string;
  ruledOut?: string[];
} {
  const args = expandEqFlags(rawArgs);
  if (args.length === 0) {
    throw new BridgeError(
      "INVALID_INPUT",
      "用法: node dist/src/cli.js tokensave-handoff --conversation-id <id> [--repo <dir>] [--output <PROJECT_HANDOFF.md>] [--max-turns 16] [--goal-anchor <text>] [--ruled-out <item>]",
    );
  }
  let conversationId = "";
  let repoRoot: string | undefined;
  let outputPath: string | undefined;
  let maxTurns: number | undefined;
  let brainRoot: string | undefined;
  let goalAnchor: string | undefined;
  const ruledOut: string[] = [];

  const readVal = (flag: string, idx: number): string => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new BridgeError("INVALID_INPUT", `参数 ${flag} 缺少参数值`);
    }
    return val;
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      if (i === 0 && !conversationId) {
        conversationId = token;
        continue;
      }
      throw new BridgeError("INVALID_INPUT", `无法识别的位置参数: ${token}`);
    }
    switch (token) {
      case "--conversation-id":
        conversationId = readVal(token, i);
        i += 1;
        break;
      case "--repo":
      case "--git-diff-repo":
        repoRoot = readVal(token, i);
        i += 1;
        break;
      case "--output":
      case "--output-path":
        outputPath = readVal(token, i);
        i += 1;
        break;
      case "--brain-root":
        brainRoot = readVal(token, i);
        i += 1;
        break;
      case "--goal-anchor":
        goalAnchor = readVal(token, i);
        i += 1;
        break;
      case "--ruled-out":
        ruledOut.push(readVal(token, i));
        i += 1;
        break;
      case "--max-turns": {
        const raw = readVal(token, i);
        if (!/^\d+$/.test(raw.trim())) {
          throw new BridgeError("INVALID_INPUT", `参数 --max-turns 必须为非负整数，收到: ${raw}`);
        }
        maxTurns = Number.parseInt(raw.trim(), 10);
        i += 1;
        break;
      }
      default:
        throw new BridgeError("INVALID_INPUT", `不支持的参数: ${token}`);
    }
  }
  if (!conversationId.trim()) {
    throw new BridgeError("INVALID_INPUT", "缺少必填参数 --conversation-id");
  }
  return {
    conversationId: conversationId.trim(),
    repoRoot,
    outputPath,
    maxTurns,
    brainRoot,
    ...(goalAnchor ? { goalAnchor } : {}),
    ...(ruledOut.length > 0 ? { ruledOut } : {}),
  };
}

function resolveProjectSessionKey(body: Record<string, unknown>): string | undefined {
  const raw = body.project_session ?? body.projectSession;
  if (!raw) return undefined;
  const seed =
    typeof raw === "string" && raw.trim()
      ? raw.trim()
      : String(body.git_diff_repo ?? body.gitDiffRepo ?? process.cwd());
  return crypto.createHash("sha256").update(path.resolve(seed).toLowerCase()).digest("hex").slice(0, 16);
}

function loadProjectSessions(sessionsPath: string): Record<string, { conversationId: string; updatedAt: string }> {
  if (!fs.existsSync(sessionsPath)) return {};
  try {
    const parsed = JSON.parse(readTextUtf8Sig(sessionsPath));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, { conversationId: string; updatedAt: string }>)
      : {};
  } catch {
    return {};
  }
}

export async function main(): Promise<void> {
  const restArgs = expandEqFlags(process.argv.slice(2));
  const [command = "doctor", arg1, arg2] = restArgs;
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(TOP_HELP);
    return;
  }
  const client = new DaemonClient();

  if (command === "doctor") {
    const paths = buildPaths();
    const config = loadConfig(paths);
    const selectors = loadSelectors(paths);
    const browser = detectBrowserExecutable(config);
    const running = await client.getRunningDaemon();
    const diagnostics = running ? await client.getDiagnostics() : null;
    console.log(
      JSON.stringify(
        {
          ok: true,
          nodeVersion: process.version,
          rootDir: paths.rootDir,
          browser,
          daemonRunning: Boolean(running),
          daemonInfo: running
            ? { pid: running.pid, host: running.host, port: running.port, startedAt: running.startedAt }
            : null,
          ...(diagnostics
            ? {
                buildStale: diagnostics.buildStale,
                guard: diagnostics.guard,
                accounts: diagnostics.accounts,
                uiUrl: running ? `http://${running.host}:${running.port}/ui` : undefined,
              }
            : {}),
          config: {
            daemonPort: config.daemonPort,
            cdpPortBase: config.cdpPortBase,
            windowMode: config.windowMode,
            language: config.language,
            defaultAccount: config.defaultAccount,
            routingPolicy: config.routingPolicy,
          },
          complianceAndPrivacyTips: {
            historyTip:
              "Google 上游对关闭 Gemini 活动记录或临时对话可能强制回退 Auto；请仅在官方页面 https://myactivity.google.com/product/gemini 自行管理记录与官方自动删除周期。",
            memoryTip:
              "建议在 Gemini 官方设置中手动关闭个人记忆/个性化指令，减少跨项目代码审阅串味。",
            accountTip:
              "请遵守 Google 服务条款，必要时为自动化工作流使用专用隔离浏览器配置。",
          },
          selectorsAppUrl: selectors.appUrl,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "guard-reset") {
    console.log(JSON.stringify(await client.resetGuard(), null, 2));
    return;
  }

  if (command === "status") {
    console.log(JSON.stringify(await client.health(), null, 2));
    return;
  }

  if (command === "accounts") {
    console.log(JSON.stringify(await client.request("GET", "/api/accounts"), null, 2));
    return;
  }

  if (command === "refresh") {
    const scopeOrAccount = arg1 || "stale";
    const body =
      scopeOrAccount === "stale" || scopeOrAccount === "all"
        ? { scope: scopeOrAccount }
        : { scope: "single", account: scopeOrAccount };
    console.log(JSON.stringify(await client.request("POST", "/api/accounts/refresh", body, 180000), null, 2));
    return;
  }

  if (command === "login") {
    const res = await client.request("POST", "/api/accounts/login", {
      ...(arg1 ? { account: arg1 } : {}),
      ...(arg2 ? { label: arg2 } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "capabilities") {
    const res = await client.request("POST", "/api/capabilities", {
      ...(arg1 ? { account: arg1 } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "tokensave-run") {
    const body = parseTokensaveRunArgs(restArgs.slice(1));
    if (body.help === true) {
      console.log(String(body.usage || ""));
      return;
    }
    const paths = buildPaths();
    const projectSessionsPath = path.join(paths.dataDir, "project-sessions.json");
    const projectKey = resolveProjectSessionKey(body);
    if (projectKey && !body.conversation_id && !body.conversationId) {
      const sessions = loadProjectSessions(projectSessionsPath);
      const saved = sessions[projectKey];
      if (saved?.conversationId) {
        body.conversation_id = saved.conversationId;
      }
    }
    const quiet = body.quiet === true;
    const startedAtMs = Date.now();
    const rawWait =
      typeof body.waitMs === "number"
        ? body.waitMs
        : typeof body.wait_ms === "number"
          ? body.wait_ms
          : 180_000;
    const waitMs = body.async === true ? 0 : Math.min(240_000, Math.max(0, rawWait));
    let res = await client.request<Record<string, unknown>>(
      "POST",
      "/api/tokensave/run",
      { ...body, waitMs },
      waitMs + 30_000,
    );

    // Zero-AGY-Token local polling: if synchronous CLI call gets 202 running/queued, wait locally until terminal state
    if (!quiet && typeof res.oversizedWarning === "string" && res.oversizedWarning) {
      process.stderr.write(`[tokensave] warn: ${res.oversizedWarning}\n`);
    }
    const rawMaxWaitSec =
      typeof body.max_wait_sec === "number"
        ? body.max_wait_sec
        : typeof body.maxWaitSec === "number"
          ? body.maxWaitSec
          : 960;
    const totalPollBudgetMs = Math.max(waitMs + 480_000, Math.max(60, rawMaxWaitSec) * 1000);
    if (
      body.async !== true &&
      (res.status === "running" || res.status === "queued") &&
      typeof res.taskId === "string"
    ) {
      const taskId = res.taskId;
      const pollDeadline = startedAtMs + totalPollBudgetMs;
      let lastHeartbeatAt = 0;
      if (!quiet) {
        const elapsed = Math.round((Date.now() - startedAtMs) / 1000);
        process.stderr.write(
          `${formatProgressHeartbeat(taskId, String(res.status), elapsed, res.progress as Record<string, unknown> | undefined)}\n`,
        );
        lastHeartbeatAt = Date.now();
      }
      const backoffMs = [3_000, 5_000, 8_000, 8_000, 12_000];
      let pollAttempt = 0;
      while (Date.now() < pollDeadline) {
        await sleep(backoffMs[Math.min(pollAttempt, backoffMs.length - 1)]);
        pollAttempt += 1;
        const poll = await client.request<Record<string, unknown>>(
          "GET",
          `/api/tasks/${encodeURIComponent(taskId)}?compact=true`,
          undefined,
          30_000,
        );
        const task = poll?.task as Record<string, unknown> | undefined;
        const st = typeof task?.status === "string" ? task.status : "";
        if (st === "completed") {
          res = {
            ok: true,
            status: "completed",
            taskId,
            tokenSave: task?.tokenSave,
          };
          break;
        }
        if (st === "failed" || st === "need_auth") {
          res = {
            ok: false,
            status: st,
            taskId,
            ...(typeof task?.conversationId === "string" ? { conversationId: task.conversationId } : {}),
            ...(typeof task?.conversationUrl === "string" ? { conversationUrl: task.conversationUrl } : {}),
            error: task?.error ?? { code: "INTERNAL_ERROR", message: "TokenSave 任务执行失败" },
          };
          break;
        }
        if (!quiet && Date.now() - lastHeartbeatAt >= 30_000) {
          const elapsed = Math.round((Date.now() - startedAtMs) / 1000);
          process.stderr.write(
            `${formatProgressHeartbeat(taskId, st || "running", elapsed, task?.progress as Record<string, unknown> | undefined)}\n`,
          );
          lastHeartbeatAt = Date.now();
        }
      }
      if (res.status === "running" || res.status === "queued" || res.status === "recovering") {
        // Poll budget exhausted but the task is alive: not a failure. Hand back a resume command.
        res = {
          ...res,
          status: "running",
          resume: `node cli.mjs tokensave-status --task-id ${taskId} --wait`,
          hint: "任务仍在运行（非失败）：若预计总耗时超 4 分钟请结束本轮并用 schedule 唤醒后执行 resume；常规任务建议直接使用 --max-wait-sec 240 单次等待至完成。",
        };
      }
    }

    if (projectKey && res.status === "completed") {
      const ts = res.tokenSave as Record<string, unknown> | undefined;
      const convId = typeof ts?.conversationId === "string" ? ts.conversationId.trim() : "";
      if (convId) {
        withFileLock(`${projectSessionsPath}.lock`, () => {
          const sessions = loadProjectSessions(projectSessionsPath);
          sessions[projectKey] = { conversationId: convId, updatedAt: new Date().toISOString() };
          writeJsonAtomic(projectSessionsPath, sessions);
        });
      }
    }

    console.log(JSON.stringify(res, null, 2));
    if (res.ok === false || res.status === "failed" || res.status === "need_auth") {
      const errObj = (res.error as Record<string, unknown> | undefined) ?? {};
      const errCode = typeof errObj.code === "string" ? errObj.code : "ERROR";
      const errMsg = typeof errObj.message === "string" ? errObj.message : "TokenSave task failed";
      process.stderr.write(`[tokensave] failed [${errCode}]: ${errMsg}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "tokensave-roi") {
    const rArgs = restArgs.slice(1);
    let taskId = "";
    const convIds: string[] = [];
    let brainRoot: string | undefined;
    for (let i = 0; i < rArgs.length; i += 1) {
      const tk = rArgs[i];
      if (tk === "--task-id") taskId = String(rArgs[++i] || "");
      else if (tk === "--conversation-id") convIds.push(String(rArgs[++i] || ""));
      else if (tk === "--brain-root") brainRoot = String(rArgs[++i] || "");
      else if (tk === "--help" || tk === "-h") {
        console.log(ROI_USAGE);
        return;
      } else throw new BridgeError("INVALID_INPUT", `tokensave-roi 不支持的参数: ${tk}。${ROI_USAGE}`);
    }
    if (!taskId || convIds.length === 0) throw new BridgeError("INVALID_INPUT", ROI_USAGE);
    const paths = buildPaths();
    const config = loadConfig(paths);
    const task = new StateStore(paths, config.defaultAccount).getSnapshot().tasks[taskId];
    if (!task) throw new BridgeError("INVALID_INPUT", `任务不存在: ${taskId}`);
    const ledger = task.tokenSave?.tokenLedger;
    const report = computeTokenSaveRoi({
      taskId,
      conversationIds: convIds,
      submittedAt: task.createdAt,
      completedAt: task.updatedAt,
      offloadedInputTokensEst: ledger?.offloadedInputTokensEst ?? 0,
      offloadedOutputTokensEst: ledger?.offloadedOutputTokensEst ?? 0,
      brainRoot,
    });
    const roiDir = path.join(paths.dataDir, "roi");
    fs.mkdirSync(roiDir, { recursive: true });
    writeJsonAtomic(path.join(roiDir, `${taskId.replace(/[^\w.-]/g, "_")}.json`), report);
    console.log(JSON.stringify({ ok: true, ...report }, null, 2));
    return;
  }

  if (command === "tokensave-brief") {
    console.log(buildTokensaveBrief(restArgs.slice(1)));
    return;
  }

  if (command === "tokensave-handoff") {
    const opts = parseTokensaveHandoffArgs(restArgs.slice(1));
    const paths = buildPaths();
    const outDir = path.join(paths.dataDir, "handoffs", opts.conversationId);
    const result = buildTranscriptHandoff({
      conversationId: opts.conversationId,
      repoRoot: opts.repoRoot,
      maxTurns: opts.maxTurns,
      brainRoot: opts.brainRoot,
      goalAnchor: opts.goalAnchor,
      ruledOut: opts.ruledOut,
      outDir,
    });
    let finalPath = result.handoffPath;
    if (opts.outputPath) {
      finalPath = path.resolve(opts.outputPath);
      writeTextAtomic(finalPath, readTextUtf8Sig(result.handoffPath));
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          handoffPath: finalPath,
          conversationId: result.conversationId,
          turnsIncluded: result.turnsIncluded,
          artifactsCount: result.artifactsCount,
          bytes: result.bytes,
          estimatedTokens: result.estimatedTokens,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "tokensave-apply") {
    const body = parseTokensaveApplyArgs(restArgs.slice(1));
    if (body.help === true) {
      console.log(String(body.usage || ""));
      return;
    }
    const res = await client.request<Record<string, unknown>>("POST", "/api/tokensave/apply", body, 180_000);
    console.log(JSON.stringify(res, null, 2));
    if (res.ok === false) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "tokensave-section") {
    let taskId = "";
    let heading = "";
    let maxChars = 6000;
    for (let i = 1; i < restArgs.length; i += 1) {
      const tk = restArgs[i];
      if (tk === "--task-id" && restArgs[i + 1]) {
        taskId = restArgs[++i];
      } else if (tk === "--heading" && restArgs[i + 1]) {
        heading = restArgs[++i];
      } else if (tk === "--max-chars" && restArgs[i + 1]) {
        const n = Number(restArgs[++i]);
        if (Number.isFinite(n) && n >= 200) maxChars = Math.floor(n);
      }
    }
    if (!taskId || !heading) {
      console.error("用法: node dist/src/cli.js tokensave-section --task-id <id> --heading <关键词> [--max-chars 6000]");
      process.exit(1);
    }
    const qs = new URLSearchParams({ taskId, heading, maxChars: String(maxChars) });
    const res = await client.request<Record<string, unknown>>("GET", `/api/tokensave/section?${qs.toString()}`, undefined, 30_000);
    console.log(JSON.stringify(res, null, 2));
    if (res.ok === false) process.exitCode = 1;
    return;
  }

  if (command === "tokensave-classify") {
    const cliArgs = restArgs.slice(1);
    let goal = "";
    let workspaceRoot: string | undefined;
    let conversationId: string | undefined;
    let brainRoot: string | undefined;
    const contextPaths: string[] = [];
    const gitDiffPaths: string[] = [];
    for (let i = 0; i < cliArgs.length; i += 1) {
      const tk = cliArgs[i];
      if (tk === "--goal" && cliArgs[i + 1]) goal = cliArgs[++i];
      else if ((tk === "--workspace" || tk === "--workspace-root") && cliArgs[i + 1]) workspaceRoot = cliArgs[++i];
      else if (tk === "--conversation-id" && cliArgs[i + 1]) conversationId = cliArgs[++i];
      else if (tk === "--brain-root" && cliArgs[i + 1]) brainRoot = cliArgs[++i];
      else if (["--context-path", "--input-dir", "--input-file"].includes(tk) && cliArgs[i + 1]) {
        contextPaths.push(cliArgs[++i]);
      } else if ((tk === "--git-diff-path" || tk === "--git-diff-paths") && cliArgs[i + 1]) {
        for (const p of cliArgs[++i].split(",").map((s) => s.trim()).filter(Boolean)) gitDiffPaths.push(p);
      }
    }
    if (!goal.trim()) {
      console.error("用法: node cli.mjs tokensave-classify --goal '<任务描述>' [--workspace <dir>] [--conversation-id <id>] [--context-path <p>] [--git-diff-path <p>]");
      process.exit(1);
    }
    const plan = classifyTokenSaveSuite({
      goal,
      workspaceRoot,
      conversationId,
      brainRoot,
      contextPaths: contextPaths.length > 0 ? contextPaths : undefined,
      gitDiffPaths: gitDiffPaths.length > 0 ? gitDiffPaths : undefined,
    });
    console.log(JSON.stringify({ ok: true, plan }, null, 2));
    return;
  }

  if (command === "tokensave-goal") {
    const sub = (restArgs[1] || "").trim().toLowerCase();
    const gArgs = restArgs.slice(2);
    const paths = buildPaths();
    const getFlag = (flag: string): string | undefined => {
      const idx = gArgs.indexOf(flag);
      return idx >= 0 && gArgs[idx + 1] && !gArgs[idx + 1].startsWith("--") ? gArgs[idx + 1] : undefined;
    };
    const getAllFlags = (flag: string): string[] => {
      const out: string[] = [];
      for (let i = 0; i < gArgs.length; i += 1) {
        if (gArgs[i] === flag && gArgs[i + 1] && !gArgs[i + 1].startsWith("--")) {
          out.push(gArgs[i + 1]);
        }
      }
      return out;
    };

    if (sub === "init") {
      const payloadFile = getFlag("--payload");
      const raw = payloadFile ? readJsonPayloadFile(payloadFile) : {};
      const goal = getFlag("--goal") || String(raw.goal || "");
      const workspaceRoot = getFlag("--workspace") || getFlag("--workspace-root") || String(raw.workspace_root || raw.workspaceRoot || "");
      const exitCriteria = [...(Array.isArray(raw.exit_criteria) ? raw.exit_criteria.map(String) : []), ...getAllFlags("--exit-criteria")];
      const allowedPaths = [...(Array.isArray(raw.allowed_paths) ? raw.allowed_paths.map(String) : []), ...getAllFlags("--allowed-path")];
      const maxRoundsRaw = getFlag("--max-rounds");
      const state = initGoalState({
        paths,
        goal,
        workspaceRoot,
        exitCriteria,
        allowedPaths: allowedPaths.length > 0 ? allowedPaths : undefined,
        maxRounds: maxRoundsRaw ? Number(maxRoundsRaw) : (raw.max_rounds as number | undefined),
        conversationId: getFlag("--conversation-id") || (raw.conversation_id as string | undefined),
      });
      console.log(JSON.stringify({ ok: true, state }, null, 2));
      return;
    }

    if (sub === "snapshot") {
      const goalId = getFlag("--goal-id") || "";
      const files = getAllFlags("--file");
      const state = snapshotGoalBaselineFiles(paths, goalId, files);
      console.log(JSON.stringify({ ok: true, state }, null, 2));
      return;
    }

    if (sub === "record") {
      const payloadFile = getFlag("--payload");
      const raw = payloadFile ? readJsonPayloadFile(payloadFile) : {};
      const goalId = getFlag("--goal-id") || String(raw.goal_id || raw.goalId || "");
      const exitRaw = getFlag("--verify-exit-code");
      const p0Raw = getFlag("--visual-qa-p0");
      const failRaw = getFlag("--failed-checks");
      const passRaw = getFlag("--passed-checks");
      const passed = gArgs.includes("--passed") || raw.passed === true;
      const result = recordGoalRound({
        paths,
        goalId,
        kind: (getFlag("--kind") || raw.kind) === "evidence" ? "evidence" : "edit",
        taskId: getFlag("--task-id") || (raw.task_id as string | undefined),
        conversationId: getFlag("--conversation-id") || (raw.conversation_id as string | undefined),
        changedFiles: [...(Array.isArray(raw.changed_files) ? raw.changed_files.map(String) : []), ...getAllFlags("--changed-file")],
        verifyCommand: getFlag("--verify-cmd") || (raw.verify_command as string | undefined),
        verifyExitCode: exitRaw !== undefined ? Number(exitRaw) : (raw.verify_exit_code as number | undefined),
        visualQaP0Count: p0Raw !== undefined ? Number(p0Raw) : (raw.visual_qa_p0_count as number | undefined),
        passed,
        failedChecks: failRaw !== undefined ? Number(failRaw) : (raw.failed_checks as number | undefined),
        passedChecks: passRaw !== undefined ? Number(passRaw) : (raw.passed_checks as number | undefined),
        errorTail: getFlag("--error-tail") || (raw.error_tail as string | undefined),
        needFiles: [...(Array.isArray(raw.need_files) ? raw.need_files.map(String) : []), ...getAllFlags("--need-file")],
        notes: getFlag("--notes") || (raw.notes as string | undefined),
      });
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      return;
    }

    if (sub === "status") {
      const goalId = getFlag("--goal-id") || gArgs[0] || "";
      const state = getGoalState(paths, goalId);
      console.log(JSON.stringify({ ok: true, state }, null, 2));
      return;
    }

    if (sub === "rollback") {
      const goalId = getFlag("--goal-id") || gArgs[0] || "";
      const rb = rollbackGoalBaseline(paths, goalId);
      console.log(JSON.stringify({ ok: true, ...rb }, null, 2));
      return;
    }

    if (sub === "stop") {
      const goalId = getFlag("--goal-id") || gArgs[0] || "";
      const state = stopGoalState(paths, goalId);
      console.log(JSON.stringify({ ok: true, state }, null, 2));
      return;
    }

    console.error("用法: node cli.mjs tokensave-goal <init|snapshot|record|status|rollback|stop> ...");
    process.exit(1);
  }

  if (command === "tokensave-status") {
    const opts = parseTokensaveStatusArgs(restArgs.slice(1));
    const startedAtMs = Date.now();
    let res = await client.request<Record<string, unknown>>(
      "GET",
      `/api/tasks/${encodeURIComponent(opts.taskId)}?compact=true`,
      undefined,
      30_000,
    );
    if (opts.wait && res.ok !== false) {
      const deadline = startedAtMs + opts.maxWaitSec * 1000;
      let lastHeartbeatAt = 0;
      const backoffMs = [3_000, 5_000, 8_000, 8_000, 12_000];
      let pollAttempt = 0;
      while (Date.now() < deadline) {
        const task = res.task as Record<string, unknown> | undefined;
        const st = typeof task?.status === "string" ? task.status : "";
        if (st !== "running" && st !== "queued" && st !== "recovering") break;
        if (!opts.quiet && (lastHeartbeatAt === 0 || Date.now() - lastHeartbeatAt >= 30_000)) {
          const elapsed = Math.round((Date.now() - startedAtMs) / 1000);
          process.stderr.write(
            `${formatProgressHeartbeat(opts.taskId, st, elapsed, task?.progress as Record<string, unknown> | undefined)}\n`,
          );
          lastHeartbeatAt = Date.now();
        }
        await sleep(backoffMs[Math.min(pollAttempt, backoffMs.length - 1)]);
        pollAttempt += 1;
        res = await client.request<Record<string, unknown>>(
          "GET",
          `/api/tasks/${encodeURIComponent(opts.taskId)}?compact=true`,
          undefined,
          30_000,
        );
        if (res.ok === false) break;
      }
    }
    console.log(JSON.stringify(res, null, 2));
    const finalTask = res.task as Record<string, unknown> | undefined;
    const finalStatus = typeof finalTask?.status === "string" ? finalTask.status : "";
    if (res.ok === false || finalStatus === "failed" || finalStatus === "need_auth") {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "tokensave-harvest") {
    const body = parseTokensaveHarvestArgs(restArgs.slice(1));
    const timeoutMs =
      typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms) ? body.timeout_ms : 480_000;
    const res = await client.request<Record<string, unknown>>(
      "POST",
      "/api/tokensave/harvest",
      body,
      timeoutMs + 60_000,
    );
    console.log(JSON.stringify(res, null, 2));
    if (res.ok === false) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "stop") {
    const stopArgs = restArgs.slice(1);
    const force = stopArgs.includes("--force");
    const drain = stopArgs.includes("--drain");
    const res = await client.shutdownIfRunning({ force, drain });
    console.log(JSON.stringify({ ok: !res.refused, ...res }, null, 2));
    if (res.refused) {
      process.exitCode = 1;
    }
    return;
  }

  console.error(
    "用法: node dist/src/cli.js <doctor|status|accounts|refresh [stale|all|account]|login [account] [label]|capabilities [account]|tokensave-run <json|--goal ...>|tokensave-apply <json|--task-id ...>|tokensave-handoff --conversation-id <id>|tokensave-status <taskId>|--task-id <id> [--wait]|tokensave-harvest --task-id <id>|--conversation-id <id>|tokensave-section|tokensave-classify|tokensave-goal|stop [--drain|--force]>",
  );
  process.exit(1);
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const norm = (p: string): string => {
    try {
      const real = fs.realpathSync(p);
      return process.platform === "win32" ? real.toLowerCase() : real;
    } catch {
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    }
  };
  return norm(entry) === norm(selfPath);
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

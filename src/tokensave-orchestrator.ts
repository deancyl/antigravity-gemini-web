import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertInsideBaseDir,
  BridgePaths,
  ensureDir,
  readTextUtf8Sig,
  sanitizeSegment,
  writeJsonAtomic,
} from "./storage.js";
import {
  assertSafeVerifyCommand,
  runGitSafe,
  writeBufferAtomic,
} from "./tokensave.js";
import {
  BridgeError,
  TokenSaveArchetype,
  TokenSaveAutoPlan,
  TokenSaveCacheZone,
  TokenSaveGoalRoundRecord,
  TokenSaveGoalState,
  TokenSaveGoalVerdict,
  TokenSaveSuiteChoice,
  TokenSaveTaskType,
} from "./types.js";

const MEDIA_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".pdf",
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".pptx",
  ".csv",
  ".rtf",
]);

/**
 * 0-AGY-Token tail reader for compact transcript.jsonl to measure live main-session context size.
 */
export function readCurrentContextTokens(
  conversationId?: string,
  brainRoot?: string,
): number | undefined {
  if (!conversationId || !conversationId.trim()) return undefined;
  const rawId = conversationId.trim();
  if (rawId.includes("..") || /[\\/:*?"<>|]/.test(rawId)) return undefined;
  const safeId = sanitizeSegment(rawId);
  const root = path.resolve(brainRoot || path.join(os.homedir(), ".gemini", "antigravity", "brain"));
  const tp = path.join(root, safeId, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(tp)) return undefined;

  try {
    const st = fs.statSync(tp);
    const readBytes = Math.min(st.size, 64 * 1024);
    const buf = Buffer.alloc(readBytes);
    const fd = fs.openSync(tp, "r");
    try {
      fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(lines[i]) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (rec.type === "PLANNER_RESPONSE") {
        const inp = Number(rec.input_tokens || 0);
        const cache = Number(rec.cache_read_tokens || 0);
        const total = inp + cache;
        if (total > 0) return total;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function quickCountContextSignals(contextPaths: string[]): {
  mediaCount: number;
  codeFileCount: number;
  hasDir: boolean;
} {
  let mediaCount = 0;
  let codeFileCount = 0;
  let hasDir = false;

  const inspectOne = (p: string, depth: number): void => {
    if (depth > 3 || mediaCount + codeFileCount > 60) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      hasDir = true;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".") || ["node_modules", "dist", "build", ".venv", "__pycache__"].includes(e.name)) {
          continue;
        }
        inspectOne(path.join(p, e.name), depth + 1);
      }
    } else if (st.isFile()) {
      const ext = path.extname(p).toLowerCase();
      if (MEDIA_EXTS.has(ext)) mediaCount += 1;
      else codeFileCount += 1;
    }
  };

  for (const raw of contextPaths) {
    if (raw.trim()) inspectOne(path.resolve(raw), 0);
  }
  return { mediaCount, codeFileCount, hasDir };
}

function quickMeasureGitDiffLines(repoRoot: string, pathspecs?: string[]): { isGitRepo: boolean; changedLines: number } {
  const probe = runGitSafe(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!probe.ok || !probe.stdout.trim().toLowerCase().includes("true")) {
    return { isGitRepo: false, changedLines: 0 };
  }
  const cleanPaths = (pathspecs ?? [])
    .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter((p) => p.length > 0 && !p.startsWith("-") && !p.split("/").includes(".."));
  const ps = cleanPaths.length > 0 ? ["--", ...cleanPaths] : [];
  let diffRes = runGitSafe(repoRoot, ["diff", "--numstat", "HEAD", ...ps]);
  if (!diffRes.ok) {
    diffRes = runGitSafe(repoRoot, ["diff", "--numstat", ...ps]);
  }
  let lines = 0;
  if (diffRes.ok) {
    for (const row of diffRes.stdout.split(/\r?\n/)) {
      const m = row.match(/^(\d+)\s+(\d+)\s+/);
      if (m) lines += Number(m[1]) + Number(m[2]);
    }
  }
  const untracked = runGitSafe(repoRoot, ["ls-files", "--others", "--exclude-standard", ...ps]);
  if (untracked.ok && untracked.stdout.trim()) {
    const files = untracked.stdout.split(/\r?\n/).filter(Boolean).slice(0, 40);
    for (const rel of files) {
      const abs = path.resolve(repoRoot, rel);
      try {
        const st = fs.statSync(abs);
        if (st.isFile() && st.size > 0 && st.size <= 128 * 1024) {
          lines += Math.max(1, Math.round(st.size / 38));
        }
      } catch {
        // ignore
      }
    }
  }
  return { isGitRepo: true, changedLines: lines };
}

/**
 * Deterministic 0-AGY-Token pre-flight suite classifier grounded in all 110 historical AGY2 sessions.
 */
export function classifyTokenSaveSuite(options: {
  goal: string;
  workspaceRoot?: string;
  conversationId?: string;
  brainRoot?: string;
  contextPaths?: string[];
  gitDiffPaths?: string[];
}): TokenSaveAutoPlan {
  const goal = options.goal.trim();
  const lower = goal.toLowerCase();
  const warnings: string[] = [];

  const currentContextTokens = readCurrentContextTokens(options.conversationId, options.brainRoot);
  const cacheZone: TokenSaveCacheZone =
    currentContextTokens !== undefined && currentContextTokens >= 140_000
      ? "red"
      : currentContextTokens !== undefined && currentContextTokens >= 80_000
        ? "yellow"
        : "green";
  let cacheAction: TokenSaveAutoPlan["cacheAction"] =
    cacheZone === "red"
      ? "compact_or_mk1_before_heavy"
      : cacheZone === "yellow"
        ? "prefer_speed_and_compact_after"
        : "direct";

  const ctxSignals = quickCountContextSignals(options.contextPaths ?? []);
  const gitInfo =
    options.workspaceRoot && fs.existsSync(options.workspaceRoot)
      ? quickMeasureGitDiffLines(path.resolve(options.workspaceRoot), options.gitDiffPaths)
      : { isGitRepo: false, changedLines: 0 };

  const wantsHandoff = /交接|切会话|新会话|续办|handoff|上下文太长|切分会话|压缩交接/i.test(goal);
  const wantsReview = /code\s*review|交叉审查|审稿|diff.*审|审查.*改动|合入前.*查|评审.*变更/i.test(goal);
  const wantsVisual = /截图|画面|渲染|视觉|排版|ui验收|穿模|visual_qa/i.test(goal) || ctxSignals.mediaCount >= 2;
  const wantsOffice = /尽职调查|尽调|签报|excel|word|\.xlsx|\.docx|投资组合|商户.*表格|批量生成.*文档/i.test(goal);
  const wantsReadonlyAudit = /只读|不要修改|不要进行任何开发|架构审计|日志审计|全面排查(?!.*修复)|盘点进度/i.test(goal);
  const wantsColab = /colab|minimax|waifu2x|云端渲染|生视频|超分|补帧/i.test(goal);
  const wantsSysDebug = /kernelsu|rootmygalaxy|adb|托盘|注册表|clash|网络排查|崩溃|内存泄漏/i.test(goal);
  const wantsGoalLoop =
    /直到.*完成|直至.*完成|循环.*修|彻底修复|深度排查.*修复|修复.*并验证|改到.*通过|可玩性|bug.*修|巨大化|打磨到底|闭环/i.test(
      goal,
    );
  const wantsHeavyGen = /重构|开发.*工具|搭建|编写.*模块|长文|方案设计|迁移|批量改写|分析整个/i.test(goal);
  // Interactive local iteration (UI/DOM/CSS tweaks verified by local unit tests): offloading means the
  // same work is done 3x (pre-read, Web, post-read rewrite) plus cold-cache tax -> ROI inverts.
  const wantsInteractiveLocal =
    /单测|unittest|pytest|DOM|ID ?契约|样式|排版|GUI|前端|css|按钮|交互|界面/i.test(goal) &&
    /修|改|调整|优化|fix|tweak/i.test(goal) &&
    !wantsReadonlyAudit &&
    !wantsReview &&
    !wantsHandoff &&
    ctxSignals.mediaCount < 2;

  let archetype: TokenSaveArchetype = "code_tool";
  if (wantsOffice) archetype = "office_doc_dd";
  else if (wantsColab) archetype = "colab_cloud_ai";
  else if (wantsSysDebug) archetype = "sys_kernel_debug";
  else if (wantsVisual || /godot|threejs|游戏|角色|建模|shader/i.test(lower)) archetype = "game_visual";
  else if (wantsReadonlyAudit) archetype = "audit_readonly";
  else if (
    goal.length < 70 &&
    !wantsHandoff &&
    !wantsReview &&
    !wantsGoalLoop &&
    !wantsHeavyGen &&
    ctxSignals.mediaCount === 0 &&
    ctxSignals.codeFileCount <= 1 &&
    !ctxSignals.hasDir
  ) {
    archetype = "quick_qa";
  }

  let recommendedSuite: TokenSaveSuiteChoice = "main";
  let reason = "";
  let suggestedTaskType: TokenSaveTaskType | undefined;
  const suggestedParams: Record<string, unknown> = {};

  if (wantsHandoff) {
    recommendedSuite = "mk1";
    reason = "explicit_handoff_or_session_slice";
    suggestedTaskType = "handoff";
  } else if (wantsReview) {
    if (gitInfo.isGitRepo) {
      if (gitInfo.changedLines > 0 && gitInfo.changedLines < 100 && ctxSignals.codeFileCount === 0 && ctxSignals.mediaCount === 0) {
        recommendedSuite = "native_agy";
        reason = `git_diff_below_breakeven_${gitInfo.changedLines}_lines`;
      } else {
        recommendedSuite = "mk2";
        reason = "git_repo_cross_code_review";
        suggestedTaskType = "review";
        suggestedParams.min_diff_lines = 100;
        if (options.gitDiffPaths && options.gitDiffPaths.length > 0) {
          suggestedParams.git_diff_paths = options.gitDiffPaths;
        } else {
          warnings.push("多工具仓库建议传入 --git-diff-path 限定目标子目录，防止触发 256KB 截断。");
        }
      }
    } else {
      recommendedSuite = "main";
      reason = "non_git_review_fallback_to_main_analyze";
      suggestedTaskType = "analyze";
      suggestedParams.pack_zip = "auto";
      warnings.push("目标工作区不是 Git 仓库，已自动改走主模式 analyze + pack_zip=auto（避免 MK2 git 报错）。");
    }
  } else if (wantsInteractiveLocal) {
    recommendedSuite = "native_agy";
    reason = "interactive_local_iteration_offload_inverts_roi";
    warnings.push("交互式 UI/单测迭代任务：本地 batch_search + 局部 read_file + apply_edits + 单测通常 10~15 轮即可完成，外包会三重读取并缴冷缓存税，实测净收益为负。");
  } else if (archetype === "quick_qa") {
    recommendedSuite = "native_agy";
    reason = "lightweight_task_below_offload_breakeven";
  } else if (wantsReadonlyAudit) {
    recommendedSuite = "main";
    reason = "readonly_deep_audit_offload";
    suggestedTaskType = "analyze";
    suggestedParams.pack_zip = "auto";
  } else if (wantsOffice) {
    recommendedSuite = "main";
    reason = "multimodal_office_content_format_decouple";
    suggestedTaskType = wantsVisual && ctxSignals.mediaCount >= 2 ? "visual_qa" : "draft";
    if (suggestedTaskType === "draft") {
      suggestedParams.output_format = "json";
    }
    warnings.push("办公/尽调批处理建议先由 Gemini Web 输出结构化 JSON，再由本地脚本填模板并用 visual_qa（<=10图/批）验收。");
  } else if (wantsGoalLoop) {
    recommendedSuite = "goal";
    reason = "iterative_diagnose_fix_verify_convergence";
    suggestedTaskType = "code";
    suggestedParams.max_rounds = 4;
    suggestedParams.extract_files = true;
    suggestedParams.pack_zip = "auto";
  } else if (wantsVisual && ctxSignals.mediaCount >= 2) {
    recommendedSuite = "main";
    reason = "multimodal_visual_qa_zero_agy_image_tokens";
    suggestedTaskType = "visual_qa";
  } else if (wantsHeavyGen || ctxSignals.hasDir || ctxSignals.codeFileCount >= 3) {
    recommendedSuite = "main";
    reason = "heavy_context_or_multi_file_offload";
    suggestedTaskType = /写|生成|重构|实现|修复/i.test(goal) ? "code" : "analyze";
    suggestedParams.pack_zip = "auto";
    if (suggestedTaskType === "code") suggestedParams.extract_files = true;
  } else {
    recommendedSuite = "native_agy";
    reason = "small_local_task_native_faster";
  }

  // Three-tier cache protection policy (green <80k, yellow 80k-140k, red >=140k)
  if (cacheZone === "yellow" && recommendedSuite !== "native_agy" && recommendedSuite !== "mk1") {
    suggestedParams.priority = "speed";
    warnings.push(
      `当前主会话上下文约 ${Math.round((currentContextTokens ?? 0) / 1000)}k（黄区 80k-140k）：不强切会话以防偏题，已建议 priority=speed 保缓存；本阶段完成后建议 /compact。`,
    );
  } else if (cacheZone === "red" && recommendedSuite !== "native_agy") {
    const isHeavyRedTask =
      recommendedSuite === "goal" ||
      recommendedSuite === "mk2" ||
      (recommendedSuite === "main" &&
        (suggestedTaskType === "code" ||
          suggestedTaskType === "analyze" ||
          suggestedTaskType === "draft" ||
          suggestedTaskType === "review"));
    if (isHeavyRedTask) {
      cacheAction = "spawn_fresh_subagent_with_mk1";
    }
    if (recommendedSuite === "goal") {
      recommendedSuite = "mk1";
      reason = "red_context_zone_block_new_goal_loop_slice_first";
      suggestedTaskType = "handoff";
    }
    warnings.push(
      isHeavyRedTask
        ? `当前主会话上下文已达 ${Math.round((currentContextTokens ?? 0) / 1000)}k（红区 >=140k）：零打断优先执行 MK1 生成四锚点 HANDOFF.md 并派发全新子会话/子 Agent 承接重型任务或循环（保留主会话缓存、避免 ~400k 缓存失效率重算）；仅当运行环境不支持子 Agent 时回退 /compact。`
        : `当前主会话上下文已达 ${Math.round((currentContextTokens ?? 0) / 1000)}k（红区 >=140k）：建议优先使用 MK1 四锚点 HANDOFF.md 切全新低上下文会话，或仅在无法派发子 Agent 时回退 /compact。`,
    );
  }

  // Prompt-cache TTL gate: a long Web wait (>5 min) makes every wake-up re-ingest the full AGY context cold.
  // Keep read-only audits on main + spawn_fresh_subagent_with_mk1 (one-way high-ROI offload); gate heavy code/goal loops.
  let ttlRisk: TokenSaveAutoPlan["ttlRisk"];
  if (recommendedSuite !== "native_agy" && recommendedSuite !== "mk1") {
    const expectedWebWaitSec = estimateWebWaitSec(
      suggestedTaskType,
      suggestedParams.pack_zip === "auto" || ctxSignals.hasDir,
      recommendedSuite === "goal",
    );
    if (expectedWebWaitSec > 300 && cacheZone !== "green") {
      ttlRisk = { expectedWebWaitSec, coldReingestTokensEst: currentContextTokens ?? 0 };
      if (!wantsReadonlyAudit) {
        cacheAction = "compact_first_or_native";
      }
      warnings.push(
        `预计 Web 等待约 ${Math.round(expectedWebWaitSec / 60)} 分钟，超过 Prompt Cache 约 5 分钟寿命：醒来将冷重灌约 ${Math.round((currentContextTokens ?? 0) / 1000)}k。请先 /compact 再发车，或直接本地完成；发车后结束本轮并用 schedule 唤醒，禁止阻塞轮询。`,
      );
      if (cacheZone === "red" && (recommendedSuite === "main" || recommendedSuite === "goal") && !wantsVisual && !wantsReadonlyAudit) {
        recommendedSuite = "native_agy";
        reason = `${reason}|red_zone_ttl_risk_native`;
      }
    }
  }

  // JIT Constraint Injection & Deterministic Command Template (saves ~70% static SKILL.md tokens without losing safety)
  const constraints: string[] = [
    "禁止在 AGY 本地预先 read_file 大文件/源码/多张截图；仅传递路径交由 daemon 打包（0 AGY 输入 Token）。",
    "返回结果保持 compact 摘要，严禁将 savedReportPath 全文复贴到聊天。",
    "严禁全量 read_file staged/ 与 report.md 或手工重写 Web 产物：只看 stagedSummary / tokensave-section，再 tokensave-apply --dry-run -> --apply；不对就把问题反馈给 Web 重跑。",
    "收尾必须跑 tokensave-roi 核算真实 AGY 开销；tokenLedger.netAgyTokensSavedEst 仅为 Web 侧账面数。",
  ];
  if (recommendedSuite === "main") {
    if (suggestedTaskType === "visual_qa" || ctxSignals.mediaCount >= 2) {
      constraints.push("VISUAL_QA 红线：严禁主会话 read_file 读取 .png/.jpg 截图；单批 <=10 张直传，只消费 P0/P1/P2 缺陷摘要。");
    }
    if (archetype === "office_doc_dd") {
      constraints.push("Office 批处理解耦：由 Gemini Web 输出 --output-format json (report.json)，本地脚本填入原始模板，再将渲染图交由 visual_qa 验收。");
    }
    if (suggestedParams.extract_files === true) {
      constraints.push("代码落盘门禁：先核查 audit.passed 与 citationAudit.suspects，再 tokensave-apply --task-id <tid> --workspace <repo> --dry-run，最后 --apply --verify-cmd 验收。");
    }
  } else if (recommendedSuite === "mk1") {
    constraints.push("MK1 四锚点交接：必须传入 --goal-anchor 锁定不可变目标，并用 --ruled-out 记录已排除假设（仅读 compact transcript.jsonl，严禁读 transcript_full.jsonl）。");
  } else if (recommendedSuite === "mk2") {
    constraints.push("MK2 交叉评审：多工具仓库务必传 --git-diff-path <subdir> 避免触发 256KB 截断；核查 gitDiffMeta.truncated 与 citationAudit.suspects。");
  } else if (recommendedSuite === "goal") {
    constraints.push("GOAL 五大铁律：必须先 read_file 遵循 gemini-web-tokensave-goal/SKILL.md，严格执行 init -> snapshot -> run -> 本地实测 -> record（含允许路径白名单、防删测试门禁与双因子防停滞）。");
  }

  let commandTemplate: string | undefined;
  const ctxFlags = (options.contextPaths ?? [])
    .slice(0, 6)
    .map((p) => `--context-path "${p}"`)
    .join(" ");
  const priFlag = suggestedParams.priority ? ` --priority ${String(suggestedParams.priority)}` : "";
  if (recommendedSuite === "main") {
    const typeFlag = suggestedTaskType ?? "analyze";
    const zipFlag = suggestedParams.pack_zip === "auto" ? " --pack-zip auto" : "";
    const fmtFlag = suggestedParams.output_format === "json" ? " --output-format json" : "";
    const extFlag = suggestedParams.extract_files === true ? " --extract-files" : "";
    commandTemplate = `node "<plugin_root>/cli.mjs" tokensave-run --task-type ${typeFlag}${zipFlag}${fmtFlag}${extFlag}${priFlag}${ctxFlags ? ` ${ctxFlags}` : ""} --output "<report.md>" --goal '<单行目标>'`;
  } else if (recommendedSuite === "mk1") {
    const repoFlag = options.workspaceRoot ? ` --repo "${options.workspaceRoot}"` : "";
    const cid = options.conversationId ?? "<conversation_id>";
    commandTemplate = `node "<plugin_root>/cli.mjs" tokensave-handoff --conversation-id "${cid}"${repoFlag} --goal-anchor '<不可变目标>' --output "<PROJECT_HANDOFF.md>"`;
  } else if (recommendedSuite === "mk2") {
    const repoFlag = options.workspaceRoot ? `"${options.workspaceRoot}"` : `"<repo_root>"`;
    const diffPathFlag =
      options.gitDiffPaths && options.gitDiffPaths.length > 0
        ? ` --git-diff-path "${options.gitDiffPaths[0]}"`
        : ` --git-diff-path "<subdir>"`;
    commandTemplate = `node "<plugin_root>/cli.mjs" tokensave-run --task-type review --git-diff-repo ${repoFlag}${diffPathFlag}${priFlag} --min-diff-lines 100 --output "<review.md>" --goal '<审查焦点>'`;
  } else if (recommendedSuite === "goal") {
    const repoFlag = options.workspaceRoot ? `"${options.workspaceRoot}"` : `"<repo_root>"`;
    commandTemplate = `node "<plugin_root>/cli.mjs" tokensave-goal init --goal '<不可变目标>' --workspace ${repoFlag} --allowed-path "<subdir>" --exit-criteria '<客观验收命令>' --max-rounds 4`;
  }

  return {
    recommendedSuite,
    archetype,
    reason,
    ...(currentContextTokens !== undefined ? { currentContextTokens } : {}),
    cacheZone,
    cacheAction,
    ...(ttlRisk ? { ttlRisk } : {}),
    isGitRepo: gitInfo.isGitRepo,
    ...(gitInfo.isGitRepo ? { gitChangedLines: gitInfo.changedLines } : {}),
    ...(ctxSignals.mediaCount > 0 ? { mediaFileCount: ctxSignals.mediaCount } : {}),
    ...(suggestedTaskType ? { suggestedTaskType } : {}),
    ...(Object.keys(suggestedParams).length > 0 ? { suggestedParams } : {}),
    constraints,
    ...(commandTemplate ? { commandTemplate } : {}),
    warnings,
  };
}

/**
 * Rough Web wall-clock by task shape (empirical from 30d8b257: Task+ZIP 6~16 min, goal rounds 10~27 min).
 */
export function estimateWebWaitSec(
  taskType: TokenSaveTaskType | undefined,
  heavyBundle: boolean,
  goalLoop: boolean,
): number {
  if (goalLoop) return 900;
  const base: Record<string, number> = {
    code: 420,
    review: 300,
    analyze: 240,
    draft: 300,
    research: 600,
    visual_qa: 180,
    summarize: 150,
    transform: 180,
    handoff: 60,
    general: 120,
  };
  const t = base[taskType ?? "analyze"] ?? 240;
  return heavyBundle ? Math.round(t * 1.5) : t;
}

export interface TokenSaveRoiSegment {
  turns: number;
  freshIn: number;
  cacheRead: number;
  out: number;
  coldWakeups: number;
}

export interface TokenSaveRoiReport {
  taskId?: string;
  submittedAt: string;
  completedAt: string;
  conversations: string[];
  preWeb: TokenSaveRoiSegment;
  wait: TokenSaveRoiSegment;
  postWeb: TokenSaveRoiSegment;
  offloadedInputTokensEst: number;
  offloadedOutputTokensEst: number;
  agyCostEst: number;
  honestNetEst: number;
  formula: string;
  verdict: "saved" | "inverted";
  warnings: string[];
}

function emptySeg(): TokenSaveRoiSegment {
  return { turns: 0, freshIn: 0, cacheRead: 0, out: 0, coldWakeups: 0 };
}

/**
 * Honest TokenSave ledger from AGY compact transcripts (main + optional subagents), split into
 * pre-Web / wait / post-Web windows around the Web task lifetime. Zero model tokens.
 */
export function computeTokenSaveRoi(options: {
  conversationIds: string[];
  submittedAt: string;
  completedAt: string;
  offloadedInputTokensEst: number;
  offloadedOutputTokensEst: number;
  brainRoot?: string;
  taskId?: string;
}): TokenSaveRoiReport {
  const t0 = Date.parse(options.submittedAt);
  const t1 = Date.parse(options.completedAt);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) {
    throw new BridgeError("INVALID_INPUT", "tokensave-roi 需要有效的任务 submittedAt/completedAt 时间。");
  }
  const root = path.resolve(options.brainRoot || path.join(os.homedir(), ".gemini", "antigravity", "brain"));
  const pre = emptySeg();
  const wait = emptySeg();
  const post = emptySeg();
  const warnings: string[] = [];
  const used: string[] = [];
  for (const rawId of options.conversationIds) {
    const id = rawId.trim();
    if (!id || id.includes("..") || /[\\/:*?"<>|]/.test(id)) continue;
    const tp = path.join(root, sanitizeSegment(id), ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(tp)) {
      warnings.push(`transcript 不存在: ${id}`);
      continue;
    }
    used.push(id);
    const recs: Array<{ type: string; at: number; inp: number; cache: number; out: number }> = [];
    for (const line of readTextUtf8Sig(tp).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let r: Record<string, unknown>;
      try {
        r = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const at = Date.parse(String(r.created_at ?? ""));
      if (!Number.isFinite(at)) continue;
      recs.push({
        type: String(r.type ?? ""),
        at,
        inp: Number(r.input_tokens || 0),
        cache: Number(r.cache_read_tokens || 0),
        out: Number(r.output_tokens || 0),
      });
    }
    // pre-window starts at the last user input before submission; post-window ends at next user input
    let preStart = -Infinity;
    let postEnd = Infinity;
    for (const r of recs) {
      if (r.type !== "USER_INPUT") continue;
      if (r.at <= t0) preStart = r.at;
      else if (r.at > t1 && r.at < postEnd) postEnd = r.at;
    }
    for (const r of recs) {
      if (r.type !== "PLANNER_RESPONSE") continue;
      const seg = r.at >= preStart && r.at < t0 ? pre : r.at >= t0 && r.at <= t1 ? wait : r.at > t1 && r.at < postEnd ? post : null;
      if (!seg) continue;
      seg.turns += 1;
      seg.freshIn += r.inp;
      seg.cacheRead += r.cache;
      seg.out += r.out;
      if (r.cache === 0 && r.inp > 20_000) seg.coldWakeups += 1;
    }
  }
  const segCost = (s: TokenSaveRoiSegment) => s.freshIn + Math.round(s.cacheRead * 0.1) + 4 * s.out;
  const agyCostEst = segCost(pre) + segCost(wait) + segCost(post);
  const offloaded = options.offloadedInputTokensEst + options.offloadedOutputTokensEst;
  const honestNetEst = offloaded - agyCostEst;
  if (post.out > options.offloadedOutputTokensEst && options.offloadedOutputTokensEst > 0) {
    warnings.push(`postWeb 输出 ${post.out} > Web 输出估算 ${options.offloadedOutputTokensEst}：AGY 在重写 Web 产物，应停止外包或只用 apply。`);
  }
  if (wait.coldWakeups + post.coldWakeups > 0) {
    warnings.push(`检测到 ${wait.coldWakeups + post.coldWakeups} 次冷缓存唤醒：等待期间请结束 turn 并用 schedule，或先 /compact。`);
  }
  return {
    ...(options.taskId ? { taskId: options.taskId } : {}),
    submittedAt: options.submittedAt,
    completedAt: options.completedAt,
    conversations: used,
    preWeb: pre,
    wait,
    postWeb: post,
    offloadedInputTokensEst: options.offloadedInputTokensEst,
    offloadedOutputTokensEst: options.offloadedOutputTokensEst,
    agyCostEst,
    honestNetEst,
    formula: "agyCost = Σ(freshIn + 0.1*cacheRead + 4*out) over preWeb/wait/postWeb; honestNet = offloadedIn + offloadedOut - agyCost",
    verdict: honestNetEst >= 0 ? "saved" : "inverted",
    warnings,
  };
}

/**
 * Extract optional ```need_files ... ``` block emitted by Gemini Web when more local evidence is required.
 */
export function extractNeedFilesBlock(markdown: string): string[] {
  const m = markdown.match(/```need_files\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (!m) return [];
  return m[1]
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter((l) => l.length > 0 && l.length <= 240)
    .slice(0, 20);
}

/**
 * Compute a normalized error signature (12-char SHA-256) stripping timestamps, line jitter, and temp paths.
 */
export function computeErrorSignature(rawError: string): string {
  const lines = rawError
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-15);
  const normalized = lines
    .map((l) =>
      l
        .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<DUR>")
        .replace(/(?:[A-Za-z]:\\|\/)[^\s:'"]*[\\/]([^\\/:\s'"]+)/g, "<PATH>/$1")
        .replace(/:\d+:\d+/g, ":<L>:<C>"),
    )
    .join("\n")
    .toLowerCase();
  return crypto.createHash("sha256").update(normalized || "empty").digest("hex").slice(0, 12);
}

function resolveGoalFile(paths: BridgePaths, goalId: string): { goalFile: string; goalDir: string; safeId: string } {
  const safeId = sanitizeSegment(goalId, "goalId");
  const goalsRoot = path.join(paths.dataDir, "goals");
  ensureDir(goalsRoot);
  const goalDir = assertInsideBaseDir(goalsRoot, path.join(goalsRoot, safeId));
  const goalFile = assertInsideBaseDir(goalsRoot, path.join(goalsRoot, `${safeId}.json`));
  return { goalFile, goalDir, safeId };
}

export function initGoalState(options: {
  paths: BridgePaths;
  goal: string;
  workspaceRoot: string;
  exitCriteria: string[];
  allowedPaths?: string[];
  maxRounds?: number;
  maxEvidenceRounds?: number;
  conversationId?: string;
}): TokenSaveGoalState {
  const goal = options.goal.trim();
  if (!goal) {
    throw new BridgeError("INVALID_INPUT", "goal 目标描述不能为空");
  }
  const workspaceRoot = path.resolve(options.workspaceRoot);
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new BridgeError("INVALID_INPUT", `workspaceRoot 不存在或不是目录: ${workspaceRoot}`);
  }
  const exitCriteria = options.exitCriteria.map((s) => s.trim()).filter(Boolean);
  if (exitCriteria.length === 0) {
    throw new BridgeError("INVALID_INPUT", "安全铁闸要求至少提供 1 条客观可执行的 exitCriteria（验收标准）");
  }
  const maxRounds = Math.min(6, Math.max(1, Math.floor(options.maxRounds ?? 4)));
  const maxEvidenceRounds = Math.min(3, Math.max(1, Math.floor(options.maxEvidenceRounds ?? 2)));
  const goalId = `goal-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const { goalFile, goalDir } = resolveGoalFile(options.paths, goalId);
  const baselineDir = path.join(goalDir, "baseline");
  ensureDir(baselineDir);

  const now = new Date().toISOString();
  const state: TokenSaveGoalState = {
    goalId,
    goal,
    workspaceRoot,
    ...(options.allowedPaths && options.allowedPaths.length > 0
      ? { allowedPaths: options.allowedPaths.map((p) => p.trim()).filter(Boolean) }
      : {}),
    exitCriteria,
    maxRounds,
    maxEvidenceRounds,
    ...(options.conversationId ? { conversationId: options.conversationId.trim() } : {}),
    status: "active",
    baselineDir,
    baselineFiles: {},
    rounds: [],
    createdAt: now,
    updatedAt: now,
  };
  writeJsonAtomic(goalFile, state);
  return state;
}

export function getGoalState(paths: BridgePaths, goalId: string): TokenSaveGoalState {
  const { goalFile, safeId } = resolveGoalFile(paths, goalId);
  if (!fs.existsSync(goalFile)) {
    throw new BridgeError("INVALID_INPUT", `未找到 Goal 状态记录: ${safeId}`);
  }
  return JSON.parse(readTextUtf8Sig(goalFile)) as TokenSaveGoalState;
}

/**
 * Snapshot Round 0 original file contents before first modification (idempotent per relative path).
 */
export function snapshotGoalBaselineFiles(
  paths: BridgePaths,
  goalId: string,
  relativePaths: string[],
): TokenSaveGoalState {
  const state = getGoalState(paths, goalId);
  const { goalFile } = resolveGoalFile(paths, goalId);
  ensureDir(state.baselineDir);
  let changed = false;

  for (const rawRel of relativePaths) {
    const normRel = rawRel.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normRel || normRel.includes("..") || state.baselineFiles[normRel]) continue;
    const targetAbs = assertInsideBaseDir(state.workspaceRoot, path.join(state.workspaceRoot, normRel));
    if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()) {
      const backupPath = assertInsideBaseDir(state.baselineDir, path.join(state.baselineDir, normRel));
      writeBufferAtomic(backupPath, fs.readFileSync(targetAbs));
      state.baselineFiles[normRel] = { existedBefore: true, backupPath };
    } else {
      state.baselineFiles[normRel] = { existedBefore: false };
    }
    changed = true;
  }

  if (changed) {
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(goalFile, state);
  }
  return state;
}

export function rollbackGoalBaseline(
  paths: BridgePaths,
  goalId: string,
  options?: { force?: boolean },
): {
  goalId: string;
  restoredCount: number;
  skippedConflicts?: Array<{ relativePath: string; reason: string; backupPath?: string }>;
  status: TokenSaveGoalState["status"];
} {
  const state = getGoalState(paths, goalId);
  const { goalFile } = resolveGoalFile(paths, goalId);
  const force = options?.force === true;
  let restoredCount = 0;
  const skippedConflicts: Array<{ relativePath: string; reason: string; backupPath?: string }> = [];

  for (const [relPath, entry] of Object.entries(state.baselineFiles)) {
    const targetAbs = assertInsideBaseDir(state.workspaceRoot, path.join(state.workspaceRoot, relPath));
    if (!force && entry.lastAppliedSha256) {
      const currentSha = fs.existsSync(targetAbs)
        ? crypto.createHash("sha256").update(fs.readFileSync(targetAbs)).digest("hex")
        : undefined;
      if (currentSha !== entry.lastAppliedSha256) {
        skippedConflicts.push({
          relativePath: relPath,
          reason:
            currentSha === undefined
              ? "目标文件在回滚前已被外部删除，已跳过回滚"
              : "目标文件在最近一轮写入后被并发修改（SHA-256 漂移），已跳过回滚以保护人工改动",
          ...(entry.backupPath ? { backupPath: entry.backupPath } : {}),
        });
        continue;
      }
    }
    if (entry.existedBefore && entry.backupPath && fs.existsSync(entry.backupPath)) {
      writeBufferAtomic(targetAbs, fs.readFileSync(entry.backupPath));
      restoredCount += 1;
    } else if (!entry.existedBefore && fs.existsSync(targetAbs)) {
      fs.unlinkSync(targetAbs);
      restoredCount += 1;
    }
  }
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(goalFile, state);
  return {
    goalId: state.goalId,
    restoredCount,
    ...(skippedConflicts.length > 0 ? { skippedConflicts } : {}),
    status: state.status,
  };
}

export function stopGoalState(paths: BridgePaths, goalId: string): TokenSaveGoalState {
  const state = getGoalState(paths, goalId);
  const { goalFile } = resolveGoalFile(paths, goalId);
  state.status = "stopped";
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(goalFile, state);
  return state;
}

export function buildGoalNextPrompt(state: TokenSaveGoalState, latest: TokenSaveGoalRoundRecord): string {
  const lines: string[] = [
    `[Goal Convergence Round ${state.rounds.length + 1}/${state.maxRounds}]`,
    `Immutable Objective: ${state.goal}`,
    `Exit Criteria: ${state.exitCriteria.join(" | ")}`,
    "",
  ];
  if (latest.kind === "evidence") {
    lines.push("Requested evidence / missing files have been gathered and attached in this turn.");
    if (latest.notes) lines.push(`Local probe notes:\n${latest.notes.slice(0, 2000)}`);
  } else {
    lines.push(
      `Previous round (#${latest.round}) modified: ${latest.changedFiles.join(", ") || "(none)"}`,
    );
    if (latest.verifyCommand) {
      lines.push(
        `Verification command \`${latest.verifyCommand}\` failed (exitCode=${latest.verifyExitCode ?? 1}).`,
      );
    }
    if (typeof latest.visualQaP0Count === "number" && latest.visualQaP0Count > 0) {
      lines.push(`Visual QA still reports ${latest.visualQaP0Count} P0 visual blocker(s).`);
    }
    if (latest.errorTail) {
      lines.push("Verification failure output tail:");
      lines.push("```text");
      lines.push(latest.errorTail.slice(-3500));
      lines.push("```");
    }
    if (latest.notes) {
      lines.push(`Additional local findings:\n${latest.notes.slice(0, 1200)}`);
    }
  }
  lines.push("");
  lines.push(
    "Analyze why the exit criteria did not pass yet, avoid repeating failed approaches, and provide minimal `patch:<relpath>` fixes (or `need_files` if additional local files/probes are required).",
  );
  return lines.join("\n");
}

export function recordGoalRound(options: {
  paths: BridgePaths;
  goalId: string;
  kind?: "edit" | "evidence";
  taskId?: string;
  conversationId?: string;
  changedFiles?: string[];
  verifyCommand?: string;
  verifyExitCode?: number;
  visualQaP0Count?: number;
  passed: boolean;
  failedChecks?: number;
  passedChecks?: number;
  errorTail?: string;
  needFiles?: string[];
  notes?: string;
}): {
  state: TokenSaveGoalState;
  verdict: TokenSaveGoalVerdict;
  reason: string;
  nextPrompt?: string;
} {
  const state = getGoalState(options.paths, options.goalId);
  const { goalFile } = resolveGoalFile(options.paths, options.goalId);
  if (state.status !== "active") {
    throw new BridgeError("INVALID_INPUT", `Goal '${state.goalId}' 已处于终结态 (${state.status})，无法继续记录轮次`);
  }

  if (options.verifyCommand) {
    assertSafeVerifyCommand(options.verifyCommand);
  }

  const kind: "edit" | "evidence" = options.kind ?? "edit";
  // Iron Gate 5: Require objective empirical evidence before allowing converged=true
  if (options.passed) {
    const hasCmdPass = typeof options.verifyExitCode === "number" && options.verifyExitCode === 0;
    const hasVisualPass = typeof options.visualQaP0Count === "number" && options.visualQaP0Count === 0;
    if (!hasCmdPass && !hasVisualPass) {
      throw new BridgeError(
        "INVALID_INPUT",
        "安全铁闸拒绝口头宣称完成：置 passed=true 必须提供真实客观实证（verifyExitCode === 0 或 visualQaP0Count === 0）",
      );
    }
  }

  const changedFiles = (options.changedFiles ?? []).map((f) => f.trim().replace(/\\/g, "/")).filter(Boolean);
  for (const rel of changedFiles) {
    const entry = state.baselineFiles[rel];
    if (!entry) continue;
    try {
      const targetAbs = assertInsideBaseDir(state.workspaceRoot, path.join(state.workspaceRoot, rel));
      if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()) {
        entry.lastAppliedSha256 = crypto.createHash("sha256").update(fs.readFileSync(targetAbs)).digest("hex");
      }
    } catch {
      // keep existing hash on unreadable path
    }
  }
  const changedFilesHash = crypto
    .createHash("sha256")
    .update([...changedFiles].sort().join("\n") + "|" + (options.notes || "").slice(0, 200))
    .digest("hex")
    .slice(0, 12);
  const errorSignature =
    !options.passed && options.errorTail ? computeErrorSignature(options.errorTail) : undefined;

  const roundRecord: TokenSaveGoalRoundRecord = {
    round: state.rounds.length + 1,
    kind,
    timestamp: new Date().toISOString(),
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    changedFiles,
    changedFilesHash,
    ...(options.verifyCommand ? { verifyCommand: options.verifyCommand } : {}),
    ...(options.verifyExitCode !== undefined ? { verifyExitCode: options.verifyExitCode } : {}),
    ...(options.visualQaP0Count !== undefined ? { visualQaP0Count: options.visualQaP0Count } : {}),
    passed: options.passed,
    ...(options.failedChecks !== undefined ? { failedChecks: options.failedChecks } : {}),
    ...(options.passedChecks !== undefined ? { passedChecks: options.passedChecks } : {}),
    ...(errorSignature ? { errorSignature } : {}),
    ...(options.errorTail ? { errorTail: options.errorTail.slice(-4000) } : {}),
    ...(options.needFiles && options.needFiles.length > 0 ? { needFiles: options.needFiles } : {}),
    ...(options.notes ? { notes: options.notes.slice(0, 2000) } : {}),
  };

  if (options.conversationId) {
    state.conversationId = options.conversationId;
  }
  state.rounds.push(roundRecord);

  let verdict: TokenSaveGoalVerdict = "continue";
  let reason = "proceed_next_round";

  const editRounds = state.rounds.filter((r) => r.kind === "edit");
  const evidenceRounds = state.rounds.filter((r) => r.kind === "evidence");

  if (options.passed) {
    state.status = "converged";
    verdict = "converged";
    reason = "objective_exit_gate_passed";
  } else if (kind === "evidence") {
    if (evidenceRounds.length > state.maxEvidenceRounds) {
      state.status = "halted_max_rounds";
      verdict = "halted_max_rounds";
      reason = `evidence_rounds_exceeded_${state.maxEvidenceRounds}`;
    } else {
      verdict = "need_evidence";
      reason = "evidence_round_recorded_send_to_cloud";
    }
  } else {
    // Dual-factor stagnation detection on consecutive failed edit rounds
    const prevEdit = editRounds.length >= 2 ? editRounds[editRounds.length - 2] : undefined;
    const prevPrevEdit = editRounds.length >= 3 ? editRounds[editRounds.length - 3] : undefined;
    const sameErrAsPrev = Boolean(
      prevEdit && !prevEdit.passed && errorSignature && prevEdit.errorSignature === errorSignature,
    );
    const failedImproved =
      typeof prevEdit?.failedChecks === "number" &&
      typeof options.failedChecks === "number" &&
      options.failedChecks < prevEdit.failedChecks;
    const oscillatedBack = Boolean(
      prevPrevEdit &&
        !prevPrevEdit.passed &&
        errorSignature &&
        prevPrevEdit.errorSignature === errorSignature &&
        prevPrevEdit.changedFilesHash === changedFilesHash,
    );

    if ((sameErrAsPrev && !failedImproved) || oscillatedBack) {
      state.status = "halted_stagnant";
      verdict = "halted_stagnant";
      reason = oscillatedBack
        ? "regression_oscillation_detected_matching_round_k_minus_2"
        : `dual_factor_stagnation_error_sig_${errorSignature}`;
    } else if (editRounds.length >= state.maxRounds) {
      state.status = "halted_max_rounds";
      verdict = "halted_max_rounds";
      reason = `max_edit_rounds_reached_${state.maxRounds}`;
    } else {
      verdict = "continue";
      reason = "progress_or_new_error_continue_convergence";
    }
  }

  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(goalFile, state);

  return {
    state,
    verdict,
    reason,
    ...(verdict === "continue" || verdict === "need_evidence"
      ? { nextPrompt: buildGoalNextPrompt(state, roundRecord) }
      : {}),
  };
}

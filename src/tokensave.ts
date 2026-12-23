import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  assertInsideBaseDir,
  BridgePaths,
  ensureDir,
  readTextUtf8Sig,
  resolveOutputDir,
  sanitizeSegment,
  writeBufferAtomic,
  writeJsonAtomic,
  writeTextAtomic,
} from "./storage.js";
import {
  AskResult,
  BridgeConfig,
  BridgeError,
  InteractionMode,
  TaskRecord,
  ThinkingLevel,
  TokenSaveApplyResult,
  TokenSaveAuditIssue,
  TokenSaveAuditResult,
  TokenSaveBundleReport,
  TokenSaveCitationAudit,
  TokenSaveCitationCheck,
  TokenSaveDiffEntry,
  TokenSaveDigest,
  TokenSaveGitDiffMeta,
  TokenSaveGitDiffMode,
  TokenSaveHandoffMeta,
  TokenSaveHeading,
  TokenSaveLedger,
  TokenSaveModePreference,
  TokenSaveOutputFormat,
  TokenSavePackZipOption,
  TokenSavePriority,
  TokenSaveStagedFile,
  TokenSaveTaskType,
} from "./types.js";
import {
  DIRECT_UPLOAD_EXTS,
  EXCLUDED_DIRS,
  TEXT_CODE_EXTS,
  decodeBufferSafe,
  estimateTokens,
  findSubdirBasenameMatches,
  isLikelyBinaryFile,
  isSensitiveFile,
  isShortModelRefusal,
  validateRelativeStagePath,
} from "./tokensave/shared.js";
import {
  buildZipBuffer,
  extractSafeZipToStage,
} from "./tokensave/zip-utils.js";
import {
  auditReportCitations,
  auditStagedFiles,
} from "./tokensave/verify-audit.js";
import {
  extractFencedFileBlocks,
  extractFencedPatchBlocks,
} from "./tokensave/patch-apply.js";

export { writeBufferAtomic, writeTextAtomic };
export * from "./tokensave/shared.js";
export * from "./tokensave/zip-utils.js";
export * from "./tokensave/handoff-diff.js";
export * from "./tokensave/verify-audit.js";
export * from "./tokensave/patch-apply.js";

const DIR_SCAN_LOW_SIGNAL_EXTS = new Set([
  ".tscn",
  ".tres",
  ".import",
  ".lock",
  ".map",
]);

const DIR_SCAN_LOW_SIGNAL_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
]);

function isLowSignalDirScanFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (DIR_SCAN_LOW_SIGNAL_NAMES.has(base)) return true;
  if (base.endsWith(".min.js") || base.endsWith(".min.css")) return true;
  const ext = path.extname(base);
  return DIR_SCAN_LOW_SIGNAL_EXTS.has(ext);
}

/**
 * Dynamically size hard ceiling and idle-stall watchdog by mode and bundle workload.
 */
export function computeTokenSaveTimeoutBudget(options: {
  mode: InteractionMode;
  hasZip?: boolean;
  bundleBytes?: number;
  bundleFileCount?: number;
  explicitTimeoutMs?: number;
}): { timeoutMs: number; idleTimeoutMs: number } {
  if (typeof options.explicitTimeoutMs === "number" && Number.isFinite(options.explicitTimeoutMs)) {
    const clamped = Math.max(30_000, Math.min(1_800_000, Math.floor(options.explicitTimeoutMs)));
    return {
      timeoutMs: clamped,
      idleTimeoutMs: Math.min(clamped, 210_000),
    };
  }
  if (options.mode === "deep_research") {
    return { timeoutMs: 900_000, idleTimeoutMs: 240_000 };
  }
  if (options.mode === "task") {
    const heavy =
      Boolean(options.hasZip) &&
      ((options.bundleBytes ?? 0) > 200 * 1024 || (options.bundleFileCount ?? 0) > 25);
    return heavy
      ? { timeoutMs: 720_000, idleTimeoutMs: 210_000 }
      : { timeoutMs: 600_000, idleTimeoutMs: 180_000 };
  }
  if (options.mode === "video") {
    return { timeoutMs: 600_000, idleTimeoutMs: 210_000 };
  }
  return { timeoutMs: 360_000, idleTimeoutMs: 150_000 };
}

function matchesSimpleExclude(relPath: string, excludeGlobs: string[]): boolean {
  if (excludeGlobs.length === 0) return false;
  const normalized = relPath.replace(/\\/g, "/");
  for (const raw of excludeGlobs) {
    const pat = raw.trim().replace(/\\/g, "/");
    if (!pat) continue;
    const escaped = pat
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "<<<DOUBLE_STAR>>>")
      .replace(/\*/g, "[^/]*")
      .replace(/<<<DOUBLE_STAR>>>/g, ".*");
    const re = new RegExp(`(^|/)${escaped}(/|$)`, "i");
    if (re.test(normalized)) return true;
  }
  return false;
}

export function resolveTokenSaveModelDefaults(options: {
  actualMode: InteractionMode;
  explicitModel?: string;
  explicitThinkingLevel?: ThinkingLevel;
  hasAttachments?: boolean;
  priority?: TokenSavePriority;
  config?: Partial<BridgeConfig>;
}): {
  model?: string;
  thinkingLevel?: ThinkingLevel;
} {
  const explicitModel = options.explicitModel?.trim() || undefined;
  const explicitThinking = options.explicitThinkingLevel;
  const priority: TokenSavePriority = options.priority ?? "balanced";

  if (options.actualMode === "chat") {
    // Empirical rule: Gemini Web 4 Neon ("Deeper analysis") stalls indefinitely in <pending-response>
    // when Chat mode uploads attachments (.md/.png). Use Auto for Chat+Attachments unless user explicitly overrides,
    // and lock 4 Neon + High thinking level by default for attachment-free Chat tasks (0 extra AGY tokens).
    if (options.hasAttachments && !explicitModel) {
      return {
        model: "Auto",
        thinkingLevel: undefined,
      };
    }
    const defaultChatModel = options.config?.tokenSaveDefaultChatModel?.trim() || "Deeper analysis";
    const defaultChatThinking: ThinkingLevel = options.config?.tokenSaveDefaultChatThinkingLevel ?? "high";
    const resolvedModel = explicitModel ?? defaultChatModel;
    const isNeonTarget = /deeper analysis|neon/i.test(resolvedModel);
    return {
      model: resolvedModel,
      thinkingLevel: explicitThinking ?? (isNeonTarget ? defaultChatThinking : undefined),
    };
  }

  if (options.actualMode === "task") {
    const defaultTaskModel = options.config?.tokenSaveDefaultTaskModel?.trim() || "Deeper analysis";
    return {
      model: explicitModel ?? defaultTaskModel,
      thinkingLevel: explicitThinking,
    };
  }

  return {
    model: explicitModel,
    thinkingLevel: explicitThinking,
  };
}

export function resolveTokenSaveRoute(options: {
  taskType: TokenSaveTaskType;
  requestedMode?: TokenSaveModePreference;
  priority?: TokenSavePriority;
  hasContextFiles?: boolean;
  hasZipAttachment?: boolean;
  bundleBytes?: number;
  bundleFileCount?: number;
  directFileCount?: number;
  diffChangedLines?: number;
  hasExtraContextPaths?: boolean;
  extractFiles?: boolean;
  previousConversationMode?: InteractionMode;
}): {
  primaryMode: InteractionMode;
  fallbackToChatAllowed: boolean;
  reason: string;
} {
  const req = options.requestedMode ?? "auto";
  if (req !== "auto") {
    return {
      primaryMode: req,
      fallbackToChatAllowed: false,
      reason: `explicit_mode:${req}`,
    };
  }

  if (options.hasZipAttachment) {
    return {
      primaryMode: "task",
      fallbackToChatAllowed: true,
      reason: "auto_zip_artifact_task",
    };
  }

  const priority: TokenSavePriority = options.priority ?? "balanced";
  const hasAttachments = Boolean(options.hasContextFiles);
  const bundleBytes = typeof options.bundleBytes === "number" && Number.isFinite(options.bundleBytes)
    ? Math.max(0, options.bundleBytes)
    : 0;
  const bundleFileCount =
    typeof options.bundleFileCount === "number" && Number.isFinite(options.bundleFileCount)
      ? Math.max(0, options.bundleFileCount)
      : 0;
  const directFileCount =
    typeof options.directFileCount === "number" && Number.isFinite(options.directFileCount)
      ? Math.max(0, options.directFileCount)
      : 0;
  const totalFileCount = bundleFileCount + directFileCount;
  const extractFiles = options.extractFiles === true;

  // Conversation continuity: preserve existing thread mode when continuing a session
  // unless quality priority demands task for newly attached heavy context.
  if (
    options.previousConversationMode === "chat" ||
    options.previousConversationMode === "task"
  ) {
    const upgradeChatToTask =
      options.previousConversationMode === "chat" &&
      priority === "quality" &&
      hasAttachments &&
      bundleBytes > 40 * 1024;
    if (!upgradeChatToTask) {
      return {
        primaryMode: options.previousConversationMode,
        fallbackToChatAllowed: options.previousConversationMode === "task",
        reason: `auto_continue_prev_${options.previousConversationMode}`,
      };
    }
  }

  switch (options.taskType) {
    case "research":
      return {
        primaryMode: hasAttachments ? "task" : "deep_research",
        fallbackToChatAllowed: true,
        reason: hasAttachments
          ? "auto_research_with_local_files_via_task"
          : "auto_research_web_deep_research",
      };

    case "review": {
      if (priority === "quality") {
        return {
          primaryMode: "task",
          fallbackToChatAllowed: true,
          reason: "auto_review_quality_task_neon",
        };
      }
      const isMediumPureDiff =
        typeof options.diffChangedLines === "number" &&
        Number.isFinite(options.diffChangedLines) &&
        options.diffChangedLines < 500 &&
        !options.hasExtraContextPaths;
      if (isMediumPureDiff) {
        return {
          primaryMode: "chat",
          fallbackToChatAllowed: false,
          reason: "auto_review_medium_diff_fast_chat",
        };
      }
      if (priority === "speed" && bundleBytes <= 60 * 1024) {
        return {
          primaryMode: "chat",
          fallbackToChatAllowed: false,
          reason: "auto_review_speed_fast_chat",
        };
      }
      return {
        primaryMode: "task",
        fallbackToChatAllowed: true,
        reason: "auto_review_prefer_task",
      };
    }

    case "visual_qa": {
      const hasHeavyCodeBundle = bundleFileCount > 0 && bundleBytes > 40 * 1024;
      if (priority === "quality" || hasHeavyCodeBundle) {
        return {
          primaryMode: "task",
          fallbackToChatAllowed: true,
          reason: hasHeavyCodeBundle
            ? "auto_visual_qa_heavy_code_bundle_task"
            : "auto_visual_qa_quality_task",
        };
      }
      return {
        primaryMode: "chat",
        fallbackToChatAllowed: false,
        reason: "auto_visual_qa_fast_chat",
      };
    }

    case "summarize": {
      const isLargeBundle = bundleBytes > 120 * 1024 || totalFileCount > 10;
      if (priority === "quality" || (priority !== "speed" && isLargeBundle)) {
        return {
          primaryMode: "task",
          fallbackToChatAllowed: true,
          reason: isLargeBundle
            ? "auto_summarize_large_bundle_task"
            : "auto_summarize_quality_task",
        };
      }
      return {
        primaryMode: "chat",
        fallbackToChatAllowed: false,
        reason: "auto_summarize_fast_chat",
      };
    }

    case "transform": {
      const isLargeBundle = bundleBytes > 80 * 1024 || totalFileCount > 8;
      if (extractFiles || priority === "quality" || (priority !== "speed" && isLargeBundle)) {
        return {
          primaryMode: "task",
          fallbackToChatAllowed: true,
          reason: extractFiles
            ? "auto_transform_extract_files_task"
            : isLargeBundle
              ? "auto_transform_large_bundle_task"
              : "auto_transform_quality_task",
        };
      }
      return {
        primaryMode: "chat",
        fallbackToChatAllowed: false,
        reason: "auto_transform_fast_chat",
      };
    }

    case "code": {
      if (
        priority === "speed" &&
        !extractFiles &&
        (!hasAttachments || (bundleBytes <= 15 * 1024 && totalFileCount <= 1))
      ) {
        return {
          primaryMode: "chat",
          fallbackToChatAllowed: false,
          reason: "auto_code_speed_small_chat",
        };
      }
      return {
        primaryMode: "task",
        fallbackToChatAllowed: true,
        reason: "auto_code_prefer_task",
      };
    }

    case "handoff": {
      if (priority === "speed" && !extractFiles && bundleBytes > 0 && bundleBytes <= 15 * 1024) {
        return {
          primaryMode: "chat",
          fallbackToChatAllowed: false,
          reason: "auto_handoff_speed_small_chat",
        };
      }
      return {
        primaryMode: "task",
        fallbackToChatAllowed: true,
        reason: "auto_handoff_prefer_task",
      };
    }

    case "analyze":
    case "draft":
    case "general":
    default: {
      // Pure text (no attachments) & no file extraction: Chat + 4 Neon + High matches Task depth
      // while preserving scarce Pro Task quota.
      if (!hasAttachments && !extractFiles) {
        return {
          primaryMode: "chat",
          fallbackToChatAllowed: false,
          reason: `auto_${options.taskType}_text_only_chat_neon`,
        };
      }
      if (
        priority === "speed" &&
        !extractFiles &&
        bundleBytes <= 25 * 1024 &&
        totalFileCount <= 3
      ) {
        return {
          primaryMode: "chat",
          fallbackToChatAllowed: false,
          reason: `auto_${options.taskType}_speed_small_chat`,
        };
      }
      return {
        primaryMode: "task",
        fallbackToChatAllowed: true,
        reason: `auto_${options.taskType}_prefer_task`,
      };
    }
  }
}

export interface PrepareContextOptions {
  contextPaths?: string[];
  workspaceRoot?: string;
  excludeGlobs?: string[];
  maxBundleKb?: number;
  packZip?: TokenSavePackZipOption;
  taskType?: TokenSaveTaskType;
  previousFileHashes?: Record<string, string>;
  forceReupload?: boolean;
  outDir: string;
}

function getRelativeInsideDir(baseDir: string, targetPath: string): string | null {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, "/");
}

function findCommonAncestorDir(filePaths: string[]): string | null {
  if (filePaths.length < 2) return null;
  const parsedList = filePaths.map((p) => {
    const dir = path.dirname(path.resolve(p));
    const parsed = path.parse(dir);
    const tail = dir.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
    return { root: parsed.root, segments: tail };
  });
  const firstRoot = parsedList[0].root;
  const eq = (a: string, b: string): boolean =>
    process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!parsedList.every((p) => eq(p.root, firstRoot))) {
    return null;
  }
  const common: string[] = [];
  const minLen = Math.min(...parsedList.map((p) => p.segments.length));
  for (let i = 0; i < minLen; i += 1) {
    const seg = parsedList[0].segments[i];
    if (parsedList.every((p) => eq(p.segments[i], seg))) {
      common.push(seg);
    } else {
      break;
    }
  }
  if (common.length === 0) return null;
  return path.join(firstRoot, ...common);
}

function scoreContextFilePriority(displayPath: string): number {
  const norm = displayPath.toLowerCase().replace(/\\/g, "/");
  const base = path.posix.basename(norm);
  if (["package.json", "tsconfig.json", "pyproject.toml", "cargo.toml", "go.mod"].includes(base)) return 10;
  if (/^(index|main|app|server|daemon|cli)\.(ts|tsx|js|jsx|py|go|rs)$/.test(base)) return 20;
  if (norm.includes("/src/") || norm.startsWith("src/")) return 30;
  if (norm.endsWith(".md") && !norm.includes("test")) return 50;
  if (norm.includes("/test") || norm.includes(".test.") || norm.includes(".spec.")) return 80;
  if (base.endsWith("-lock.json") || base.endsWith(".lock")) return 95;
  return 40;
}

export function prepareContextUpload(options: PrepareContextOptions): TokenSaveBundleReport {
  const rawPaths = options.contextPaths ?? [];
  const excludeGlobs = options.excludeGlobs ?? [];
  const maxBundleBytes = Math.min(2048, Math.max(16, options.maxBundleKb ?? 512)) * 1024;
  // Align with Google Gemini Web app hard cap: max 10 uploaded files per prompt (100MB/file; cap 50MB locally for stability)
  const MAX_WEB_UPLOAD_FILES = 10;
  const maxDirectFileBytes = 50 * 1024 * 1024;

  const bundledFiles: TokenSaveBundleReport["bundledFiles"] = [];
  const directFiles: TokenSaveBundleReport["directFiles"] = [];
  const directCandidates: Array<{ resolved: string; displayPath: string; bytes: number }> = [];
  const skippedFiles: TokenSaveBundleReport["skippedFiles"] = [];
  let lowSignalExcludedCount = 0;
  const seenResolved = new Set<string>();
  const textCandidates: Array<{ resolved: string; displayPath: string }> = [];

  const collectFile = (resolved: string, displayPath: string, fromDirScan: boolean): void => {
    const key = resolved.toLowerCase();
    if (seenResolved.has(key)) return;
    seenResolved.add(key);

    if (matchesSimpleExclude(displayPath, excludeGlobs)) {
      skippedFiles.push({ path: displayPath, reason: "匹配 exclude_globs 排除规则" });
      return;
    }

    if (fromDirScan && isLowSignalDirScanFile(resolved)) {
      lowSignalExcludedCount += 1;
      skippedFiles.push({ path: displayPath, reason: "目录扫描自动跳过低信号/锁/场景文件（显式指定单文件路径可强制纳入）" });
      return;
    }

    const sensitiveReason = isSensitiveFile(resolved, fromDirScan);
    if (sensitiveReason) {
      skippedFiles.push({ path: displayPath, reason: sensitiveReason });
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      skippedFiles.push({ path: displayPath, reason: "无法读取文件状态" });
      return;
    }
    if (!stat.isFile()) return;

    const ext = path.extname(resolved).toLowerCase();
    if (DIRECT_UPLOAD_EXTS.has(ext)) {
      if (stat.size > maxDirectFileBytes) {
        skippedFiles.push({ path: displayPath, reason: "单个直传文件超过 50MB 上限" });
        return;
      }
      directCandidates.push({ resolved, displayPath, bytes: stat.size });
      return;
    }

    if (!TEXT_CODE_EXTS.has(ext) && isLikelyBinaryFile(resolved)) {
      skippedFiles.push({ path: displayPath, reason: "跳过不支持的二进制文件" });
      return;
    }

    textCandidates.push({ resolved, displayPath });
  };

  const walkDir = (dirPath: string, rootLabel: string, baseDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      skippedFiles.push({ path: dirPath, reason: "目录不可读" });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith(".git")) {
          continue;
        }
        walkDir(path.join(dirPath, entry.name), rootLabel, baseDir);
      } else if (entry.isFile()) {
        const full = path.join(dirPath, entry.name);
        const rel = path.relative(baseDir, full).replace(/\\/g, "/");
        collectFile(full, `${rootLabel}/${rel}`, true);
      }
    }
  };

  const resolvedWs = options.workspaceRoot?.trim() ? path.resolve(options.workspaceRoot.trim()) : undefined;
  const resolvedOutDir = path.resolve(options.outDir);
  const resolvedEntries: Array<{ resolved: string; isDir: boolean }> = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved)) {
      skippedFiles.push({ path: trimmed, reason: "路径不存在" });
      continue;
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      resolvedEntries.push({ resolved, isDir: true });
    } else if (stat.isFile()) {
      resolvedEntries.push({ resolved, isDir: false });
    }
  }

  const unanchoredFiles = resolvedEntries
    .filter((e) => {
      if (e.isDir) return false;
      if (getRelativeInsideDir(resolvedOutDir, e.resolved)) return false;
      if (resolvedWs && getRelativeInsideDir(resolvedWs, e.resolved)) return false;
      return true;
    })
    .map((e) => e.resolved);
  const commonSingleFileDir = findCommonAncestorDir(unanchoredFiles);

  const usedDisplayKeys = new Set<string>();
  const ensureUniqueDisplayPath = (resolved: string, initialDisplay: string): string => {
    let candidate = initialDisplay.replace(/\\/g, "/");
    if (!usedDisplayKeys.has(candidate.toLowerCase())) {
      usedDisplayKeys.add(candidate.toLowerCase());
      return candidate;
    }
    const parts = path.dirname(resolved).split(/[\\/]+/).filter(Boolean);
    const base = path.basename(resolved);
    for (let take = 1; take <= Math.min(parts.length, 4); take += 1) {
      const alt = `${parts.slice(parts.length - take).join("/")}/${base}`;
      if (!usedDisplayKeys.has(alt.toLowerCase())) {
        usedDisplayKeys.add(alt.toLowerCase());
        return alt;
      }
    }
    let idx = 2;
    const ext = path.posix.extname(candidate);
    const stem = ext ? candidate.slice(0, -ext.length) : candidate;
    while (usedDisplayKeys.has(`${stem}_${idx}${ext}`.toLowerCase())) {
      idx += 1;
    }
    candidate = `${stem}_${idx}${ext}`;
    usedDisplayKeys.add(candidate.toLowerCase());
    return candidate;
  };

  for (const entry of resolvedEntries) {
    if (entry.isDir) {
      walkDir(entry.resolved, path.basename(entry.resolved) || "dir", entry.resolved);
    } else {
      let displayPath: string;
      if (getRelativeInsideDir(resolvedOutDir, entry.resolved)) {
        displayPath = path.basename(entry.resolved);
      } else {
        const wsRel = resolvedWs ? getRelativeInsideDir(resolvedWs, entry.resolved) : null;
        if (wsRel) {
          displayPath = wsRel;
        } else if (commonSingleFileDir) {
          displayPath = getRelativeInsideDir(commonSingleFileDir, entry.resolved) ?? path.basename(entry.resolved);
        } else {
          displayPath = path.basename(entry.resolved);
        }
      }
      collectFile(entry.resolved, ensureUniqueDisplayPath(entry.resolved, displayPath), false);
    }
  }

  // Prioritize core config/entry/src files ahead of tests/locks so truncation never drops critical code first
  textCandidates.sort((a, b) => {
    const diff = scoreContextFilePriority(a.displayPath) - scoreContextFilePriority(b.displayPath);
    return diff !== 0 ? diff : a.displayPath.localeCompare(b.displayPath);
  });

  // Compute SHA-256 hashes and deduplicate unchanged files on multi-turn conversation continuation
  const fileHashes: Record<string, string> = {};
  const prevHashes = !options.forceReupload ? options.previousFileHashes : undefined;
  let dedupSkippedCount = 0;
  const activeTextCandidates: Array<{ resolved: string; displayPath: string; buf: Buffer }> = [];
  let rawCandidateBytes = 0;

  for (const item of textCandidates) {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(item.resolved);
    } catch {
      skippedFiles.push({ path: item.displayPath, reason: "文本读取失败" });
      continue;
    }
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    fileHashes[item.displayPath] = sha;
    if (prevHashes && prevHashes[item.displayPath] === sha) {
      dedupSkippedCount += 1;
      skippedFiles.push({ path: item.displayPath, reason: "续聊未变更（沿用历史会话附件）" });
      continue;
    }
    activeTextCandidates.push({ ...item, buf });
    rawCandidateBytes += buf.length;
  }

  const shouldAutoZip =
    options.packZip === "auto" &&
    (options.taskType === "code" || options.taskType === "analyze") &&
    (activeTextCandidates.length >= 8 || rawCandidateBytes > 180 * 1024);
  const useZip = options.packZip === true || shouldAutoZip;

  // Reserve 1 upload slot when text/code bundle (.md or .zip) will be attached so total uploadFiles never exceeds Gemini Web's 10-file hard limit
  const maxDirectSlots = activeTextCandidates.length > 0 ? MAX_WEB_UPLOAD_FILES - 1 : MAX_WEB_UPLOAD_FILES;
  for (const dc of directCandidates) {
    if (directFiles.length >= maxDirectSlots) {
      skippedFiles.push({
        path: dc.displayPath,
        reason: `超出 Gemini 网页端单次最多 ${MAX_WEB_UPLOAD_FILES} 个附件上限（当前可用直传槽位 ${maxDirectSlots}，建议分批上传）`,
      });
      continue;
    }
    directFiles.push({ path: dc.resolved, bytes: dc.bytes });
  }

  const chunks: string[] = [];
  let usedBytes = 0;
  let totalInputBytes = 0;

  for (const d of directFiles) {
    totalInputBytes += d.bytes;
  }

  for (const item of activeTextCandidates) {
    const rawText = decodeBufferSafe(item.buf).replace(/^\uFEFF/, "");
    const lines = rawText.split(/\r?\n/);
    if (useZip) {
      totalInputBytes += item.buf.length;
      bundledFiles.push({
        path: item.displayPath,
        bytes: item.buf.length,
        lines: lines.length,
        resolvedPath: item.resolved,
      });
      continue;
    }

    const numbered = lines.map((line, idx) => `${idx + 1}: ${line}`).join("\n");
    const header = `\n=== FILE: ${item.displayPath} (lines 1..${lines.length}) ===\n`;
    const fullSection = `${header}${numbered}\n`;
    const sectionBytes = Buffer.byteLength(fullSection, "utf8");

    if (usedBytes + sectionBytes <= maxBundleBytes) {
      chunks.push(fullSection);
      usedBytes += sectionBytes;
      totalInputBytes += Buffer.byteLength(rawText, "utf8");
      bundledFiles.push({
        path: item.displayPath,
        bytes: Buffer.byteLength(rawText, "utf8"),
        lines: lines.length,
        resolvedPath: item.resolved,
      });
    } else {
      const remaining = maxBundleBytes - usedBytes - Buffer.byteLength(header, "utf8") - 128;
      if (remaining > 512) {
        const sliced = Buffer.from(numbered, "utf8").subarray(0, remaining).toString("utf8");
        const partial = `${header}${sliced}\n...[TRUNCATED due to max_bundle_kb=${Math.round(maxBundleBytes / 1024)}KB]\n`;
        chunks.push(partial);
        usedBytes += Buffer.byteLength(partial, "utf8");
        totalInputBytes += remaining;
        bundledFiles.push({
          path: item.displayPath,
          bytes: remaining,
          lines: sliced.split(/\r?\n/).length,
          truncated: true,
          resolvedPath: item.resolved,
        });
      } else {
        skippedFiles.push({
          path: item.displayPath,
          reason: `超出上下文打包体积上限 (${Math.round(maxBundleBytes / 1024)}KB)`,
        });
      }
    }
  }

  const uploadFiles: string[] = directFiles.map((d) => d.path);
  let bundleFilePath: string | undefined;
  let bundleFormat: "markdown" | "zip" | undefined;

  if (useZip && activeTextCandidates.length > 0) {
    ensureDir(options.outDir);
    const zipEntries: Array<{ name: string; data: Buffer }> = [];
    let zipTotalBytes = 0;
    const maxZipBytes = 15 * 1024 * 1024;
    for (const item of activeTextCandidates) {
      if (zipTotalBytes + item.buf.length > maxZipBytes) {
        skippedFiles.push({ path: item.displayPath, reason: "超出 ZIP 打包 15MB 上限" });
        continue;
      }
      zipEntries.push({ name: item.displayPath, data: item.buf });
      zipTotalBytes += item.buf.length;
    }
    if (zipEntries.length > 0) {
      bundleFilePath = path.join(options.outDir, "context-codebase.zip");
      writeBufferAtomic(bundleFilePath, buildZipBuffer(zipEntries));
      uploadFiles.unshift(bundleFilePath);
      bundleFormat = "zip";
    }
  } else if (chunks.length > 0) {
    ensureDir(options.outDir);
    bundleFilePath = path.join(options.outDir, "context-bundle.md");
    const manifestHeader = [
      "# Context Bundle",
      `Included text/code files: ${bundledFiles.length}`,
      ...bundledFiles.map(
        (f) => `- ${f.path} (${f.lines} lines, ${f.bytes} bytes${f.truncated ? ", truncated" : ""})`,
      ),
      "",
    ].join("\n");
    writeTextAtomic(bundleFilePath, manifestHeader + chunks.join("\n"));
    uploadFiles.unshift(bundleFilePath);
    bundleFormat = "markdown";
  }

  const bundleTextTokens = useZip
    ? Math.max(1, Math.round(totalInputBytes / 3.2))
    : chunks.reduce((acc, c) => acc + estimateTokens(c), 0);
  // Conservative estimate for directly uploaded PDF/Doc/CSV/Image files (~1500 tokens each, capped)
  const directTokens = directFiles.reduce(
    (acc, d) => acc + Math.min(8000, Math.max(800, Math.round(d.bytes / 120))),
    0,
  );

  const oversizedWarning =
    bundledFiles.length > 40 || totalInputBytes > 400 * 1024
      ? `本次打包共 ${bundledFiles.length} 个文件（${Math.round(totalInputBytes / 1024)} KB），网页端深度分析预计耗时 4~8 分钟；若仅需定位特定模块，建议缩小 --context-path 至核心文件以提速。`
      : undefined;

  return {
    uploadFiles,
    bundleFilePath,
    ...(bundleFormat ? { format: bundleFormat } : {}),
    bundledFiles,
    directFiles,
    skippedFiles,
    ...(dedupSkippedCount > 0 ? { dedupSkippedCount } : {}),
    ...(lowSignalExcludedCount > 0 ? { lowSignalExcludedCount } : {}),
    ...(oversizedWarning ? { oversizedWarning } : {}),
    ...(Object.keys(fileHashes).length > 0 ? { fileHashes } : {}),
    totalInputBytes,
    estimatedInputTokensOffloaded: bundleTextTokens + directTokens,
  };
}

export function buildTokenSavePrompt(options: {
  goal: string;
  taskType: TokenSaveTaskType;
  extractFiles?: boolean;
  outputFormat?: TokenSaveOutputFormat;
  goalRound?: number;
  exitCriteria?: string[];
  bundle?: TokenSaveBundleReport;
  languageHint?: string;
}): string {
  const lines: string[] = [];
  lines.push(options.goal.trim());
  lines.push("");
  lines.push("---");
  lines.push("Output Contract (follow strictly so downstream automation can parse reliably):");
  if (options.outputFormat === "json") {
    lines.push(
      "1. Output ONE valid, strictly formatted ```json ... ``` fenced block containing the complete structured result (no comments or trailing commas).",
    );
  } else {
    lines.push(
      "1. Start your response with a `## Executive Summary` section containing 3-5 concise bullet points summarizing the conclusion, key deliverables, and any risks.",
    );
  }
  if (options.bundle?.dedupSkippedCount && options.bundle.dedupSkippedCount > 0) {
    lines.push(
      `   - Incremental context note: ${options.bundle.dedupSkippedCount} unchanged file(s) from earlier turns in this conversation were not re-uploaded; continue referencing them from prior conversation history.`,
    );
  }

  if (options.bundle && (options.bundle.bundledFiles.length > 0 || options.bundle.directFiles.length > 0)) {
    const hasZip = options.bundle.uploadFiles.some((f) => f.toLowerCase().endsWith(".zip"));
    lines.push(
      `2. Ground your analysis strictly in the uploaded context (${options.bundle.bundledFiles.length} bundled text/code file(s) and ${options.bundle.directFiles.length} direct attachment(s)). Cite concrete filenames and line numbers where helpful.`,
    );
    if (hasZip) {
      if (options.taskType === "code" && options.extractFiles) {
        lines.push(
          "   - A `.zip` codebase archive is attached for read-only inspection: unpack and read its exact directory tree/line numbers in your workspace, then deliver ALL code changes inline as minimal `patch:<relpath>` blocks (use `file:<relpath>` ONLY for newly created or small files). Do NOT waste steps rebuilding/re-testing or re-packaging a `.zip` archive merely to deliver source code edits unless the goal explicitly asks for a generated binary or downloadable archive.",
        );
      } else {
        lines.push(
          "   - A `.zip` codebase archive is attached: you may unpack and inspect/modify its real directory tree directly inside your Task workspace, and deliver either downloadable modified files/zip (preserving relative paths) or a downloadable `.md` guide alongside inline `file:<relpath>` / `patch:<relpath>` blocks.",
        );
      }
    }
  }

  if (options.goalRound !== undefined) {
    lines.push(
      `   - Goal Convergence Round #${options.goalRound}: Clearly separate CONFIRMED root causes (with minimal \`patch:<relpath>\` / \`file:<relpath>\` fixes) from UNVERIFIED suspicions. If critical files or runtime probe outputs are missing to diagnose with high confidence, emit a \`\`\`need_files\`\`\` block (one relative file path or read-only probe request per line) instead of guessing.`,
    );
    if (options.exitCriteria && options.exitCriteria.length > 0) {
      lines.push(`   - Objective Exit Gate: ${options.exitCriteria.join(" | ")}`);
    }
  }

  if (options.taskType === "code" && options.extractFiles) {
    lines.push(
      "3. Prefer minimal `patch:<relative/path>` fenced blocks (exact `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE` hunks) for edits to existing files. Use a complete `file:<relative/path>` fenced block (e.g., ```ts file:src/example.ts) ONLY for newly created files or small full rewrites.",
    );
    lines.push(
      "4. NEVER use lazy ellipsis or truncation placeholders such as `// ... existing code ...`, `# ... unchanged ...`, or `/* rest omitted */`. Every `file:` block must be complete and syntactically valid; every `patch:` SEARCH block must match verbatim.",
    );
    lines.push(
      "5. Strictly match real exported types, function signatures, and import paths from the uploaded context files; do NOT invent unverified APIs or drop existing behavior. Include targeted unit-test cases or edge-case assertions for new logic.",
    );
  } else if (options.taskType === "visual_qa") {
    lines.push(
      "3. Act as a senior visual QA & game/UI art director auditing ALL uploaded screenshots. Group findings strictly by severity (`### P0 Visual Blockers`, `### P1 Polish Issues`, `### P2 Minor`), citing exact screenshot filenames.",
    );
    lines.push(
      "4. Inspect lighting/shadows, clipping/z-fighting, geometry/silhouette fidelity, HUD/UI alignment, contrast/readability, and visual regressions. For each P0/P1 issue, provide concrete rendering/shader/UI code areas to check.",
    );
  } else if (options.taskType === "code") {
    lines.push(
      "3. Provide exact target filenames, concrete code blocks or diffs strictly matching the uploaded contract/types, and edge-case test guidance without lazy placeholders.",
    );
  } else if (options.taskType === "handoff") {
    lines.push(
      "3. Strictly continue from the attached `HANDOFF.md` context without redoing already-completed work. Respect prior architectural decisions and constraints.",
    );
    lines.push(
      "4. End with a `## Handoff Back Summary` section listing: (a) what was completed in this turn, (b) exact files/artifacts produced or modified, and (c) concrete next actions for Antigravity to resume seamlessly.",
    );
  } else if (options.taskType === "review") {
    lines.push(
      "3. Act as an adversarial senior code reviewer inspecting the attached `git-diff.patch` and context files. Group findings strictly by severity (`### P0 Critical`, `### P1 High`, `### P2 Medium/Low`), citing exact filenames, function names, and line numbers.",
    );
    lines.push(
      "4. Focus on real bugs, concurrency races, security/path-traversal gaps, resource leaks, and missing edge-case tests. For each P0/P1 finding, give a minimal concrete fix and verification hint; do NOT invent issues about unshown files or write generic filler.",
    );
  } else if (options.taskType === "summarize") {
    lines.push(
      "3. Focus on high-signal extraction: key facts, quantitative metrics, decisions, risks, and action items.",
    );
  } else if (options.taskType === "transform") {
    lines.push(
      "3. Produce the complete transformed result cleanly without skipping sections or adding conversational filler.",
    );
  } else {
    lines.push(
      "3. Organize the main body with clear `##` and `###` Markdown headings so specific sections can be indexed directly.",
    );
  }

  lines.push(
    "End with a brief `## Verification Checklist` listing key invariants, assumptions, or self-checks performed.",
  );

  return lines.join("\n");
}

export function extractMarkdownHeadings(markdown: string, limit = 30): TokenSaveHeading[] {
  const headings: TokenSaveHeading[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = trimmed.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) {
      headings.push({
        level: m[1].length,
        title: m[2].replace(/\s+#+$/, "").trim(),
        line: i + 1,
      });
      if (headings.length >= limit) break;
    }
  }
  return headings;
}

export function extractExecutiveSummary(markdown: string, maxChars = 1000): string {
  const trimmed = markdown.trim();
  if (!trimmed) return "";

  const execMatch = trimmed.match(
    /(?:^|\n)##\s+(?:Executive Summary|执行摘要|核心摘要|摘要)\s*\n([\s\S]*?)(?=\n##\s+|$)/i,
  );
  if (execMatch && execMatch[1].trim().length > 20) {
    const body = execMatch[1].trim();
    return body.length > maxChars ? `${body.slice(0, maxChars - 3).trim()}...` : body;
  }

  // Fallback: leading non-empty paragraphs
  const cleaned = trimmed.replace(/^Gemini said\s*\n+/i, "").trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 3).trim()}...` : cleaned;
}

export function extractMarkdownSection(
  markdown: string,
  headingQuery: string,
  maxChars = 6000,
): { found: boolean; matchedHeading?: string; level?: number; content: string; truncated: boolean } {
  const query = headingQuery.trim().toLowerCase();
  if (!query) {
    return { found: false, content: "", truncated: false };
  }
  const lines = markdown.split(/\r?\n/);
  let startIdx = -1;
  let startLevel = 0;
  let matchedHeading = "";
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!m) continue;
    if (m[2].toLowerCase().includes(query)) {
      startIdx = i;
      startLevel = m[1].length;
      matchedHeading = m[2].trim();
      break;
    }
  }
  if (startIdx < 0) {
    return { found: false, content: "", truncated: false };
  }
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (m && m[1].length <= startLevel) {
      endIdx = i;
      break;
    }
  }
  const raw = lines.slice(startIdx, endIdx).join("\n").trim();
  const limit = Math.max(200, Math.min(20_000, maxChars));
  if (raw.length > limit) {
    return {
      found: true,
      matchedHeading,
      level: startLevel,
      content: `${raw.slice(0, limit)}\n\n... [section truncated at ${limit} chars] ...`,
      truncated: true,
    };
  }
  return { found: true, matchedHeading, level: startLevel, content: raw, truncated: false };
}

export function extractJsonFromMarkdown(markdown: string): { valid: boolean; parsed?: unknown; rawJson?: string } {
  const fenceMatch = markdown.match(/```json\s*([\s\S]*?)\s*```/i);
  const candidate = (fenceMatch ? fenceMatch[1] : markdown).trim();
  if (!candidate) return { valid: false };
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return { valid: true, parsed, rawJson: JSON.stringify(parsed, null, 2) + "\n" };
  } catch {
    return { valid: false };
  }
}

export function materializeAndAuditOutput(options: {
  paths: BridgePaths;
  taskId: string;
  goal: string;
  taskType: TokenSaveTaskType;
  requestedMode: TokenSaveModePreference;
  actualMode: InteractionMode;
  routeReason?: string;
  modeFallback?: { requested: InteractionMode; actual: InteractionMode; reason: string };
  askResult: AskResult;
  bundle?: TokenSaveBundleReport;
  gitDiffMeta?: TokenSaveGitDiffMeta;
  handoffMeta?: TokenSaveHandoffMeta;
  outputPath?: string;
  outputFormat?: TokenSaveOutputFormat;
  extractFiles?: boolean;
  maxSummaryChars?: number;
  workspaceRoot?: string;
  bundledFileLineCounts?: Record<string, number>;
  offloadedInputTokensEst?: number;
}): TokenSaveDigest {
  const outDir = resolveOutputDir(options.paths, options.taskId);
  const fullParts: string[] = [];
  if (options.askResult.text.trim()) {
    fullParts.push(options.askResult.text.trim());
  }
  if (
    options.askResult.canvasText &&
    options.askResult.canvasText.trim() &&
    !options.askResult.text.includes(options.askResult.canvasText.trim().slice(0, 120))
  ) {
    fullParts.push("\n\n---\n\n## Canvas / Artifact Content\n\n" + options.askResult.canvasText.trim());
  }
  let fullMarkdown = fullParts.join("") + "\n";

  // Digest Task-generated downloadable files (.md/.txt guides, .zip codebases, standalone source files)
  const downloadedDocs: Array<{ name: string; localPath: string; bytes: number }> = [];
  const fileMediaAssets = (options.askResult.media ?? []).filter(
    (m) => m.kind === "file" && m.localPath && fs.existsSync(m.localPath),
  );
  for (const asset of fileMediaAssets) {
    const origName = asset.originalName || path.basename(asset.localPath);
    if (TRANSIENT_GEMINI_CODE_SNIPPET_RE.test(origName)) {
      continue;
    }
    const ext = path.extname(origName).toLowerCase();
    if (ext === ".md" || ext === ".txt" || ext === ".pdf" || ext === ".docx") {
      downloadedDocs.push({ name: origName, localPath: asset.localPath, bytes: asset.sizeBytes });
    }
  }
  // If Task put the full guide into a downloadable .md file and left only a brief chat note (<600 chars),
  // promote the downloaded .md document as the primary saved report so summary/headings stay rich.
  const largestMdDoc = downloadedDocs
    .filter((d) => d.name.toLowerCase().endsWith(".md"))
    .sort((a, b) => b.bytes - a.bytes)[0];
  if (largestMdDoc && fullMarkdown.trim().length < 600) {
    try {
      const mdBody = readTextUtf8Sig(largestMdDoc.localPath).trim();
      if (mdBody.length > fullMarkdown.trim().length) {
        fullMarkdown = fullMarkdown.trim()
          ? `${fullMarkdown.trim()}\n\n---\n\n<!-- Promoted from Task artifact: ${largestMdDoc.name} -->\n\n${mdBody}\n`
          : `${mdBody}\n`;
      }
    } catch {
      // keep original fullMarkdown
    }
  }

  const savedReportPath = options.outputPath?.trim()
    ? path.resolve(options.outputPath.trim())
    : path.join(outDir, "report.md");
  writeTextAtomic(savedReportPath, fullMarkdown);

  // Also keep a canonical copy in task output directory if user passed custom outputPath
  if (savedReportPath !== path.join(outDir, "report.md")) {
    writeTextAtomic(path.join(outDir, "report.md"), fullMarkdown);
  }

  const headings = extractMarkdownHeadings(fullMarkdown, 30);
  const summary = extractExecutiveSummary(fullMarkdown, options.maxSummaryChars ?? 1000);

  const reportIssues: TokenSaveAuditIssue[] = [];
  const trimmedBody = fullMarkdown.trim();
  if (trimmedBody.length < 30) {
    reportIssues.push({
      severity: "error",
      code: "EMPTY_OR_TOO_SHORT",
      message: `返回正文过短（${trimmedBody.length} 字符），可能未完成生成或发生异常。`,
    });
  }
  if (isShortModelRefusal(trimmedBody)) {
    reportIssues.push({
      severity: "error",
      code: "MODEL_REFUSAL",
      message: "检测到模型拒答话术，请检查提示词或上下文内容。",
    });
  }
  const fenceMatches = trimmedBody.match(/^(`{3,}|~{3,})/gm) ?? [];
  if (fenceMatches.length % 2 === 1) {
    reportIssues.push({
      severity: "warn",
      code: "UNCLOSED_CODE_FENCE",
      message: "检测到未闭合的代码围栏，输出可能在尾部发生截断。",
    });
  }

  const stagedFiles: TokenSaveStagedFile[] = [];
  let stagedDir: string | undefined;

  if (options.extractFiles) {
    const blocks = extractFencedFileBlocks(fullMarkdown);
    const patchBlocks = extractFencedPatchBlocks(fullMarkdown);
    stagedDir = path.join(outDir, "staged");
    ensureDir(stagedDir);

    const stagedRelLowerSet = new Set<string>();
    const markdownBaseSet = new Set<string>();
    const resolvedWsForStage = options.workspaceRoot?.trim() ? path.resolve(options.workspaceRoot.trim()) : undefined;

    for (const block of blocks) {
      if (block.error) {
        reportIssues.push({
          severity: "error",
          code: "UNCLOSED_FILE_BLOCK",
          file: block.relativePath,
          message: block.error,
        });
        continue;
      }
      try {
        const safeRel = validateRelativeStagePath(block.relativePath);
        const stagedPath = assertInsideBaseDir(stagedDir, path.join(stagedDir, safeRel));
        writeTextAtomic(stagedPath, block.content);
        stagedRelLowerSet.add(safeRel.toLowerCase());
        markdownBaseSet.add(path.posix.basename(safeRel).toLowerCase());
        stagedFiles.push({
          relativePath: safeRel,
          stagedPath,
          bytes: Buffer.byteLength(block.content, "utf8"),
          lines: block.content.split(/\r?\n/).length,
          ...(block.language ? { language: block.language } : {}),
          kind: "file",
          source: "markdown",
        });
      } catch (err) {
        reportIssues.push({
          severity: "error",
          code: "UNSAFE_STAGE_PATH",
          file: block.relativePath,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (patchBlocks.length > 0) {
      const patchDir = path.join(stagedDir, ".patches");
      ensureDir(patchDir);
      for (const pb of patchBlocks) {
        if (pb.error) {
          reportIssues.push({
            severity: "error",
            code: "INVALID_PATCH_BLOCK",
            file: pb.relativePath,
            message: pb.error,
          });
          continue;
        }
        try {
          const safeRel = validateRelativeStagePath(pb.relativePath);
          const stagedPatchPath = assertInsideBaseDir(patchDir, path.join(patchDir, `${safeRel}.patch.json`));
          const payload = JSON.stringify({ relativePath: safeRel, hunks: pb.hunks }, null, 2);
          writeTextAtomic(stagedPatchPath, payload);
          stagedRelLowerSet.add(safeRel.toLowerCase());
          markdownBaseSet.add(path.posix.basename(safeRel).toLowerCase());
          stagedFiles.push({
            relativePath: safeRel,
            stagedPath: stagedPatchPath,
            bytes: Buffer.byteLength(pb.rawBody, "utf8"),
            lines: pb.rawBody.split(/\r?\n/).length,
            ...(pb.language ? { language: pb.language } : {}),
            kind: "patch",
            source: "markdown",
          });
        } catch (err) {
          reportIssues.push({
            severity: "error",
            code: "UNSAFE_STAGE_PATH",
            file: pb.relativePath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Dual-track staging: also ingest Task-generated downloadable .zip codebases and standalone source files,
    // strictly giving priority to inline markdown patch:/file: blocks over download_zip.
    for (const asset of fileMediaAssets) {
      const origName = asset.originalName || path.basename(asset.localPath);
      if (TRANSIENT_GEMINI_CODE_SNIPPET_RE.test(origName)) {
        continue; // Skip transient Gemini Web code-block download snapshots (already extracted via fenced blocks)
      }
      const ext = path.extname(origName).toLowerCase();
      if (ext === ".zip") {
        const extracted = extractSafeZipToStage(asset.localPath, stagedDir);
        reportIssues.push(...extracted.issues);
        for (const sf of extracted.staged) {
          const lowerRel = sf.relativePath.toLowerCase();
          if (stagedRelLowerSet.has(lowerRel)) {
            continue;
          }
          if (!sf.relativePath.includes("/") && markdownBaseSet.has(lowerRel)) {
            reportIssues.push({
              severity: "warn",
              code: "ZIP_SHADOWED_BY_MARKDOWN_PATCH",
              file: sf.relativePath,
              message: `ZIP 内扁平条目 '${sf.relativePath}' 已被正文 patch:/file: 同名目标覆盖，已自动跳过以防在根目录新建重复文件。`,
            });
            continue;
          }
          if (
            resolvedWsForStage &&
            !sf.relativePath.includes("/") &&
            fs.existsSync(resolvedWsForStage) &&
            !fs.existsSync(path.join(resolvedWsForStage, sf.relativePath))
          ) {
            const subdirMatches = findSubdirBasenameMatches(resolvedWsForStage, sf.relativePath, 3);
            if (subdirMatches.length > 0) {
              reportIssues.push({
                severity: "warn",
                code: "ZIP_FLAT_PATH_MISALIGNED",
                file: sf.relativePath,
                message: `ZIP 条目 '${sf.relativePath}' 疑似扁平化路径错位：工作区根目录不存在该文件，但子目录存在匹配 (${subdirMatches.join(", ")})。`,
              });
            }
          }
          stagedRelLowerSet.add(lowerRel);
          stagedFiles.push(sf);
        }
      } else if (TEXT_CODE_EXTS.has(ext) && ext !== ".md" && ext !== ".txt" && ext !== ".patch" && ext !== ".diff") {
        try {
          const safeRel = validateRelativeStagePath(origName);
          const lowerRel = safeRel.toLowerCase();
          if (!stagedRelLowerSet.has(lowerRel) && !isSensitiveFile(safeRel, true)) {
            const text = readTextUtf8Sig(asset.localPath);
            const stagedPath = assertInsideBaseDir(stagedDir, path.join(stagedDir, safeRel));
            writeTextAtomic(stagedPath, text);
            stagedRelLowerSet.add(lowerRel);
            stagedFiles.push({
              relativePath: safeRel,
              stagedPath,
              bytes: Buffer.byteLength(text, "utf8"),
              lines: text.split(/\r?\n/).length,
              kind: "file",
              source: "download_file",
            });
          }
        } catch (err) {
          reportIssues.push({
            severity: "error",
            code: "UNSAFE_STAGE_PATH",
            file: origName,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (stagedFiles.length === 0 && blocks.length === 0 && patchBlocks.length === 0) {
      reportIssues.push({
        severity: "warn",
        code: "NO_FILE_BLOCKS_FOUND",
        message: "已开启 extract_files=true，但回复正文与下载附件中均未找到可落盘的代码文件或补丁。",
      });
    }

    // Persist staged manifest so gemini_web_tokensave_apply can verify deterministically
    writeJsonAtomic(path.join(outDir, "staged-manifest.json"), {
      taskId: options.taskId,
      stagedDir,
      files: stagedFiles,
    });
  }

  // Zero-AGY-Token mechanical citation verification against bundled/workspace line counts
  const fileLineMap: Record<string, number> = { ...(options.bundledFileLineCounts ?? {}) };
  if (options.bundle) {
    for (const bf of options.bundle.bundledFiles) {
      fileLineMap[bf.path] = bf.lines;
    }
  }
  const citationAudit =
    Object.keys(fileLineMap).length > 0 || options.workspaceRoot
      ? auditReportCitations(fullMarkdown, fileLineMap, options.workspaceRoot)
      : undefined;
  if (citationAudit && citationAudit.suspectCount > 0) {
    reportIssues.push({
      severity: "warn",
      code: "CITATION_AUDIT_SUSPECT",
      message: `机械引用核验发现 ${citationAudit.suspectCount}/${citationAudit.checkedCount} 处可疑文件或越界行号引用，建议复核 citationAudit.suspects。`,
    });
  }

  const audit = auditStagedFiles(stagedFiles, reportIssues);

  const offloadedInputTokensEst =
    options.bundle?.estimatedInputTokensOffloaded ?? options.offloadedInputTokensEst ?? 0;
  const offloadedOutputTokensEst = estimateTokens(fullMarkdown);
  const reportLines = fullMarkdown.split(/\r?\n/).length;

  let jsonReportPath: string | undefined;
  let jsonTopLevelKeys: string[] | undefined;
  let jsonValid: boolean | undefined;
  if (options.outputFormat === "json") {
    const extracted = extractJsonFromMarkdown(fullMarkdown);
    jsonValid = extracted.valid;
    if (extracted.valid && extracted.rawJson) {
      const targetJsonPath =
        options.outputPath && options.outputPath.toLowerCase().endsWith(".json")
          ? path.resolve(options.outputPath)
          : path.join(outDir, "report.json");
      writeTextAtomic(targetJsonPath, extracted.rawJson);
      jsonReportPath = targetJsonPath;
      if (extracted.parsed && typeof extracted.parsed === "object" && !Array.isArray(extracted.parsed)) {
        jsonTopLevelKeys = Object.keys(extracted.parsed as Record<string, unknown>).slice(0, 30);
      }
    }
  }

  const stagedSummary =
    stagedFiles.length > 0
      ? stagedFiles.map((sf) => {
          const isPatch = sf.kind === "patch";
          const modeLabel = isPatch ? "patch" : "full";
          let snippet = "";
          try {
            const raw = readTextUtf8Sig(sf.stagedPath);
            if (isPatch) {
              const parsed = JSON.parse(raw) as { hunks?: Array<{ target?: string }> };
              const heads = (parsed.hunks ?? [])
                .slice(0, 3)
                .map((h, idx) => `#${idx + 1}:${String(h.target ?? "").split(/\r?\n/)[0].trim().slice(0, 80)}`);
              snippet = heads.join(" | ");
            } else {
              const heads = raw
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => /^(export |function |class |def |async |interface |type |const |let |# |<section|<div id=)/.test(l))
                .slice(0, 3)
                .map((l) => l.slice(0, 80));
              snippet = heads.join(" | ");
            }
          } catch {
            // best effort
          }
          const summary = `${modeLabel} ${sf.lines}L/${sf.bytes}B${snippet ? ` :: ${snippet}` : ""}`.slice(0, 400);
          return { relativePath: sf.relativePath, summary };
        })
      : undefined;

  const provisionalDigest: TokenSaveDigest = {
    taskId: options.taskId,
    taskType: options.taskType,
    accountId: options.askResult.accountId,
    conversationId: options.askResult.conversationId,
    conversationUrl: options.askResult.conversationUrl,
    requestedMode: options.requestedMode,
    actualMode: options.actualMode,
    ...(options.routeReason ? { routeReason: options.routeReason } : {}),
    ...(options.modeFallback ? { modeFallback: options.modeFallback } : {}),
    ...(options.askResult.modelActive ? { modelActive: options.askResult.modelActive } : {}),
    ...(options.askResult.thinkingLevelActive ? { thinkingLevelActive: options.askResult.thinkingLevelActive } : {}),
    savedReportPath,
    summary,
    headings,
    reportChars: fullMarkdown.length,
    reportLines,
    ...(options.bundle
      ? {
          bundle: {
            bundledCount: options.bundle.bundledFiles.length,
            directCount: options.bundle.directFiles.length,
            skippedCount: options.bundle.skippedFiles.length,
            skippedFiles: options.bundle.skippedFiles.slice(0, 20),
            ...(options.bundle.bundleFilePath ? { bundleFilePath: options.bundle.bundleFilePath } : {}),
            ...(options.bundle.format ? { format: options.bundle.format } : {}),
            ...(options.bundle.dedupSkippedCount ? { dedupSkippedCount: options.bundle.dedupSkippedCount } : {}),
            ...(options.bundle.lowSignalExcludedCount
              ? { lowSignalExcludedCount: options.bundle.lowSignalExcludedCount }
              : {}),
            ...(options.bundle.oversizedWarning ? { oversizedWarning: options.bundle.oversizedWarning } : {}),
          },
        }
      : {}),
    ...(jsonReportPath ? { jsonReportPath } : {}),
    ...(jsonTopLevelKeys ? { jsonTopLevelKeys } : {}),
    ...(jsonValid !== undefined ? { jsonValid } : {}),
    ...(stagedDir ? { stagedDir } : {}),
    stagedFiles,
    ...(stagedSummary ? { stagedSummary } : {}),
    ...(downloadedDocs.length > 0 ? { downloadedDocs } : {}),
    ...(options.gitDiffMeta ? { gitDiffMeta: options.gitDiffMeta } : {}),
    ...(options.handoffMeta ? { handoffMeta: options.handoffMeta } : {}),
    media: options.askResult.media,
    audit,
    ...(citationAudit && citationAudit.checkedCount > 0 ? { citationAudit } : {}),
    tokenLedger: {
      estimated: true,
      offloadedInputTokensEst,
      offloadedOutputTokensEst,
      agyControlPlaneTokensEst: 0,
      netAgyTokensSavedEst: 0,
      roiRatio: 0,
      belowBreakEven: false,
    },
    ...(options.askResult.quotaWarning ? { quotaWarning: options.askResult.quotaWarning } : {}),
    ...(options.askResult.failoverHistory ? { failoverHistory: options.askResult.failoverHistory } : {}),
    durationMs: options.askResult.durationMs,
  };

  const controlPlaneTokens =
    estimateTokens(options.goal) + estimateTokens(JSON.stringify(provisionalDigest)) + 180;
  const grossOffloaded = offloadedInputTokensEst + offloadedOutputTokensEst;
  const netSaved = grossOffloaded - controlPlaneTokens;
  const roiRatio =
    controlPlaneTokens > 0 ? Math.round((grossOffloaded / controlPlaneTokens) * 100) / 100 : 0;

  provisionalDigest.tokenLedger = {
    estimated: true,
    offloadedInputTokensEst,
    offloadedOutputTokensEst,
    agyControlPlaneTokensEst: controlPlaneTokens,
    netAgyTokensSavedEst: netSaved,
    roiRatio,
    belowBreakEven: netSaved < 500,
    scope: "web_side_only",
    honestNetRequires: "tokensave-roi",
  };

  return provisionalDigest;
}

const TRANSIENT_GEMINI_CODE_SNIPPET_RE = /^gemini-code-\d+\.[a-z0-9]+$/i;

/**
 * Strip empty shell fields from TokenSaveDigest for compact control-plane output without mutating stored data.
 */
export function compactTokenSaveDigestForOutput(digest: TokenSaveDigest): Record<string, unknown> {
  const shortReport = typeof digest.reportLines === "number" && digest.reportLines <= 180;
  const out: Record<string, unknown> = {
    taskId: digest.taskId,
    taskType: digest.taskType,
    accountId: digest.accountId,
    conversationId: digest.conversationId,
    conversationUrl: digest.conversationUrl,
    requestedMode: digest.requestedMode,
    actualMode: digest.actualMode,
    ...(digest.routeReason ? { routeReason: digest.routeReason } : {}),
    ...(digest.modeFallback ? { modeFallback: digest.modeFallback } : {}),
    ...(digest.modelActive ? { modelActive: digest.modelActive } : {}),
    ...(digest.thinkingLevelActive ? { thinkingLevelActive: digest.thinkingLevelActive } : {}),
    savedReportPath: digest.savedReportPath,
    summary: digest.summary,
    ...(digest.headings.length > 0 ? { headings: digest.headings } : {}),
    reportChars: digest.reportChars,
    reportLines: digest.reportLines,
    reportReadHint: shortReport ? "short_report_read_full" : "use_tokensave_section",
  };

  if (digest.bundle) {
    out.bundle = {
      bundledCount: digest.bundle.bundledCount,
      directCount: digest.bundle.directCount,
      skippedCount: digest.bundle.skippedCount,
      ...(digest.bundle.skippedFiles.length > 0 ? { skippedFiles: digest.bundle.skippedFiles } : {}),
      ...(digest.bundle.bundleFilePath ? { bundleFilePath: digest.bundle.bundleFilePath } : {}),
      ...(digest.bundle.format ? { format: digest.bundle.format } : {}),
      ...(digest.bundle.dedupSkippedCount ? { dedupSkippedCount: digest.bundle.dedupSkippedCount } : {}),
      ...(digest.bundle.lowSignalExcludedCount
        ? { lowSignalExcludedCount: digest.bundle.lowSignalExcludedCount }
        : {}),
      ...(digest.bundle.oversizedWarning ? { oversizedWarning: digest.bundle.oversizedWarning } : {}),
    };
  }
  if (digest.jsonReportPath) out.jsonReportPath = digest.jsonReportPath;
  if (digest.jsonTopLevelKeys) out.jsonTopLevelKeys = digest.jsonTopLevelKeys;
  if (digest.jsonValid !== undefined) out.jsonValid = digest.jsonValid;

  if (digest.stagedDir) out.stagedDir = digest.stagedDir;
  if (digest.stagedFiles.length > 0) out.stagedFiles = digest.stagedFiles;
  if (digest.stagedSummary && digest.stagedSummary.length > 0) out.stagedSummary = digest.stagedSummary;
  if (digest.downloadedDocs && digest.downloadedDocs.length > 0) {
    const visibleDocs = digest.downloadedDocs.filter((d) => !TRANSIENT_GEMINI_CODE_SNIPPET_RE.test(d.name));
    if (visibleDocs.length > 0) out.downloadedDocs = visibleDocs;
  }
  if (digest.gitDiffMeta) out.gitDiffMeta = digest.gitDiffMeta;
  if (digest.handoffMeta) out.handoffMeta = digest.handoffMeta;
  // Filter transient Gemini Web code-block download snapshots (already present in savedReportPath)
  const visibleMedia = digest.media.filter(
    (m) => !(m.kind === "file" && m.originalName && TRANSIENT_GEMINI_CODE_SNIPPET_RE.test(m.originalName)),
  );
  if (visibleMedia.length > 0) out.media = visibleMedia;
  if (!digest.audit.passed || digest.audit.issues.length > 0 || digest.audit.checkedFiles > 0) {
    out.audit = digest.audit;
  }
  if (digest.citationAudit && digest.citationAudit.checkedCount > 0) {
    out.citationAudit =
      digest.citationAudit.suspectCount > 0
        ? digest.citationAudit
        : {
            checkedCount: digest.citationAudit.checkedCount,
            validCount: digest.citationAudit.validCount,
            suspectCount: 0,
          };
  }

  const cacheMissRisk = digest.durationMs >= 120_000;
  out.tokenLedger = {
    ...digest.tokenLedger,
    ...(cacheMissRisk ? { cacheMissRisk: true } : {}),
  };

  if (digest.quotaWarning) out.quotaWarning = digest.quotaWarning;
  if (digest.failoverHistory && digest.failoverHistory.length > 0) {
    out.failoverHistory = digest.failoverHistory;
  }
  out.durationMs = digest.durationMs;
  return out;
}

/**
 * Strip heavy raw response text for compact polling of tokensave/long tasks so AGY context stays minimal.
 */
export function formatCompactTaskRecord(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    type: task.type,
    accountId: task.accountId,
    status: task.status,
    mode: task.mode,
    ...(task.model ? { model: task.model } : {}),
    ...(task.conversationId ? { conversationId: task.conversationId } : {}),
    ...(task.conversationUrl ? { conversationUrl: task.conversationUrl } : {}),
    ...(task.progress && (task.status === "running" || task.status === "queued")
      ? { progress: task.progress }
      : {}),
    ...(task.tokenSave ? { tokenSave: compactTokenSaveDigestForOutput(task.tokenSave) } : {}),
    ...(task.result && !task.tokenSave
      ? {
          resultSummary: {
            accountId: task.result.accountId,
            conversationId: task.result.conversationId,
            mode: task.result.mode,
            textChars: task.result.fullTextChars ?? task.result.text.length,
            summaryPreview: extractExecutiveSummary(task.result.text, 800),
            media: task.result.media,
            durationMs: task.result.durationMs,
          },
        }
      : {}),
    ...(task.error ? { error: task.error } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

import { spawnSync } from "node:child_process";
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
  writeJsonAtomic,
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

/**
 * Zero-AGY-Token mechanical verification of `file:line` / `file:start-end` citations against bundled/workspace line counts.
 */
export function auditReportCitations(
  markdown: string,
  fileLineMap: Record<string, number>,
  workspaceRoot?: string,
): TokenSaveCitationAudit {
  // Strip fenced code blocks so code examples / URLs / ports are never parsed as prose citations
  const lines = markdown.split(/\r?\n/);
  const proseLines: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) proseLines.push(line);
  }
  const prose = proseLines.join("\n");

  const normalizedEntries = Object.entries(fileLineMap).map(([p, count]) => ({
    norm: p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase(),
    base: path.posix.basename(p.replace(/\\/g, "/")).toLowerCase(),
    lines: count,
  }));
  const exactMap = new Map<string, number>();
  const baseMaxMap = new Map<string, number>();
  for (const entry of normalizedEntries) {
    exactMap.set(entry.norm, entry.lines);
    const prev = baseMaxMap.get(entry.base) ?? 0;
    if (entry.lines > prev) baseMaxMap.set(entry.base, entry.lines);
  }

  const resolvedWs = workspaceRoot?.trim() ? path.resolve(workspaceRoot.trim()) : undefined;
  const wsBaseLower = resolvedWs ? path.basename(resolvedWs).toLowerCase() : "";
  const wsLineCache = new Map<string, number | null>();
  const lookupFileLines = (rawFile: string): { found: boolean; lines?: number; checkedViaWorkspace?: boolean } => {
    const cleanRaw = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    const strippedGitPrefix = cleanRaw.replace(/^[ab]\//, "");
    const candidateRawPaths = [cleanRaw];
    if (strippedGitPrefix !== cleanRaw) candidateRawPaths.push(strippedGitPrefix);
    if (wsBaseLower && cleanRaw.toLowerCase().startsWith(`${wsBaseLower}/`)) {
      candidateRawPaths.push(cleanRaw.slice(wsBaseLower.length + 1));
    }

    for (const cand of candidateRawPaths) {
      const norm = cand.toLowerCase();
      if (exactMap.has(norm)) return { found: true, lines: exactMap.get(norm) };
      // Suffix match (e.g. `scripts/main.gd` matching `fc5/scripts/main.gd`)
      let bestSuffixLines: number | undefined;
      for (const entry of normalizedEntries) {
        if (entry.norm.endsWith(`/${norm}`) || norm.endsWith(`/${entry.norm}`)) {
          bestSuffixLines = Math.max(bestSuffixLines ?? 0, entry.lines);
        }
      }
      if (bestSuffixLines !== undefined) return { found: true, lines: bestSuffixLines };
      if (!norm.includes("/") && baseMaxMap.has(norm)) {
        return { found: true, lines: baseMaxMap.get(norm) };
      }
    }

    const norm = cleanRaw.toLowerCase();
    if (resolvedWs && norm.includes("/")) {
      if (wsLineCache.has(norm)) {
        const cached = wsLineCache.get(norm);
        return cached !== null && cached !== undefined
          ? { found: true, lines: cached, checkedViaWorkspace: true }
          : { found: false, checkedViaWorkspace: true };
      }
      for (const cand of candidateRawPaths) {
        try {
          const candidate = assertInsideBaseDir(resolvedWs, path.resolve(resolvedWs, cand));
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const text = readTextUtf8Sig(candidate);
            const count = text.split(/\r?\n/).length;
            wsLineCache.set(norm, count);
            return { found: true, lines: count, checkedViaWorkspace: true };
          }
        } catch {
          // outside workspace or unreadable
        }
      }
      wsLineCache.set(norm, null);
      return { found: false, checkedViaWorkspace: true };
    }
    return { found: false };
  };

  // Match backticked or standalone file:line(-endLine) citations with known source extensions
  const citationRe = /(?<![a-zA-Z0-9_/:])([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,8}):(\d{1,6})(?:\s*[-–~]\s*(\d{1,6}))?(?![a-zA-Z0-9_])/g;
  const seen = new Set<string>();
  const suspects: TokenSaveCitationCheck[] = [];
  let checkedCount = 0;
  let validCount = 0;

  let m: RegExpExecArray | null;
  while ((m = citationRe.exec(prose)) !== null) {
    const rawFile = m[1].replace(/\\/g, "/");
    const ext = path.posix.extname(rawFile).toLowerCase();
    if (!TEXT_CODE_EXTS.has(ext)) continue;
    const startLine = Number.parseInt(m[2], 10);
    const endLine = m[3] ? Number.parseInt(m[3], 10) : undefined;
    const key = `${rawFile.toLowerCase()}:${startLine}${endLine ? `-${endLine}` : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const lookup = lookupFileLines(rawFile);
    if (!lookup.found) {
      if (lookup.checkedViaWorkspace) {
        checkedCount += 1;
        if (suspects.length < 15) {
          suspects.push({
            citation: m[0],
            file: rawFile,
            line: startLine,
            ...(endLine !== undefined ? { endLine } : {}),
            issue: "file_not_found",
          });
        }
      }
      continue;
    }

    checkedCount += 1;
    const actualLines = lookup.lines ?? 0;
    const outOfRange =
      startLine < 1 ||
      startLine > actualLines ||
      (endLine !== undefined && (endLine < startLine || endLine > actualLines));
    if (outOfRange) {
      if (suspects.length < 15) {
        suspects.push({
          citation: m[0],
          file: rawFile,
          line: startLine,
          ...(endLine !== undefined ? { endLine } : {}),
          issue: "line_out_of_range",
          actualLines,
        });
      }
    } else {
      validCount += 1;
    }
  }

  return {
    checkedCount,
    validCount,
    suspectCount: checkedCount - validCount,
    suspects,
  };
}

const EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".cache",
  ".turbo",
  ".parcel-cache",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "coverage",
  ".idea",
  ".vscode",
  "logs",
  "profiles",
  ".godot",
  ".import",
  ".gradle",
  "Library",
  "Temp",
  "Obj",
  ".expo",
]);

const ZIP_JUNK_FILE_RE =
  /(?:^|\/)(?:\.ds_store|thumbs\.db|\.coverage|desktop\.ini)$|\.(?:pyc|pyo|pyd|tsbuildinfo|orig|rej|swp|swo|tmp|bak)$/i;

const DIRECT_UPLOAD_EXTS = new Set([
  ".pdf",
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".pptx",
  ".csv",
  ".rtf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".zip",
]);

const TEXT_CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".md",
  ".txt",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".vue",
  ".svelte",
  ".sql",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".ps1",
  ".bat",
  ".cmd",
  ".xml",
  ".log",
  ".diff",
  ".patch",
  ".graphql",
  ".prisma",
  ".gd",
  ".tscn",
  ".tres",
  ".godot",
  ".gdshader",
  ".glsl",
  ".wgsl",
  ".hlsl",
  ".vert",
  ".frag",
  ".shader",
  ".lua",
  ".dart",
  ".swift",
  ".kts",
  ".gradle",
  ".proto",
  ".cmake",
]);

const SENSITIVE_NAME_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(secret|credential|private[-_]?key|oauth[-_]?token|service[-_]?account)/i,
  /^(state|daemon)\.json$/i,
];

const WINDOWS_RESERVED_BASES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const LAZY_TRUNCATION_PATTERNS: RegExp[] = [
  /^\s*\/\/\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*\/\*\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*#\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*<!--\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*\.\.\.\s*\((rest|remaining|existing|unchanged|omitted).*?\)\s*$/im,
  /^\s*\/\/\s*省略(其余|现有|未修改|原有)代码/m,
  /^\s*#\s*省略(其余|现有|未修改|原有)代码/m,
];

const SECRET_CONTENT_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
];

const REFUSAL_PATTERNS: RegExp[] = [
  /^(i'm sorry,?\s+as an ai|as a language model|as an ai\b|i cannot help with that|i can't help with that|i cannot assist with|i'm unable to|i do not have access to|i don't have access to|i cannot access your local)/i,
  /^(我只是一个文本\s*ai|身为一个语言模型|作为人工智能|作为一个\s*ai|抱歉，我无法|很抱歉，我无法|我无法访问您的本地|我无法直接访问)/,
];

export function isShortModelRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length >= 600) return false;
  return REFUSAL_PATTERNS.some((pat) => pat.test(trimmed));
}

export function writeTextAtomic(filePath: string, content: string): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function writeBufferAtomic(filePath: string, data: Buffer): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Zero-dependency standard ZIP builder (DEFLATE method 8) with UTF-8 filenames.
 */
export function buildZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(cleanName, "utf8");
    const raw = entry.data;
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? deflated : raw;
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * Zero-dependency ZIP reader parsing Central Directory (supports STORE=0 and DEFLATE=8)
 * with ZIP-bomb guards (entry count, single-file and total uncompressed byte caps).
 */
export function readZipEntries(
  zipBuf: Buffer,
  limits?: { maxEntries?: number; maxSingleBytes?: number; maxTotalBytes?: number },
): Array<{ name: string; data: Buffer }> {
  const maxEntries = limits?.maxEntries ?? 500;
  const maxSingleBytes = limits?.maxSingleBytes ?? 2 * 1024 * 1024;
  const maxTotalBytes = limits?.maxTotalBytes ?? 10 * 1024 * 1024;

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new BridgeError("INVALID_INPUT", "无效的 ZIP 文件（未找到中央目录结束标记 EOCD）");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > maxEntries) {
    throw new BridgeError("INVALID_INPUT", `ZIP 文件条目数超限 (${totalEntries} > ${maxEntries})，已拒绝解压`);
  }
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const results: Array<{ name: string; data: Buffer }> = [];

  let ptr = cdOffset;
  let totalUncomp = 0;
  for (let i = 0; i < totalEntries && ptr + 46 <= zipBuf.length; i++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue; // directory entry
    if (uncompSize > maxSingleBytes) {
      throw new BridgeError(
        "INVALID_INPUT",
        `ZIP 条目 ${name} 解压体积超限 (${uncompSize} > ${maxSingleBytes} bytes)，疑似 ZIP 炸弹已拦截`,
      );
    }
    if (totalUncomp + uncompSize > maxTotalBytes) {
      throw new BridgeError(
        "INVALID_INPUT",
        `ZIP 累计解压体积超限 (> ${maxTotalBytes} bytes)，已拦截`,
      );
    }
    if (localHeaderOffset + 30 > zipBuf.length) continue;
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > zipBuf.length) continue;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      if (compSlice.length > maxSingleBytes) {
        throw new BridgeError("INVALID_INPUT", `ZIP 条目 ${name} 实际体积超限，已拦截`);
      }
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compSlice, { maxOutputLength: maxSingleBytes });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new BridgeError("INVALID_INPUT", `ZIP 条目 ${name} 解压失败或超限: ${msg}`);
      }
    } else {
      continue; // unsupported compression method
    }
    totalUncomp += data.length;
    if (totalUncomp > maxTotalBytes) {
      throw new BridgeError("INVALID_INPUT", `ZIP 实际累计解压体积超限 (> ${maxTotalBytes} bytes)，已拦截`);
    }
    results.push({ name, data });
  }
  return results;
}

/**
 * Safely extract text/code files from a Task-generated ZIP archive into stagedDir.
 * Enforces Zip-Slip guard, Windows reserved names, excluded dirs, sensitive file blocking,
 * single-top-folder unwrapping, and size/count caps.
 */
export function extractSafeZipToStage(
  zipPath: string,
  stagedDir: string,
): { staged: TokenSaveStagedFile[]; issues: TokenSaveAuditIssue[] } {
  const issues: TokenSaveAuditIssue[] = [];
  const staged: TokenSaveStagedFile[] = [];
  const maxFiles = 200;
  const maxTotalBytes = 10 * 1024 * 1024;
  const maxSingleBytes = 1024 * 1024;

  let rawEntries: Array<{ name: string; data: Buffer }>;
  try {
    rawEntries = readZipEntries(fs.readFileSync(zipPath));
  } catch (err) {
    issues.push({
      severity: "warn",
      code: "ZIP_EXTRACT_FAILED",
      file: path.basename(zipPath),
      message: `无法解析下载的 ZIP 归档: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { staged, issues };
  }

  // Detect common single top-level wrapper folder (e.g. "project-fixed/src/a.ts") across valid entries
  const normalizedRaw = rawEntries.map((e) => ({
    rawName: e.name.replace(/\\/g, "/"),
    data: e.data,
  }));
  const firstSegments = new Set<string>();
  let validForWrapperCount = 0;
  let allValidHaveSubdir = true;
  for (const item of normalizedRaw) {
    const cleaned = item.rawName.replace(/^\.\/+/, "");
    if (!cleaned || cleaned.startsWith("/") || cleaned.includes("..") || cleaned.startsWith("__MACOSX/")) {
      continue;
    }
    validForWrapperCount += 1;
    const idx = cleaned.indexOf("/");
    if (idx <= 0) {
      allValidHaveSubdir = false;
      break;
    }
    firstSegments.add(cleaned.slice(0, idx));
  }
  const stripPrefix =
    validForWrapperCount > 0 && allValidHaveSubdir && firstSegments.size === 1
      ? `${[...firstSegments][0]}/`
      : "";

  let totalBytes = 0;
  for (const item of normalizedRaw) {
    if (staged.length >= maxFiles) {
      issues.push({
        severity: "warn",
        code: "ZIP_FILE_COUNT_LIMIT",
        file: path.basename(zipPath),
        message: `ZIP 内文件数超过安全上限 (${maxFiles})，已截断剩余条目。`,
      });
      break;
    }
    let relCandidate = item.rawName.replace(/^\.\/+/, "");
    if (stripPrefix && relCandidate.startsWith(stripPrefix)) {
      relCandidate = relCandidate.slice(stripPrefix.length);
    }
    let safeRel: string;
    try {
      safeRel = validateRelativeStagePath(relCandidate);
    } catch (err) {
      issues.push({
        severity: "error",
        code: "UNSAFE_ZIP_PATH",
        file: item.rawName,
        message: `ZIP 条目路径不安全（已阻断）: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const segs = safeRel.split("/");
    if (segs.some((s) => EXCLUDED_DIRS.has(s) || s === "__MACOSX")) continue;
    if (ZIP_JUNK_FILE_RE.test(safeRel)) continue;
    if (isSensitiveFile(safeRel, true)) {
      issues.push({
        severity: "warn",
        code: "ZIP_SENSITIVE_SKIPPED",
        file: safeRel,
        message: `ZIP 内敏感文件已自动跳过: ${safeRel}`,
      });
      continue;
    }
    if (item.data.length === 0 || item.data.length > maxSingleBytes) continue;
    if (totalBytes + item.data.length > maxTotalBytes) break;

    // Skip binary blobs inside zip
    let hasNullByte = false;
    const probeLen = Math.min(item.data.length, 4096);
    for (let k = 0; k < probeLen; k++) {
      if (item.data[k] === 0) {
        hasNullByte = true;
        break;
      }
    }
    const ext = path.extname(safeRel).toLowerCase();
    if (hasNullByte || (!TEXT_CODE_EXTS.has(ext) && ext !== "")) continue;

    const text = decodeBufferSafe(item.data);
    const stagedPath = assertInsideBaseDir(stagedDir, path.join(stagedDir, safeRel));
    writeTextAtomic(stagedPath, text);
    totalBytes += item.data.length;
    staged.push({
      relativePath: safeRel,
      stagedPath,
      bytes: Buffer.byteLength(text, "utf8"),
      lines: text.split(/\r?\n/).length,
      kind: "file",
      source: "download_zip",
    });
  }

  return { staged, issues };
}

/**
 * Estimate token count for mixed CJK + ASCII/code text (conservative Gemini-like ratio).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk * 0.7 + other * 0.28));
}

function decodeBufferSafe(buf: Buffer | string | null | undefined): string {
  if (!buf) return "";
  if (typeof buf === "string") return buf;
  try {
    const dec = new TextDecoder("utf-8", { fatal: true });
    return dec.decode(buf);
  } catch {
    try {
      const dec = new TextDecoder("gbk");
      return dec.decode(buf);
    } catch {
      return buf.toString("latin1");
    }
  }
}

function isSensitiveFile(filePath: string, fromDirScan: boolean): string | null {
  const base = path.basename(filePath);
  for (const re of SENSITIVE_NAME_PATTERNS) {
    if (re.test(base)) {
      return `敏感文件自动保护拦截 (${base})`;
    }
  }
  if (fromDirScan && /^config\.json$/i.test(base)) {
    return "目录扫描自动跳过本地 config.json（防配置与凭据外泄）";
  }
  return null;
}

function isLikelyBinaryFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0) return true;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true;
  }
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

export interface HandoffBuildResult {
  handoffPath: string;
  conversationId: string;
  turnsIncluded: number;
  artifactsCount: number;
  bytes: number;
  truncated: boolean;
  artifactInlined?: string;
  estimatedTokens: number;
}

export interface GitDiffBuildResult {
  gitDiffPath: string;
  diffMode: TokenSaveGitDiffMode;
  changedFiles: string[];
  changedLines: number;
  skippedFiles: Array<{ path: string; reason: string }>;
  bytes: number;
  truncated: boolean;
  paths?: string[];
  estimatedTokens: number;
}

export function runGitSafe(repoRoot: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "buffer",
    timeout: 8000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const stdout = decodeBufferSafe(proc.stdout);
  const stderr = decodeBufferSafe(proc.stderr);
  return { ok: proc.status === 0 && !proc.error, stdout, stderr };
}

/**
 * mk1: 0-AGY-Token local handoff builder.
 * Reads ONLY compact `transcript.jsonl` (never `transcript_full.jsonl`), strips bulky tool outputs,
 * collects workspace artifacts & optional `git status/diff --stat`, and writes `HANDOFF.md`.
 */
export function buildTranscriptHandoff(options: {
  conversationId: string;
  maxTurns?: number;
  brainRoot?: string;
  repoRoot?: string;
  goalAnchor?: string;
  ruledOut?: string[];
  outDir: string;
}): HandoffBuildResult {
  const rawConvId = options.conversationId.trim();
  if (!rawConvId || rawConvId.includes("..") || /[\\/:*?"<>|]/.test(rawConvId)) {
    throw new BridgeError("INVALID_INPUT", `非法的 conversationId: ${options.conversationId}`);
  }
  const safeConvId = sanitizeSegment(rawConvId);
  const brainRoot = path.resolve(
    options.brainRoot || path.join(os.homedir(), ".gemini", "antigravity", "brain"),
  );
  const convDir = assertInsideBaseDir(brainRoot, path.join(brainRoot, safeConvId));
  const transcriptPath = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(transcriptPath) || !fs.statSync(transcriptPath).isFile()) {
    throw new BridgeError(
      "INVALID_INPUT",
      `未找到会话精简日志 transcript.jsonl: ${transcriptPath}`,
    );
  }

  // Bounded tail read (max 2MB) to avoid OOM on huge sessions
  const stat = fs.statSync(transcriptPath);
  const maxReadBytes = 2 * 1024 * 1024;
  let rawText = "";
  if (stat.size <= maxReadBytes) {
    rawText = readTextUtf8Sig(transcriptPath);
  } else {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(maxReadBytes);
      const readLen = fs.readSync(fd, buf, 0, maxReadBytes, stat.size - maxReadBytes);
      rawText = decodeBufferSafe(buf.subarray(0, readLen));
      const firstNl = rawText.indexOf("\n");
      if (firstNl >= 0) rawText = rawText.slice(firstNl + 1);
    } finally {
      fs.closeSync(fd);
    }
  }

  const maxTurns = Math.min(30, Math.max(2, options.maxTurns ?? 12));
  const exchanges: Array<{ role: "USER" | "ASSISTANT"; text: string; tools?: string[] }> = [];
  const touchedWorkspaceFiles: string[] = [];
  const seenWorkspaceFiles = new Set<string>();

  const recordWorkspacePath = (rawCandidate: string): void => {
    const cleaned = rawCandidate.trim().replace(/^["']+|["']+$/g, "").replace(/\\\\/g, "\\");
    if (!cleaned || cleaned.length > 320) return;
    if (isSensitiveFile(cleaned, true)) return;
    const key = cleaned.toLowerCase();
    if (seenWorkspaceFiles.has(key)) return;
    seenWorkspaceFiles.add(key);
    touchedWorkspaceFiles.push(cleaned);
  };

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type === "USER_INPUT" && typeof rec.content === "string") {
      const reqMatch = rec.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const clean = (reqMatch ? reqMatch[1] : rec.content).trim();
      if (clean) {
        exchanges.push({
          role: "USER",
          text: clean,
        });
      }
    } else if (rec.type === "PLANNER_RESPONSE") {
      const text = typeof rec.content === "string" ? rec.content.trim() : "";
      const rawCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const toolCalls = rawCalls
        .map((t) => (t && typeof t === "object" && "name" in t ? String((t as { name: unknown }).name) : ""))
        .filter(Boolean);
      for (const tc of rawCalls) {
        if (!tc || typeof tc !== "object") continue;
        const name = String((tc as { name?: unknown }).name || "");
        const args = (tc as { args?: Record<string, unknown> }).args;
        if (!args || typeof args !== "object") continue;
        if (name === "write_file" || name === "edit_file") {
          const p = args.Path ?? args.path;
          if (typeof p === "string") recordWorkspacePath(p);
        } else if (name === "mcp_agy-fast_fast_apply_edits") {
          const cwdStr = typeof args.cwd === "string" ? args.cwd.replace(/^["']+|["']+$/g, "").replace(/\\\\/g, "\\") : "";
          const editsRaw = typeof args.edits === "string" ? args.edits : "";
          if (editsRaw) {
            try {
              const parsedEdits = JSON.parse(editsRaw) as Array<{ path?: string }>;
              if (Array.isArray(parsedEdits)) {
                for (const ed of parsedEdits) {
                  if (typeof ed?.path === "string") {
                    recordWorkspacePath(cwdStr ? path.join(cwdStr, ed.path) : ed.path);
                  }
                }
              }
            } catch {
              // ignore malformed edits json
            }
          }
        }
      }
      if (text) {
        exchanges.push({
          role: "ASSISTANT",
          text,
          ...(toolCalls.length > 0 ? { tools: toolCalls } : {}),
        });
      } else if (toolCalls.length > 0) {
        exchanges.push({
          role: "ASSISTANT",
          text: `[Tools invoked: ${toolCalls.join(", ")}]`,
          tools: toolCalls,
        });
      }
    }
  }

  let anyTruncated = false;
  const recentRaw = exchanges.slice(-maxTurns * 2);
  const recent = recentRaw.map((item, idx) => {
    const isLatestWindow = idx >= Math.max(0, recentRaw.length - 4);
    const limit =
      item.role === "USER"
        ? isLatestWindow
          ? 2000
          : 1000
        : isLatestWindow
          ? 2800
          : 1200;
    if (item.text.length > limit) {
      anyTruncated = true;
      return { ...item, text: `${item.text.slice(0, limit)}...(truncated)` };
    }
    return item;
  });

  // Collect markdown artifacts in conversation root
  const artifacts: Array<{ name: string; bytes: number; heading: string; mtimeMs: number; absPath: string }> = [];
  if (fs.existsSync(convDir)) {
    for (const entry of fs.readdirSync(convDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      if (entry.name.toLowerCase() === "handoff.md") continue;
      const fp = path.join(convDir, entry.name);
      try {
        const st = fs.statSync(fp);
        const head = readTextUtf8Sig(fp).split(/\r?\n/).find((l) => l.trim().startsWith("#")) || "";
        artifacts.push({
          name: entry.name,
          bytes: st.size,
          heading: head.trim().slice(0, 120),
          mtimeMs: st.mtimeMs,
          absPath: fp,
        });
      } catch {
        // ignore unreadable artifact
      }
    }
  }

  // Pick 1 primary artifact to inline summary (prefer walkthrough.md, else latest modified .md)
  let artifactInlined: string | undefined;
  let inlinedArtifactExcerpt = "";
  if (artifacts.length > 0) {
    const preferred =
      artifacts.find((a) => a.name.toLowerCase() === "walkthrough.md") ??
      [...artifacts].sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (preferred) {
      try {
        const rawArt = readTextUtf8Sig(preferred.absPath).trim();
        if (rawArt) {
          const maxArtChars = 3200;
          if (rawArt.length > maxArtChars) {
            inlinedArtifactExcerpt = `${rawArt.slice(0, maxArtChars)}\n\n... [artifact summary truncated at ${maxArtChars} chars] ...`;
          } else {
            inlinedArtifactExcerpt = rawArt;
          }
          artifactInlined = preferred.name;
        }
      } catch {
        // ignore
      }
    }
  }

  const md: string[] = [
    "# Antigravity Session Handoff Package (mk1)",
    "",
    `- Source Conversation ID: \`${safeConvId}\``,
    `- Generated At: ${new Date().toISOString()}`,
    `- Recent Events Included: ${recent.length} (from compact \`transcript.jsonl\`, excluding raw tool dumps)`,
    "",
  ];

  if (options.goalAnchor && options.goalAnchor.trim()) {
    md.push("## Immutable Goal Anchor (Do Not Drift)");
    md.push(options.goalAnchor.trim());
    md.push("");
  }

  if (options.ruledOut && options.ruledOut.length > 0) {
    md.push("## Ruled-Out Hypotheses (Do Not Repeat)");
    for (const item of options.ruledOut.map((s) => s.trim()).filter(Boolean)) {
      md.push(`- ${item}`);
    }
    md.push("");
  }

  if (artifacts.length > 0) {
    md.push("## Conversation Artifacts");
    for (const a of artifacts) {
      md.push(`- \`${a.name}\` (${a.bytes} bytes)${a.heading ? ` — ${a.heading}` : ""}`);
    }
    md.push("");
  }

  if (artifactInlined && inlinedArtifactExcerpt) {
    md.push(`## Latest Core Artifact Summary (\`${artifactInlined}\`)`);
    md.push(inlinedArtifactExcerpt);
    md.push("");
  }

  if (touchedWorkspaceFiles.length > 0) {
    const recentFiles = touchedWorkspaceFiles.slice(-20);
    md.push("## Recent Workspace Files");
    for (const fp of recentFiles) {
      md.push(`- \`${fp}\``);
    }
    md.push("");
  }

  if (options.repoRoot && fs.existsSync(options.repoRoot)) {
    const repoAbs = path.resolve(options.repoRoot);
    const st = runGitSafe(repoAbs, ["status", "--short"]);
    const df = runGitSafe(repoAbs, ["diff", "--stat"]);
    if (st.ok || df.ok) {
      md.push("## Workspace Git Snapshot");
      if (st.ok && st.stdout.trim()) {
        md.push("### git status --short");
        md.push("```text");
        md.push(st.stdout.trim().slice(0, 4000));
        md.push("```");
      }
      if (df.ok && df.stdout.trim()) {
        md.push("### git diff --stat");
        md.push("```text");
        md.push(df.stdout.trim().slice(0, 4000));
        md.push("```");
      }
      md.push("");
    }
  }

  md.push("## Recent Conversation Timeline");
  for (let i = 0; i < recent.length; i++) {
    const item = recent[i];
    md.push(`### ${i + 1}. ${item.role}`);
    md.push(item.text);
    md.push("");
  }

  const content = md.join("\n");
  ensureDir(options.outDir);
  const handoffPath = path.join(options.outDir, "HANDOFF.md");
  writeTextAtomic(handoffPath, content);

  return {
    handoffPath,
    conversationId: safeConvId,
    turnsIncluded: recent.length,
    artifactsCount: artifacts.length,
    bytes: Buffer.byteLength(content, "utf8"),
    truncated: anyTruncated,
    ...(artifactInlined ? { artifactInlined } : {}),
    estimatedTokens: estimateTokens(content),
  };
}

/**
 * mk2: 0-AGY-Token local git diff extractor with automatic secret-file scrubbing.
 * Enables cross-quota Code Review (Antigravity writes -> Gemini Web 4 Neon reviews).
 */
export function buildGitDiffBundle(options: {
  repoRoot: string;
  diffMode?: TokenSaveGitDiffMode;
  outDir: string;
  maxKb?: number;
  pathspecs?: string[];
}): GitDiffBuildResult {
  const repoAbs = path.resolve(options.repoRoot);
  if (!fs.existsSync(repoAbs) || !fs.statSync(repoAbs).isDirectory()) {
    throw new BridgeError("INVALID_INPUT", `git_diff_repo 目录不存在: ${repoAbs}`);
  }
  const cleanPaths = (options.pathspecs ?? [])
    .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter((p) => p.length > 0 && !p.startsWith("-") && !p.split("/").includes(".."));
  const pathspecArgs = cleanPaths.length > 0 ? ["--", ...cleanPaths] : [];

  const diffMode: TokenSaveGitDiffMode = options.diffMode ?? "all";
  let diffRes: { ok: boolean; stdout: string; stderr: string };
  if (diffMode === "staged") {
    diffRes = runGitSafe(repoAbs, ["diff", "--cached", ...pathspecArgs]);
  } else if (diffMode === "unstaged") {
    diffRes = runGitSafe(repoAbs, ["diff", ...pathspecArgs]);
  } else if (diffMode === "head") {
    diffRes = runGitSafe(repoAbs, ["diff", "HEAD~1..HEAD", ...pathspecArgs]);
  } else {
    diffRes = runGitSafe(repoAbs, ["diff", "HEAD", ...pathspecArgs]);
    if (!diffRes.ok) {
      diffRes = runGitSafe(repoAbs, ["diff", ...pathspecArgs]);
    }
  }

  if (!diffRes.ok) {
    throw new BridgeError(
      "INVALID_INPUT",
      `提取 git diff 失败（请确认 ${repoAbs} 为有效 Git 仓库）: ${diffRes.stderr.slice(0, 240)}`,
    );
  }

  const statusRes = runGitSafe(repoAbs, ["status", "--short", ...pathspecArgs]);
  const rawDiff = diffRes.stdout;
  const sections = rawDiff.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0);
  const keptSections: string[] = [];
  const changedFiles: string[] = [];
  const skippedFiles: Array<{ path: string; reason: string }> = [];

  let changedLines = 0;
  for (const sec of sections) {
    const headerMatch = sec.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    const relPath = headerMatch ? headerMatch[2].trim() : "unknown";
    const sensitiveReason = isSensitiveFile(relPath, true);
    if (sensitiveReason) {
      skippedFiles.push({ path: relPath, reason: sensitiveReason });
      continue;
    }
    changedFiles.push(relPath);
    for (const line of sec.split(/\r?\n/)) {
      if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
        changedLines += 1;
      }
    }
    keptSections.push(sec);
  }

  // Include untracked text source files in "all" / "unstaged" modes so newly created files are not missed in review
  if (diffMode === "all" || diffMode === "unstaged") {
    const untrackedRes = runGitSafe(repoAbs, ["ls-files", "--others", "--exclude-standard", ...pathspecArgs]);
    if (untrackedRes.ok && untrackedRes.stdout.trim()) {
      const untrackedList = untrackedRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/\\/g, "/"))
        .filter(Boolean);
      for (const relPath of untrackedList) {
        if (changedFiles.includes(relPath)) continue;
        const segments = relPath.split("/");
        if (segments.some((seg) => EXCLUDED_DIRS.has(seg))) continue;
        const sensitiveReason = isSensitiveFile(relPath, true);
        if (sensitiveReason) {
          skippedFiles.push({ path: relPath, reason: sensitiveReason });
          continue;
        }
        const absPath = path.resolve(repoAbs, relPath);
        if (!fs.existsSync(absPath)) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(absPath);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size === 0 || st.size > 128 * 1024) continue;
        const ext = path.extname(relPath).toLowerCase();
        if (!TEXT_CODE_EXTS.has(ext) || isLikelyBinaryFile(absPath)) continue;
        let text = "";
        try {
          text = readTextUtf8Sig(absPath);
        } catch {
          continue;
        }
        const fileLines = text.split(/\r?\n/);
        changedFiles.push(relPath);
        changedLines += fileLines.length;
        const syntheticDiff = [
          `diff --git a/${relPath} b/${relPath}`,
          `new file mode 100644`,
          `--- /dev/null`,
          `+++ b/${relPath}`,
          `@@ -0,0 +1,${fileLines.length} @@`,
          ...fileLines.map((l) => `+${l}`),
        ].join("\n");
        keptSections.push(syntheticDiff);
      }
    }
  }

  const maxBytes = Math.min(1024, Math.max(16, options.maxKb ?? 256)) * 1024;
  const headerLines = [
    `# Git Diff Cross-Review Bundle (mk2)`,
    `# Repo: ${repoAbs}`,
    `# Mode: ${diffMode}`,
    ...(cleanPaths.length > 0 ? [`# Scoped Paths: ${cleanPaths.join(", ")}`] : []),
    `# Changed Files (${changedFiles.length}): ${changedFiles.join(", ") || "(none)"}`,
    ...(skippedFiles.length > 0
      ? [`# Auto-Redacted Sensitive Files (${skippedFiles.length}): ${skippedFiles.map((s) => s.path).join(", ")}`]
      : []),
    "",
    "## git status --short",
    statusRes.ok ? statusRes.stdout.trim() || "(clean)" : "(unavailable)",
    "",
    "## Unified Diff",
    "",
  ];
  let combined = headerLines.join("\n") + keptSections.join("\n");
  let truncated = false;
  if (Buffer.byteLength(combined, "utf8") > maxBytes) {
    combined =
      combined.slice(0, Math.floor(maxBytes * 0.9)) +
      `\n\n... [git-diff.patch truncated at ${Math.round(maxBytes / 1024)}KB limit] ...\n`;
    truncated = true;
  }

  ensureDir(options.outDir);
  const gitDiffPath = path.join(options.outDir, "git-diff.patch");
  writeTextAtomic(gitDiffPath, combined);

  return {
    gitDiffPath,
    diffMode,
    changedFiles,
    changedLines,
    skippedFiles,
    bytes: Buffer.byteLength(combined, "utf8"),
    truncated,
    ...(cleanPaths.length > 0 ? { paths: cleanPaths } : {}),
    estimatedTokens: estimateTokens(combined),
  };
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

function findSubdirBasenameMatches(workspaceRoot: string, fileName: string, limit = 5): string[] {
  const targetLower = fileName.toLowerCase();
  const matches: string[] = [];
  let visited = 0;
  const maxVisited = 1500;
  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || visited >= maxVisited || matches.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxVisited || matches.length >= limit) break;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith(".git")) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        visited += 1;
        if (depth > 0 && entry.name.toLowerCase() === targetLower) {
          const rel = path.relative(workspaceRoot, path.join(dir, entry.name)).replace(/\\/g, "/");
          matches.push(rel);
        }
      }
    }
  };
  walk(workspaceRoot, 0);
  return matches;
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

function validateRelativeStagePath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new BridgeError("INVALID_INPUT", `拒绝非法相对路径: ${rawPath}`);
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw new BridgeError("INVALID_INPUT", `相对路径为空: ${rawPath}`);
  }
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\0") || /[<>:"|?*]/.test(part)) {
      throw new BridgeError("INVALID_INPUT", `路径包含非法或穿越片段: ${rawPath}`);
    }
    const baseUpper = part.split(".")[0].toUpperCase();
    if (WINDOWS_RESERVED_BASES.has(baseUpper)) {
      throw new BridgeError("INVALID_INPUT", `路径包含 Windows 保留设备名: ${rawPath}`);
    }
  }
  return parts.join("/");
}

export interface PatchHunk {
  search: string;
  replace: string;
}

export function parseSearchReplaceHunks(body: string): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  const regex = /<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    hunks.push({ search: match[1], replace: match[2] });
  }
  return hunks;
}

/**
 * Parse standard unified diff hunks (@@ -l,c +l,c @@) into content-based SEARCH/REPLACE hunks.
 * Deliberately ignores LLM-estimated line numbers so downstream applyPatchHunksToContent
 * enforces strict globally-unique content matching.
 */
export function parseUnifiedDiffHunks(body: string): PatchHunk[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const hunks: PatchHunk[] = [];
  let inHunk = false;
  let searchLines: string[] = [];
  let replaceLines: string[] = [];

  const flush = (): void => {
    if (!inHunk) return;
    const search = searchLines.join("\n");
    const replace = replaceLines.join("\n");
    if (search.trim().length > 0 && search !== replace) {
      hunks.push({ search, replace });
    }
    searchLines = [];
    replaceLines = [];
  };

  for (const line of lines) {
    if (/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/.test(line)) {
      flush();
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      flush();
      inHunk = false;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }
    if (line.startsWith(" ")) {
      const content = line.slice(1);
      searchLines.push(content);
      replaceLines.push(content);
    } else if (line.startsWith("-")) {
      searchLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      replaceLines.push(line.slice(1));
    } else if (line === "") {
      // Tolerate blank context lines where trailing space was stripped by markdown/clipboard
      searchLines.push("");
      replaceLines.push("");
    }
  }
  flush();
  return hunks;
}

const STANDALONE_LANG_LABEL_RE =
  /^(?:python|py|typescript|ts|tsx|javascript|js|jsx|mjs|cjs|json|yaml|yml|toml|bash|sh|shell|powershell|ps1|sql|html|css|scss|go|rust|rs|java|kotlin|kt|cpp|c\+\+|c|csharp|cs|ruby|rb|php|lua|gdscript|gd|diff|patch|text|plaintext|markdown|md)$/i;

function extractCandidatePathFromHeaderLine(line: string): { relativePath: string; language?: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;

  // Bare patch:<relpath>, File: <relpath>, or stripped-fence "<lang> patch:<relpath>"
  const explicitMatch = trimmed.match(
    /^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\*\*)?(?:([a-zA-Z0-9+#-]+)\s+)?(?:patch|file|path)\s*[:=]\s*`?["']?([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,10})`?["']?(?:\*\*)?(?:\s*\([^)]*\))?$/i,
  );
  let rawPath: string | undefined;
  let detectedLang: string | undefined;
  if (explicitMatch) {
    const langPrefix = explicitMatch[1];
    if (!langPrefix || STANDALONE_LANG_LABEL_RE.test(langPrefix)) {
      rawPath = explicitMatch[2];
      if (langPrefix) detectedLang = langPrefix.toLowerCase();
    }
  }
  if (!rawPath) {
    // Heading / numbered / bold / backticked file path line (e.g. "1. src/remote_worker.py", "### `src/app.ts`")
    const headerMatch = trimmed.match(
      /^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\*\*)?`?([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,10})`?(?:\*\*)?(?:\s*[:：]|\s*\([^)]*\))?$/,
    );
    rawPath = headerMatch?.[1];
  }
  if (!rawPath) return null;
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const ext = path.posix.extname(cleaned).toLowerCase();
  if (!TEXT_CODE_EXTS.has(ext) && !cleaned.includes("/")) return null;
  try {
    return {
      relativePath: validateRelativeStagePath(cleaned),
      ...(detectedLang ? { language: detectedLang } : {}),
    };
  } catch {
    return null;
  }
}

export function extractFencedPatchBlocks(
  markdown: string,
): Array<{ relativePath: string; language?: string; hunks: PatchHunk[]; rawBody: string; error?: string }> {
  const results: Array<{
    relativePath: string;
    language?: string;
    hunks: PatchHunk[];
    rawBody: string;
    error?: string;
  }> = [];
  const lines = markdown.split(/\r?\n/);
  const fencedLineMask = new Uint8Array(lines.length);
  const fencedPathsLower = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(/^(`{3,}|~{3,})\s*([^\r\n]*)$/);
    if (!openMatch) {
      i += 1;
      continue;
    }
    const openIdx = i;
    const fence = openMatch[1];
    const info = openMatch[2].trim();
    const patchMatch = info.match(/(?:^|\s)patch\s*[:=]\s*["']?([^\s"']+)["']?/i);
    const langMatch = info.match(/^([a-zA-Z0-9_+-]+)/);
    const language = langMatch && !/^patch$/i.test(langMatch[1]) ? langMatch[1] : undefined;

    const bodyLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
        closed = true;
        i += 1;
        break;
      }
      bodyLines.push(lines[i]);
      i += 1;
    }
    for (let k = openIdx; k < i && k < lines.length; k += 1) {
      fencedLineMask[k] = 1;
    }

    if (patchMatch && patchMatch[1]) {
      const rawRel = patchMatch[1];
      const rawBody = bodyLines.join("\n");
      if (!closed) {
        results.push({
          relativePath: rawRel,
          language,
          hunks: [],
          rawBody,
          error: `补丁代码块未闭合，可能发生截断: ${rawRel}`,
        });
        continue;
      }
      let hunks = parseSearchReplaceHunks(rawBody);
      if (hunks.length === 0) {
        hunks = parseUnifiedDiffHunks(rawBody);
      }
      if (hunks.length === 0) {
        results.push({
          relativePath: rawRel,
          language,
          hunks: [],
          rawBody,
          error: `补丁块缺少合法的 <<<<<<< SEARCH / ======= / >>>>>>> REPLACE 或 Unified Diff (@@) 结构: ${rawRel}`,
        });
        continue;
      }
      fencedPathsLower.add(rawRel.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase());
      results.push({ relativePath: rawRel, language, hunks, rawBody });
    }
  }

  // Fallback recovery for dom_fallback outputs where triple-backtick fences were stripped,
  // e.g. "1. src/remote_worker.py\nPython\n<<<<<<< SEARCH\n...\n=======\n...\n>>>>>>> REPLACE"
  const unfencedByPath = new Map<
    string,
    { relativePath: string; language?: string; hunks: PatchHunk[]; rawChunks: string[] }
  >();
  let activeUnfencedPath: string | null = null;
  let activeUnfencedLang: string | undefined;
  let lineIdx = 0;
  while (lineIdx < lines.length) {
    if (fencedLineMask[lineIdx]) {
      activeUnfencedPath = null;
      activeUnfencedLang = undefined;
      lineIdx += 1;
      continue;
    }
    if (!/^<<<<<<<\s*SEARCH\s*$/.test(lines[lineIdx].trim())) {
      const trimmedLine = lines[lineIdx].trim();
      if (trimmedLine) {
        const maybeHeader = extractCandidatePathFromHeaderLine(trimmedLine);
        if (maybeHeader) {
          activeUnfencedPath = maybeHeader.relativePath;
          activeUnfencedLang = maybeHeader.language;
        } else if (STANDALONE_LANG_LABEL_RE.test(trimmedLine)) {
          if (activeUnfencedPath) activeUnfencedLang = trimmedLine.toLowerCase();
        } else {
          // Clear active unfenced target on any ordinary prose or heading line to prevent crosstalk
          activeUnfencedPath = null;
          activeUnfencedLang = undefined;
        }
      }
      lineIdx += 1;
      continue;
    }

    const searchStart = lineIdx;
    let sepIdx = -1;
    let endIdx = -1;
    for (let j = searchStart + 1; j < lines.length; j += 1) {
      if (fencedLineMask[j]) break;
      const t = lines[j].trim();
      if (sepIdx === -1 && /^=======\s*$/.test(t)) {
        sepIdx = j;
        continue;
      }
      if (sepIdx !== -1 && /^>>>>>>>\s*REPLACE\s*$/.test(t)) {
        endIdx = j;
        break;
      }
      if (/^<<<<<<<\s*SEARCH\s*$/.test(t)) break;
    }

    if (sepIdx === -1 || endIdx === -1) {
      lineIdx += 1;
      continue;
    }

    // Resolve file header strictly within 6 lines above SEARCH (allowing optional language label & <=2 blank lines)
    let resolvedPath = activeUnfencedPath;
    let resolvedLang = activeUnfencedLang;
    let blankSeen = 0;
    for (let back = searchStart - 1; back >= Math.max(0, searchStart - 6); back -= 1) {
      if (fencedLineMask[back]) break;
      const t = lines[back].trim();
      if (!t) {
        blankSeen += 1;
        if (blankSeen > 2) break;
        continue;
      }
      if (/^>>>>>>>\s*REPLACE\s*$/.test(t)) break;
      if (STANDALONE_LANG_LABEL_RE.test(t)) {
        if (!resolvedLang) resolvedLang = t.toLowerCase();
        continue;
      }
      const hdr = extractCandidatePathFromHeaderLine(t);
      if (hdr) {
        resolvedPath = hdr.relativePath;
        if (!resolvedLang && hdr.language) resolvedLang = hdr.language;
        break;
      }
      break;
    }

    const searchBody = lines.slice(searchStart + 1, sepIdx).join("\n");
    const replaceBody = lines.slice(sepIdx + 1, endIdx).join("\n");
    if (resolvedPath && searchBody.trim().length > 0 && !fencedPathsLower.has(resolvedPath.toLowerCase())) {
      const key = resolvedPath.toLowerCase();
      const rawChunk = lines.slice(searchStart, endIdx + 1).join("\n");
      const existing = unfencedByPath.get(key);
      if (existing) {
        existing.hunks.push({ search: searchBody, replace: replaceBody });
        existing.rawChunks.push(rawChunk);
      } else {
        unfencedByPath.set(key, {
          relativePath: resolvedPath,
          language: resolvedLang,
          hunks: [{ search: searchBody, replace: replaceBody }],
          rawChunks: [rawChunk],
        });
      }
      activeUnfencedPath = resolvedPath;
      activeUnfencedLang = resolvedLang;
    }
    lineIdx = endIdx + 1;
  }

  for (const item of unfencedByPath.values()) {
    results.push({
      relativePath: item.relativePath,
      ...(item.language ? { language: item.language } : {}),
      hunks: item.hunks,
      rawBody: item.rawChunks.join("\n\n"),
    });
  }

  return results;
}

const BOILERPLATE_LINE_RE = /^[\s{}\[\]();,:/*#'"`-]+$|^(?:try|catch|finally|else|do|return|break|continue|pass)\s*[{(:;]?$/i;

export function findClosestPatchHint(
  currentContent: string,
  searchBlock: string,
  maxFileChars = 1_048_576,
): string {
  if (!currentContent || !searchBlock || currentContent.length > maxFileChars || searchBlock.length > 16_384) {
    return "";
  }
  const fileLines = currentContent.split("\n");
  const targetLines = searchBlock.split("\n");
  const win = targetLines.length;
  if (fileLines.length === 0 || win === 0) return "";

  const normTarget = targetLines.map((l) => l.trim()).filter(Boolean);
  if (normTarget.length === 0) return "";

  // Pick up to 3 high-entropy anchor lines (longest non-boilerplate lines)
  const anchors = [...normTarget]
    .filter((l) => l.length >= 8 && !BOILERPLATE_LINE_RE.test(l))
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);

  const maxStart = Math.max(0, fileLines.length - win);
  const candidateSet = new Set<number>();
  if (anchors.length > 0) {
    for (let i = 0; i < fileLines.length; i += 1) {
      const trimmed = fileLines[i].trim();
      if (!trimmed) continue;
      for (const anchor of anchors) {
        const probe = anchor.slice(0, Math.min(32, anchor.length));
        if (trimmed.includes(probe) || (trimmed.length >= 12 && anchor.includes(trimmed.slice(0, 24)))) {
          const start = Math.max(0, Math.min(maxStart, i - Math.floor(win / 2)));
          for (let offset = -2; offset <= 2; offset += 1) {
            const s = start + offset;
            if (s >= 0 && s <= maxStart) candidateSet.add(s);
          }
          break;
        }
      }
      if (candidateSet.size >= 400) break;
    }
  }
  if (candidateSet.size === 0) {
    const step = maxStart <= 400 ? 1 : Math.max(1, Math.floor(maxStart / 400));
    for (let s = 0; s <= maxStart; s += step) {
      candidateSet.add(s);
    }
  }

  const targetCounts = new Map<string, number>();
  for (const t of normTarget) {
    targetCounts.set(t, (targetCounts.get(t) ?? 0) + 1);
  }

  let bestScore = 0;
  let bestStart = 0;
  for (const start of candidateSet) {
    const slice = fileLines.slice(start, start + win);
    const seen = new Map<string, number>();
    let matched = 0;
    for (const raw of slice) {
      const t = raw.trim();
      if (!t) continue;
      const limit = targetCounts.get(t) ?? 0;
      const cur = seen.get(t) ?? 0;
      if (cur < limit) {
        matched += 1;
        seen.set(t, cur + 1);
      } else if (t.length >= 12) {
        // Partial prefix/substring credit for slightly drifted lines
        for (const key of targetCounts.keys()) {
          if (key.length >= 12 && (t.includes(key.slice(0, 18)) || key.includes(t.slice(0, 18)))) {
            matched += 0.5;
            break;
          }
        }
      }
    }
    const score = matched / normTarget.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }

  if (bestScore < 0.4) return "";
  const endLine = Math.min(fileLines.length, bestStart + win);
  const previewLines = fileLines
    .slice(bestStart, Math.min(endLine, bestStart + 6))
    .map((l, idx) => `L${bestStart + 1 + idx}: ${l.slice(0, 110)}`);
  let preview = previewLines.join("\n");
  if (preview.length > 420) preview = `${preview.slice(0, 417)}...`;
  const pct = Math.min(99, Math.round(bestScore * 100));
  return `\n最接近候选区段 L${bestStart + 1}-L${endLine} (~${pct}% 相似):\n${preview}`;
}

export function applyPatchHunksToContent(
  originalContent: string,
  hunks: PatchHunk[],
  relPath: string,
): string {
  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
  let current = originalContent.replace(/\r\n/g, "\n");
  for (let idx = 0; idx < hunks.length; idx += 1) {
    const search = hunks[idx].search.replace(/\r\n/g, "\n");
    const replace = hunks[idx].replace.replace(/\r\n/g, "\n");
    if (!search) {
      throw new BridgeError("INVALID_INPUT", `补丁 ${relPath} 第 ${idx + 1} 块 SEARCH 为空`);
    }
    const firstIdx = current.indexOf(search);
    if (firstIdx !== -1) {
      const secondIdx = current.indexOf(search, firstIdx + 1);
      if (secondIdx !== -1) {
        throw new BridgeError(
          "INVALID_INPUT",
          `补丁 ${relPath} 第 ${idx + 1} 块在目标文件中匹配到多处（存在歧义），已拒绝静默替换`,
        );
      }
      current = current.slice(0, firstIdx) + replace + current.slice(firstIdx + search.length);
      continue;
    }

    // Level 2 fallback: trailing-whitespace-tolerant line sequence matching (must still be globally unique)
    const curLines = current.split("\n");
    const searchLines = search.split("\n");
    const normSearch = searchLines.map((l) => l.trimEnd());
    const matchedStarts: number[] = [];
    for (let s = 0; s <= curLines.length - normSearch.length; s += 1) {
      let ok = true;
      for (let k = 0; k < normSearch.length; k += 1) {
        if (curLines[s + k].trimEnd() !== normSearch[k]) {
          ok = false;
          break;
        }
      }
      if (ok) matchedStarts.push(s);
    }

    if (matchedStarts.length === 0) {
      const hint = findClosestPatchHint(current, search);
      throw new BridgeError(
        "INVALID_INPUT",
        `补丁 ${relPath} 第 ${idx + 1} 块未在目标文件中找到精确匹配（SEARCH 首行: "${search.split("\n")[0].slice(0, 60)}"）${hint}`,
      );
    }
    if (matchedStarts.length > 1) {
      throw new BridgeError(
        "INVALID_INPUT",
        `补丁 ${relPath} 第 ${idx + 1} 块在容错匹配下命中 ${matchedStarts.length} 处（存在歧义），已拒绝静默替换`,
      );
    }
    const startLine = matchedStarts[0];
    const replaceLines = replace.split("\n");
    curLines.splice(startLine, normSearch.length, ...replaceLines);
    current = curLines.join("\n");
  }
  return eol === "\r\n" ? current.replace(/\n/g, "\r\n") : current;
}

export function extractFencedFileBlocks(
  markdown: string,
): Array<{ relativePath: string; language?: string; content: string; error?: string }> {
  const results: Array<{ relativePath: string; language?: string; content: string; error?: string }> = [];
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(/^(`{3,}|~{3,})\s*([^\r\n]*)$/);
    if (!openMatch) {
      i += 1;
      continue;
    }
    const fence = openMatch[1];
    const info = openMatch[2].trim();
    const fileMatch = info.match(/(?:^|\s)(?:file|path)\s*[:=]\s*["']?([^\s"']+)["']?/i);
    const langMatch = info.match(/^([a-zA-Z0-9_+-]+)/);
    const language = langMatch && !/^(file|path)$/i.test(langMatch[1]) ? langMatch[1] : undefined;

    const bodyLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
        closed = true;
        i += 1;
        break;
      }
      bodyLines.push(lines[i]);
      i += 1;
    }

    if (fileMatch && fileMatch[1]) {
      const rawRel = fileMatch[1];
      if (!closed) {
        results.push({
          relativePath: rawRel,
          language,
          content: bodyLines.join("\n"),
          error: `代码块未闭合，可能发生截断: ${rawRel}`,
        });
        continue;
      }
      results.push({
        relativePath: rawRel,
        language,
        content: bodyLines.join("\n") + "\n",
      });
    }
  }
  return results;
}

function runSyntaxCheckOnFile(filePath: string): TokenSaveAuditIssue | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(readTextUtf8Sig(filePath));
    } catch (err) {
      return {
        severity: "error",
        code: "SYNTAX_ERROR",
        file: path.basename(filePath),
        message: `JSON 语法校验失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return null;
  }

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const proc = spawnSync(process.execPath, ["--check", filePath], {
      windowsHide: true,
      timeout: 5000,
    });
    if (proc.status !== 0) {
      const detail = decodeBufferSafe(proc.stderr || proc.stdout).trim().slice(0, 300);
      return {
        severity: "error",
        code: "SYNTAX_ERROR",
        file: path.basename(filePath),
        message: `JS 语法校验失败: ${detail || `exit ${proc.status}`}`,
      };
    }
    return null;
  }

  if (ext === ".py") {
    // Use compile() via -B -c instead of `-m py_compile` because py_compile explicitly writes
    // __pycache__/*.pyc even when -B / PYTHONDONTWRITEBYTECODE=1 are set.
    const pyCheckScript =
      "import sys\np = sys.argv[1]\nwith open(p, 'rb') as f:\n    compile(f.read(), p, 'exec')";
    const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
    const pyCmds: Array<[string, string[]]> =
      process.platform === "win32"
        ? [
            ["py", ["-3", "-B", "-c", pyCheckScript, filePath]],
            ["python", ["-B", "-c", pyCheckScript, filePath]],
          ]
        : [
            ["python3", ["-B", "-c", pyCheckScript, filePath]],
            ["python", ["-B", "-c", pyCheckScript, filePath]],
          ];
    for (const [cmd, args] of pyCmds) {
      const proc = spawnSync(cmd, args, { windowsHide: true, timeout: 5000, env: pyEnv });
      if (proc.error) continue;
      if (proc.status !== 0) {
        const detail = decodeBufferSafe(proc.stderr || proc.stdout).trim().slice(0, 300);
        return {
          severity: "error",
          code: "SYNTAX_ERROR",
          file: path.basename(filePath),
          message: `Python 语法校验失败: ${detail || `exit ${proc.status}`}`,
        };
      }
      return null;
    }
  }

  if (ext === ".ts" || ext === ".tsx") {
    try {
      const req = createRequire(import.meta.url);
      const ts = req("typescript") as typeof import("typescript");
      const src = readTextUtf8Sig(filePath);
      const res = ts.transpileModule(src, {
        fileName: path.basename(filePath),
        reportDiagnostics: true,
        compilerOptions: {
          ...(ext === ".tsx" ? { jsx: ts.JsxEmit.Preserve } : {}),
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      });
      const syntaxErr = (res.diagnostics ?? []).find((d) => d.category === ts.DiagnosticCategory.Error);
      if (syntaxErr) {
        const msg = ts.flattenDiagnosticMessageText(syntaxErr.messageText, " ").slice(0, 300);
        return {
          severity: "error",
          code: "SYNTAX_ERROR",
          file: path.basename(filePath),
          message: `TypeScript 语法校验失败: ${msg}`,
        };
      }
    } catch {
      // typescript not installed in runtime-only env; skip gracefully
    }
    return null;
  }

  if (ext === ".ps1" && process.platform === "win32") {
    const escapedPath = filePath.replace(/'/g, "''");
    const psScript = `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${escapedPath}',[ref]$null,[ref]$e);if($e -and $e.Count -gt 0){$e[0].Message;exit 1}`;
    const proc = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      windowsHide: true,
      timeout: 5000,
    });
    if (!proc.error && proc.status !== 0) {
      const detail = decodeBufferSafe(proc.stdout || proc.stderr).trim().slice(0, 300);
      return {
        severity: "error",
        code: "SYNTAX_ERROR",
        file: path.basename(filePath),
        message: `PowerShell 语法校验失败: ${detail || `exit ${proc.status}`}`,
      };
    }
    return null;
  }

  if (ext === ".yaml" || ext === ".yml") {
    const lines = readTextUtf8Sig(filePath).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\t+/.test(lines[i])) {
        return {
          severity: "error",
          code: "SYNTAX_ERROR",
          file: path.basename(filePath),
          message: `YAML 语法校验失败: 第 ${i + 1} 行使用了 Tab 缩进`,
        };
      }
    }
    return null;
  }

  return null;
}

export function auditStagedFiles(
  stagedFiles: TokenSaveStagedFile[],
  extraIssues: TokenSaveAuditIssue[] = [],
): TokenSaveAuditResult {
  const issues: TokenSaveAuditIssue[] = [...extraIssues];

  for (const sf of stagedFiles) {
    let content = "";
    try {
      content = readTextUtf8Sig(sf.stagedPath);
    } catch {
      issues.push({
        severity: "error",
        code: "STAGED_UNREADABLE",
        file: sf.relativePath,
        message: `暂存文件无法读取: ${sf.stagedPath}`,
      });
      continue;
    }

    if (!content.trim()) {
      issues.push({
        severity: "error",
        code: "EMPTY_STAGED_FILE",
        file: sf.relativePath,
        message: `暂存文件内容为空: ${sf.relativePath}`,
      });
      continue;
    }

    for (const pat of LAZY_TRUNCATION_PATTERNS) {
      if (pat.test(content)) {
        issues.push({
          severity: "error",
          code: "LAZY_TRUNCATION_PLACEHOLDER",
          file: sf.relativePath,
          message: `检测到疑似懒惰省略占位符（如 // ... existing code ...），禁止直接覆盖原文件: ${sf.relativePath}`,
        });
        break;
      }
    }

    if (/\[REDACTED(?:_[A-Z0-9_]+)?\]/.test(content)) {
      issues.push({
        severity: "error",
        code: "REDACTED_PLACEHOLDER_WRITEBACK",
        file: sf.relativePath,
        message: `检测到脱敏占位符 [REDACTED...]，禁止将脱敏占位符回写进源码: ${sf.relativePath}`,
      });
    }

    for (const pat of SECRET_CONTENT_PATTERNS) {
      if (pat.test(content)) {
        issues.push({
          severity: "warn",
          code: "POSSIBLE_SECRET_IN_OUTPUT",
          file: sf.relativePath,
          message: `输出文件中包含疑似密钥/私钥特征，请人工复核: ${sf.relativePath}`,
        });
        break;
      }
    }

    const syntaxIssue = runSyntaxCheckOnFile(sf.stagedPath);
    if (syntaxIssue) {
      syntaxIssue.file = sf.relativePath;
      issues.push(syntaxIssue);
    }
  }

  return {
    passed: !issues.some((i) => i.severity === "error"),
    issues,
    checkedFiles: stagedFiles.length,
  };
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

type LineDiffOp = { type: "equal" | "delete" | "insert"; line: string };

function computeMyersDiffOps(
  oldLines: string[],
  newLines: string[],
  maxEditDist = 1200,
): LineDiffOp[] | null {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return newLines.map((line) => ({ type: "insert", line }));
  if (m === 0) return oldLines.map((line) => ({ type: "delete", line }));
  if (n + m > 12_000) return null;
  const maxD = Math.min(n + m, maxEditDist);
  const offset = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const kIdx = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
        x = v[kIdx + 1];
      } else {
        x = v[kIdx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x += 1;
        y += 1;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        const revOps: LineDiffOp[] = [];
        let curX = n;
        let curY = m;
        for (let step = d; step > 0; step -= 1) {
          const prevV = trace[step];
          const curK = curX - curY;
          const curKIdx = step + curK;
          let prevK: number;
          if (curK === -step || (curK !== step && prevV[curKIdx - 1] < prevV[curKIdx + 1])) {
            prevK = curK + 1;
          } else {
            prevK = curK - 1;
          }
          const prevX = prevV[step + prevK];
          const prevY = prevX - prevK;
          while (curX > prevX && curY > prevY) {
            curX -= 1;
            curY -= 1;
            revOps.push({ type: "equal", line: oldLines[curX] });
          }
          if (curX === prevX) {
            curY -= 1;
            revOps.push({ type: "insert", line: newLines[curY] });
          } else {
            curX -= 1;
            revOps.push({ type: "delete", line: oldLines[curX] });
          }
        }
        while (curX > 0 && curY > 0) {
          curX -= 1;
          curY -= 1;
          revOps.push({ type: "equal", line: oldLines[curX] });
        }
        revOps.reverse();
        return revOps;
      }
    }
  }
  return null;
}

export function computeSimpleLineDelta(
  oldText: string | null,
  newText: string,
  relPath: string,
): { action: "create" | "modify" | "unchanged"; addedLines: number; removedLines: number; patch: string } {
  const newLines = newText.split(/\r?\n/);
  if (oldText === null) {
    const patchLines = [
      `--- /dev/null`,
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${newLines.length} @@`,
      ...newLines.slice(0, 120).map((l) => `+${l}`),
      ...(newLines.length > 120 ? [`+... (${newLines.length - 120} more lines)`] : []),
    ];
    return {
      action: "create",
      addedLines: newLines.length,
      removedLines: 0,
      patch: patchLines.join("\n"),
    };
  }

  if (oldText === newText) {
    return { action: "unchanged", addedLines: 0, removedLines: 0, patch: "" };
  }

  const oldLines = oldText.split(/\r?\n/);
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldMid = oldLines.slice(start, oldEnd + 1);
  const newMid = newLines.slice(start, newEnd + 1);
  const myersOps = computeMyersDiffOps(oldMid, newMid);

  if (!myersOps) {
    // Safe O(N) fallback for very large / heavily rewritten files
    const ctxBefore = oldLines.slice(Math.max(0, start - 2), start).map((l) => ` ${l}`);
    const ctxAfter = oldLines.slice(oldEnd + 1, Math.min(oldLines.length, oldEnd + 3)).map((l) => ` ${l}`);
    const patchLines = [
      `--- a/${relPath}`,
      `+++ b/${relPath}`,
      `@@ -${start + 1},${oldMid.length} +${start + 1},${newMid.length} @@`,
      ...ctxBefore,
      ...oldMid.slice(0, 80).map((l) => `-${l}`),
      ...(oldMid.length > 80 ? [`-... (${oldMid.length - 80} more removed lines)`] : []),
      ...newMid.slice(0, 80).map((l) => `+${l}`),
      ...(newMid.length > 80 ? [`+... (${newMid.length - 80} more added lines)`] : []),
      ...ctxAfter,
    ];
    return {
      action: "modify",
      addedLines: newMid.length,
      removedLines: oldMid.length,
      patch: patchLines.join("\n"),
    };
  }

  const contextLines = 3;
  const leadStart = Math.max(0, start - contextLines);
  const tailEnd = Math.min(oldLines.length, oldEnd + 1 + contextLines);
  const combinedOps: LineDiffOp[] = [
    ...oldLines.slice(leadStart, start).map((line): LineDiffOp => ({ type: "equal", line })),
    ...myersOps,
    ...oldLines.slice(oldEnd + 1, tailEnd).map((line): LineDiffOp => ({ type: "equal", line })),
  ];

  let addedLines = 0;
  let removedLines = 0;
  const changeIndices: number[] = [];
  for (let idx = 0; idx < combinedOps.length; idx += 1) {
    const op = combinedOps[idx];
    if (op.type === "insert") {
      addedLines += 1;
      changeIndices.push(idx);
    } else if (op.type === "delete") {
      removedLines += 1;
      changeIndices.push(idx);
    }
  }

  // Precompute 1-based (oldLine, newLine) cursor before each op
  const oldPosBefore = new Int32Array(combinedOps.length + 1);
  const newPosBefore = new Int32Array(combinedOps.length + 1);
  let curOld = leadStart + 1;
  let curNew = leadStart + 1;
  for (let idx = 0; idx < combinedOps.length; idx += 1) {
    oldPosBefore[idx] = curOld;
    newPosBefore[idx] = curNew;
    const t = combinedOps[idx].type;
    if (t === "equal" || t === "delete") curOld += 1;
    if (t === "equal" || t === "insert") curNew += 1;
  }
  oldPosBefore[combinedOps.length] = curOld;
  newPosBefore[combinedOps.length] = curNew;

  // Merge nearby change spans into standard multi-hunk unified diff ranges
  const hunkRanges: Array<{ start: number; end: number }> = [];
  for (const chIdx of changeIndices) {
    const hStart = Math.max(0, chIdx - contextLines);
    const hEnd = Math.min(combinedOps.length - 1, chIdx + contextLines);
    const prev = hunkRanges[hunkRanges.length - 1];
    if (prev && hStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, hEnd);
    } else {
      hunkRanges.push({ start: hStart, end: hEnd });
    }
  }

  if (hunkRanges.length === 0) {
    return {
      action: "modify",
      addedLines: 0,
      removedLines: 0,
      patch: "",
    };
  }

  const patchLines: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const maxBodyLines = 240;
  let emittedBodyLines = 0;
  let truncated = false;

  for (const hr of hunkRanges) {
    if (emittedBodyLines >= maxBodyLines) {
      truncated = true;
      break;
    }
    const oldStart = oldPosBefore[hr.start];
    const newStart = newPosBefore[hr.start];
    const oldCount = oldPosBefore[hr.end + 1] - oldStart;
    const newCount = newPosBefore[hr.end + 1] - newStart;
    patchLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let idx = hr.start; idx <= hr.end; idx += 1) {
      if (emittedBodyLines >= maxBodyLines) {
        truncated = true;
        break;
      }
      const op = combinedOps[idx];
      const prefix = op.type === "insert" ? "+" : op.type === "delete" ? "-" : " ";
      patchLines.push(`${prefix}${op.line}`);
      emittedBodyLines += 1;
    }
  }
  if (truncated) {
    patchLines.push(`... (diff output truncated at ${maxBodyLines} lines; exact delta: +${addedLines} / -${removedLines})`);
  }

  return {
    action: "modify",
    addedLines,
    removedLines,
    patch: patchLines.join("\n"),
  };
}

interface BackupManifest {
  taskId: string;
  workspaceRoot: string;
  createdAt: string;
  entries: Array<{
    relativePath: string;
    targetPath: string;
    existedBefore: boolean;
    backupPath?: string;
    postApplySha256?: string;
  }>;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256FileIfExists(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  return sha256Buffer(fs.readFileSync(filePath));
}

function restoreFromBackup(
  backupDir: string,
  options?: { force?: boolean },
): {
  restored: number;
  skippedConflicts: Array<{ relativePath: string; reason: string; backupPath?: string }>;
} {
  const manifestPath = path.join(backupDir, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new BridgeError("INVALID_INPUT", `未找到备份清单，无法回滚: ${manifestPath}`);
  }
  const manifest = JSON.parse(readTextUtf8Sig(manifestPath)) as BackupManifest;
  const force = options?.force === true;
  let restored = 0;
  const skippedConflicts: Array<{ relativePath: string; reason: string; backupPath?: string }> = [];

  for (const entry of manifest.entries) {
    if (!force && entry.postApplySha256) {
      const currentSha = sha256FileIfExists(entry.targetPath);
      if (currentSha !== entry.postApplySha256) {
        skippedConflicts.push({
          relativePath: entry.relativePath,
          reason:
            currentSha === undefined
              ? "目标文件在回滚前已被外部删除，已跳过回滚以保护现场"
              : "目标文件在写入后被并发修改（SHA-256 漂移），已跳过回滚以保护人工改动",
          ...(entry.backupPath ? { backupPath: entry.backupPath } : {}),
        });
        continue;
      }
    }

    if (entry.existedBefore && entry.backupPath && fs.existsSync(entry.backupPath)) {
      const rawBuf = fs.readFileSync(entry.backupPath);
      writeBufferAtomic(entry.targetPath, rawBuf);
      restored += 1;
    } else if (!entry.existedBefore && fs.existsSync(entry.targetPath)) {
      fs.unlinkSync(entry.targetPath);
      restored += 1;
    }
  }
  return { restored, skippedConflicts };
}

const DANGEROUS_VERIFY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bgit\s+push\b/i, reason: "禁止在自动验证/闭环中执行 git push" },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: "禁止执行破坏性 git reset --hard" },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, reason: "禁止执行破坏性 git clean -f" },
  { re: /\bgit\s+checkout\s+--\s+\./i, reason: "禁止执行全量丢弃 git checkout -- ." },
  { re: /\brm\s+-[a-z]*r[a-z]*f\s+(?:\/|~|\$HOME|[A-Za-z]:[\\/])/i, reason: "禁止执行高危递归删除 rm -rf" },
  { re: /\bRemove-Item\b[^\n]*-Recurse\b[^\n]*-Force\b/i, reason: "禁止执行高危 Remove-Item -Recurse -Force" },
  { re: /\b(?:del|erase)\s+\/[sq]/i, reason: "禁止执行静默批量删除 del /s /q" },
  { re: /\bformat\s+[A-Za-z]:/i, reason: "禁止执行磁盘格式化命令" },
  { re: /\breg\s+(?:add|delete)\b/i, reason: "禁止修改 Windows 注册表" },
  { re: /\b(?:shutdown|restart-computer|stop-computer)\b/i, reason: "禁止执行关机或重启命令" },
  { re: /\b(?:Invoke-Expression|iex)\b/i, reason: "禁止使用 Invoke-Expression / iex 动态执行" },
  { re: /\b(?:curl|wget|irm|Invoke-RestMethod)\b[^\n]*\|\s*(?:sh|bash|powershell|pwsh|iex)\b/i, reason: "禁止远程管道脚本执行" },
];

export function assertSafeVerifyCommand(command: string): void {
  const trimmed = command.trim();
  if (!trimmed) return;
  for (const rule of DANGEROUS_VERIFY_PATTERNS) {
    if (rule.re.test(trimmed)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `安全铁闸已拦截高危验证命令（${rule.reason}）: ${trimmed.slice(0, 120)}`,
      );
    }
  }
}

function countTestCasesAndAssertions(content: string): number {
  const matches = content.match(/\b(?:test|it)\s*\(|\bdef\s+test_|\bassert(?:\.[a-zA-Z_]+|\s*\()|\bexpect\s*\(/g);
  return matches ? matches.length : 0;
}

function isTestFilePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  return /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$/i.test(norm);
}

function isInsideAllowedPaths(relPath: string, allowedPaths: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  for (const raw of allowedPaths) {
    const clean = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
    if (!clean) continue;
    if (norm === clean || norm.startsWith(`${clean}/`)) {
      return true;
    }
  }
  return false;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const THIRD_PARTY_FRAME_RE = /(?:node_modules[\\/]|site-packages[\\/]|dist-packages[\\/]|[\\/]\.venv[\\/]|[\\/]_pytest[\\/])/i;
const FAIL_SIGNAL_RE =
  /(?:error\s+TS\d+:|error\[E\d+\]:|\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|ValueError|RuntimeError|Error:|FAIL|FAILED|not ok \d+|Traceback|Exception|fatal:|timed out|ETIMEDOUT)\b|^\s*[✖×✕]\s|^\s*E\s{2,}|^\s*>\s{2,}|^\s*(?:actual|expected):|---\s*FAIL:)/i;

function joinLinesBounded(lines: string[], maxChars: number): string {
  const out: string[] = [];
  let total = 0;
  for (const ln of lines) {
    const add = ln.length + (out.length > 0 ? 1 : 0);
    if (total + add > maxChars) {
      const rem = maxChars - total - (out.length > 0 ? 1 : 0);
      if (rem > 40) {
        out.push(`${ln.slice(0, rem - 16)}... [compacted]`);
      }
      break;
    }
    out.push(ln);
    total += add;
  }
  return out.join("\n").trim();
}

export function compactVerifyOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  options?: { maxChars?: number; timedOut?: boolean },
): { text: string; compacted: boolean; rawChars: number } {
  const maxChars = Math.max(200, options?.maxChars ?? (exitCode === 0 ? 800 : 2400));
  const rawCombined = `${stdout || ""}\n${stderr || ""}`.trim();
  const rawChars = rawCombined.length;
  const cleaned = rawCombined.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
  const timeoutPrefix = options?.timedOut ? "[VERIFY TIMEOUT: 60s]\n" : "";

  if (!cleaned) {
    return { text: timeoutPrefix.trim(), compacted: false, rawChars };
  }

  // Preserve valid JSON payloads without breaking structure
  if (cleaned[0] === "{" || cleaned[0] === "[") {
    try {
      const parsed = JSON.parse(cleaned);
      const minified = JSON.stringify(parsed);
      if (minified.length <= maxChars) {
        return {
          text: `${timeoutPrefix}${minified}`,
          compacted: minified.length < rawChars,
          rawChars,
        };
      }
    } catch {
      // fall through to text compaction
    }
  }

  const nonEmpty = cleaned
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  if (exitCode === 0) {
    if (cleaned.length <= Math.min(maxChars, 1200)) {
      return { text: cleaned, compacted: cleaned.length < rawChars, rawChars };
    }
    const summaryLines = nonEmpty.filter(
      (ln) =>
        !/^\s*(?:> |npm warn|npm notice|collecting |ok\s+\d+\s+-)/i.test(ln) &&
        /\b(?:passed|pass|tests?|ok|ran \d+|finished|test result:|skipped|warning)\b/i.test(ln),
    );
    const chosen = summaryLines.length > 0 ? summaryLines.slice(-10) : nonEmpty.slice(-10);
    // Keep from the tail backward so final summary lines are never dropped by maxChars
    const tailKept: string[] = [];
    let tailChars = 0;
    for (let i = chosen.length - 1; i >= 0; i -= 1) {
      const ln = chosen[i];
      const add = ln.length + (tailKept.length > 0 ? 1 : 0);
      if (tailChars + add > maxChars && tailKept.length > 0) break;
      tailKept.push(ln);
      tailChars += add;
    }
    const compactedText = joinLinesBounded(tailKept.reverse(), maxChars);
    return { text: compactedText, compacted: true, rawChars };
  }

  // Failure path: drop noisy third-party frames unless they are explicit error headers
  const filtered = nonEmpty.filter((ln) => {
    if (/^\s*(?:npm warn|npm notice|Compiling |Checking |Downloading |Fresh )/i.test(ln)) {
      return false;
    }
    if (THIRD_PARTY_FRAME_RE.test(ln) && !/^(?:FAIL|FAILED|ERROR|AssertionError)/i.test(ln.trim())) {
      return false;
    }
    return true;
  });

  const selected = new Set<number>();
  let inShortSummary = false;
  for (let i = 0; i < filtered.length; i += 1) {
    const ln = filtered[i];
    if (/short test summary info/i.test(ln)) {
      inShortSummary = true;
      selected.add(i);
      continue;
    }
    if (inShortSummary) {
      selected.add(i);
      continue;
    }
    if (FAIL_SIGNAL_RE.test(ln)) {
      for (let k = Math.max(0, i - 2); k <= Math.min(filtered.length - 1, i + 5); k += 1) {
        selected.add(k);
      }
    }
  }

  // Always retain the last 20 lines for final summary context
  for (let i = Math.max(0, filtered.length - 20); i < filtered.length; i += 1) {
    selected.add(i);
  }

  const kept = Array.from(selected)
    .sort((a, b) => a - b)
    .map((idx) => filtered[idx]);
  const body = joinLinesBounded(kept.length > 0 ? kept : nonEmpty.slice(-25), Math.max(120, maxChars - timeoutPrefix.length));
  const finalText = `${timeoutPrefix}${body}`.trim();
  return {
    text: finalText,
    compacted: finalText.length < rawChars || cleaned.length < rawChars,
    rawChars,
  };
}

export function resolveWorkspaceVenvEnv(
  workspaceRoot: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; venvPath?: string } {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (nextEnv.VIRTUAL_ENV && nextEnv.VIRTUAL_ENV.trim()) {
    return { env: nextEnv };
  }

  const binSubdir = process.platform === "win32" ? "Scripts" : "bin";
  const pyExe = process.platform === "win32" ? "python.exe" : "python";

  for (const name of [".venv", "venv"]) {
    const candidate = path.join(workspaceRoot, name);
    try {
      if (!fs.existsSync(candidate)) continue;
      const stat = fs.lstatSync(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const binDir = path.join(candidate, binSubdir);
      const pyPath = path.join(binDir, pyExe);
      if (!fs.existsSync(pyPath)) continue;

      const pathKey = Object.keys(nextEnv).find((k) => k.toLowerCase() === "path") ?? "PATH";
      const existingPath = nextEnv[pathKey] ?? "";
      const parts = existingPath.split(path.delimiter).filter(Boolean);
      const alreadyFirst =
        parts.length > 0 &&
        (process.platform === "win32"
          ? parts[0].toLowerCase() === binDir.toLowerCase()
          : parts[0] === binDir);
      nextEnv[pathKey] = alreadyFirst ? existingPath : [binDir, ...parts].join(path.delimiter);
      nextEnv.VIRTUAL_ENV = candidate;
      delete nextEnv.PYTHONHOME;
      return { env: nextEnv, venvPath: candidate };
    } catch {
      // fail-open on unreadable candidate
    }
  }
  return { env: nextEnv };
}

function runVerifyCommand(
  workspaceRoot: string,
  command: string,
  logDir?: string,
): {
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  timedOut?: boolean;
  fullLogPath?: string;
  venvPath?: string;
  compacted?: boolean;
  rawChars?: number;
} {
  assertSafeVerifyCommand(command);
  const { env, venvPath } = resolveWorkspaceVenvEnv(workspaceRoot, process.env);
  const proc =
    process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
          cwd: workspaceRoot,
          env,
          windowsHide: true,
          timeout: 60_000,
        })
      : spawnSync("sh", ["-c", command], {
          cwd: workspaceRoot,
          env,
          timeout: 60_000,
        });

  const timedOut = (proc.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const stdout = decodeBufferSafe(proc.stdout);
  const stderr = decodeBufferSafe(proc.stderr);
  const exitCode = !timedOut && typeof proc.status === "number" ? proc.status : 1;

  let fullLogPath: string | undefined;
  if (logDir) {
    try {
      ensureDir(logDir);
      fullLogPath = path.join(logDir, "verify-full.log");
      const fullPayload = [
        `# command: ${command}`,
        `# exitCode: ${exitCode}${timedOut ? " (ETIMEDOUT)" : ""}`,
        ...(venvPath ? [`# venv: ${venvPath}`] : []),
        "",
        "--- STDOUT ---",
        stdout,
        "",
        "--- STDERR ---",
        stderr,
      ].join("\n");
      writeTextAtomic(fullLogPath, fullPayload);
    } catch {
      fullLogPath = undefined;
    }
  }

  const compacted = compactVerifyOutput(stdout, stderr, exitCode, { timedOut });
  return {
    command,
    exitCode,
    passed: exitCode === 0 && !timedOut,
    outputTail: compacted.text,
    ...(timedOut ? { timedOut: true } : {}),
    ...(fullLogPath ? { fullLogPath } : {}),
    ...(venvPath ? { venvPath } : {}),
    compacted: compacted.compacted,
    rawChars: compacted.rawChars,
  };
}

export interface ApplyStagedOptions {
  paths: BridgePaths;
  taskId: string;
  workspaceRoot: string;
  files?: string[];
  allowedPaths?: string[];
  dryRun?: boolean;
  force?: boolean;
  verifyCmd?: string;
  rollbackOnVerifyFail?: boolean;
  rollback?: boolean;
}

export function applyStagedFiles(options: ApplyStagedOptions): TokenSaveApplyResult {
  const safeTaskId = sanitizeSegment(options.taskId, "taskId");
  const outDir = resolveOutputDir(options.paths, safeTaskId);
  const workspaceRoot = path.resolve(options.workspaceRoot);
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new BridgeError("INVALID_INPUT", `workspace_root 不存在或不是目录: ${workspaceRoot}`);
  }

  const backupDir = path.join(outDir, "backup");
  if (options.rollback) {
    const rb = restoreFromBackup(backupDir, { force: options.force === true });
    return {
      taskId: safeTaskId,
      dryRun: false,
      rolledBack: rb.restored > 0 || rb.skippedConflicts.length === 0,
      ...(rb.skippedConflicts.length > 0 ? { rollbackConflicts: rb.skippedConflicts } : {}),
      workspaceRoot,
      backupDir,
      files: [],
      appliedCount: rb.restored,
      audit: { passed: true, issues: [], checkedFiles: 0 },
    };
  }

  const manifestPath = path.join(outDir, "staged-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new BridgeError(
      "INVALID_INPUT",
      `任务 '${safeTaskId}' 没有可应用的暂存文件（需在 gemini_web_tokensave_run 时开启 extract_files=true）。`,
    );
  }

  const manifest = JSON.parse(readTextUtf8Sig(manifestPath)) as {
    taskId: string;
    stagedDir: string;
    files: TokenSaveStagedFile[];
  };

  let selected = manifest.files;
  if (options.files && options.files.length > 0) {
    const allow = new Set(options.files.map((f) => f.trim().replace(/\\/g, "/").replace(/^\.\//, "")));
    selected = manifest.files.filter((f) => allow.has(f.relativePath));
    if (selected.length === 0) {
      throw new BridgeError(
        "INVALID_INPUT",
        `指定的 files 白名单未匹配到任何暂存文件。可用暂存文件: ${manifest.files.map((f) => f.relativePath).join(", ")}`,
      );
    }
  }

  const entries: TokenSaveDiffEntry[] = [];
  const patchChunks: string[] = [];
  const resolvedContents = new Map<string, string>();
  const auditTargets: TokenSaveStagedFile[] = [];
  const patchedAuditDir = path.join(outDir, "staged-patched");

  const cleanAllowedPaths = (options.allowedPaths ?? [])
    .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);

  for (const sf of selected) {
    const safeRel = validateRelativeStagePath(sf.relativePath);
    if (safeRel === ".git" || safeRel.startsWith(".git/") || isSensitiveFile(safeRel, true)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `安全铁闸已拒绝修改敏感或版本控制内部路径: ${safeRel}`,
      );
    }
    if (cleanAllowedPaths.length > 0 && !isInsideAllowedPaths(safeRel, cleanAllowedPaths)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `安全铁闸已拦截越界写入 '${safeRel}'（仅允许在白名单路径内修改: ${cleanAllowedPaths.join(", ")}）`,
      );
    }
    const targetPath = assertInsideBaseDir(workspaceRoot, path.join(workspaceRoot, safeRel));
    const oldContent = fs.existsSync(targetPath) ? readTextUtf8Sig(targetPath) : null;
    let newContent: string;
    if (sf.kind === "patch") {
      if (oldContent === null) {
        throw new BridgeError("INVALID_INPUT", `局部补丁目标文件不存在: ${safeRel}`);
      }
      const patchObj = JSON.parse(readTextUtf8Sig(sf.stagedPath)) as { hunks: PatchHunk[] };
      newContent = applyPatchHunksToContent(oldContent, patchObj.hunks, safeRel);
      const patchedStagePath = assertInsideBaseDir(patchedAuditDir, path.join(patchedAuditDir, safeRel));
      writeTextAtomic(patchedStagePath, newContent);
      auditTargets.push({
        ...sf,
        stagedPath: patchedStagePath,
      });
    } else {
      newContent = readTextUtf8Sig(sf.stagedPath);
      // Preserve existing file's CRLF line endings when applying full-file replacements
      if (oldContent !== null && oldContent.includes("\r\n")) {
        newContent = newContent.replace(/\r?\n/g, "\r\n");
      }
      auditTargets.push(sf);
    }
    resolvedContents.set(safeRel, newContent);
  }

  const audit = auditStagedFiles(auditTargets);

  for (const sf of selected) {
    const safeRel = validateRelativeStagePath(sf.relativePath);
    const targetPath = assertInsideBaseDir(workspaceRoot, path.join(workspaceRoot, safeRel));
    const oldContent = fs.existsSync(targetPath) ? readTextUtf8Sig(targetPath) : null;
    const newContent = resolvedContents.get(safeRel) ?? "";
    const delta = computeSimpleLineDelta(oldContent, newContent, safeRel);
    const fileWarnings = audit.issues
      .filter((i) => i.file === safeRel)
      .map((i) => `[${i.severity}:${i.code}] ${i.message}`);

    if (sf.source === "download_zip" && !safeRel.includes("/") && oldContent === null) {
      const subdirMatches = findSubdirBasenameMatches(workspaceRoot, safeRel, 3);
      if (subdirMatches.length > 0) {
        const msg = `ZIP 条目 '${safeRel}' 疑似扁平化路径错位：工作区根目录不存在该文件，但子目录存在匹配 (${subdirMatches.join(", ")})，已阻断静默在根目录新建`;
        audit.issues.push({ severity: "error", code: "ZIP_FLAT_PATH_MISALIGNED", file: safeRel, message: msg });
        audit.passed = false;
        fileWarnings.push(`[error:ZIP_FLAT_PATH_MISALIGNED] ${msg}`);
      }
    }

    if (delta.action === "modify" && oldContent) {
      const oldLineCount = oldContent.split(/\r?\n/).length;
      const newLineCount = newContent.split(/\r?\n/).length;
      if (oldLineCount >= 40 && newLineCount < oldLineCount * 0.5) {
        const msg = `检测到异常大幅删减（原 ${oldLineCount} 行 → 现 ${newLineCount} 行，删减超过 50%），疑似截断覆写已阻断`;
        audit.issues.push({ severity: "error", code: "SUSPICIOUS_DELETION", file: safeRel, message: msg });
        audit.passed = false;
        fileWarnings.push(`[error:SUSPICIOUS_DELETION] ${msg}`);
      } else if (delta.removedLines > 30 && delta.addedLines < delta.removedLines * 0.4) {
        fileWarnings.push(
          `[warn:LARGE_DELETION] 检测到大幅删减（-${delta.removedLines} / +${delta.addedLines}），请确认非截断覆写`,
        );
      }

      if (isTestFilePath(safeRel)) {
        if (sf.source === "download_zip") {
          const msg = `来源为 download_zip 的整文件产物将覆盖已有测试文件 '${safeRel}'，请先核查 diff 避免冲掉本地 TDD 用例`;
          audit.issues.push({ severity: "warn", code: "ZIP_OVERWRITES_TEST_FILE", file: safeRel, message: msg });
          fileWarnings.push(`[warn:ZIP_OVERWRITES_TEST_FILE] ${msg}`);
        }
        const oldTests = countTestCasesAndAssertions(oldContent);
        const newTests = countTestCasesAndAssertions(newContent);
        if (oldTests > 0 && newTests < oldTests) {
          const msg = `检测到测试文件断言/用例数净减少（${oldTests} → ${newTests}），疑似删测试规避失败已阻断`;
          audit.issues.push({ severity: "error", code: "TEST_TAMPERING", file: safeRel, message: msg });
          audit.passed = false;
          fileWarnings.push(`[error:TEST_TAMPERING] ${msg}`);
        }
      }
    }

    entries.push({
      relativePath: safeRel,
      targetPath,
      action: delta.action,
      addedLines: delta.addedLines,
      removedLines: delta.removedLines,
      ...(sf.kind ? { kind: sf.kind } : {}),
      ...(sf.source ? { source: sf.source } : {}),
      warnings: fileWarnings,
    });
    if (delta.patch) {
      patchChunks.push(delta.patch);
    }
  }

  const diffPatchPath = path.join(outDir, "diff.patch");
  writeTextAtomic(diffPatchPath, patchChunks.join("\n\n") + "\n");

  const dryRun = options.dryRun !== false;
  if (dryRun) {
    return {
      taskId: safeTaskId,
      dryRun: true,
      workspaceRoot,
      diffPatchPath,
      files: entries,
      appliedCount: 0,
      audit,
    };
  }

  if (!audit.passed && !options.force) {
    throw new BridgeError(
      "INVALID_INPUT",
      `暂存文件未通过机械质检（${audit.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; ")}），已阻止直接写入。请先修复或显式传入 force=true。`,
      { audit, diffPatchPath },
    );
  }

  // Phase 1: Backup all originals and persist backup-manifest.json BEFORE mutating workspace
  ensureDir(backupDir);
  const backupManifest: BackupManifest = {
    taskId: safeTaskId,
    workspaceRoot,
    createdAt: new Date().toISOString(),
    entries: [],
  };

  const toApply: Array<{ sf: (typeof selected)[number]; entry: (typeof entries)[number] }> = [];
  for (let i = 0; i < selected.length; i++) {
    const sf = selected[i];
    const entry = entries[i];
    if (entry.action === "unchanged") continue;

    const existedBefore = fs.existsSync(entry.targetPath);
    let backupFilePath: string | undefined;
    if (existedBefore) {
      backupFilePath = assertInsideBaseDir(backupDir, path.join(backupDir, entry.relativePath));
      writeBufferAtomic(backupFilePath, fs.readFileSync(entry.targetPath));
    }
    backupManifest.entries.push({
      relativePath: entry.relativePath,
      targetPath: entry.targetPath,
      existedBefore,
      ...(backupFilePath ? { backupPath: backupFilePath } : {}),
    });
    toApply.push({ sf, entry });
  }

  writeJsonAtomic(path.join(backupDir, "backup-manifest.json"), backupManifest);

  // Phase 2: Atomic write staged files (auto-rollback on any mid-flight write error)
  let appliedCount = 0;
  try {
    for (let idx = 0; idx < toApply.length; idx += 1) {
      const { sf, entry } = toApply[idx];
      const newContent = resolvedContents.get(entry.relativePath) ?? readTextUtf8Sig(sf.stagedPath);
      writeTextAtomic(entry.targetPath, newContent);
      backupManifest.entries[idx].postApplySha256 = sha256FileIfExists(entry.targetPath);
      appliedCount += 1;
    }
    writeJsonAtomic(path.join(backupDir, "backup-manifest.json"), backupManifest);
  } catch (err) {
    try {
      restoreFromBackup(backupDir, { force: true });
    } catch {
      // preserve original error
    }
    throw err;
  }

  let verifyResult: TokenSaveApplyResult["verify"];
  let rolledBack = false;
  let rollbackConflicts: TokenSaveApplyResult["rollbackConflicts"];
  if (options.verifyCmd && options.verifyCmd.trim()) {
    verifyResult = runVerifyCommand(workspaceRoot, options.verifyCmd.trim(), outDir);
    if (!verifyResult.passed && options.rollbackOnVerifyFail !== false) {
      const rb = restoreFromBackup(backupDir, { force: false });
      rolledBack = rb.restored > 0 || rb.skippedConflicts.length === 0;
      if (rb.skippedConflicts.length > 0) {
        rollbackConflicts = rb.skippedConflicts;
      }
    }
  }

  return {
    taskId: safeTaskId,
    dryRun: false,
    ...(rolledBack ? { rolledBack: true } : {}),
    ...(rollbackConflicts ? { rollbackConflicts } : {}),
    workspaceRoot,
    diffPatchPath,
    backupDir,
    files: entries,
    appliedCount,
    audit,
    ...(verifyResult ? { verify: verifyResult } : {}),
  };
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

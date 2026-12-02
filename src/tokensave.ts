import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
  BridgeError,
  InteractionMode,
  TaskRecord,
  TokenSaveApplyResult,
  TokenSaveAuditIssue,
  TokenSaveAuditResult,
  TokenSaveBundleReport,
  TokenSaveDiffEntry,
  TokenSaveDigest,
  TokenSaveHeading,
  TokenSaveLedger,
  TokenSaveModePreference,
  TokenSaveStagedFile,
  TokenSaveTaskType,
} from "./types.js";

const EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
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
]);

const DIRECT_UPLOAD_EXTS = new Set([
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".csv",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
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
  /\/\/\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/i,
  /\/\*\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/i,
  /#\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/i,
  /<!--\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/i,
  /^\s*\.\.\.\s*\((rest|remaining|existing|unchanged|omitted).*?\)\s*$/im,
  /\/\/\s*省略(其余|现有|未修改|原有)代码/,
  /#\s*省略(其余|现有|未修改|原有)代码/,
];

const SECRET_CONTENT_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
];

const REFUSAL_PATTERNS: RegExp[] = [
  /^(i'm sorry,?\s+as an ai|as a language model|i cannot help with that)/i,
  /^(我只是一个文本\s*ai|身为一个语言模型|抱歉，我无法)/,
];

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

export function resolveTokenSaveRoute(options: {
  taskType: TokenSaveTaskType;
  requestedMode?: TokenSaveModePreference;
  hasContextFiles?: boolean;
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

  switch (options.taskType) {
    case "summarize":
    case "transform":
      return {
        primaryMode: "chat",
        fallbackToChatAllowed: false,
        reason: `auto_${options.taskType}_fast_chat`,
      };
    case "research":
      return {
        primaryMode: options.hasContextFiles ? "task" : "deep_research",
        fallbackToChatAllowed: true,
        reason: options.hasContextFiles
          ? "auto_research_with_local_files_via_task"
          : "auto_research_web_deep_research",
      };
    case "code":
    case "analyze":
    case "draft":
    case "general":
    default:
      return {
        primaryMode: "task",
        fallbackToChatAllowed: true,
        reason: `auto_${options.taskType}_prefer_task`,
      };
  }
}

export interface PrepareContextOptions {
  contextPaths?: string[];
  excludeGlobs?: string[];
  maxBundleKb?: number;
  outDir: string;
}

export function prepareContextUpload(options: PrepareContextOptions): TokenSaveBundleReport {
  const rawPaths = options.contextPaths ?? [];
  const excludeGlobs = options.excludeGlobs ?? [];
  const maxBundleBytes = Math.min(2048, Math.max(16, options.maxBundleKb ?? 512)) * 1024;
  const maxDirectFiles = 6;
  const maxDirectFileBytes = 20 * 1024 * 1024;

  const bundledFiles: TokenSaveBundleReport["bundledFiles"] = [];
  const directFiles: TokenSaveBundleReport["directFiles"] = [];
  const skippedFiles: TokenSaveBundleReport["skippedFiles"] = [];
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
      if (directFiles.length >= maxDirectFiles) {
        skippedFiles.push({
          path: displayPath,
          reason: `超出单次直传富媒体文件上限 (${maxDirectFiles})`,
        });
        return;
      }
      if (stat.size > maxDirectFileBytes) {
        skippedFiles.push({ path: displayPath, reason: "单个直传文件超过 20MB 上限" });
        return;
      }
      directFiles.push({ path: resolved, bytes: stat.size });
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
      walkDir(resolved, path.basename(resolved) || "dir", resolved);
    } else if (stat.isFile()) {
      collectFile(resolved, path.basename(resolved), false);
    }
  }

  const chunks: string[] = [];
  let usedBytes = 0;
  let totalInputBytes = 0;

  for (const d of directFiles) {
    totalInputBytes += d.bytes;
  }

  for (const item of textCandidates) {
    let rawText: string;
    try {
      rawText = readTextUtf8Sig(item.resolved);
    } catch {
      skippedFiles.push({ path: item.displayPath, reason: "文本读取失败" });
      continue;
    }

    const lines = rawText.split(/\r?\n/);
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

  if (chunks.length > 0) {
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
  }

  const bundleTextTokens = chunks.reduce((acc, c) => acc + estimateTokens(c), 0);
  // Conservative estimate for directly uploaded PDF/Doc/CSV/Image files (~1500 tokens each, capped)
  const directTokens = directFiles.reduce(
    (acc, d) => acc + Math.min(8000, Math.max(800, Math.round(d.bytes / 120))),
    0,
  );

  return {
    uploadFiles,
    bundleFilePath,
    bundledFiles,
    directFiles,
    skippedFiles,
    totalInputBytes,
    estimatedInputTokensOffloaded: bundleTextTokens + directTokens,
  };
}

export function buildTokenSavePrompt(options: {
  goal: string;
  taskType: TokenSaveTaskType;
  extractFiles?: boolean;
  bundle?: TokenSaveBundleReport;
  languageHint?: string;
}): string {
  const lines: string[] = [];
  lines.push(options.goal.trim());
  lines.push("");
  lines.push("---");
  lines.push("Output Contract (follow strictly so downstream automation can parse reliably):");
  lines.push(
    "1. Start your response with a `## Executive Summary` section containing 3-5 concise bullet points summarizing the conclusion, key deliverables, and any risks.",
  );

  if (options.bundle && (options.bundle.bundledFiles.length > 0 || options.bundle.directFiles.length > 0)) {
    lines.push(
      `2. Ground your analysis strictly in the uploaded context (${options.bundle.bundledFiles.length} bundled text/code file(s) and ${options.bundle.directFiles.length} direct attachment(s)). Cite concrete filenames and line numbers where helpful.`,
    );
  }

  if (options.taskType === "code" && options.extractFiles) {
    lines.push(
      "3. For EVERY file to create or modify, emit a complete fenced code block whose info string specifies the exact workspace-relative path as `file:<relative/path>` (for example: ```ts file:src/example.ts).",
    );
    lines.push(
      "4. NEVER use lazy ellipsis or truncation placeholders such as `// ... existing code ...`, `# ... unchanged ...`, or `/* rest omitted */`. Every `file:` block must contain the complete, syntactically valid file content.",
    );
  } else if (options.taskType === "code") {
    lines.push(
      "3. Provide exact target filenames, concrete code blocks or diffs, and edge cases without lazy placeholders.",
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
    const pyCmds: Array<[string, string[]]> =
      process.platform === "win32"
        ? [
            ["py", ["-3", "-m", "py_compile", filePath]],
            ["python", ["-m", "py_compile", filePath]],
          ]
        : [
            ["python3", ["-m", "py_compile", filePath]],
            ["python", ["-m", "py_compile", filePath]],
          ];
    for (const [cmd, args] of pyCmds) {
      const proc = spawnSync(cmd, args, { windowsHide: true, timeout: 5000 });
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

export function materializeAndAuditOutput(options: {
  paths: BridgePaths;
  taskId: string;
  goal: string;
  taskType: TokenSaveTaskType;
  requestedMode: TokenSaveModePreference;
  actualMode: InteractionMode;
  modeFallback?: { requested: InteractionMode; actual: InteractionMode; reason: string };
  askResult: AskResult;
  bundle?: TokenSaveBundleReport;
  outputPath?: string;
  extractFiles?: boolean;
  maxSummaryChars?: number;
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
  const fullMarkdown = fullParts.join("") + "\n";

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
  for (const refPat of REFUSAL_PATTERNS) {
    if (refPat.test(trimmedBody)) {
      reportIssues.push({
        severity: "error",
        code: "MODEL_REFUSAL",
        message: "检测到模型拒答话术，请检查提示词或上下文内容。",
      });
      break;
    }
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
    stagedDir = path.join(outDir, "staged");
    ensureDir(stagedDir);

    if (blocks.length === 0) {
      reportIssues.push({
        severity: "warn",
        code: "NO_FILE_BLOCKS_FOUND",
        message: "已开启 extract_files=true，但回复中未找到 `file:<path>` 标注的代码块。",
      });
    }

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
        stagedFiles.push({
          relativePath: safeRel,
          stagedPath,
          bytes: Buffer.byteLength(block.content, "utf8"),
          lines: block.content.split(/\r?\n/).length,
          ...(block.language ? { language: block.language } : {}),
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

    // Persist staged manifest so gemini_web_tokensave_apply can verify deterministically
    writeJsonAtomic(path.join(outDir, "staged-manifest.json"), {
      taskId: options.taskId,
      stagedDir,
      files: stagedFiles,
    });
  }

  const audit = auditStagedFiles(stagedFiles, reportIssues);

  const offloadedInputTokensEst = options.bundle?.estimatedInputTokensOffloaded ?? 0;
  const offloadedOutputTokensEst = estimateTokens(fullMarkdown);
  const reportLines = fullMarkdown.split(/\r?\n/).length;

  const provisionalDigest: TokenSaveDigest = {
    taskId: options.taskId,
    taskType: options.taskType,
    accountId: options.askResult.accountId,
    conversationId: options.askResult.conversationId,
    conversationUrl: options.askResult.conversationUrl,
    requestedMode: options.requestedMode,
    actualMode: options.actualMode,
    ...(options.modeFallback ? { modeFallback: options.modeFallback } : {}),
    ...(options.askResult.modelActive ? { modelActive: options.askResult.modelActive } : {}),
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
          },
        }
      : {}),
    ...(stagedDir ? { stagedDir } : {}),
    stagedFiles,
    media: options.askResult.media,
    audit,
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
  };

  return provisionalDigest;
}

function computeSimpleLineDelta(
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
  // Fast prefix/suffix trim for accurate compact diff without O(N*M) blowup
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

  const removedSlice = oldLines.slice(start, oldEnd + 1);
  const addedSlice = newLines.slice(start, newEnd + 1);
  const ctxBefore = oldLines.slice(Math.max(0, start - 2), start).map((l) => ` ${l}`);
  const ctxAfter = oldLines.slice(oldEnd + 1, Math.min(oldLines.length, oldEnd + 3)).map((l) => ` ${l}`);

  const patchLines = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${start + 1},${removedSlice.length} +${start + 1},${addedSlice.length} @@`,
    ...ctxBefore,
    ...removedSlice.slice(0, 80).map((l) => `-${l}`),
    ...(removedSlice.length > 80 ? [`-... (${removedSlice.length - 80} more removed lines)`] : []),
    ...addedSlice.slice(0, 80).map((l) => `+${l}`),
    ...(addedSlice.length > 80 ? [`+... (${addedSlice.length - 80} more added lines)`] : []),
    ...ctxAfter,
  ];

  return {
    action: "modify",
    addedLines: addedSlice.length,
    removedLines: removedSlice.length,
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
  }>;
}

function restoreFromBackup(backupDir: string): number {
  const manifestPath = path.join(backupDir, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new BridgeError("INVALID_INPUT", `未找到备份清单，无法回滚: ${manifestPath}`);
  }
  const manifest = JSON.parse(readTextUtf8Sig(manifestPath)) as BackupManifest;
  let restored = 0;
  for (const entry of manifest.entries) {
    if (entry.existedBefore && entry.backupPath && fs.existsSync(entry.backupPath)) {
      const content = fs.readFileSync(entry.backupPath, "utf8");
      writeTextAtomic(entry.targetPath, content);
      restored += 1;
    } else if (!entry.existedBefore && fs.existsSync(entry.targetPath)) {
      fs.unlinkSync(entry.targetPath);
      restored += 1;
    }
  }
  return restored;
}

function runVerifyCommand(workspaceRoot: string, command: string): {
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
} {
  const proc =
    process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
          cwd: workspaceRoot,
          windowsHide: true,
          timeout: 60_000,
        })
      : spawnSync("sh", ["-c", command], {
          cwd: workspaceRoot,
          timeout: 60_000,
        });

  const stdout = decodeBufferSafe(proc.stdout);
  const stderr = decodeBufferSafe(proc.stderr);
  const combined = `${stdout}\n${stderr}`.trim();
  const exitCode = typeof proc.status === "number" ? proc.status : 1;
  const maxTail = exitCode === 0 ? 500 : 1600;
  const outputTail =
    combined.length > maxTail ? `...\n${combined.slice(combined.length - maxTail)}` : combined;
  return {
    command,
    exitCode,
    passed: exitCode === 0,
    outputTail,
  };
}

export interface ApplyStagedOptions {
  paths: BridgePaths;
  taskId: string;
  workspaceRoot: string;
  files?: string[];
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
    const restoredCount = restoreFromBackup(backupDir);
    return {
      taskId: safeTaskId,
      dryRun: false,
      rolledBack: true,
      workspaceRoot,
      backupDir,
      files: [],
      appliedCount: restoredCount,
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

  const audit = auditStagedFiles(selected);
  const entries: TokenSaveDiffEntry[] = [];
  const patchChunks: string[] = [];

  for (const sf of selected) {
    const safeRel = validateRelativeStagePath(sf.relativePath);
    const targetPath = assertInsideBaseDir(workspaceRoot, path.join(workspaceRoot, safeRel));
    const newContent = readTextUtf8Sig(sf.stagedPath);
    const oldContent = fs.existsSync(targetPath) ? readTextUtf8Sig(targetPath) : null;
    const delta = computeSimpleLineDelta(oldContent, newContent, safeRel);
    const fileWarnings = audit.issues
      .filter((i) => i.file === safeRel)
      .map((i) => `[${i.severity}:${i.code}] ${i.message}`);

    if (delta.action === "modify" && oldContent && delta.removedLines > 30 && delta.addedLines < delta.removedLines * 0.4) {
      fileWarnings.push(
        `[warn:LARGE_DELETION] 检测到大幅删减（-${delta.removedLines} / +${delta.addedLines}），请确认非截断覆写`,
      );
    }

    entries.push({
      relativePath: safeRel,
      targetPath,
      action: delta.action,
      addedLines: delta.addedLines,
      removedLines: delta.removedLines,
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

  // Backup originals before atomic apply
  ensureDir(backupDir);
  const backupManifest: BackupManifest = {
    taskId: safeTaskId,
    workspaceRoot,
    createdAt: new Date().toISOString(),
    entries: [],
  };

  let appliedCount = 0;
  for (let i = 0; i < selected.length; i++) {
    const sf = selected[i];
    const entry = entries[i];
    if (entry.action === "unchanged") continue;

    const existedBefore = fs.existsSync(entry.targetPath);
    let backupFilePath: string | undefined;
    if (existedBefore) {
      backupFilePath = assertInsideBaseDir(backupDir, path.join(backupDir, entry.relativePath));
      writeTextAtomic(backupFilePath, fs.readFileSync(entry.targetPath, "utf8"));
    }
    backupManifest.entries.push({
      relativePath: entry.relativePath,
      targetPath: entry.targetPath,
      existedBefore,
      ...(backupFilePath ? { backupPath: backupFilePath } : {}),
    });

    const newContent = readTextUtf8Sig(sf.stagedPath);
    writeTextAtomic(entry.targetPath, newContent);
    appliedCount += 1;
  }

  writeJsonAtomic(path.join(backupDir, "backup-manifest.json"), backupManifest);

  let verifyResult: TokenSaveApplyResult["verify"];
  let rolledBack = false;
  if (options.verifyCmd && options.verifyCmd.trim()) {
    verifyResult = runVerifyCommand(workspaceRoot, options.verifyCmd.trim());
    if (!verifyResult.passed && options.rollbackOnVerifyFail !== false) {
      restoreFromBackup(backupDir);
      rolledBack = true;
    }
  }

  return {
    taskId: safeTaskId,
    dryRun: false,
    ...(rolledBack ? { rolledBack: true } : {}),
    workspaceRoot,
    diffPatchPath,
    backupDir,
    files: entries,
    appliedCount,
    audit,
    ...(verifyResult ? { verify: verifyResult } : {}),
  };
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
    ...(task.tokenSave ? { tokenSave: task.tokenSave } : {}),
    ...(task.result && !task.tokenSave
      ? {
          resultSummary: {
            accountId: task.result.accountId,
            conversationId: task.result.conversationId,
            mode: task.result.mode,
            textChars: task.result.text.length,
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

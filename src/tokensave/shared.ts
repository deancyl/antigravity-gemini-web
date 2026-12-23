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
} from "../storage.js";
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
} from "../types.js";

export const EXCLUDED_DIRS = new Set([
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

export const ZIP_JUNK_FILE_RE =
  /(?:^|\/)(?:\.ds_store|thumbs\.db|\.coverage|desktop\.ini)$|\.(?:pyc|pyo|pyd|tsbuildinfo|orig|rej|swp|swo|tmp|bak)$/i;

export const DIRECT_UPLOAD_EXTS = new Set([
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

export const TEXT_CODE_EXTS = new Set([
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

export const LAZY_TRUNCATION_PATTERNS: RegExp[] = [
  /^\s*\/\/\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*\/\*\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*#\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*<!--\s*\.\.\.\s*(existing|unchanged|rest|remaining|omitted|other|more)\b/im,
  /^\s*\.\.\.\s*\((rest|remaining|existing|unchanged|omitted).*?\)\s*$/im,
  /^\s*\/\/\s*省略(其余|现有|未修改|原有)代码/m,
  /^\s*#\s*省略(其余|现有|未修改|原有)代码/m,
];

export const SECRET_CONTENT_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
  /\bgho_[A-Za-z0-9]{30,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:xoxb|xoxp)-[A-Za-z0-9-]{20,}\b/,
  /(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][^"'\s]{12,}["']/i,
];

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;

export function redactSecretLines(text: string): { text: string; redactedCount: number } {
  let redactedCount = 0;
  let out = text.replace(PRIVATE_KEY_BLOCK_RE, () => {
    redactedCount += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });
  const linePatterns: RegExp[] = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    /\bsk-[A-Za-z0-9]{24,}\b/g,
    /\bAIza[0-9A-Za-z_-]{35}\b/g,
    /\bghp_[A-Za-z0-9]{30,}\b/g,
    /\bgho_[A-Za-z0-9]{30,}\b/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\b(?:xoxb|xoxp)-[A-Za-z0-9-]{20,}\b/g,
  ];
  for (const re of linePatterns) {
    out = out.replace(re, () => {
      redactedCount += 1;
      return "[REDACTED_SECRET]";
    });
  }
  out = out.replace(
    /((?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'])([^"'\s]{12,})(["'])/gi,
    (_m, pre: string, _val: string, post: string) => {
      redactedCount += 1;
      return `${pre}[REDACTED_SECRET]${post}`;
    },
  );
  return { text: out, redactedCount };
}

const REFUSAL_PATTERNS: RegExp[] = [
  /^(i'm sorry,?\s+as an ai|as a language model|as an ai\b|i cannot help with that|i can't help with that|i cannot assist with|i'm unable to|i do not have access to|i don't have access to|i cannot access your local)/i,
  /^(我只是一个文本\s*ai|身为一个语言模型|作为人工智能|作为一个\s*ai|抱歉，我无法|很抱歉，我无法|我无法访问您的本地|我无法直接访问)/,
];

export function isShortModelRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length >= 600) return false;
  return REFUSAL_PATTERNS.some((pat) => pat.test(trimmed));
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

export function decodeBufferSafe(buf: Buffer | string | null | undefined): string {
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

export function isSensitiveFile(filePath: string, fromDirScan: boolean): string | null {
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

export function isLikelyBinaryFile(filePath: string): boolean {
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

export function findSubdirBasenameMatches(workspaceRoot: string, fileName: string, limit = 5): string[] {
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

export function validateRelativeStagePath(rawPath: string): string {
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
